import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One row per inbound whose planner call failed — the "parked for retry" state
 * .
 *
 * WHY THIS EXISTS. `handleInbound` persists the inbound BEFORE planning as its
 * Idempotency claim, then short-circuits on any later attempt that sees the
 * claim already present ("Duplicate inbound claim — skipping reprocessing").
 * That is correct for a redelivery, but it means a planner failure leaves the
 * conversation permanently stuck: the inbound is banked, the BullMQ retry
 * no-ops, and `escalateToManual`'s Telegram card was the ONLY trace. Nothing
 * distinguished "fully processed" from "claimed, then planning died", so
 * nothing could ever re-plan it.
 *
 * This row IS that distinction. It carries the exact `InboundMessage` payload so
 * a resume replays byte-identical input rather than reconstructing it lossily
 * from the stored Message.
 *
 * NOT stored on `message.ts`: that schema fans out to every write path, and the
 * repo convention is to leave it alone. A separate
 * collection also keeps the parked set cheap to scan — it holds only failures.
 *
 * RESUME IS OPERATOR-TRIGGERED, never automatic. A cron re-drive would re-plan
 * conversations the operator may already have answered by hand, and in an
 * `auto` approval stage that means a second real send. `status` is CAS-claimed
 * ('parked' → 'resuming') so a double-tap of the same resume cannot replay twice.
 */
const ParkedInboundSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
    /** The already-persisted inbound Message this parking refers to. Unique
     *  index declared below (not inline) — mirrors conversation-score.ts's
     *  field-level-vs-schema-level index collision note. */
    inbound_message_id: { type: Schema.Types.ObjectId, ref: 'Message', required: true },

    /** Verbatim InboundMessage payload — replayed as-is on resume. */
    payload: {
      from: { type: String, required: true },
      body: { type: String, required: true },
      channel: { type: String, required: true },
      account_id: String,
      receiving_id: String,
      provider_message_id: String,
      received_at: Date,
    },

    /** Why planning failed — surfaced verbatim in /resume so the operator can
     *  tell a transient provider outage from a permanent bad-input failure. */
    error: { type: String, required: true },

    status: {
      type: String,
      enum: ['parked', 'resuming', 'resolved'],
      default: 'parked',
      index: true,
    },
    parked_at: { type: Date, default: () => new Date(), index: true },
    resumed_at: Date,
    /** Lease ownership for a replay. A bare `status:'resuming'` is not enough:
     *  if the process dies mid-replay the row must become claimable again, and a
     *  late finisher from the old attempt must not settle the newer attempt. */
    resume_claimed_at: Date,
    resume_claim_token: String,
    resolved_at: Date,
    resolution: { type: String, enum: ['resumed', 'dismissed'] },
    resolved_by: String,
    /** Incremented per resume attempt — a row that keeps failing is visible as
     *  such instead of looking freshly parked each time. */
    resume_attempts: { type: Number, default: 0 },
  },
  { timestamps: true },
);

// Brand-fronted: the /resume listing is "this brand's parked rows,
// newest first" — every read goes through withBrand(), so lead with brand.
ParkedInboundSchema.index({ brand: 1, status: 1, parked_at: -1 });
ParkedInboundSchema.index({ brand: 1, status: 1, resume_claimed_at: 1 });

// One parked row per inbound. Re-parking the SAME inbound (an operator resumes,
// the provider is still down, planning fails again) must UPDATE this row rather
// than accumulate a new one per attempt — parkFailedInbound upserts on this key.
ParkedInboundSchema.index({ inbound_message_id: 1 }, { unique: true });

attachBrandGuard(ParkedInboundSchema, 'ParkedInbound');

export type ParkedInboundDoc = InferSchemaType<typeof ParkedInboundSchema>;
export const ParkedInbound: Model<ParkedInboundDoc> = model<ParkedInboundDoc>(
  'ParkedInbound',
  ParkedInboundSchema,
);
