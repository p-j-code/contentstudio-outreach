import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * Learned send-time performance — one row per (brand, channel, IST weekday, IST hour).
 *
 * The question this answers is the only one the outreach seed actually needs:
 * "of the cold touches we sent in THIS hour-of-week, what share earned a reply?"
 *
 * Written by `src/learning/send-time-miner.ts` as a full RECOMPUTE over a rolling
 * window (default 90 days), not an incremental counter. That matters:
 *   - a reply can land days after the send, so an increment-on-send counter would
 *     be permanently behind, and an increment-on-reply counter would need a
 *     second write path racing the first;
 *   - a rolling window lets old, unrepresentative history age out on its own
 *     (a hour that worked in a different season stops steering today's schedule);
 *   - re-running the miner is idempotent, so a failed run costs nothing.
 * `sends`/`replies` are therefore SNAPSHOT counts for the window ending at
 * `computed_at`, never lifetime tallies. Buckets that fall out of the window are
 * zeroed rather than deleted, so a bucket's row id (and its history in `/sendtime`)
 * stays stable across runs.
 *
 * Read by `src/outreach/send-time-optimizer.ts`, which shrinks each bucket's raw
 * rate toward the channel-wide rate before ranking — 1 reply out of 2 sends is not
 * a 50% hour, and a 7x24 grid over a low-volume channel is mostly noise. See
 * `rankSendSlots` for the shrinkage math and `min_observations` for the gate that
 * keeps a thin grid from steering anything at all.
 *
 * `weekday` is 0=Sunday..6=Saturday and `hour` is 0..23, BOTH in `tz` (the
 * timezone the miner resolved them in, stored per row so a later timezone
 * config change is detectable rather than silently re-interpreting old rows).
 */
const SendTimeStatsSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    channel: { type: String, required: true },
    /** 0=Sunday .. 6=Saturday, in `tz`. */
    weekday: { type: Number, required: true, min: 0, max: 6 },
    /** 0..23, in `tz`. */
    hour: { type: Number, required: true, min: 0, max: 23 },
    /** `${weekday}-${hour}` — the miner's zero-out sweep matches on this rather
     *  than a two-field $nin, which Mongo cannot express against a compound. */
    slot_key: { type: String, required: true },

    /** Cold outbound touches DISPATCHED in this slot within the window. */
    sends: { type: Number, default: 0 },
    /** How many of those `sends` drew an inbound reply inside the attribution
     *  window (`attribution_hours`). Always <= sends. */
    replies: { type: Number, default: 0 },

    /** Timezone the weekday/hour were resolved in (e.g. 'Asia/Kolkata'). */
    tz: { type: String, required: true },
    /** Rolling lookback the snapshot covers, in days. */
    window_days: { type: Number, required: true },
    /** Reply-attribution window used, in hours. */
    attribution_hours: { type: Number, required: true },
    /** End of the window this snapshot describes. */
    computed_at: { type: Date, required: true },
  },
  { timestamps: true },
);

// The miner's upsert key, and the optimizer's read shape (whole grid for one
// brand+channel) in one index.
SendTimeStatsSchema.index({ brand: 1, channel: 1, weekday: 1, hour: 1 }, { unique: true });

attachBrandGuard(SendTimeStatsSchema, 'SendTimeStats');

export type SendTimeStatsDoc = InferSchemaType<typeof SendTimeStatsSchema>;
export const SendTimeStats: Model<SendTimeStatsDoc> = model<SendTimeStatsDoc>(
  'SendTimeStats',
  SendTimeStatsSchema,
);
