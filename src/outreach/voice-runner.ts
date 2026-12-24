/**
 * Voice-call trigger surface.
 *
 * A minimal manual/test entry point that places a voice call for a lead,
 * going through the SAME safety spine every other channel uses: guardSend()
 * (dry-run / kill-switch / whitelist / shadow) then incrementSendCounter()
 * (daily-cap enforcement) before ever reaching the channel adapter. There is
 * no draft/approval indirection here (CallLog — not Message — is the voice
 * channel's persisted record; the adapter itself writes it), so this does NOT
 * go through conversation/orchestrator.ts's Message-draft executeDispatch —
 * it reuses the exact same guard/counter functions directly, no shortcuts.
 *
 * This is intentionally bare: no account selection (cohort/cap/rollout logic
 * for voice is bespoke and lands), no script generation (
 * the voice-agent brain). The FULL pre-dial compliance gate (DND scrub, call-time
 * window, suppression, per-lead attempt cap) lands and runs here via
 * voicePreDialCheck() BEFORE the kill-switch/whitelist guard and the daily-cap
 * increment. It exists so later phases have a real, tested seam to build on.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Account } from '../db/models/account.js';
import { CallLog, countRecentCallsForLead, type CallLogDoc } from '../db/models/call-log.js';
import { withBrand } from '../db/brand-scope.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { guardSend, type GuardResult } from '../engagement/whitelist-guard.js';
import {
  reserveSendCounter,
  releaseSendCounter,
  _checkWorkingHoursWindow,
  type WorkingHoursLike,
} from '../engagement/account-selector.js';
import {
  voicePreDialCheck,
  applyVoiceComplianceOutcome,
  type VoicePreDialReason,
} from '../engagement/voice-compliance.js';
import {
  reserveVoiceAttempt,
  releaseVoiceAttemptReservation,
  type VoiceAttemptReservation,
} from '../engagement/voice-attempt-budget.js';
import { deriveCallOutcome } from '../conversation/voice-agent-prompt.js';
import type { CallOutcome } from '../conversation/voice-schema.js';
import { recordOutcome, recordVariantRejection, parseVariantLabel, getOrCreateArm } from '../learning/bandit.js';
import { enqueue } from '../jobs/queue.js';
import { getChannelAdapter } from '../channels/registry.js';
import { willDialRealVoiceProvider } from '../channels/voice-adapter.js';
import type { OutboundMessage } from '../engagement/types.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('voice-runner');

export interface PlaceCallOptions {
  lead_id: string | Types.ObjectId;
  account_id: string | Types.ObjectId;
  brand?: string;
  /** a touch-runner-initiated call passes the selector-chosen
   *  `VOICE:<script>/<letter>` bandit arm label so the adapter persists the REAL
   *  arm on the CallLog (not the static placeholder) and 171's bandit wiring
   *  credits a genuine arm. Absent for the bare manual/test entry (unchanged). */
  variant_label?: string;
  /** the selector-chosen voice opener line (script body) for this
   *  touch. Absent → the built-in scripted opener below (unchanged behavior). */
  body?: string;
}

export interface PlaceCallResult {
  ok: boolean;
  reason?:
    | Extract<GuardResult, { allowed: false }>['reason']
    | 'lead_not_found'
    | 'no_recipient'
    | 'account_not_found'
    | VoicePreDialReason
    | 'daily_cap_reached'
    | 'channel_adapter_error';
  provider_message_id?: string;
}

/**
 * Places one voice call for `lead_id` via `account_id`. Returns without
 * dialing (and without touching the daily counter) whenever a guard blocks
 * the call — proven by the dry-run/kill-switch/suppression/cap tests in
 * tests/unit/voice-adapter-mock.test.mjs.
 */
