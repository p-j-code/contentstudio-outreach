/**
 * Voice-channel compliance spine — the safety floor before any
 * real cold dial. Everything here wires the VOICE channel into the SAME suppression
 * / call-window / cap machinery the text channels already use; the ONE genuinely
 * new mechanism is the DND-registry scrub (India's NDNC has no public real-time
 * API, so it's a deterministic, config-seeded stand-in with a provider seam).
 *
 * Four concerns, all pure of AI (deterministic — compliance must be reliable, never
 * model-judged):
 *
 *   1. DND-registry scrub  — isDndRegistered(): never dial a DND-flagged number.
 *   2. Consent detection   — deriveConsentFields(): consent_given is true ONLY when
 *      the transcript confirms the identity + recording disclosure was actually
 *      spoken; a connected call that can't confirm it is flagged for human review.
 *   3. Pre-dial gate       — voicePreDialCheck(): DND → call-window → suppression →
 *      per-lead attempt cap, cheapest/fastest first, ALL before a dial is attempted.
 *   4. Outcome → suppress  — applyVoiceComplianceOutcome(): a `do_not_call` outcome
 *      immediately routes through the SAME suppressPhone() insert path the WhatsApp
 *      opt-out uses, so the number is suppressed across EVERY channel at once.
 *
 * The per-ACCOUNT daily cap (Account.daily_cap via incrementSendCounter) and the
 * kill-switch (isHalted via guardSend) are NOT re-implemented here — the voice
 * trigger path (outreach/voice-runner.ts) already routes through them exactly like
 * every other channel. This module only adds what voice needs on top.
 */

import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { Lead } from '../db/models/lead.js';
import {
  isPhoneSuppressed,
  suppressPhone,
  type PhoneSuppressionSource,
} from '../db/models/phone-suppression.js';
import { isWithinCallWindow, type WorkingHoursLike } from './account-selector.js';
import { countRecentCallsForLead } from '../db/models/call-log.js';
import type { CallOutcome } from '../conversation/voice-schema.js';
import type { Types } from 'mongoose';

const log = createLogger('voice-compliance');

const digitsOnly = (n: string): string => n.replace(/\D/g, '');

// ============================================================
// 1. DND-registry scrub (pluggable seam)
// ============================================================

/**
 * A DND-registry provider: given a normalized (digits-only) number, resolve
 * whether it is registered as do-not-disturb. The default implementation reads a
 * config-seeded list; a real registry-scrub integration replaces it via
 * __setDndProviderForTest (in prod code, a future provider module would call the
 * same setter at startup). Async on purpose — a real scrub is a network call.
 */
export type DndProvider = (normalizedNumber: string) => boolean | Promise<boolean>;

let _dndProvider: DndProvider | null = null;

/**
 * Inject a DND provider (test seam / future real-provider install point). Pass
 * `null` to restore the default config-seeded stand-in. Mirrors the halt-flag /
 * channel-adapter test seams.
 */
export function __setDndProviderForTest(p: DndProvider | null): void {
  _dndProvider = p;
}

/** The config-seeded default: any number listed under
 *  `outreach.voice.dnd_registry.seeded_numbers` is treated as DND. */
function configSeededDnd(normalized: string): boolean {
  const seeded = config().agent.outreach?.voice?.dnd_registry?.seeded_numbers ?? [];
  return seeded.some((s) => digitsOnly(String(s)) === normalized);
}

/**
 * True when `number` is on the DND registry and must NEVER be dialed. Uses the
 * injected provider when set, else the config-seeded stand-in. Never throws — a
 * provider error is treated as "cannot confirm safe" and FAILS CLOSED (returns
 * true → number is NOT dialed), because a scrub we can't complete must block the
 * call, not wave it through.
 */
export async function isDndRegistered(number: string): Promise<boolean> {
  const norm = digitsOnly(number);
  if (!norm) return false;
  try {
    if (_dndProvider) return await _dndProvider(norm);
    return configSeededDnd(norm);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'DND scrub failed — failing CLOSED (treating as DND, not dialing)');
    return true;
  }
}

// ============================================================
// 2. Consent + recording-disclosure detection (deterministic)
// ============================================================

/**
 * Deterministically check whether a call transcript confirms the mandatory
 * consent + recording disclosure was actually SPOKEN at call start (the static
 * voice system prompt, voice-agent-prompt.ts, requires the agent to open with
 * both — this verifies it happened rather than trusting it did). Requires BOTH:
 *   - an identity marker: "acme" AND (an AI-assistant self-identification), and
 *   - a recording-disclosure marker: some form of "record".
 * Case-insensitive, Hinglish-aware (English keywords survive Hinglish speech, e.g.
 * "yeh call record ho sakta hai"). Intentionally NOT AI-judged — a compliance gate
 * must be reproducible.
 */
export function transcriptConfirmsConsent(transcript: string | undefined | null): boolean {
  const t = (transcript ?? '').toLowerCase();
  if (!t) return false;
  const identity = t.includes('acme') && (t.includes('assistant') || t.includes('ai '));
  const recording = t.includes('record'); // covers record / recorded / recording / "record ho"
  return identity && recording;
}

export interface ConsentFields {
  consent_given: boolean;
  /** Connected but disclosure unconfirmed → escalate to a human, don't silently pass. */
  consent_review_required: boolean;
}

/**
 * Derive the CallLog consent fields from a transcript. Only a CONNECTED call can
 * carry consent (nobody spoke on a voicemail / no-answer, so consent is simply
 * false with no review flag). A connected call whose transcript does NOT confirm
 * the disclosure keeps consent_given:false AND raises consent_review_required so
 * it is flagged for review rather than silently passing.
 */
