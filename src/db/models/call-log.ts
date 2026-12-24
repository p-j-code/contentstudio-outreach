import { Schema, model, Types, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';
import { VOICE_CALL_OUTCOMES, VOICE_NEXT_ACTIONS } from '../../conversation/voice-schema.js';

/**
 * One record per voice call (outbound cold call today; inbound reserved for a
 * future callback-received flow). Plays the same role for the `voice` channel
 * that `Message` plays for text/audio channels — it is the persisted record a
 * dispatch produces, carrying the transcript, recording ref, and variant_label
 * the bandit/eval harness need (every voice Message/CallLog
 * persists a variant_label). `call_outcome` is a structured, enum-validated
 * subdocument (the voice-agent brain): the real Zod outcome enum
 * (interested/not_now/callback_requested/demo_booked/do_not_call/voicemail/
 * no_answer) lives in src/conversation/voice-schema.ts and is imported here as
 * the single source of truth, so the DB-layer enum can never drift from the Zod
 * enum. `low_confidence` is raised by the post-call grounding pass.
 */

/**
 * Structured end-of-call outcome persisted on CallLog.call_outcome.
 * The `outcome` / `next_action` enums are imported from voice-schema.ts (Zod
 * source of truth). See CallOutcomeSchema there for the parsed/validated shape;
 * this is its at-rest Mongoose mirror. `_id:false` — it is embedded, not its own
 * collection.
 */
const CallOutcomeSubSchema = new Schema(
  {
    outcome: { type: String, enum: VOICE_CALL_OUTCOMES, required: true },
    summary: { type: String, default: '' },
    next_action: { type: String, enum: VOICE_NEXT_ACTIONS, default: 'none' },
    /** Raised by the post-call grounding pass (ungrounded summary claim) or the
     *  degrade path (unparseable report) → escalates to human review. */
    low_confidence: { type: Boolean, default: false },
    confidence: { type: Number },
    raw_ended_reason: { type: String },
    /** CAS guard (warm-transfer handoff): flips true the ONE time
     *  processVoiceCallOutcome fires the "transfer to Alex" Telegram alert for
     *  this call (transfer_to_human next_action, or a bare interested-with-no-
     *  booking outcome). A replayed/duplicate webhook event for the SAME call
     *  can never re-match `{ $ne: true }` in the atomic update, so it can never
     *  fire a second alert — mirrors health-detector.ts's CAS-before-side-effect
     *  discipline, scoped to this one call rather than the lead's pipeline_stage
     *  (a call-level event, not a lead-level state transition). */
    transfer_alerted: { type: Boolean, default: false },
    /** CAS guard: flips true the ONE time
     *  processVoiceCallOutcome() applies bandit credit/penalty for this call
     *  (interested/demo_booked → credit; do_not_call → penalty). Mirrors
     *  transfer_alerted's replay-safety discipline — a replayed/duplicate
     *  webhook event for the SAME call can never re-match `{ $ne: true }` in
     *  the atomic update, so it can never double-credit or double-penalize the
     *  arm. Scoped per-call (not per-arm) since one call credits at most once. */
    bandit_credited: { type: Boolean, default: false },
  },
  { _id: false },
);

/**
 * The demo booked LIVE during this call. Stamped by
 * bookDemoForVoiceCall (src/conversation/booking-flow.ts) when the voice agent
 * invokes the `create_meeting` Vapi function mid-call and the shared
 * bookSlotForLead() write succeeds. Its presence is the persisted, per-call proof
 * that the AI booked autonomously — read by the dashboard/audit + the 100%
 * transcript-review gate. Additive/optional (`default: undefined`): a
 * call that never booked carries no empty subdocument. `_id:false` — embedded.
 */
const CallBookingSubSchema = new Schema(
  {
    event_id: { type: String, required: true },
    meet_link: { type: String },
    meeting_type: { type: String },
    start: { type: Date },
    /** True for the deterministic mock event (local / no Google Calendar OAuth) —
     *  mirrors BookingOutcome.mock, never true in prod (fail-closed booking). */
    mock: { type: Boolean, default: false },
    booked_at: { type: Date, default: Date.now },
  },
  { _id: false },
);
const CallLogSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation' },
    account_id: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    direction: { type: String, enum: ['outbound', 'inbound'], required: true },
    /** E.164 recipient (outbound) / caller (inbound) number. */
    to: { type: String, required: true },
    status: {
      type: String,
      enum: ['queued', 'ringing', 'answered', 'no_answer', 'voicemail', 'failed', 'completed'],
      default: 'queued',
    },
    // Structured, Zod-mirrored outcome. Unset until a call terminates
    // with a determinable outcome; `default: undefined` keeps rows without one
    // free of an empty subdocument.
    call_outcome: { type: CallOutcomeSubSchema, default: undefined },
    /** Demo booked live during this call. Unset unless the voice agent
     *  booked via the create_meeting function. See CallBookingSubSchema above. */
    booking: { type: CallBookingSubSchema, default: undefined },
    transcript: String,
    recording_url: String,
    duration_sec: Number,
    /** Telephony provider's call id (Exotel `Call.Sid`), set at dial time.
     *  Correlates the Exotel status callback back to this row. */
    provider_call_id: { type: String, index: true },
    /** Voice-agent provider's own call id (Vapi `message.call.id`), stamped by
     *  the vapi-events webhook on the first event for this call. Subsequent
     *  events correlate directly by this id; the number+recency match is only the
     *  fallback used before it's set. */
    agent_call_id: { type: String, index: true },
    variant_label: { type: String, index: true }, // e.g. "VOICE:<script>/<letter>"
    consent_given: { type: Boolean, default: false },
    /** True when a call CONNECTED but the mandatory consent + recording disclosure
     *  could not be confirmed spoken in the transcript. Such a call is
     *  flagged for human review rather than silently passing — consent_given stays
     *  false and this rises so a reviewer/eval can surface it. */
    consent_review_required: { type: Boolean, default: false },
    started_at: Date,
    ended_at: Date,
    /** True for the deterministic simulated-call branch (no real dial). */
    mock: { type: Boolean, default: false },
    /** True only after the atomic per-lead lease is committed and immediately
     * before the telephony request. Explicit false means a persisted audit row
     * failed before provider handoff and must not consume the rolling cap.
     * Missing legacy values retain the pre-ledger counting behavior. */
    provider_attempted: Boolean,
  },
  { timestamps: true }
);

