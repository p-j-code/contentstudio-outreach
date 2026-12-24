/**
 * Voice call webhook receiver.
 *
 *   POST /webhook/voice/exotel-status — Exotel call-status callback (form-urlencoded).
 *   POST /webhook/voice/vapi-events    — Vapi call/transcript events (JSON).
 *
 * Both handlers ALWAYS return 200 (providers retry aggressively on non-2xx — we
 * never want a retry storm), verify their shared secret first, and write the
 * matching CallLog row DIRECTLY (a single updateOne, no queue, no AI call) —
 * mirroring whatsapp.ts's handleStatus(). The whole handler body is wrapped in
 * try/catch resolving 200, exactly like whatsapp.ts's outer try/catch.
 *
 * Correlation:
 *   - Exotel: we set `call_log_id` as a query param at dial time
 *     (buildExotelDialRequest), so the status callback looks up the exact row —
 *     no fuzzy matching for this leg.
 *   - Vapi: Vapi's own call id doesn't know about our call_log_id, so we
 *     correlate the FIRST event by (to === customer.number, status in
 *     queued|ringing|answered, started_at within the last hour, most-recent) and
 *     stamp `agent_call_id` on that row; subsequent events match `agent_call_id`
 *     directly.
 *
 * ⚠️ The provider payload field names below are BEST-EFFORT (not live-verified
 * against real Exotel/Vapi sandboxes yet) — see the report's
 * "Deviations". The two parse points (parseExotelStatusBody / the Vapi message
 * shape) are isolated so they can be corrected later without reworking the flow.
 */

import { timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter, urlencoded } from 'express';
import type { HydratedDocument } from 'mongoose';
import { CallLog, type CallLogDoc } from '../db/models/call-log.js';
import { Lead } from '../db/models/lead.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
// Reuse the WA webhook's exact SETNX+TTL replay-dedup helper (and its injectable
// Redis test seam `__setWebhookRedis`) rather than inventing a second one.
import { deduplicateEvent, readReplayResult, writeReplayResult } from './whatsapp.js';
import { outcomeFromVapiSignals } from '../conversation/voice-schema.js';
import { expectedExotelStatusAuthHeader } from '../channels/voice-adapter.js';
import { deriveConsentFields } from '../engagement/voice-compliance.js';
import { processVoiceCallOutcome } from '../outreach/voice-runner.js';
import { defaultBrand } from '../config/brand.js';
import {
  getSlotsForLead,
  bookDemoForVoiceCall,
  meetingTypeForLead,
  formatSlotLabel,
  GET_SLOTS_TOOL,
  CREATE_MEETING_TOOL,
  type BookingSlot,
} from '../conversation/booking-flow.js';

const log = createLogger('voice-webhook');

type CallLogHydrated = HydratedDocument<CallLogDoc>;

/** CallLog.status enum (mirrors src/db/models/call-log.ts). */
type CallLogStatus =
  | 'queued'
  | 'ringing'
  | 'answered'
  | 'no_answer'
  | 'voicemail'
  | 'failed'
  | 'completed';

/** Statuses that mean the call is over (stamp ended_at). */
const TERMINAL_STATUSES: ReadonlySet<CallLogStatus> = new Set([
  'completed',
  'failed',
  'no_answer',
  'voicemail',
]);

/** Lifecycle rank per status — used by the terminal-state / no-regression guard.
 *  A late or out-of-order provider event may never move a row to a LOWER rank; in
 *  particular a 'completed' (rank 5) row can never regress to an earlier state. */
const STATUS_RANK: Record<CallLogStatus, number> = {
  queued: 0,
  ringing: 1,
  answered: 2,
  no_answer: 3,
  voicemail: 3,
  failed: 4,
  completed: 5,
};

/** True when moving `current` → `next` would regress to an earlier lifecycle
 *  rank. An equal rank (idempotent re-stamp) is NOT a regression. Unknown/unset
 *  current status never blocks. */
function statusWouldRegress(current: string | undefined | null, next: CallLogStatus): boolean {
  if (!current) return false;
  const cur = STATUS_RANK[current as CallLogStatus];
  if (cur === undefined) return false;
  return STATUS_RANK[next] < cur;
}

/** Constant-time compare for a bare shared secret (query param / header). Mirrors
 *  the timingSafeEqual + length pre-check pattern in whatsapp.ts / razorpay.ts,
 *  applied to a plain secret rather than an HMAC digest. Exported for sms.ts
 * , whose Exotel DLR callback authenticates with the SAME shared
 *  secret this account's voice callbacks use. */