export async function placeCallForLead(opts: PlaceCallOptions): Promise<PlaceCallResult> {
  const leadId = typeof opts.lead_id === 'string' ? new Types.ObjectId(opts.lead_id) : opts.lead_id;
  const accountId =
    typeof opts.account_id === 'string' ? new Types.ObjectId(opts.account_id) : opts.account_id;

  const brand = opts.brand ?? defaultBrand();
  const lead = await Lead.findOne(withBrand(brand, { _id: leadId }));
  if (!lead) {
    log.warn({ lead_id: String(leadId) }, 'placeCallForLead: lead not found');
    return { ok: false, reason: 'lead_not_found' };
  }

  const to = lead.channels?.whatsapp?.number;
  if (!to) {
    log.warn({ lead_id: String(leadId) }, 'placeCallForLead: no phone number on lead');
    return { ok: false, reason: 'no_recipient' };
  }

  // Load the voice account so the pre-dial gate can honor its call-time window.
  const account = await Account.findOne(withBrand(brand, { _id: accountId, channel: 'voice' }));
  if (!account) {
    log.warn({ account_id: String(accountId) }, 'placeCallForLead: voice account not found');
    return { ok: false, reason: 'account_not_found' };
  }

  // Pre-dial compliance gate — DND scrub → call-time window →
  // suppression → per-lead attempt cap, cheapest first, ALL before any dial and
  // before the mutating daily-cap increment / kill-switch guard below.
  const realProviderCall = willDialRealVoiceProvider(brand);
  const gate = await voicePreDialCheck({
    to,
    lead_id: leadId,
    workingHours: account.working_hours,
    brand,
  });
  if (!gate.ok) {
    log.info({ lead_id: String(leadId), reason: gate.reason }, 'placeCallForLead: blocked by compliance gate — not dialing');
    return { ok: false, reason: gate.reason };
  }

  const msg: OutboundMessage = {
    to,
    // Scripted opener line — a touch-runner-initiated call passes the
    // selector-chosen opener via opts.body; the built-in line is the fallback
    // for the bare manual/test entry. Just enough body for the mock transcript.
    body: opts.body ?? 'Namaste! Acme se baat kar rahi hoon — do minute ka time milega?',
    account_id: String(accountId),
    metadata: {
      lead_id: String(leadId),
      draft_id: `voice:${String(leadId)}:${Date.now()}`,
      brand,
      // carry the selector-chosen arm so the adapter persists the REAL
      // variant_label on the CallLog (guarded by the `??` fallbacks in the adapter).
      ...(opts.variant_label && { variant_label: opts.variant_label }),
    },
  };

  const guardResult = await guardSend('voice-runner', 'voice', msg);
  if (!guardResult.allowed) {
    log.info(
      { lead_id: String(leadId), reason: guardResult.reason },
      'placeCallForLead: blocked by guard — not dialing',
    );
    return { ok: false, reason: guardResult.reason };
  }

  let attemptReservation: VoiceAttemptReservation | null = null;
  if (realProviderCall) {
    const capCfg = config().forBrand(brand).agent.outreach?.voice?.per_lead_attempt_cap;
    const attempt = await reserveVoiceAttempt({
      brand,
      lead_id: leadId,
      max_attempts: capCfg?.max_attempts ?? 1,
      window_hours: capCfg?.window_hours ?? 24,
    });
    if (!attempt.ok) {
      log.info({ lead_id: String(leadId), brand }, 'placeCallForLead: atomic per-lead attempt cap reached');
      return { ok: false, reason: 'per_lead_attempt_cap' };
    }
    attemptReservation = attempt.reservation;
    msg.metadata.voice_attempt_authorization = attemptReservation
      ? { kind: 'reservation', token: attemptReservation.token }
      : { kind: 'cap_disabled' };
  }

  const releaseUnusedAttempt = async (): Promise<void> => {
    if (!attemptReservation) return;
    await releaseVoiceAttemptReservation(attemptReservation).catch((err) =>
      log.error(
        { err: (err as Error).message, lead_id: String(leadId), brand },
        'Could not release unused voice-attempt lease; it will expire automatically',
      ),
    );
  };

  let reservation: Awaited<ReturnType<typeof reserveSendCounter>>;
  try {
    // Every dial through this path is proactive (a sequence voice touch or an
    // operator `/call`), so it always counts against outreach.channel_caps.voice.
    reservation = await reserveSendCounter(accountId, {
      brand,
      channel: 'voice',
      cold_outbound: true,
    });
  } catch (err) {
    await releaseUnusedAttempt();
    throw err;
  }
  if (!reservation) {
    await releaseUnusedAttempt();
    log.warn({ account_id: String(accountId) }, 'placeCallForLead: daily cap reached');
    return { ok: false, reason: 'daily_cap_reached' };
  }

  try {
    const adapter = getChannelAdapter('voice');
    const canSendResult = await adapter.canSend(to, { brand, account_id: String(accountId) });
    if (!canSendResult.ok) {
      await releaseSendCounter(reservation);
      await releaseUnusedAttempt();
      log.warn(
        { lead_id: String(leadId), reason: canSendResult.reason },
        'placeCallForLead: adapter canSend rejected',
      );
      return { ok: false, reason: 'channel_adapter_error' };
    }

    const result = await adapter.send(msg);
    if (!result.ok) {
      await releaseSendCounter(reservation);
      await releaseUnusedAttempt();
      return { ok: false, reason: 'channel_adapter_error' };
    }
    return { ok: true, provider_message_id: result.provider_message_id };
  } catch (err) {
    await releaseSendCounter(reservation);
    await releaseUnusedAttempt();
    log.error(
      { err: (err as Error).message, lead_id: String(leadId) },
      'placeCallForLead: adapter.send threw',
    );
    throw err;
  }
}