// brand-fronted: brand-scoped daily-cap/dashboard queries scan by
// (brand, account, day) — used for (daily call cap + dashboard Calls panel).
CallLogSchema.index({ brand: 1, account_id: 1, started_at: 1 });
// Hot field: getCallsPanel()'s recent-transcripts
// read (dashboard/api.ts) filters `{brand, started_at: {$gte}}` WITHOUT
// account_id, so it can't use the compound index above as a prefix match —
// this covers that shape directly.
CallLogSchema.index({ brand: 1, started_at: 1 });

attachBrandGuard(CallLogSchema, 'CallLog');

export type CallLogDoc = InferSchemaType<typeof CallLogSchema>;
export const CallLog: Model<CallLogDoc> = model<CallLogDoc>('CallLog', CallLogSchema);

/**
 * Count a lead's REAL dial attempts since `since` — the query behind the voice
 * per-lead attempt cap. Deliberately counts only `mock:false` rows: a
 * mock/simulated call (AI_PROVIDER_MODE=mock dev branch) dials nobody, so it must
 * not consume a real lead's attempt budget. Always brand-scoped (omitting the
 * argument selects the configured default brand). A single indexed count — cheap enough to run before
 * the (mutating) daily-cap increment.
 */
export async function countRecentCallsForLead(
  lead_id: string | Types.ObjectId,
  since: Date,
  brand = defaultBrand(),
): Promise<number> {
  const filter: Record<string, unknown> = {
    lead_id: typeof lead_id === 'string' ? new Types.ObjectId(lead_id) : lead_id,
    started_at: { $gte: since },
    mock: { $ne: true },
    // Legacy rows have no marker and remain counted. Only an explicit false is
    // a known pre-provider failure (for example an expired attempt lease).
    provider_attempted: { $ne: false },
  };
  filter['brand'] = brand;
  return CallLog.countDocuments(filter);
}
