import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * Per-variant bandit arm.
 *
 * Each variant of each KB intent (or opener template family) is one "arm" in
 * the multi-armed bandit. We track:
 *   - alpha, beta: Beta distribution shape parameters for Thompson sampling
 *   - total_uses, success_uses: raw counts for transparency
 *   - recent_scores: rolling window of last 50 quality_scores
 *
 * Updates flow:
 *   - On variant use: total_uses++, last_used_at = now
 *   - On conversation scored (in analytics worker): success_uses++ if quality_score >= success_threshold,
 *     alpha += score/100, beta += (1 - score/100), recent_scores pushed
 *
 * Selection:
 *   - sampleVariant(intent_key) draws from Beta(alpha, beta) per arm
 *   - Highest sample wins (Thompson sampling)
 *   - Exploit/explore is implicit via Beta's variance — early on, high variance = exploration
 *   - As N grows, variance shrinks, exploitation dominates
 *
 * Cold start:
 *   - New arms initialized with alpha=2, beta=2 → uniform prior, gentle exploration
 *   - First few picks are roughly uniform; learning starts after ~5-10 scored conversations
 */
const VariantStatsSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    intent_key: { type: String, required: true, index: true },
    variant_letter: { type: String, required: true },

    // Thompson sampling Beta distribution shape parameters
    alpha: { type: Number, default: 2 },
    beta: { type: Number, default: 2 },

    // Raw counts (for ops/debug — not used by sampling itself)
    total_uses: { type: Number, default: 0 },
    success_uses: { type: Number, default: 0 }, // quality_score >= 60
    total_scored: { type: Number, default: 0 }, // conversations that have been scored
    sum_scores: { type: Number, default: 0 }, // for computing avg
    recent_scores: { type: [Number], default: [] }, // rolling window of last 50

    last_used_at: Date,
    last_scored_at: Date,

    // Retirement: an arm trailing the intent's best by the loss margin
    // after enough samples is retired and excluded from selection.
    status: { type: String, enum: ['active', 'retired'], default: 'active', index: true },
    retired_reason: String,
    retired_at: Date,

    // Channel filter info (mirrors intent yaml — for selector debugging)
    channels: { type: [String], default: [] },
  },
  { timestamps: true }
);

// brand-fronted UNIQUE re-key: per-(brand,intent,variant) bandit arm.
// Replaces the old global { intent_key, variant_letter } unique — arms are now
// per-brand. See bandit-fork caveat report.
VariantStatsSchema.index({ brand: 1, intent_key: 1, variant_letter: 1 }, { unique: true });

attachBrandGuard(VariantStatsSchema, 'VariantStats');

export type VariantStatsDoc = InferSchemaType<typeof VariantStatsSchema>;
export const VariantStats: Model<VariantStatsDoc> = model<VariantStatsDoc>('VariantStats', VariantStatsSchema);