// ============================================================
// Callback re-attempt scheduling
// ============================================================
//
// A callback_requested (or retry_later) outcome re-enqueues a follow-up voice
// call via the SAME BullMQ delayed-job pattern the outreach engine uses for
// next_touch — NOT a bespoke scheduler. Two of the rules are honored:
//   - attempt-cap : we don't queue a re-attempt the pre-dial gate would reject
//                   (checked here with the SAME config + counter the gate uses).
//   - call-window : the delay lands the re-attempt INSIDE the account's
//                   working_hours window (never an immediate retry). The dial
//                   itself re-checks the window at fire time via voicePreDialCheck.

/** Default re-attempt delay — deliberately hours out, never an immediate retry. */
const CALLBACK_REATTEMPT_DELAY_MS = 3 * 60 * 60 * 1000;

/** Wall-clock hour/minute of `date` in `tz`. Returns {-1,-1} if tz resolution
 *  fails (caller treats that as "not in window"). Mirrors account-selector's
 *  nowInTz, but for an arbitrary date (not just now). Exported so other
 *  callers needing an "is THIS instant in-window" check (not just "now") can
 *  reuse it — e.g. demo-reminder-runner.ts's quiet-hours gate, which is
 *  invoked with a synthetic `now` in tests and must not fall back to the real
 *  wall clock the way account-selector's isWithinCallWindow() does. */
export function istPartsAt(date: Date, tz: string): { hour: number; minute: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour12: false,
      hour: 'numeric',
      minute: 'numeric',
      timeZone: tz,
    }).formatToParts(date);
    let hour = 0;
    let minute = 0;
    for (const p of parts) {
      if (p.type === 'hour') hour = parseInt(p.value, 10);
      if (p.type === 'minute') minute = parseInt(p.value, 10);
    }
    if (hour === 24) hour = 0; // some ICU builds render midnight as 24
    return { hour, minute };
  } catch {
    return { hour: -1, minute: -1 };
  }
}

/**
 * Compute a re-attempt delay (ms from `now`) that lands INSIDE the working_hours
 * window and is never less than `baseDelayMs` (never an immediate retry). A 24/7
 * (unset) window just returns the base delay. Walks forward in 15-min steps from
 * now+base until it hits an in-window minute, bounded to 8 days. Pure — the tz
 * check reuses account-selector's _checkWorkingHoursWindow, so there is no
 * parallel call-window implementation.
 */
export function computeCallbackDelayMs(
  workingHours: WorkingHoursLike,
  now: Date,
  baseDelayMs: number = CALLBACK_REATTEMPT_DELAY_MS,
): number {
  const base = Math.max(baseDelayMs, 60_000);
  if (!workingHours?.start || !workingHours?.end) return base; // 24/7 window
  const tz = workingHours.tz || 'Asia/Kolkata';
  const targetMs = now.getTime() + base;
  const stepMs = 15 * 60 * 1000;
  const horizonMs = 8 * 24 * 3600 * 1000;
  for (let t = targetMs; t <= targetMs + horizonMs; t += stepMs) {
    const { hour, minute } = istPartsAt(new Date(t), tz);
    if (hour >= 0 && _checkWorkingHoursWindow(workingHours.start, workingHours.end, hour * 60 + minute)) {
      return t - now.getTime();
    }
  }
  return base;
}

export interface ScheduleCallbackResult {
  scheduled: boolean;
  reason?: 'per_lead_attempt_cap' | 'enqueue_failed';
  delay_ms?: number;
  job_id?: string;
}