export function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

/** Replay-dedup TTL for voice provider events + tool calls (1h — matches the
 *  number+recency correlation window; Exotel/Vapi retry within minutes). */
const VOICE_REPLAY_TTL_SECS = 3600;

// Same-process fallback for a brief Redis outage and for the tiny gap between
// executing a synchronous tool call and persisting its response in Redis.
const toolResultCache = new Map<string, { result: string; expiresAt: number }>();

async function cachedToolResult(key: string): Promise<string | null> {
  const local = toolResultCache.get(key);
  if (local && local.expiresAt > Date.now()) return local.result;
  if (local) toolResultCache.delete(key);
  const persisted = await readReplayResult(key);
  if (persisted !== null) {
    toolResultCache.set(key, { result: persisted, expiresAt: Date.now() + VOICE_REPLAY_TTL_SECS * 1000 });
  }
  return persisted;
}

async function cacheToolResult(key: string, result: string): Promise<void> {
  toolResultCache.set(key, { result, expiresAt: Date.now() + VOICE_REPLAY_TTL_SECS * 1000 });
  await writeReplayResult(key, result, VOICE_REPLAY_TTL_SECS);
}

export function createVoiceWebhookRouter(): Router {
  const router = createRouter();

  // ----- POST /exotel-status — form-urlencoded body -----
  // The global express.json() (index.ts) does NOT parse form-urlencoded bodies,
  // so we mount urlencoded ON this route only (scoped — doesn't affect any other
  // route's parsing). Exotel authenticates via the Authorization: Basic header
  // baked into the StatusCallback URL's userinfo at dial time (
  // moved off the `?secret=` query param, which a provider would log verbatim;
  // see expectedExotelStatusAuthHeader / voice-adapter.ts's dial-request auth,
  // which stays untouched and header-based, same as it always was).
  router.post('/exotel-status', urlencoded({ extended: false }), async (req: Request, res: Response) => {
    try {
      const configured = env().VOICE_TELEPHONY_WEBHOOK_SECRET;
      if (!configured) {
        log.debug('exotel-status: VOICE_TELEPHONY_WEBHOOK_SECRET not set — skipping');
        res.status(200).json({ ok: true, skipped: 'no_secret_configured' });
        return;
      }
      const header = req.header('authorization') ?? '';
      if (!timingSafeStrEqual(header, expectedExotelStatusAuthHeader(configured))) {
        log.debug('exotel-status: Authorization header mismatch — skipping');
        res.status(200).json({ ok: true, skipped: 'bad_secret' });
        return;
      }
      const callLogId = typeof req.query['call_log_id'] === 'string' ? (req.query['call_log_id'] as string) : '';
      if (!callLogId) {
        log.debug('exotel-status: no call_log_id — skipping');
        res.status(200).json({ ok: true, skipped: 'no_call_log_id' });
        return;
      }

      const parsed = parseExotelStatusBody(req.body);
      let mapped = mapExotelStatus(parsed.dialCallStatus) ?? mapExotelStatus(parsed.status);
      if (!mapped) {
        // Unrecognized value → default to failed with a warning (never throw).
        log.warn(
          { call_log_id: callLogId, status: parsed.status, dial: parsed.dialCallStatus },
          'exotel-status: unrecognized status — defaulting to failed',
        );
        mapped = 'failed';
      }

      // Fetch the row so we can cross-check the CallSid, guard against a
      // terminal-state regression, and dedup — none possible with a blind update.
      const row = await CallLog.findById(callLogId);
      if (!row) {
        log.debug({ call_log_id: callLogId }, 'exotel-status: no CallLog matched — skipping');
        res.status(200).json({ ok: true, skipped: 'no_match' });
        return;
      }

      // Cross-check the provider CallSid: if the row is already bound to a
      // DIFFERENT provider_call_id, this callback belongs to another call — never
      // clobber it.
      if (parsed.callSid && row.provider_call_id && row.provider_call_id !== parsed.callSid) {
        log.warn(
          { call_log_id: callLogId, row_sid: row.provider_call_id, event_sid: parsed.callSid },
          'exotel-status: CallSid mismatch vs correlated CallLog — skipping (not clobbering)',
        );
        res.status(200).json({ ok: true, skipped: 'callsid_mismatch' });
        return;
      }

      // Replay dedup by provider event id (CallSid + resolved status). A retried
      // status callback for the same (call, status) is a strict no-op.
      const exoEventId = parsed.callSid ?? callLogId;
      const exoDedupeKey = `${env().REDIS_KEY_PREFIX}replay:voice:exotel-status:${exoEventId}:${mapped}`;
      if (!(await deduplicateEvent(exoDedupeKey, VOICE_REPLAY_TTL_SECS))) {
        log.debug({ call_log_id: callLogId, status: mapped }, 'exotel-status: replay — skipping');
        res.status(200).json({ ok: true, skipped: 'replay' });
        return;
      }

      const updates: Record<string, unknown> = {};
      // Terminal-state guard: never regress a row (esp. a 'completed' one) to an
      // earlier lifecycle state on a late/out-of-order callback.
      if (statusWouldRegress(row.status, mapped)) {
        log.info(
          { call_log_id: callLogId, from: row.status, to: mapped },
          'exotel-status: ignoring out-of-order status regression',
        );
      } else {
        updates['status'] = mapped;
        if (TERMINAL_STATUSES.has(mapped)) updates['ended_at'] = new Date();
      }
      if (parsed.recordingUrl) updates['recording_url'] = parsed.recordingUrl;
      // Stamp the CallSid the first time we learn it (correlation backstop).
      if (parsed.callSid && !row.provider_call_id) updates['provider_call_id'] = parsed.callSid;

      if (Object.keys(updates).length === 0) {
        res.status(200).json({ ok: true, skipped: 'noop' });
        return;
      }
      await CallLog.updateOne({ _id: row._id }, { $set: updates });
      log.info({ call_log_id: callLogId, status: updates['status'] ?? row.status }, 'exotel-status: CallLog updated');
      res.status(200).json({ ok: true, status: mapped });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'exotel-status handler threw — returning 200 anyway');
      res.status(200).json({ ok: true, error: 'handler_threw' });
    }
  });

  // ----- POST /vapi-events — JSON body (global express.json parses it) -----
  // Vapi authenticates via the x-vapi-secret header.
  router.post('/vapi-events', async (req: Request, res: Response) => {
    try {
      const configured = env().VOICE_AGENT_WEBHOOK_SECRET;
      if (!configured) {
        log.debug('vapi-events: VOICE_AGENT_WEBHOOK_SECRET not set — skipping');
        res.status(200).json({ ok: true, skipped: 'no_secret_configured' });
        return;
      }
      const header = req.header('x-vapi-secret') ?? '';
      if (!timingSafeStrEqual(header, configured)) {
        log.debug('vapi-events: x-vapi-secret mismatch — skipping');
        res.status(200).json({ ok: true, skipped: 'bad_secret' });
        return;
      }

      const message = (req.body as VapiEventBody)?.message;
      if (!message) {
        log.debug('vapi-events: no message — skipping');
        res.status(200).json({ ok: true, skipped: 'no_message' });
        return;
      }

      // Function/tool calls are LIVE, mid-call requests (get_slots / create_meeting)
      // that expect a SYNCHRONOUS result in the response body. They take
      // a different response shape than status/transcript events, so branch here
      // first, before the CallLog-update path below.
      if (isVapiFunctionCall(message)) {
        await handleVoiceFunctionCall(message, res);
        return;
      }

      const vapiCallId = message.call?.id;
      const customerNumber = message.call?.customer?.number;

      const row = await correlateCallLog(vapiCallId, customerNumber);
      if (!row) {
        log.debug({ vapi_call_id: vapiCallId, to: customerNumber }, 'vapi-events: no CallLog matched — skipping');
        res.status(200).json({ ok: true, skipped: 'no_match' });
        return;
      }

      // Replay dedup for terminal / status-transition events by provider event id
      // (transcript events are idempotent best-effort and need no dedup). A
      // replayed end-of-call report or a duplicate status update is a strict
      // no-op — mirrors whatsapp.ts's handleStatus SETNX gate.
      if (message.type === 'end-of-call-report' || message.type === 'status-update') {
        const evStatus =
          message.type === 'status-update' ? (mapVapiStatus(message.status) ?? 'unknown') : 'end';
        const evId = message.id ?? `${vapiCallId ?? String(row._id)}:${message.type}:${evStatus}`;
        const dedupeKey = `${env().REDIS_KEY_PREFIX}replay:voice:vapi:${evId}`;
        if (!(await deduplicateEvent(dedupeKey, VOICE_REPLAY_TTL_SECS))) {
          log.debug({ vapi_call_id: vapiCallId, type: message.type }, 'vapi-events: replay — skipping');
          res.status(200).json({ ok: true, skipped: 'replay' });
          return;
        }
      }

      const updates: Record<string, unknown> = {};
      // Stamp agent_call_id on the first event so later events correlate directly.
      if (vapiCallId && !(row as { agent_call_id?: string }).agent_call_id) {
        updates['agent_call_id'] = vapiCallId;
      }
      // Best-effort latest transcript on any event that carries one.
      if (message.transcript) updates['transcript'] = message.transcript;

      if (message.type === 'end-of-call-report') {
        if (message.recordingUrl) updates['recording_url'] = message.recordingUrl;
        if (typeof message.durationSeconds === 'number') updates['duration_sec'] = message.durationSeconds;
        updates['ended_at'] = new Date();
        updates['status'] = endedReasonIsError(message.endedReason) ? 'failed' : 'completed';
        // Consent (AI-free/deterministic — stays on the fast 200 path):
        // a CONNECTED call's consent_given is DERIVED from the transcript (was the
        // identity + recording disclosure actually spoken?), never assumed from
        // "connected". A completed call that can't confirm it keeps consent_given
        // false and is flagged for review. Transcript may arrive on this event or
        // an earlier one already persisted on the row.
        const transcriptForConsent =
          (updates['transcript'] as string | undefined) ?? (row as { transcript?: string }).transcript;
        const consent = deriveConsentFields(transcriptForConsent, updates['status'] === 'completed');
        updates['consent_given'] = consent.consent_given;
        updates['consent_review_required'] = consent.consent_review_required;
        // Structured, Zod-mirrored call_outcome. This handler stays
        // AI-FREE and always-fast (Vapi retries on non-2xx), so we only persist the
        // outcomes determinable from provider signals alone — voicemail / rang-out /
        // error — via the pure mapper. A CONNECTED call's conversational outcome
        // (interested / demo_booked / do_not_call …) needs the AI extraction pass
        // (voice-agent-prompt.ts's deriveCallOutcome), wired off this hot path by
        //; until then call_outcome is left unset for that path to fill.
        const derivedOutcome = outcomeFromVapiSignals({
          endedReason: message.endedReason,
          status: updates['status'] as string,
          ...(message.summary && { summary: message.summary }),
        });
        if (derivedOutcome) updates['call_outcome'] = derivedOutcome;
      } else if (message.type === 'status-update') {
        const mapped = mapVapiStatus(message.status);
        if (mapped) updates['status'] = mapped;
      }

      // Terminal-state guard: a late/out-of-order event must never regress a row
      // (especially a 'completed' one) to an earlier lifecycle state. Drop only
      // the offending status transition — any transcript/recording still applies.
      if (updates['status'] && statusWouldRegress(row.status, updates['status'] as CallLogStatus)) {
        log.info(
          { vapi_call_id: vapiCallId, from: row.status, to: updates['status'] },
          'vapi-events: ignoring out-of-order status regression',
        );
        delete updates['status'];
        delete updates['ended_at'];
      }

      if (Object.keys(updates).length === 0) {
        log.debug({ vapi_call_id: vapiCallId }, 'vapi-events: nothing to update — skipping');
        res.status(200).json({ ok: true, skipped: 'noop' });
        return;
      }

      await CallLog.updateOne({ _id: (row as { _id: unknown })._id }, { $set: updates });
      log.info(
        { vapi_call_id: vapiCallId, type: message.type, status: updates['status'] },
        'vapi-events: CallLog updated',
      );

      // Post-call routing — fire-and-forget so the webhook stays
      // AI-free and always-fast (Vapi retries on non-2xx). Only on a terminated
      // call: extract the conversational outcome if needed, then route it
      // (do_not_call → suppress; callback_requested/retry → re-enqueue a call).
      if (message.type === 'end-of-call-report') {
        void processVoiceCallOutcome(String((row as { _id: unknown })._id), {
          brand: row.brand ?? defaultBrand(),
        }).catch((err) =>
          log.warn({ err: (err as Error).message }, 'processVoiceCallOutcome failed — non-fatal'),
        );
      }

      res.status(200).json({ ok: true, type: message.type });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'vapi-events handler threw — returning 200 anyway');
      res.status(200).json({ ok: true, error: 'handler_threw' });
    }
  });

  return router;
}

