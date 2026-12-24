/**
 * Voice channel adapter.
 *
 * Implements ChannelAdapter for the `voice` channel: a "send" is "place a call".
 * This phase ships ONLY the deterministic mock branch — no real telephony
 * (Exotel/Ozonetel) or voice-agent (Vapi/Bland/Retell) network code lands here;
 * that's the job, which fills in the real-dial branch below.
 *
 * Every call — mock or real — persists a `CallLog` row (mirrors how every
 * outbound Message persists on the text channels): transcript, recording ref,
 * variant_label, consent flag. `call_outcome` is a bare string for now
 * (the voice-agent brain) defines the real Zod-validated outcome schema.
 *
 * Reached ONLY through executeDispatch-equivalent orchestration (see
 * src/outreach/voice-runner.ts) — never call send() directly from application
 * code; guardSend()/incrementSendCounter() must run first, exactly like every
 * other channel.
 */

import type {
  ChannelAdapter,
  ChannelKind,
  InboundMessage,
  OutboundMessage,
  SendResult,
} from '../engagement/types.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { CallLog } from '../db/models/call-log.js';
import { createLogger } from '../utils/logger.js';
import { deriveConsentFields } from '../engagement/voice-compliance.js';
import {
  rollbackVoiceAttemptBeforeProvider,
  settleVoiceAttemptReservation,
} from '../engagement/voice-attempt-budget.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import type { CallOutcome, VoiceNextAction } from '../conversation/voice-schema.js';

const log = createLogger('voice-adapter');

// Test seam (mirrors whatsapp-adapter.ts's __setWhatsAppFetch) — lets the
// real-dial unit test drive send() with a fake fetch and no real network.
let voiceFetch: typeof fetch = fetch;
export function __setVoiceFetch(f: typeof fetch): void {
  voiceFetch = f;
}

/** Abort the originate-call fetch after this long so a hung/unreachable
 *  telephony endpoint never stalls the caller (mirrors WA's SEND_TIMEOUT_MS). */
const SEND_TIMEOUT_MS = 15000;

/** Env vars the real-dial branch needs beyond the two API keys the mock/real
 *  gate (isMockCall) already checks. Validated INSIDE sendReal — never in the
 *  gate — so AI_PROVIDER_MODE=mock stays deterministic with a partial config. */
const REAL_DIAL_REQUIRED_ENV = [
  'VOICE_TELEPHONY_ACCOUNT_SID',
  'VOICE_TELEPHONY_API_KEY',
  'VOICE_TELEPHONY_API_SECRET',
  'VOICE_TELEPHONY_CALLER_ID',
  'VOICE_TELEPHONY_WEBHOOK_BASE_URL',
  'VOICE_TELEPHONY_WEBHOOK_SECRET',
  'VOICE_AGENT_PHONE_NUMBER',
] as const;

/** variant_label for real-dial CallLog rows. Mirrors the mock path's hardcoded
 *  'VOICE:mock_opener/A' and follows the same VOICE:<script>/<letter> convention
 * — voice-runner puts no variant on msg.metadata yet, and there's
 *  no real script generation until. Distinguishing real from mock
 *  in the persisted label is deliberate (the bandit/eval must not credit a mock
 *  arm as if it were a live call). */
const REAL_DIAL_VARIANT_LABEL = 'VOICE:real_opener/A';

/** Digits-only (E.164 without the leading '+') — Exotel wants bare digits. */
function digitsOnly(raw: string): string {
  return raw.replace(/[^\d]/g, '');
}

/**
 * Basic-auth username baked into the Exotel status-callback URL (paired with
 * the shared VOICE_TELEPHONY_WEBHOOK_SECRET as the password). This moves
 * the secret OFF the visible `?secret=` query string (a bare query param a
 * provider will log verbatim) and into HTTP Basic-Auth userinfo
 * (`user:pass@host`) — the standard HTTP client convention most providers'
 * outbound-webhook clients honor by translating it into a real
 * `Authorization: Basic ...` header, and one most providers explicitly mask in
 * their own call logs (unlike a query param). Best-effort / unverified against
 * a real Exotel sandbox, same caveat as the rest of this file's provider shape.
 */
