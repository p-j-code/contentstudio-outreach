import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One record per AI call. Used for:
 *   - Cost tracking + daily ceiling enforcement
 *   - Latency monitoring
 *   - Future training corpus (prompts + responses)
 *   - Debugging hallucinations (what context led to what output)
 *   - Self-criticism audit trail
 */
const AiCallLogSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    task: { type: String, required: true, index: true },
    provider: { type: String, enum: ['anthropic', 'openai', 'google'], required: true },
    model: { type: String, required: true },
    mode: { type: String, enum: ['live', 'mock'], required: true },

    // Linkage
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', index: true },
    triggering_message_id: { type: Schema.Types.ObjectId, ref: 'Message' },

    // Prompts + responses
    system_prompt_hash: String, // hash of system prompt for caching analytics
    user_prompt: String, // truncated to first 4KB for storage efficiency
    response_text: String, // truncated
    tool_use_input: Schema.Types.Mixed,

    // Metrics
    input_tokens: Number,
    output_tokens: Number,
    cache_read_tokens: Number,
    cache_write_tokens: Number,
    cost_inr: { type: Number, index: true },
    latency_ms: Number,

    // Outcome
    succeeded: { type: Boolean, default: true },
    error_message: String,
    fallback_chain_used: [String], // providers tried before this one succeeded

    // Self-criticism flags (if applicable)
    criticism_flagged: Boolean,
    criticism_flag_type: String,
  },
  { timestamps: true }
);

AiCallLogSchema.index({ createdAt: -1 });
// brand-fronted: brand-scoped provider/lead cost+latency reads.
AiCallLogSchema.index({ brand: 1, provider: 1, createdAt: -1 });
AiCallLogSchema.index({ brand: 1, lead_id: 1, createdAt: -1 });
// TTL index: auto-delete docs older than 90 days. Separate from the createdAt:-1 sort index;
// MongoDB allows both on the same field. 90d covers quarterly cost reviews + training corpus
// at ~1 KB/call × 200 calls/day ≈ 5.4 GB/year — the server storage ceiling for this collection.
// MUST stay single-field — MongoDB TTL requires a single-field index; do NOT front brand here.
AiCallLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

attachBrandGuard(AiCallLogSchema, 'AiCallLog');

export type AiCallLogDoc = InferSchemaType<typeof AiCallLogSchema>;
export const AiCallLog: Model<AiCallLogDoc> = model<AiCallLogDoc>('AiCallLog', AiCallLogSchema);