// ============================================================
// Exotel status parse + mapping (BEST-EFFORT field names)
// ============================================================
interface ExotelStatusBody {
  callSid?: string;
  status?: string;
  dialCallStatus?: string;
  recordingUrl?: string;
  direction?: string;
}

/** Isolates the best-effort Exotel form field names in one place. */
function parseExotelStatusBody(body: unknown): ExotelStatusBody {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  return {
    callSid: str(b['CallSid']),
    status: str(b['Status']),
    dialCallStatus: str(b['DialCallStatus']),
    recordingUrl: str(b['RecordingUrl']),
    direction: str(b['Direction']),
  };
}

/** Map an Exotel status/DialCallStatus token to our CallLog enum. Returns null
 *  for an unrecognized value so the caller can default-to-failed + warn. */
function mapExotelStatus(raw: string | undefined): CallLogStatus | null {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/[\s-]+/g, '_');
  switch (s) {
    case 'queued':
      return 'queued';
    case 'ringing':
      return 'ringing';
    case 'in_progress':
    case 'answered':
      return 'answered';
    case 'completed':
      return 'completed';
    case 'no_answer':
    case 'noanswer':
    case 'busy':
      return 'no_answer';
    case 'voicemail':
      return 'voicemail';
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed';
    default:
      return null;
  }
}