const STATUS_CALLBACK_BASIC_USER = 'exotel-status';

/**
 * The exact `Authorization: Basic ...` header value the /exotel-status webhook
 * (src/webhooks/voice.ts) must see once the callback URL below bakes
 * STATUS_CALLBACK_BASIC_USER:secret into its userinfo. Exported so BOTH sides
 * of this handshake compute the header from the SAME function — never two
 * independently-hand-built base64 strings that could silently drift apart.
 */
export function expectedExotelStatusAuthHeader(secret: string): string {
  return `Basic ${Buffer.from(`${STATUS_CALLBACK_BASIC_USER}:${secret}`).toString('base64')}`;
}

/** Insert `user:pass@` userinfo into a `scheme://host[...]` URL, right after the
 *  scheme. Malformed input (no recognizable `http(s)://` prefix) is returned
 *  unchanged — best-effort, never throws mid-dial-request-build. */
function withBasicAuthUserinfo(url: string, user: string, pass: string): string {
  const m = url.match(/^(https?:\/\/)(.*)$/);
  if (!m) return url;
  return `${m[1]}${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${m[2]}`;
}

/**
 * Build the authenticated base shared by Exotel voice and SMS status
 * callbacks. Keeping the username and URL-userinfo encoding behind this one
 * export ensures every Exotel callback produces the exact Authorization value
 * accepted by expectedExotelStatusAuthHeader().
 */
export function exotelStatusCallbackBaseUrl(baseUrl: string, secret: string): string {
  return withBasicAuthUserinfo(baseUrl, STATUS_CALLBACK_BASIC_USER, secret);
}

/** Deterministic scripted outcomes for the mock branch. Real, structured,
 *  Zod-validated outcomes land (the voice-agent brain). */
const MOCK_OUTCOMES = [
  'interested',
  'not_now',
  'callback_requested',
  'demo_booked',
  'voicemail',
  'no_answer',
] as const;
type MockOutcome = (typeof MOCK_OUTCOMES)[number];

/** Statuses that mean "the mock lead actually connected" vs. never picked up. */
const NO_CONNECT_OUTCOMES: ReadonlySet<MockOutcome> = new Set(['voicemail', 'no_answer']);

// Tiny deterministic string hash (same shape as account-selector.ts's hashSeed) —
// same lead id must always land on the same outcome/transcript.
function deterministicIndex(seed: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % mod;
}

function mockOutcomeForLead(leadId: string): MockOutcome {
  return MOCK_OUTCOMES[deterministicIndex(leadId, MOCK_OUTCOMES.length)]!;
}

/** Map a scripted mock outcome to a sensible follow-up action. */
const MOCK_NEXT_ACTION: Record<MockOutcome, VoiceNextAction> = {
  interested: 'schedule_callback',
  not_now: 'retry_later',
  callback_requested: 'schedule_callback',
  demo_booked: 'book_demo',
  voicemail: 'retry_later',
  no_answer: 'retry_later',
};

/** Build the structured CallOutcome for a mock call. The scripted
 *  MockOutcome values are all members of the Zod outcome enum, so this is a
 *  straight lift into the persisted shape — no live agent, deterministic. */
function mockCallOutcome(outcome: MockOutcome): CallOutcome {
  return {
    outcome,
    summary: `Mock voice call — outcome ${outcome} (no real dial).`,
    next_action: MOCK_NEXT_ACTION[outcome],
    low_confidence: false,
  };
}

/** Structured outcome for a real-dial failure: the call never
 *  connected, so it is a no_answer we should retry, with the raw error detail
 *  preserved in the summary and low_confidence flagged. */
function dialFailureOutcome(detail: string): CallOutcome {
  return {
    outcome: 'no_answer',
    summary: detail,
    next_action: 'retry_later',
    low_confidence: true,
  };
}

function mockStatusForOutcome(outcome: MockOutcome): 'no_answer' | 'voicemail' | 'completed' {
  if (outcome === 'no_answer') return 'no_answer';
  if (outcome === 'voicemail') return 'voicemail';
  return 'completed';
}

