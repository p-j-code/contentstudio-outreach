import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const DailyCostRollupSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    // `unique` dropped: the {brand,date} compound below owns uniqueness
    // now; `date` alone is no longer globally unique (multi-brand same-date rollups).
    date: { type: String, required: true, index: true }, // "YYYY-MM-DD" in IST
    total_cost_inr: { type: Number, required: true, default: 0 },
    by_model: [
      {
        ai_model: { type: String, required: true },
        cost_inr: { type: Number, required: true, default: 0 },
      },
    ],
    // Discovery spend (gmaps calls) for this
    // (brand, date) — a SEPARATE bucket from total_cost_inr (AI conversation
    // spend only), kept apart so the AI cost ceiling/rungs above never see
    // discovery spend folded in. Verification cost is counted here AND already
    // lands in total_cost_inr via AiCallLog (it's a real Anthropic call) —
    // intentional double-visibility, not double-billing: the two fields answer
    // different questions ("AI spend" vs "discovery spend") and are never summed.
    discovery_cost_inr: { type: Number, default: 0 },
    discovery_runs: { type: Number, default: 0 },
    call_count: { type: Number, default: 0 },
    alerts_fired: { type: [Number], default: [] }, // rungs already alerted: e.g. [80, 100]
    ceiling_inr: { type: Number }, // ceiling in INR in force at rollup time; absent on pre-fix docs
    rolled_up: { type: Boolean, default: false }, // true only after the daily cron finalizes this day
  },
  { timestamps: true },
);

// brand-fronted UNIQUE re-key: one rollup per (brand, date).
// Replaces the dropped inline `unique:true` on `date`.
DailyCostRollupSchema.index({ brand: 1, date: 1 }, { unique: true });

attachBrandGuard(DailyCostRollupSchema, 'DailyCostRollup');

export type DailyCostRollupDoc = InferSchemaType<typeof DailyCostRollupSchema>;
export const DailyCostRollup: Model<DailyCostRollupDoc> = model<DailyCostRollupDoc>(
  'DailyCostRollup',
  DailyCostRollupSchema,
);