// ============================================================
// Vapi event shape + helpers (BEST-EFFORT field names)
// ============================================================
interface VapiEventBody {
  message?: VapiMessage;
}

interface VapiMessage {
  type?: 'status-update' | 'transcript' | 'end-of-call-report' | 'hang' | 'tool-calls' | 'function-call' | string;
  /** Provider event id, when Vapi supplies one (used as the replay-dedup key).
   *  Absent in older payloads — we fall back to a (call,type,status) composite. */
  id?: string;
  call?: { id?: string; customer?: { number?: string } };
  status?: string;
  transcript?: string;
  summary?: string;
  endedReason?: string;
  recordingUrl?: string;
  durationSeconds?: number;
  // Live function-calling. Vapi's current API sends `toolCalls`
  // (OpenAI-style, with a toolCallId to echo back); older assistants send a
  // single `functionCall`. Both are supported. `toolCallList` is an alias Vapi
  // has used in some payloads.
  toolCalls?: VapiToolCall[];
  toolCallList?: VapiToolCall[];
  functionCall?: { name?: string; parameters?: unknown; arguments?: unknown };
}

interface VapiToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
  /** Some payload shapes flatten name/arguments onto the tool-call itself. */
  name?: string;
  arguments?: unknown;
}

/** Map a Vapi status-update status to our CallLog enum (best-effort). Returns
 *  null when the value doesn't map cleanly (leave the row's status untouched). */
