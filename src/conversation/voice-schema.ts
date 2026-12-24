/**
 * Zod schema for the voice-agent's structured end-of-call outcome (CallOutcome).
 *
 * The voice half of the AI-quality spine. Plays the same role for
 * the `voice` channel that planner-schema.ts plays for text: a small, typed,
 * validated contract the rest of the app consumes. Co-located as a PURE schema
 * module (zod + logger only, no AI-call machinery) — exactly like planner-schema.ts —
 * so consumers (the CallLog model, the voice webhook, the cap/retry
 * flows) can import the enum + parser without pulling in aiClient/grounding-check.
 *
 * Vapi owns the LIVE turn loop. This schema describes what we extract
 * AFTER the call ends: the 7 terminal outcomes from the, a human
 * summary, a next_action for the follow-up machinery, and a low_confidence
 * escalation flag the grounding pass raises (voice-agent-prompt.ts).
 *
 * Discipline mirror: parseCallOutcome NEVER throws on bad input — a malformed or
 * partial payload degrades to a conservative {outcome:'no_answer', low_confidence:
 * true} rather than crashing the post-call pipeline. This is the parseClaims()
 * pattern from grounding-check.ts, not the validatePlannerOutput() throw pattern:
 * a voice call that ends with an unparseable report should quietly become "retry
 * later, flag for a human", never an exception on a webhook/worker.
 */

import { z } from 'zod';
import { createLogger } from '../utils/logger.js';

const log = createLogger('voice-schema');

/**
 * The 7 terminal outcomes of an outbound voice call. Frozen here
 * as the single source of truth — CallLog's Mongoose enum imports THIS array so
 * the DB-layer enum can never drift from the Zod enum.
 *   - interested         — lead engaged, wants to proceed (warm)
 *   - not_now            — soft no / bad timing ("abhi nahi", "after Diwali")
 *   - callback_requested — asked us to call back at another time
 *   - demo_booked        — a demo slot was agreed on the call
 *   - do_not_call        — explicit opt-out / DND request (suppress downstream)
 *   - voicemail          — reached voicemail (no live human)
 *   - no_answer          — rang out / busy / unreachable / call error
 */
export const VOICE_CALL_OUTCOMES = [
  'interested',
  'not_now',
  'callback_requested',
  'demo_booked',
  'do_not_call',
  'voicemail',
  'no_answer',
] as const;

export const VoiceCallOutcomeSchema = z.enum(VOICE_CALL_OUTCOMES);
export type VoiceCallOutcome = z.infer<typeof VoiceCallOutcomeSchema>;

/**
 * What the follow-up machinery should do next. A superset of the outcomes so
 * callers can branch on intent without re-deriving it:
 *   - none              — nothing queued
 *   - send_followup     — send a text follow-up (warm lead)
 *   - schedule_callback — queue a callback at the requested time
 *   - retry_later       — re-attempt the call on the next window (voicemail/no_answer)
 *   - book_demo         — a demo was agreed → hand to the booking flow
 *   - suppress          — do_not_call → phone suppression (compliance)
 *   - transfer_to_human — warm transfer requested / needed
 *   - human_review      — low-confidence / grounding-flagged → operator must review
 */
export const VOICE_NEXT_ACTIONS = [
  'none',
  'send_followup',
  'schedule_callback',
  'retry_later',
  'book_demo',
  'suppress',
  'transfer_to_human',
  'human_review',
] as const;

export const VoiceNextActionSchema = z.enum(VOICE_NEXT_ACTIONS);
export type VoiceNextAction = z.infer<typeof VoiceNextActionSchema>;

/**
 * The typed, validated end-of-call outcome persisted on CallLog.call_outcome.
 *
 * `outcome`, `summary`, and `next_action` are REQUIRED — a payload missing any of
 * them is "partial" and REJECTED by safeParse (never coerced), so parseCallOutcome
 * degrades it rather than persisting half a record. `low_confidence` defaults to
 * false (an optional escalation flag, set true by the grounding pass or the
 * degrade path) — mirrors planner-schema's `claims: z.array().default([])`.
 */
export const CallOutcomeSchema = z.object({
  outcome: VoiceCallOutcomeSchema,
  /** One-line human summary of the call (grounding-checked post-call). */
  summary: z.string(),
  next_action: VoiceNextActionSchema,
  /** Model/parse confidence in [0,1] — optional; the extractor may omit it. */
  confidence: z.number().min(0).max(1).optional(),
  /** Raised true when the outcome is unreliable — a malformed report, or a summary
   *  whose claims failed the post-call grounding check. Escalates to human review. */
  low_confidence: z.boolean().default(false),
  /** Raw provider endedReason carried through for debugging (optional). */
  raw_ended_reason: z.string().optional(),
});