/**
 * Re-enqueue a follow-up voice call for a lead who asked for a callback (or whose
 * call needs a retry), respecting the per-lead attempt-cap AND call-window.
 * Returns {scheduled:false, reason:'per_lead_attempt_cap'} without queuing when the
 * lead is already at the cap.
 */
export async function scheduleVoiceCallback(params: {
  lead_id: string | Types.ObjectId;
  account_id: string | Types.ObjectId;
  brand?: string;
  workingHours?: WorkingHoursLike;
  now?: Date;
}): Promise<ScheduleCallbackResult> {
  const now = params.now ?? new Date();
  const brand = params.brand ?? defaultBrand();

  // Respect the per-lead attempt cap BEFORE scheduling (same config + counter the
  // pre-dial gate uses — mock calls don't count, only real dials do).
  const capCfg = config().forBrand(brand).agent.outreach?.voice?.per_lead_attempt_cap;
  const maxAttempts = capCfg?.max_attempts ?? 1;
  const windowHours = capCfg?.window_hours ?? 24;
  if (maxAttempts > 0) {
    const since = new Date(now.getTime() - windowHours * 3_600_000);
    const recent = await countRecentCallsForLead(params.lead_id, since, brand);
    if (recent >= maxAttempts) {
      log.info(
        { lead_id: String(params.lead_id), recent, maxAttempts },
        'scheduleVoiceCallback: per-lead attempt cap reached — not scheduling',
      );
      return { scheduled: false, reason: 'per_lead_attempt_cap' };
    }
  }

  const delayMs = computeCallbackDelayMs(params.workingHours, now);

  try {
    const jobId = await enqueue(
      'voice',
      {
        kind: 'callback_reattempt',
        lead_id: String(params.lead_id),
        account_id: String(params.account_id),
        brand,
      },
      { delay_ms: delayMs },
    );
    log.info(
      { lead_id: String(params.lead_id), delay_ms: delayMs, job_id: jobId },
      'Voice callback re-attempt scheduled (respecting cap + call-window)',
    );
    return { scheduled: true, delay_ms: delayMs, job_id: jobId };
  } catch (err) {
    log.warn({ lead_id: String(params.lead_id), err: (err as Error).message }, 'scheduleVoiceCallback: enqueue failed');
    return { scheduled: false, reason: 'enqueue_failed' };
  }
}

// ============================================================
// Post-call outcome router — off the webhook hot path
// ============================================================

export interface PostCallRouteResult {
  routed: 'suppressed' | 'callback_scheduled' | 'transferred' | 'none';
  outcome?: CallOutcome['outcome'];
  reason?: string;
}

/**
 * the warm-transfer-to-human alternative to a live demo
 * booking: fires exactly ONE Telegram alert to Alex so he can personally call
 * the lead back. The Telegram message IS the recovery path here (a human dial),
 * so delivery goes through sendToOperatorCritical (retry + loud grep-able marker
 * on final failure), NOT the swallow-on-error sendToOperator.
 *
 * CAS discipline: we claim the transfer_alerted flag FIRST
 * so a concurrent/duplicate event can't also alert (mirrors health-detector.ts's
 * CAS-before-side-effect), but the claim is only DURABLE once delivery is
 * confirmed. A delivery failure REVERTS the claim so a later event retries the
 * alert — a dropped warm-transfer must never be silently lost (fail-loud NFR).
 *
 * Every lead/AI-supplied string (business name, owner name, phone, AI summary)
 * is escaped with escapeMarkdownLegacy so a business named `*bold*` or a summary
 * carrying a backtick can never break the legacy-Markdown alert. Never throws.
 */