function mapVapiStatus(raw: string | undefined): CallLogStatus | null {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/[\s-]+/g, '_');
  switch (s) {
    case 'queued':
      return 'queued';
    case 'ringing':
      return 'ringing';
    case 'in_progress':
    case 'forwarding':
      return 'answered';
    default:
      return null;
  }
}

/** True when Vapi's endedReason indicates the call failed rather than completed
 *  normally. Unknown reasons are treated as a normal completion (per the prompt). */
function endedReasonIsError(reason: string | undefined): boolean {
  if (!reason) return false;
  const r = reason.toLowerCase();
  return (
    r.includes('error') ||
    r.includes('failed') ||
    r.includes('no-answer') ||
    r.includes('did-not-answer') ||
    r.includes('busy') ||
    r.includes('rejected') ||
    r.includes('unreachable')
  );
}

// ============================================================
// CallLog correlation (shared by events + function-calls)
// ============================================================
/** Find the CallLog for a Vapi event: agent_call_id first (stamped on a prior
 *  event), else the number+recency fallback used before it's set. */
async function correlateCallLog(
  vapiCallId: string | undefined,
  customerNumber: string | undefined,
): Promise<CallLogHydrated | null> {
  if (vapiCallId) {
    const byId = await CallLog.findOne({ agent_call_id: vapiCallId });
    if (byId) return byId;
  }
  if (customerNumber) {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    // Fallback correlation used before agent_call_id is stamped: the most recent
    // in-flight call to this number. CRUCIAL: never grab a row already bound to a
    // DIFFERENT agent_call_id (a concurrent call to the same number) — that would
    // let this event clobber the wrong call. Only rows that are unbound (or, when
    // we already know our own id, bound to it) are eligible.
    const unboundOrOurs: Record<string, unknown>[] = [
      { agent_call_id: { $exists: false } },
      { agent_call_id: null },
    ];
    if (vapiCallId) unboundOrOurs.push({ agent_call_id: vapiCallId });
    return CallLog.findOne({
      to: customerNumber,
      status: { $in: ['queued', 'ringing', 'answered'] },
      started_at: { $gte: oneHourAgo },
      $or: unboundOrOurs,
    }).sort({ started_at: -1 });
  }
  return null;
}

