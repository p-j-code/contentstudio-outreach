import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One score record per conversation snapshot.
 * Updated periodically + recomputed fully when conversation reaches a terminal stage.
 */
const ConversationScoreSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    // Unique index declared below (not inline `index:true`) — a bare field-level
    // index and a schema-level `unique:true` index over the SAME key collide on
    // build (same auto-generated name, different options), mirroring
    // message.ts's provider_message_id precedent.
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },

    // 7 dimensions (each 0-100)
    outcome_score: { type: Number, min: 0, max: 100, default: 0 },
    engagement_score: { type: Number, min: 0, max: 100, default: 0 },
    sentiment_arc: { type: Number, min: 0, max: 100, default: 50 }, // 50 = neutral baseline
    progress_velocity: { type: Number, min: 0, max: 100, default: 0 },
    cost_efficiency: { type: Number, min: 0, max: 100, default: 50 },
    message_quality: { type: Number, min: 0, max: 100, default: 50 },
    friction_score: { type: Number, min: 0, max: 100, default: 50 }, // inverse — higher = less friction

    // Composite (weighted sum)
    quality_score: { type: Number, min: 0, max: 100, default: 0, index: true },

    // Underlying signals snapshot
    signals: {
      total_outbound: Number,
      total_inbound: Number,
      reply_ratio: Number,
      days_since_first_touch: Number,
      days_since_last_message: Number,
      ai_cost_inr_total: Number,
      founder_minutes_involved: Number,
      approval_first_pass_rate: Number,
      sentiment_first_msg: { type: String, enum: ['positive', 'neutral', 'negative', 'confused'] },
      sentiment_last_msg: { type: String, enum: ['positive', 'neutral', 'negative', 'confused'] },
      deal_weight_at_score: Number,
      pipeline_stage_at_score: String,
      demo_booked: Boolean,
      demo_done: Boolean,
      deal_won: Boolean,
      deal_value_inr: Number,
      hallucination_flags: Number,
    },

    // Post-mortem (only filled when conversation reaches terminal stage)
    post_mortem: {
      generated_at: Date,
      verdict: { type: String, enum: ['won', 'lost', 'parked', 'ongoing'] },
      hypothesis_if_lost: String,
      winning_signals_if_won: [String],
      key_turning_points: [
        {
          turn: Number,
          event: String,
          deal_weight_delta: Number,
        },
      ],
      variants_used: [{ variant_id: Schema.Types.ObjectId, turn: Number }],
    },
  },
  { timestamps: true }
);

// brand-fronted: brand-scoped score-ranking + verdict reads.
ConversationScoreSchema.index({ brand: 1, quality_score: -1, createdAt: -1 });
ConversationScoreSchema.index({ brand: 1, 'post_mortem.verdict': 1 });

// one score row per conversation. scoreConversation()'s
// findOneAndUpdate({conversation_id}, ..., {upsert:true}) (score-conversation.ts)
// is a read-then-write race under concurrent scorers — without a DB-level
// constraint, two concurrent first-scores of the same conversation can both
// miss the upsert's match and each insert their own row. UNIQUE, not sparse:
// conversation_id is `required:true`, so every row always has one.
// DEPLOY ORDER: run `npm run migrate:conversation-score-dedupe` BEFORE this
// index is built on a DB that predates it (`npm run build:indexes` / the
// non-local autoIndex-off path) — building a unique index over existing
// duplicate conversation_id rows throws E11000. See
// src/scripts/migrate-conversation-score-dedupe.ts.
ConversationScoreSchema.index({ conversation_id: 1 }, { unique: true });

attachBrandGuard(ConversationScoreSchema, 'ConversationScore');

export type ConversationScoreDoc = InferSchemaType<typeof ConversationScoreSchema>;
export const ConversationScore: Model<ConversationScoreDoc> = model<ConversationScoreDoc>(
  'ConversationScore',
  ConversationScoreSchema
);