async function fireWarmTransferAlert(
  row: HydratedDocument<CallLogDoc>,
  outcome: CallOutcome,
): Promise<boolean> {
  const brand = row.brand ?? defaultBrand();
  const claim = await CallLog.updateOne(
    withBrand(brand, { _id: row._id, 'call_outcome.transfer_alerted': { $ne: true } }),
    { $set: { 'call_outcome.transfer_alerted': true } },
  );
  if (claim.modifiedCount === 0) return false; // already alerted / in-flight — strict no-op

  let delivered = false;
  try {
    const lead = await Lead.findOne(withBrand(brand, { _id: row.lead_id }));
    const business = lead?.business_name ? escapeMarkdownLegacy(lead.business_name) : '';
    const owner = lead?.owner_name ? escapeMarkdownLegacy(lead.owner_name) : '';
    const leadLabel = business
      ? `${business}${owner ? ` (${owner})` : ''}`
      : escapeMarkdownLegacy(String(row.lead_id));
    const phone = escapeMarkdownLegacy(String(row.to ?? ''));
    const summary = escapeMarkdownLegacy(outcome.summary || '(no summary captured)');
    const message =
      `📞 *Warm transfer requested* — ${leadLabel}\n` +
      `Phone: ${phone}\n` +
      `Call summary: ${summary}\n` +
      `👉 Please call back personally on ${phone} to take it from here.`;
    delivered = await sendToOperatorCritical(brand, message, { silent: false });
  } catch (err) {
    log.warn({ err: (err as Error).message, call_log_id: String(row._id) }, 'fireWarmTransferAlert: notify threw — non-fatal');
    delivered = false;
  }

  if (!delivered) {
    // Revert the claim so a later event can retry the alert — a dropped critical
    // alert must never be swallowed by a one-shot CAS.
    await CallLog.updateOne(
      withBrand(brand, { _id: row._id }),
      { $set: { 'call_outcome.transfer_alerted': false } },
    ).catch((err) =>
      log.error(
        { err: (err as Error).message, call_log_id: String(row._id) },
        'fireWarmTransferAlert: could not revert CAS after a dropped alert — alert may not retry',
      ),
    );
    return false;
  }
  return true;
}

// ============================================================
// Bandit outcome wiring
// ============================================================

/** Quality-score credit for a voice outcome that reached a real conversational
 *  signal (mirrors recordOutcome's [0,100] scale; both clear bandit.ts's
 *  SUCCESS_THRESHOLD of 60). Only outcomes listed here are CREDITS — do_not_call
 *  is handled separately below as a PENALTY (recordVariantRejection), not a
 *  credit; every other outcome (not_now/callback_requested/voicemail/no_answer)
 *  earns neither — no signal strong enough to move the arm either way. */
const VOICE_OUTCOME_CREDIT_SCORE: Partial<Record<CallOutcome['outcome'], number>> = {
  demo_booked: 90,
  interested: 70,
};

/**
 * Apply bandit credit/penalty for a terminated call's outcome — CAS-guarded
 * (mirrors fireWarmTransferAlert's transfer_alerted pattern, scoped to a new
 * `call_outcome.bandit_credited` flag) so a replayed/duplicate webhook event
 * can never double-credit or double-penalize the arm. `demo_booked`/`interested`
 * credit the arm (recordOutcome — honest credit, W8-P3's rule: only a real,
 * confirmed conversational outcome earns Beta mass); `do_not_call` penalizes it
 * (recordVariantRejection — the SAME beta-penalty an operator reject applies).
 * A row with no/unparseable variant_label is a silent no-op (nothing to credit).
 * Never throws.
 */
async function creditVoiceCallOutcome(
  row: HydratedDocument<CallLogDoc>,
  outcome: CallOutcome,
): Promise<void> {
  const creditScore = VOICE_OUTCOME_CREDIT_SCORE[outcome.outcome];
  const isPenalty = outcome.outcome === 'do_not_call';
  if (creditScore === undefined && !isPenalty) return;

  const brand = row.brand ?? defaultBrand();
  const claim = await CallLog.updateOne(
    withBrand(brand, { _id: row._id, 'call_outcome.bandit_credited': { $ne: true } }),
    { $set: { 'call_outcome.bandit_credited': true } },
  );
  if (claim.modifiedCount === 0) return; // already credited / in-flight — strict no-op

  try {
    if (isPenalty) {
      await recordVariantRejection(row.variant_label, brand);
      return;
    }
    const parsed = parseVariantLabel(row.variant_label ?? '');
    if (!parsed) return;
    // Anchor the arm at its Beta(2,2) prior first — recordOutcome's own
    // $setOnInsert does not set alpha/beta, so a label that was never sampled
    // through sampleVariant (voice has no selector-driven sampling yet) must be
    // seeded here, mirroring recordOutcomesForConversation's identical anchor.
    await getOrCreateArm(parsed, brand);
    await recordOutcome(parsed.intent_key, parsed.variant_letter, creditScore!, brand);
  } catch (err) {
    log.warn(
      { err: (err as Error).message, call_log_id: String(row._id) },
      'creditVoiceCallOutcome: bandit update failed — non-fatal',
    );
  }
}