// ============================================================
// Live function-calling — Vapi calls our webhook mid-call
// ============================================================
//
// Vapi authenticates function-call server messages with the SAME x-vapi-secret
// header as every other event (verified at the top of the /vapi-events handler) —
// there is no separate auth mechanism, so no extra check is needed here. It sends
// a synchronous request and expects the tool result in the response body:
//   - tool-calls  (current API): { results: [{ toolCallId, result }] }
//   - function-call (legacy):    { result }
//
// The two callable functions reuse booking-flow.ts's EXISTING get_slots /
// create_meeting schemas verbatim; execution calls the SAME getSlotsForLead /
// bookDemoForVoiceCall the human tap path uses. An unknown function name is a
// safe no-op (logged), never a crash.

/** True when this Vapi message is a live function/tool call (vs. status/transcript). */
function isVapiFunctionCall(message: VapiMessage): boolean {
  return (
    message.type === 'tool-calls' ||
    message.type === 'function-call' ||
    Array.isArray(message.toolCalls) ||
    Array.isArray(message.toolCallList) ||
    Boolean(message.functionCall)
  );
}

interface NormalizedCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/** Coerce Vapi's several function-call shapes into a uniform {id,name,args} list.
 *  `legacy` marks the single-functionCall shape (different response envelope). */
function normalizeFunctionCalls(message: VapiMessage): { legacy: boolean; calls: NormalizedCall[] } {
  const toArgs = (raw: unknown): Record<string, unknown> => {
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    }
    return {};
  };

  const list = message.toolCalls ?? message.toolCallList;
  if (Array.isArray(list)) {
    return {
      legacy: false,
      calls: list.map((tc) => ({
        ...(tc.id ? { id: tc.id } : {}),
        name: tc.function?.name ?? tc.name ?? '',
        args: toArgs(tc.function?.arguments ?? tc.arguments),
      })),
    };
  }

  const fc = message.functionCall;
  if (fc) {
    return { legacy: true, calls: [{ name: fc.name ?? '', args: toArgs(fc.parameters ?? fc.arguments) }] };
  }
  return { legacy: false, calls: [] };
}

/** Execute one function call and return the string result Vapi speaks/uses. Never
 *  throws — any failure returns a structured error string the agent can handle. */