/** The mandatory consent + recording disclosure the live agent opens every
 *  CONNECTED call with (voice-agent-prompt.ts). Reproduced verbatim in the mock
 *  connected transcript so deriveConsentFields() sees a compliant open on the
 *  happy path — exactly what a real transcript would carry. */
const MOCK_CONSENT_DISCLOSURE =
  'Namaste, main Acme ki AI assistant bol rahi hoon — yeh call quality ke liye record ho sakta hai.';

function mockTranscriptForLead(leadId: string, outcome: MockOutcome, opener: string): string {
  if (NO_CONNECT_OUTCOMES.has(outcome)) {
    return `[MOCK CALL — no real dial]\nOutcome: ${outcome} — call did not connect (lead ${leadId}).`;
  }
  return (
    `[MOCK CALL — no real dial]\n` +
    `Agent: ${MOCK_CONSENT_DISCLOSURE}\n` +
    `Agent: ${opener}\n` +
    `Lead: (simulated response for outcome=${outcome})\n` +
    `Outcome: ${outcome}`
  );
}

/** True when neither a telephony nor a voice-agent API key is configured — the
 *  real-dial branch has nothing to dial with. */
function hasRealVoiceProviderKeys(): boolean {
  const e = env();
  return Boolean(e.VOICE_TELEPHONY_API_KEY) && Boolean(e.VOICE_AGENT_API_KEY);
}

/** Mock mode per the phase: AI_PROVIDER_MODE=mock OR no real provider keys. */
function isMockCall(): boolean {
  return env().AI_PROVIDER_MODE === 'mock' || !hasRealVoiceProviderKeys();
}

/** Single source used by both the runner and adapter to decide whether this
 * invocation can reach the real telephony provider. */
export function willDialRealVoiceProvider(brand = defaultBrand()): boolean {
  return (config().forBrand(brand).agent.outreach?.voice?.enabled ?? false) && !isMockCall();
}

// Alert-once-per-process guard (module-level, not per-call) for the
// enabled-but-mock-outside-local warning below.
let alertedSilentMockOutsideLocal = false;

export class VoiceAdapter implements ChannelAdapter {
  readonly kind: ChannelKind = 'voice';
  // Per-instance accountId is meaningless at the adapter level (mirrors
  // Email/WhatsApp adapters) — the real account is resolved per OutboundMessage.
  accountId = 'voice-default';

  private inboundHandler: ((msg: InboundMessage) => Promise<void>) | null = null;

  async send(msg: OutboundMessage): Promise<SendResult> {
    const brand = msg.metadata.brand ?? defaultBrand();
    if (!(config().forBrand(brand).agent.outreach?.voice?.enabled ?? false)) {
      // Authoritative: config off means mock, full stop — ignore isMockCall()'s
      // key/mode-based guess so a stray real key in a non-enabled env can
      // never dial.
      return this.sendMock(msg);
    }
    if (isMockCall()) {
      if (env().AGENT_ENV !== 'local' && !alertedSilentMockOutsideLocal) {
        alertedSilentMockOutsideLocal = true;
        await sendToOperatorCritical(
          msg.metadata.brand ?? defaultBrand(),
          `Voice channel is enabled (outreach.voice.enabled=true) but running in MOCK mode ` +
            `outside local (AGENT_ENV=${env().AGENT_ENV}) — no real calls are being placed.`,
        ).catch((err) => log.warn({ err: (err as Error).message }, 'voice mock-outside-local alert failed'));
      }
      return this.sendMock(msg);
    }
    // Real dial (Exotel originate → bridged to Vapi's inbound number). Reached
    // only when voice.enabled===true AND AI_PROVIDER_MODE!=='mock' AND both
    // provider API keys are set (see isMockCall). Never silently falls back to mock.
    return this.sendReal(msg);
  }

