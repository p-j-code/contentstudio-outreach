/**
 * OutreachSequence — running state of a multi-touch outbound sequence for a lead.
 *
 * One sequence per (lead, strategy) instance. Tracks which step we're on, which
 * channels have been used, and the per-touch trail. The sequence ends when:
 *   - the lead replies (status='replied' — set at next_touch time when we see
 *     pipeline_stage advanced or an inbound message after last_touch_at),
 *   - we hit park_after_touches without engagement (status='parked'), or
 *   - we run out of steps in the chosen strategy (status='completed').
 *
 * `strategy_name` is denormalized so the sequence-ranker can aggregate outcomes
 * (reply / demo / won rates) per strategy without joining.
 */

import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const TouchSchema = new Schema(
  {
    step: { type: Number, required: true }, // 1-indexed
    // Bare String: matches Message.channel's widened type; keeps
    // a touch's channel from throwing on a non-standard value. Kept required.
    channel: { type: String, required: true },
    message_id: { type: Schema.Types.ObjectId, ref: 'Message' },
    sent_at: Date,
    // mirrors Message.approval.status at touch time — 'pending' until dispatch is
    // CONFIRMED (provider-accepted 'sent'); 'failed' once the bounded dispatch
    // retry budget is exhausted without a confirmed send.
    approval_status: { type: String, default: 'pending' },
    // bounded dispatch-retry bookkeeping, touch-runner.ts only.
    // dispatch_attempts counts confirmed-failed dispatch attempts for THIS touch
    // (not enqueue attempts); dispatch_alerted guards the exhaustion alert to fire
    // exactly once per touch. Both additive/default-safe: an old touch document
    // with neither field behaves exactly as attempts=0/alerted=false.
    dispatch_attempts: { type: Number, default: 0 },
    dispatch_alerted: { type: Boolean, default: false },
    body_preview: String,
    angle: String, // strategy step's angle label, for analytics
  },
  { _id: false },
);

const OutreachSequenceSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional (no required:true) — mirrors
     *  every other brand-scoped model. The creation site in
     *  src/jobs/workers/outreach.ts stamps this explicitly from `lead.brand` so a
     *  sequence always carries the brand of the lead it's outreaching to. */
    brand: { type: String, default: () => defaultBrand(), index: true },

    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    strategy_name: { type: String, required: true, index: true },

    status: {
      type: String,
      // 'errored': executeStep threw (as opposed to resolving
      // ok:false with a reason) during first_touch/next_touch — distinct from
      // 'failed' (a clean, expected non-ok result). Off the {status:'active'}
      // partial unique index and out of every 'replied'|'parked'|'completed'
      // outcome allowlist (e.g. sequences.ts's sample-count aggregate), so an
      // errored sequence is both re-seedable (outreachReadyQuery no longer
      // sees an active blocker for the lead) and never pollutes ranker stats.
      enum: ['active', 'replied', 'parked', 'completed', 'failed', 'errored'],
      default: 'active',
      index: true,
    },
    current_step: { type: Number, default: 0 }, // 0 = not started; incremented after each touch sent
    total_steps: { type: Number, required: true },

    started_at: { type: Date, default: Date.now, index: true },
    last_touch_at: Date,
    ended_at: Date,
    ended_reason: String,

    touches: { type: [TouchSchema], default: [] },

    /** Stalled-sequence reconciliation bookkeeping. Additive/optional — undefined
     *  for every sequence whose delayed next_touch job fired normally (i.e. all of
     *  them, in the healthy case), so no migration.
     *
     *  WHY IT EXISTS: scheduleNextTouch() (touch-runner.ts) hands the next step to
     *  BullMQ as a DELAYED job up to 5 days out, and Redis is the only thing
     *  holding it. If that enqueue throws, or the job is lost (Redis flush, a
     *  restart without persistence, a key-prefix change), the sequence stays
     *  `active` forever with nothing queued — and seedFirstTouchesForBrand()
     *  explicitly SKIPS leads that have an active sequence, so the lead is never
     *  re-seeded either. It just silently stops being contacted.
     *
     *  Mirrors Message.outreach_metadata.stuck_approved_sweep's counter/cap/
     *  capped_alerted shape (maintenance.ts's stuckApprovedSweep) so a
     *  permanently-unrecoverable sequence can't loop the sweep forever. Declared
     *  as a real subdoc rather than riding a Mixed field because this model has
     *  none. */
    stall_reconcile: {
      reenqueued_count: Number,
      last_reenqueued_at: Date,
      capped_alerted: Boolean,
    },

    // Denormalized outcome for the ranker (cheap aggregations).
    replied: { type: Boolean, default: false },
    first_reply_at: Date,
    advanced_to_stage: String, // pipeline_stage observed after sequence start
    converted_won: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// One ACTIVE sequence per lead — enforced by a partial unique index.
//
// Reviewed for brand-fronting (fix, per the BanditCredit precedent in
// src/db/models/bandit-credit.ts): intentionally left brand-LESS. A Lead's
// `brand` is set once at creation and never changes (see lead.ts's thunk
// default — nothing in the codebase updates Lead.brand post-insert), so
// `lead_id` already transitively determines brand — a given lead_id can never
// collide across two different brands' active sequences. Fronting the index
// with `brand` would only add a redundant key with zero extra selectivity, at
// the cost of an index rebuild. Do NOT add brand here.
OutreachSequenceSchema.index(
  { lead_id: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } },
);
OutreachSequenceSchema.index({ strategy_name: 1, started_at: -1 });
// brand-fronted: the exact shape pickAutoSequence's per-strategy
// aggregation ({brand,status} match) and rankSequenceStrategies' window read
// ({brand,started_at} range) query.
OutreachSequenceSchema.index({ brand: 1, status: 1 });
OutreachSequenceSchema.index({ brand: 1, started_at: -1 });

attachBrandGuard(OutreachSequenceSchema, 'OutreachSequence');

export type OutreachSequenceDoc = InferSchemaType<typeof OutreachSequenceSchema>;
export const OutreachSequence: Model<OutreachSequenceDoc> = model<OutreachSequenceDoc>(
  'OutreachSequence',
  OutreachSequenceSchema,
);