async function executeVoiceFunction(
  name: string,
  args: Record<string, unknown>,
  row: CallLogHydrated | null,
): Promise<string> {
  try {
    if (name !== GET_SLOTS_TOOL.name && name !== CREATE_MEETING_TOOL.name) {
      log.warn({ name }, 'vapi function-call: unknown function — safe no-op');
      return JSON.stringify({ error: 'unknown_function', name });
    }
    if (!row) {
      log.warn({ name }, 'vapi function-call: no CallLog context — cannot execute');
      return JSON.stringify({ error: 'no_call_context' });
    }
    const lead = await Lead.findById(row.lead_id);
    if (!lead) return JSON.stringify({ error: 'lead_not_found' });

    if (name === GET_SLOTS_TOOL.name) {
      const meetingType = typeof args['meeting_type'] === 'string' ? (args['meeting_type'] as string) : undefined;
      const slots = await getSlotsForLead(lead, meetingType ? { meetingType } : undefined);
      return JSON.stringify({
        slots: slots.map((s) => ({
          start_iso: s.start,
          end_iso: s.end,
          meeting_type: s.meeting_type,
          label: formatSlotLabel(s),
        })),
      });
    }

    // create_meeting — validate args defensively before any calendar write.
    const startIso = typeof args['start_iso'] === 'string' ? (args['start_iso'] as string) : undefined;
    const endIso = typeof args['end_iso'] === 'string' ? (args['end_iso'] as string) : undefined;
    if (!startIso || !endIso || Number.isNaN(Date.parse(startIso)) || Number.isNaN(Date.parse(endIso))) {
      log.warn({ args }, 'vapi create_meeting: invalid/missing slot args — refusing');
      return JSON.stringify({ booked: false, reason: 'invalid_arguments' });
    }
    const meetingType = typeof args['meeting_type'] === 'string' ? (args['meeting_type'] as string) : meetingTypeForLead();
    const slot: BookingSlot = { start: startIso, end: endIso, meeting_type: meetingType, priority: 'primary' };

    const result = await bookDemoForVoiceCall({
      lead_id: row.lead_id,
      account_id: row.account_id,
      slot,
      conversation_id: row.conversation_id ?? null,
      call_log_id: String(row._id),
      ...(row.brand ? { brand: row.brand } : {}),
    });
    if (result.ok) {
      return JSON.stringify({ booked: true, when: formatSlotLabel(slot), meet_link: result.meet_link ?? null });
    }
    return JSON.stringify({ booked: false, reason: result.reason });
  } catch (err) {
    log.error({ name, err: (err as Error).message }, 'vapi function-call: executor threw — returning error result');
    return JSON.stringify({ error: 'execution_failed' });
  }
}

/** Handle a live function/tool call: execute each, respond in the shape Vapi
 *  expects. Always 200 (Vapi retries on non-2xx). */
async function handleVoiceFunctionCall(message: VapiMessage, res: Response): Promise<void> {
  const { legacy, calls } = normalizeFunctionCalls(message);
  const row = await correlateCallLog(message.call?.id, message.call?.customer?.number);

  const results: { toolCallId?: string; result: string }[] = [];
  for (const call of calls) {
    let result: string;
    // Dedup create_meeting by toolCallId: a replayed tool call must never book a
    // SECOND meeting. get_slots is read-only, so it is never deduped. The
    // lead-level advanceLeadToDemoBooked CAS in bookDemoForVoiceCall is the
    // ultimate double-book backstop; this is the webhook-layer guard in front of
    // it so a retried toolCallId is answered without re-running the calendar write.
    if (call.name === CREATE_MEETING_TOOL.name && call.id) {
      const dedupeKey = `${env().REDIS_KEY_PREFIX}replay:voice:toolcall:${call.id}`;
      const priorResult = await cachedToolResult(dedupeKey);
      if (priorResult !== null) {
        log.info({ tool_call_id: call.id }, 'vapi create_meeting: replayed toolCallId — returning original result');
        result = priorResult;
      } else {
        result = await executeVoiceFunction(call.name, call.args, row);
        // Cache success and failure alike. A replay of a failed first attempt
        // must never be falsely reported as booked.
        await cacheToolResult(dedupeKey, result);
      }
    } else {
      result = await executeVoiceFunction(call.name, call.args, row);
    }
    results.push({ ...(call.id ? { toolCallId: call.id } : {}), result });
  }

  if (legacy) {
    res.status(200).json({ result: results[0]?.result ?? '' });
  } else {
    res.status(200).json({ results });
  }
}

// ============================================================
// Vapi assistant tools config
// ============================================================
/** A Vapi assistant `tools[]` entry (function tool with a server callback). */
export interface VapiFunctionTool {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
  server: { url: string; secret?: string };
}

/**
 * Serialize booking-flow.ts's EXISTING GET_SLOTS_TOOL / CREATE_MEETING_TOOL
 * (AiTool shape) into the two Vapi function tools the voice assistant is
 * configured with — reusing the schemas verbatim (no redefinition). Each tool's
 * server callback points at THIS webhook (POST /webhook/voice/vapi-events),
 * authed by the same x-vapi-secret. Uploaded to the assistant out-of-band (Vapi
 * dashboard / API). `serverUrl` is normally
 * `${VOICE_TELEPHONY_WEBHOOK_BASE_URL}/webhook/voice/vapi-events`.
 */
export function buildVapiAssistantTools(serverUrl: string): VapiFunctionTool[] {
  const secret = env().VOICE_AGENT_WEBHOOK_SECRET;
  return [GET_SLOTS_TOOL, CREATE_MEETING_TOOL].map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
    server: { url: serverUrl, ...(secret ? { secret } : {}) },
  }));
}