export function deriveConsentFields(
  transcript: string | undefined | null,
  connected: boolean,
): ConsentFields {
  if (!connected) return { consent_given: false, consent_review_required: false };
  const confirmed = transcriptConfirmsConsent(transcript);
  return { consent_given: confirmed, consent_review_required: !confirmed };
}

// ============================================================
// 3. Pre-dial compliance gate
// ============================================================

export type VoicePreDialReason =
  | 'dnd_registered'
  | 'outside_call_window'
  | 'suppressed'
  | 'per_lead_attempt_cap';

export interface VoicePreDialInput {
  /** Recipient phone number (any format — normalized internally). */
  to: string;
  /** Lead the call is for — drives the per-lead attempt-cap count. */
  lead_id: string | Types.ObjectId;
  /** The voice account's working_hours — the call-time window (may be unset = 24/7). */
  workingHours?: WorkingHoursLike;
  /** Brand for the (brand-scoped) per-lead attempt-cap read. */
  brand?: string;
}

export type VoicePreDialResult = { ok: true } | { ok: false; reason: VoicePreDialReason };

/**
 * The pre-dial compliance gate — run BEFORE the mutating daily-cap increment and
 * before any Exotel/Vapi network call. Cheapest/fastest checks first:
 *   1. DND registry        — in-memory / config-seeded (or a fast provider)
 *   2. Call-time window     — in-memory tz math on the account's working_hours
 *   3. Suppression list     — one indexed DB existence check
 *   4. Per-lead attempt cap — one indexed DB count (still cheaper than the atomic
 *                             daily-cap increment, which is the caller's next step)
 * Any failing check returns {ok:false, reason} so the caller can bail without
 * dialing. The daily cap + kill-switch are enforced by the caller (voice-runner)
 * via incrementSendCounter / guardSend — not duplicated here.
 */
export async function voicePreDialCheck(input: VoicePreDialInput): Promise<VoicePreDialResult> {
  const brand = input.brand ?? defaultBrand();

  // 1. DND registry (cheapest — in-memory / config-seeded).
  if (await isDndRegistered(input.to)) {
    return { ok: false, reason: 'dnd_registered' };
  }

  // 2. Call-time window (in-memory) — reuse account-selector's window math.
  if (!isWithinCallWindow(input.workingHours)) {
    return { ok: false, reason: 'outside_call_window' };
  }

  // 3. Suppression list (one indexed DB lookup) — opt_out / dnd_registry / voice_opt_out.
  if (await isPhoneSuppressed(input.to)) {
    return { ok: false, reason: 'suppressed' };
  }

  // 4. Per-lead attempt cap (one indexed DB count) — before the mutating daily cap.
  const capCfg = config().forBrand(brand).agent.outreach?.voice?.per_lead_attempt_cap;
  const maxAttempts = capCfg?.max_attempts ?? 1;
  const windowHours = capCfg?.window_hours ?? 24;
  if (maxAttempts > 0) {
    const since = new Date(Date.now() - windowHours * 3_600_000);
    const recent = await countRecentCallsForLead(input.lead_id, since, brand);
    if (recent >= maxAttempts) {
      return { ok: false, reason: 'per_lead_attempt_cap' };
    }
  }

  return { ok: true };
}

// ============================================================
// 4. Outcome → suppression (do_not_call)
// ============================================================

/** Source label for a mid-call do-not-call opt-out on the voice channel. */
export const VOICE_OPT_OUT_SOURCE: PhoneSuppressionSource = 'voice_opt_out';

/**
 * Consume a terminal voice CallOutcome for compliance: a
 * `do_not_call` outcome (or any outcome whose next_action is `suppress`)
 * IMMEDIATELY suppresses the number via the SAME suppressPhone() insert path the
 * WhatsApp opt-out uses — so one voice opt-out blocks the number on WhatsApp and
 * future voice from a single list — AND (when the lead is known) sets the lead's
 * universal `pipeline_stage: 'do_not_contact'` gate, exactly as the orchestrator's
 * persistOptOutSuppression does for a WhatsApp STOP. The pipeline gate is what
 * blocks the address-keyed channels too (email's executeDispatch refuses
 * do_not_contact leads — proven in tests/unit/suppression.test.mjs), so ONE spoken
 * "do not call" blocks the person on every channel, not just the phone ones.
 * Returns true when it suppressed, false when the outcome needed no suppression.
 * Never throws.
 */
export async function applyVoiceComplianceOutcome(
  outcome: Pick<CallOutcome, 'outcome' | 'next_action'>,
  ctx: { to: string; lead_id?: string | Types.ObjectId; brand?: string },
): Promise<boolean> {
  const shouldSuppress = outcome.outcome === 'do_not_call' || outcome.next_action === 'suppress';
  if (!shouldSuppress) return false;
  const suppressed = await suppressPhone(ctx.to, VOICE_OPT_OUT_SOURCE, ctx.lead_id);
  if (suppressed) {
    if (ctx.lead_id) {
      // The universal cross-channel gate (same convention as persistOptOutSuppression):
      // executeDispatch refuses do_not_contact leads on EVERY channel, including the
      // address-keyed ones a phone-list entry can't reach (email).
      await Lead.updateOne(
        { _id: ctx.lead_id, brand: ctx.brand ?? defaultBrand() },
        { $set: { pipeline_stage: 'do_not_contact' } },
      );
    }
    log.warn(
      { to: ctx.to, lead_id: ctx.lead_id ? String(ctx.lead_id) : undefined },
      'Voice do_not_call — number suppressed (voice_opt_out) + lead marked do_not_contact (all channels)',
    );
  }
  return suppressed;
}