/**
 * Consume a terminated call's structured outcome and take the right follow-up
 * action. Fired fire-and-forget from the vapi-events end-of-call handler so the
 * webhook stays AI-free and always-fast.
 *
 *   - CONNECTED call with no outcome yet → run the AI extraction +
 *     grounding pass (deriveCallOutcome) and persist it.
 *   - do_not_call / next_action 'suppress' → one-list suppression.
 *   - next_action 'transfer_to_human', OR a bare 'interested' outcome that
 *     didn't result in a live booking on this call →
 *     alert Alex to call back personally (see fireWarmTransferAlert).
 *   - callback_requested / schedule_callback / retry_later → re-enqueue a call
 *     (scheduleVoiceCallback — respects cap + window).
 *   - demo_booked (booked live during the call) → nothing to do here (the
 *     booking confirmation is already a separate message — no double-alert).
 *
 * Never throws.
 */
export async function processVoiceCallOutcome(
  callLogId: string | Types.ObjectId,
  opts?: { now?: Date; brand?: string },
): Promise<PostCallRouteResult> {
  const brand = opts?.brand ?? defaultBrand();
  const row = await CallLog.findOne(withBrand(brand, { _id: callLogId }));
  if (!row) return { routed: 'none', reason: 'call_log_not_found' };

  let outcome = row.call_outcome as unknown as CallOutcome | undefined;

  // Connected call whose conversational outcome wasn't derivable from provider
  // signals on the hot path → derive it now (off the webhook path).
  if (!outcome && row.status === 'completed') {
    try {
      const derived = await deriveCallOutcome(
        {
          ...(row.transcript ? { transcript: row.transcript } : {}),
        },
        {
          brand: row.brand ?? defaultBrand(),
          lead_id: String(row.lead_id),
          ...(row.conversation_id ? { conversation_id: String(row.conversation_id) } : {}),
        },
      );
      outcome = derived.outcome;
      await CallLog.updateOne(
        withBrand(brand, { _id: row._id }),
        { $set: { call_outcome: outcome } },
      ).catch(() => {});
    } catch (err) {
      log.warn({ call_log_id: String(callLogId), err: (err as Error).message }, 'processVoiceCallOutcome: extraction failed');
    }
  }

  if (!outcome) return { routed: 'none', reason: 'no_outcome' };

  // Bandit credit/penalty, CAS-guarded — independent of, and
  // never blocks, the routing decisions below.
  await creditVoiceCallOutcome(row, outcome);

  // do_not_call → one-list suppression.
  if (outcome.outcome === 'do_not_call' || outcome.next_action === 'suppress') {
    await applyVoiceComplianceOutcome(
      { outcome: outcome.outcome, next_action: outcome.next_action },
      { to: row.to, lead_id: row.lead_id, brand: row.brand ?? defaultBrand() },
    );
    return { routed: 'suppressed', outcome: outcome.outcome };
  }

  // Warm transfer — explicit next_action, or a bare 'interested' outcome
  // that didn't end in a live booking on this call. demo_booked is explicitly
  // excluded even if a booking somehow wasn't stamped — its confirmation is
  // already a separate message (no double-alert).
  if (
    outcome.outcome !== 'demo_booked' &&
    (outcome.next_action === 'transfer_to_human' || (outcome.outcome === 'interested' && !row.booking))
  ) {
    const alerted = await fireWarmTransferAlert(row, outcome);
    return { routed: alerted ? 'transferred' : 'none', outcome: outcome.outcome, ...(alerted ? {} : { reason: 'already_alerted' }) };
  }

  // callback / retry → re-enqueue a follow-up call.
  if (
    outcome.outcome === 'callback_requested' ||
    outcome.next_action === 'schedule_callback' ||
    outcome.next_action === 'retry_later'
  ) {
    const account = await Account.findOne(withBrand(brand, { _id: row.account_id })).catch(() => null);
    const res = await scheduleVoiceCallback({
      lead_id: row.lead_id,
      account_id: row.account_id,
      ...(row.brand ? { brand: row.brand } : {}),
      ...(account?.working_hours ? { workingHours: account.working_hours } : {}),
      ...(opts?.now ? { now: opts.now } : {}),
    });
    return { routed: res.scheduled ? 'callback_scheduled' : 'none', outcome: outcome.outcome, ...(res.reason ? { reason: res.reason } : {}) };
  }

  return { routed: 'none', outcome: outcome.outcome };
}