export type CallOutcome = z.infer<typeof CallOutcomeSchema>;

/**
 * The conservative fallback the caller degrades to when a report can't be parsed
 * into a valid CallOutcome. "We didn't reliably learn anything → treat as no
 * answer, retry later, and flag it for a human." A fresh object is returned by
 * parseCallOutcome each time so callers can mutate it safely.
 */
export const DEGRADED_CALL_OUTCOME: Readonly<CallOutcome> = Object.freeze({
  outcome: 'no_answer',
  summary: '',
  next_action: 'retry_later',
  low_confidence: true,
});

/** Strip ```json … ``` fences / surrounding prose, returning the first {…}/[…]
 *  span. Mirrors parseClaims()'s robustness in grounding-check.ts. */
function coerceJson(text: string): unknown {
  let raw = text.trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) raw = fence[1].trim();
  if (!raw.startsWith('{') && !raw.startsWith('[')) {
    const span = raw.match(/[[{][\s\S]*[\]}]/);
    if (span) raw = span[0];
  }
  return JSON.parse(raw) as unknown;
}

/**
 * Validate a raw end-of-call payload (either an already-parsed object or a JSON
 * string from the extraction model) into a typed CallOutcome.
 *
 * NEVER throws. A well-formed payload validates and passes through; a malformed
 * or partial one (bad JSON, missing outcome/summary/next_action, unknown outcome
 * value, wrong types) degrades to a fresh copy of DEGRADED_CALL_OUTCOME — it is
 * REJECTED by the schema, not silently coerced into a plausible-looking record.
 * This is the parseClaims() discipline: the post-call pipeline degrades, it does
 * not crash.
 */
export function parseCallOutcome(input: unknown): CallOutcome {
  let candidate: unknown = input;
  if (typeof input === 'string') {
    try {
      candidate = coerceJson(input);
    } catch {
      log.warn('parseCallOutcome: response was not valid JSON — degrading to no_answer/low_confidence');
      return { ...DEGRADED_CALL_OUTCOME };
    }
  }

  const result = CallOutcomeSchema.safeParse(candidate);
  if (result.success) return result.data;

  const firstIssue = result.error.issues[0];
  const field = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : '(root)';
  log.warn(
    { field, issues: result.error.issues },
    'parseCallOutcome: payload failed schema validation — degrading to no_answer/low_confidence',
  );
  return { ...DEGRADED_CALL_OUTCOME };
}

/**
 * Pure, AI-FREE mapping from telephony/agent call signals to a terminal outcome —
 * used by the voice webhook (src/webhooks/voice.ts) so the always-fast, no-AI-call
 * status handler can still persist a valid structured call_outcome for the
 * outcomes that ARE determinable from provider signals alone (voicemail, rang-out,
 * error). A CONNECTED/completed call's *conversational* outcome (interested /
 * not_now / demo_booked / do_not_call) can't be known from endedReason — that
 * needs the AI extraction pass (voice-agent-prompt.ts's deriveCallOutcome, wired
 * off the webhook hot path), so this returns null for those and
 * leaves call_outcome for the extractor to fill.
 */
export function outcomeFromVapiSignals(signals: {
  endedReason?: string;
  status?: string;
  summary?: string;
}): CallOutcome | null {
  const r = (signals.endedReason ?? '').toLowerCase();
  const s = (signals.status ?? '').toLowerCase();
  const mk = (outcome: VoiceCallOutcome, next_action: VoiceNextAction): CallOutcome => ({
    outcome,
    summary: signals.summary ?? '',
    next_action,
    low_confidence: false,
    ...(signals.endedReason && { raw_ended_reason: signals.endedReason }),
  });

  if (s === 'voicemail' || r.includes('voicemail') || r.includes('voice-mail') || r.includes('answering-machine')) {
    return mk('voicemail', 'retry_later');
  }
  if (
    s === 'no_answer' ||
    s === 'failed' ||
    r.includes('no-answer') ||
    r.includes('did-not-answer') ||
    r.includes('noanswer') ||
    r.includes('busy') ||
    r.includes('unreachable') ||
    r.includes('rejected') ||
    r.includes('error') ||
    r.includes('failed')
  ) {
    return mk('no_answer', 'retry_later');
  }
  // Connected/answered/completed → conversational outcome needs AI extraction.
  return null;
}
