import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One record per opener template variant.
 * Tracks the metrics that matter specifically for first-touch messages —
 * separate from regular variant scoring because opener feedback loops
 * have very different timescales (7d for reply, 60d for win).
 */
const OpenerVariantSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    template_family: { type: String, required: true, index: true },
    variant_letter: { type: String, required: true },
    persona: { type: String, required: true },
    language: { type: String, enum: ['en', 'hi', 'hinglish'], required: true },
    channel: { type: String, required: true },

    copy_template_path: String, // file path in config/kb/openers/

    // Sent counts
    sample_size: { type: Number, default: 0 },
    sent_count: { type: Number, default: 0 },

    // Short-loop metrics (24h, 72h, 7d)
    replies_24h: { type: Number, default: 0 },
    replies_72h: { type: Number, default: 0 },
    replies_7d: { type: Number, default: 0 },
    reply_rate_24h: { type: Number, default: 0 },
    reply_rate_72h: { type: Number, default: 0 },
    reply_rate_7d: { type: Number, default: 0 },

    // Sentiment of first reply
    first_reply_sentiment: {
      positive: { type: Number, default: 0 },
      neutral: { type: Number, default: 0 },
      negative: { type: Number, default: 0 },
      confused: { type: Number, default: 0 },
    },

    // Time-to-reply
    time_to_reply_minutes_median: Number,
    time_to_reply_minutes_p90: Number,

    // Medium-loop metrics
    progressed_to_demo_within_7d: { type: Number, default: 0 },
    progressed_to_demo_rate: { type: Number, default: 0 },
    ghosted_after_3_followups: { type: Number, default: 0 },

    // Long-loop (the real metric — slow signal)
    won_within_60d: { type: Number, default: 0 },
    won_within_60d_rate: { type: Number, default: 0 },

    // Self-criticism flag rate (quality signal — bad variants get flagged often)
    criticism_flag_rate: { type: Number, default: 0 },

    // Composite score used by bandit
    composite_score: { type: Number, default: 0, index: true },

    status: { type: String, enum: ['active', 'exploring', 'retired'], default: 'exploring' },
    retired_reason: String,
    retired_at: Date,
  },
  { timestamps: true }
);

// brand-fronted: brand-scoped opener selection by family/status/score.
OpenerVariantSchema.index({ brand: 1, template_family: 1, status: 1, composite_score: -1 });

attachBrandGuard(OpenerVariantSchema, 'OpenerVariant');

export type OpenerVariantDoc = InferSchemaType<typeof OpenerVariantSchema>;
export const OpenerVariant: Model<OpenerVariantDoc> = model<OpenerVariantDoc>(
  'OpenerVariant',
  OpenerVariantSchema
);