  /**
   * Originates a real call via Exotel's `Calls/connect.json`.
   *
   * Flow: persist a `CallLog` row first (status 'queued') to mint the `_id` we
   * pass to Exotel as the StatusCallback's `call_log_id`, then POST the originate
   * request, then update the row with the provider call sid + status. Exotel
   * dials the LEAD (`From`) and bridges to Vapi's inbound number (`To`); Vapi
   * answers with the assistant (configured out-of-band). The subsequent
   * status/transcript events arrive at src/webhooks/voice.ts.
   *
   * Error discipline (mirrors the WA/email adapters): an EXPECTED provider error
   * response returns `{ ok:false, error }` and never throws; only a
   * network/timeout failure (fetch throws) propagates — voice-runner's try/catch
   * decrements the daily counter and rethrows.
   */
  private async sendReal(msg: OutboundMessage): Promise<SendResult> {
    const e = env();
    // Config completeness check — the mock/real gate only verified the two API
    // keys; the rest of the real-dial config is validated HERE so a partial
    // config yields a clean non-throwing failure rather than a malformed dial.
    const missing = REAL_DIAL_REQUIRED_ENV.filter((k) => !e[k]);
    if (missing.length > 0) {
      log.warn({ missing }, 'Voice real-dial config incomplete — not dialing');
      return { ok: false, error: `voice_config_missing:${missing.join(',')}` };
    }

    const authorization = msg.metadata.voice_attempt_authorization;
    if (!authorization) {
      log.error(
        { lead_id: msg.metadata.lead_id, brand: msg.metadata.brand ?? defaultBrand() },
        'Real voice send refused — atomic attempt authorization missing',
      );
      return { ok: false, error: 'voice_attempt_authorization_missing' };
    }

    const leadId = msg.metadata.lead_id;
    const brand = msg.metadata.brand ?? defaultBrand();
    if (authorization.kind === 'cap_disabled') {
      const configuredMax = config().forBrand(brand).agent.outreach?.voice?.per_lead_attempt_cap?.max_attempts ?? 1;
      if (configuredMax > 0) {
        log.error(
          { lead_id: leadId, brand, configuredMax },
          'Real voice send refused — cap-disabled authorization conflicts with configured cap',
        );
        return { ok: false, error: 'voice_attempt_authorization_invalid' };
      }
    }
    const startedAt = new Date();
    // Persist FIRST (status 'queued') so we have an _id for the StatusCallback's
    // call_log_id query param before the call is originated.
    const callLog = await CallLog.create({
      lead_id: leadId,
      brand,
      account_id: msg.account_id,
      direction: 'outbound',
      to: msg.to,
      status: 'queued',
      // a touch-runner-initiated call threads the real selector-chosen
      // arm through msg.metadata.variant_label; the static REAL_DIAL_VARIANT_LABEL
      // is only the fallback for the bare manual/test dial that carries none.
      variant_label: msg.metadata.variant_label ?? REAL_DIAL_VARIANT_LABEL,
      started_at: startedAt,
      mock: false,
      provider_attempted: false,
    });
    const callLogId = String(callLog._id);

    const req = buildExotelDialRequest(msg, callLogId);
    if (authorization.kind === 'reservation') {
      const settled = await settleVoiceAttemptReservation({
        brand,
        lead_id: leadId,
        token: authorization.token,
      });
      if (!settled) {
        await CallLog.updateOne(
          { _id: callLog._id, brand },
          {
            $set: {
              status: 'failed',
              call_outcome: dialFailureOutcome('voice_attempt_reservation_expired'),
            },
          },
        );
        log.warn({ lead_id: leadId, brand }, 'Voice attempt lease expired before provider handoff — not dialing');
        return { ok: false, error: 'voice_attempt_reservation_expired' };
      }
    }
    try {
      const providerAttemptClaim = await CallLog.updateOne(
        { _id: callLog._id, brand, provider_attempted: false },
        { $set: { provider_attempted: true } },
      );
      if (providerAttemptClaim.modifiedCount !== 1) {
        throw new Error('voice_provider_attempt_claim_failed');
      }
    } catch (err) {
      if (authorization.kind === 'reservation') {
        await rollbackVoiceAttemptBeforeProvider({
          brand,
          lead_id: leadId,
          token: authorization.token,
        }).catch((rollbackErr) =>
          log.error(
            { err: (rollbackErr as Error).message, lead_id: leadId, brand },
            'Could not roll back committed voice-attempt slot before provider handoff',
          ),
        );
      }
      throw err;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await voiceFetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as ExotelConnectResponse;
      if (!res.ok || json.RestException) {
        const errMsg = json.RestException?.Message ?? `http_${res.status}`;
        log.warn({ to: msg.to, lead_id: leadId, httpStatus: res.status, errMsg }, 'Exotel originate failed');
        await CallLog.updateOne(
          { _id: callLog._id, brand },
          { $set: { status: 'failed', call_outcome: dialFailureOutcome(`dial_error:${errMsg}`) } },
        );
        return { ok: false, error: errMsg };
      }
      const sid = json.Call?.Sid;
      await CallLog.updateOne(
        { _id: callLog._id, brand },
        { $set: { status: 'ringing', ...(sid && { provider_call_id: sid }) } },
      );
      log.info({ to: msg.to, lead_id: leadId, provider_call_id: sid }, 'Exotel call originated');
      return { ok: true, provider_message_id: sid };
    } catch (err) {
      // Network/timeout failure — mark the row failed for observability, then
      // RETHROW so voice-runner decrements the counter. Do NOT swallow as ok:false.
      const isAbort = (err as Error).name === 'AbortError';
      log.error(
        { to: msg.to, lead_id: leadId, err: (err as Error).message, isAbort },
        'Exotel originate threw',
      );
      await CallLog.updateOne(
        { _id: callLog._id, brand },
        { $set: { status: 'failed', call_outcome: dialFailureOutcome(isAbort ? 'dial_timeout' : 'dial_threw') } },
      ).catch(() => {
        /* best-effort — never mask the original network error */
      });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendMock(msg: OutboundMessage): Promise<SendResult> {
    const leadId = msg.metadata.lead_id;
    const outcome = mockOutcomeForLead(leadId);
    const status = mockStatusForOutcome(outcome);
    const transcript = mockTranscriptForLead(leadId, outcome, msg.body);
    const startedAt = new Date();
    const connected = !NO_CONNECT_OUTCOMES.has(outcome);
    // consent_given is NOT "the call connected" — it is "the disclosure was
    // actually spoken", derived from the transcript exactly like the real path
    //. A connected call whose transcript lacks the disclosure keeps
    // consent_given:false and is flagged for review.
    const consent = deriveConsentFields(transcript, connected);

    await CallLog.create({
      lead_id: leadId,
      brand: msg.metadata.brand ?? defaultBrand(),
      account_id: msg.account_id,
      direction: 'outbound',
      to: msg.to,
      status,
      call_outcome: mockCallOutcome(outcome),
      transcript,
      duration_sec: connected ? 90 : 0,
      // prefer the selector-chosen arm the touch-runner threaded in;
      // fall back to the static placeholder for a bare manual/test dial.
      variant_label: msg.metadata.variant_label ?? 'VOICE:mock_opener/A',
      consent_given: consent.consent_given,
      consent_review_required: consent.consent_review_required,
      started_at: startedAt,
      ended_at: startedAt,
      mock: true,
    });

    log.info(
      { to: msg.to, lead_id: leadId, outcome, status, mock: true },
      'Voice call simulated (mock mode) — no real dial',
    );
    return { ok: true, provider_message_id: `mock_call_${outcome}` };
  }

  async canSend(to: string): Promise<{ ok: boolean; reason?: string }> {
    // guardSend() already enforced whitelist + dry-run + shadow at the caller
    // level — this is just the adapter-specific recipient sanity check.
    const digits = to.replace(/[^\d]/g, '');
    if (digits.length < 8 || digits.length > 15) {
      return { ok: false, reason: 'invalid_phone' };
    }
    return { ok: true };
  }

  onInbound(handler: (msg: InboundMessage) => Promise<void>): void {
    this.inboundHandler = handler;
    log.info('Voice inbound handler registered (call-status webhook receiver delivers here)');
  }

  /** Called by the (future) webhook receiver when a call-status /
   *  transcript event arrives. */
  async deliverInbound(msg: InboundMessage): Promise<void> {
    if (!this.inboundHandler) {
      log.warn('Inbound call event received but no handler registered yet');
      return;
    }
    await this.inboundHandler(msg);
  }
}

// ============================================================
// Exotel originate-call request builder (BEST-EFFORT SHAPE)
// ============================================================
/**
 * Builds the Exotel `Calls/connect.json` originate-call request.
 *
 * ⚠️ BEST-EFFORT, NOT live-verified against a real Exotel sandbox (no
 * credentials yet). Every provider-specific field name and the two-party bridge
 * shape live in THIS ONE pure function so they can be corrected against real
 * docs/creds later without touching the rest of the adapter. See the
 * report's "Deviations" section.
 *
 * Architecture (decided in the prompt): Exotel dials the LEAD as the
 * first leg (`From`), then bridges to Vapi's own inbound number (`To`) — Vapi
 * answers that number with the assistant, configured out-of-band in Vapi's
 * dashboard. No custom media bridge; two ordinary REST calls total.
 *
 * Pure + fetch-free → unit-testable by asserting the returned url/headers/body.
 */
export function buildExotelDialRequest(
  msg: OutboundMessage,
  callLogId: string,
): { url: string; headers: Record<string, string>; body: string } {
  const e = env();
  const subdomain = e.VOICE_TELEPHONY_SUBDOMAIN; // defaulted to api.exotel.com in env.ts
  const sid = e.VOICE_TELEPHONY_ACCOUNT_SID ?? '';
  const url = `https://${subdomain}/v1/Accounts/${sid}/Calls/connect.json`;

  // HTTP Basic: base64(API_KEY:API_SECRET).
  const auth = Buffer.from(
    `${e.VOICE_TELEPHONY_API_KEY ?? ''}:${e.VOICE_TELEPHONY_API_SECRET ?? ''}`,
  ).toString('base64');

  // We set call_log_id at dial time so the status webhook looks up the exact row
  // (no fuzzy matching for the Exotel leg). The shared secret authenticates via
  // HTTP Basic-Auth userinfo baked into the URL (see withBasicAuthUserinfo /
  // expectedExotelStatusAuthHeader above) — NOT a `?secret=` query param, which
  // a provider would log verbatim. call_log_id stays in the query string; it is
  // not a secret.
  const statusCallbackBase = exotelStatusCallbackBaseUrl(
    e.VOICE_TELEPHONY_WEBHOOK_BASE_URL ?? '',
    e.VOICE_TELEPHONY_WEBHOOK_SECRET ?? '',
  );
  const statusCallback =
    `${statusCallbackBase}/webhook/voice/exotel-status?call_log_id=${encodeURIComponent(callLogId)}`;

  const params = new URLSearchParams();
  params.set('From', digitsOnly(msg.to)); // the LEAD (first leg)
  params.set('To', digitsOnly(e.VOICE_AGENT_PHONE_NUMBER ?? '')); // Vapi's inbound number (second leg)
  params.set('CallerId', e.VOICE_TELEPHONY_CALLER_ID ?? '');
  params.set('StatusCallback', statusCallback);
  params.set('StatusCallbackEvents[0]', 'terminal');
  params.set('StatusCallbackEvents[1]', 'answered');
  params.set('Record', 'true');
  params.set('TimeLimit', '180');
  params.set('TimeOut', '30');

  return {
    url,
    headers: {
      authorization: `Basic ${auth}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  };
}

// Minimal Exotel connect.json response shape (only what we read).
interface ExotelConnectResponse {
  Call?: { Sid?: string; Status?: string };
  RestException?: { Code?: number; Message?: string; Status?: number };
}

// Singleton
let instance: VoiceAdapter | null = null;
export function getVoiceAdapter(): VoiceAdapter {
  if (!instance) instance = new VoiceAdapter();
  return instance;
}
