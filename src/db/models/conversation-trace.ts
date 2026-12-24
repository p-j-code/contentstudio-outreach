/**
 * ConversationTrace — training-grade record of one outbound AI generation
 * that an operator approved, edited, or rejected.
 *
 * Distinct from AiCallLog:
 *   - AiCallLog logs EVERY AI call (prompts truncated to 4KB, 90-day TTL).
 *   - ConversationTrace logs only generations that hit the approval gate, with
 *     FULL untruncated prompts, operator decision, edit deltas, and outcome
 *     attribution joined back when the lead's pipeline state advances.
 *
 * Use cases (in order of immediacy):
 *   1. Today — `/traces stats` for empirical "how much is the operator
 *      actually editing the AI's drafts?" (the cheapest, most actionable QA
 *      signal we have).
 *   2. Soon — few-shot retrieval at reply time. Embed every approved-verbatim
 *      trace; retrieve top-K similar past replies as exemplars in the
 *      planner's prompt. Quality + cache hit go up together.
 *   3. Eventually — fine-tuning. Probably 12-18 months out at current
 *      volume. But the data structure here is the gate to that option.
 *
 * Design choices worth being explicit about:
 *   - No TTL. These are the keep-forever golden examples.
 *   - Full prompts, not hashes — we need the actual bytes for training.
 *   - Outcome is denormalized (stage at capture vs at refresh time) so a
 *     simple query like "all traces where the lead converted" doesn't need
 *     a multi-collection join.
 *   - `approved_for_training` is the operator's explicit gold-star signal,
 *     separate from `operator_decision`. Even an approved-and-sent reply
 *     might be "I shipped this but it wasn't great" — operator can leave the
 *     gold flag off and it won't enter training selection.
 */

import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const OutcomeSchema = new Schema(
  {
    stage_at_capture: String,    // lead.pipeline_stage when trace was recorded
    stage_at_refresh: String,    // lead.pipeline_stage at most-recent refresh
    last_refreshed_at: Date,
    did_reply: { type: Boolean, default: false },        // lead replied after this trace's outbound
    did_advance: { type: Boolean, default: false },      // pipeline_stage advanced past 'cold'/'touched'
    did_demo: { type: Boolean, default: false },         // reached demo_booked or beyond
    did_convert: { type: Boolean, default: false },      // reached 'won'
  },
  { _id: false },
);

const ConversationTraceSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional (no required:true) — mirrors
     *  every other brand-scoped model. trace-recorder.ts stamps this explicitly
     *  from the source Message's own brand rather than relying on this default,
     *  so a trace always carries the brand of the conversation it belongs to. */
    brand: { type: String, default: () => defaultBrand(), index: true },

    // ----- linkage -----
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', index: true },
    message_id: { type: Schema.Types.ObjectId, ref: 'Message', required: true, unique: true }, // one trace per outbound msg
    triggering_inbound_id: { type: Schema.Types.ObjectId, ref: 'Message' }, // null for cold first-touch
    ai_call_log_id: { type: Schema.Types.ObjectId, ref: 'AiCallLog' },

    // ----- task context -----
    task: { type: String, required: true, index: true }, // 'planner', 'opener_generation', etc.
    // Bare String: mirrors the now-enum-free Message.channel so a
    // non-standard channel passed through from trace-recorder.ts doesn't throw a
    // validation error on trace write. Kept required.
    channel: { type: String, required: true },

    // ----- the actual data (FULL, untruncated) -----
    system_prompt: { type: String, required: true },
    user_prompt: { type: String, required: true },
    model_response: { type: String, required: true },        // what the AI originally produced
    final_sent: { type: String, required: true },             // what was actually sent (may differ)

    // ----- operator action -----
    operator_decision: {
      type: String,
      enum: ['approved_verbatim', 'edited_and_approved', 'rejected', 'auto_sent'],
      required: true,
      index: true,
    },
    operator_action_at: Date,
    approver_id: String, // tg:username or similar

    // ----- edit metrics -----
    // Normalized Levenshtein 0-1. 0 = verbatim, 1 = totally rewritten.
    edit_distance: { type: Number, default: 0 },
    edit_kind: {
      type: String,
      enum: ['verbatim', 'minor', 'major', 'rewrite'],
      default: 'verbatim',
      index: true,
    },

    // ----- outcome attribution (filled by outcome-refresh.ts on a cron) -----
    outcome: { type: OutcomeSchema, default: () => ({}) },

    // ----- training selection -----
    // Operator's explicit gold-star: "yes, use this for training."
    // Defaults to false. /traces approve <id> flips it.
    approved_for_training: { type: Boolean, default: false, index: true },

    // ----- retrieval (filled by few-shot-retrieval.ts's embedQualifyingTraces,
    // was "a future embedding job" until then) -----
    embedding_model: String,
    embedding: [Number],      // typically 1536 floats (text-embedding-3-small); absent until embedded
    // Cached copy of the exact text that was embedded (the triggering inbound
    // message body) — lets retrieveFewShotTraces() render the "situation" half
    // of a few-shot example without a second Message join per candidate.
    embedding_source_text: String,

    // ----- model metadata -----
    model: String,
    input_tokens: Number,
    output_tokens: Number,
    cache_read_tokens: Number,
    cost_inr: Number,
    latency_ms: Number,
  },
  { timestamps: true },
);

// Lookup patterns we'll actually use:
ConversationTraceSchema.index({ task: 1, operator_decision: 1, createdAt: -1 });
ConversationTraceSchema.index({ 'outcome.did_convert': 1, approved_for_training: 1 });
ConversationTraceSchema.index({ channel: 1, edit_kind: 1 });
// brand-fronted: the exact shape approval-autoflip.ts and /traces
// stats query — { brand, operator_decision, createdAt } range scans.
ConversationTraceSchema.index({ brand: 1, operator_decision: 1, createdAt: -1 });

attachBrandGuard(ConversationTraceSchema, 'ConversationTrace');

export type ConversationTraceDoc = InferSchemaType<typeof ConversationTraceSchema>;
export const ConversationTrace: Model<ConversationTraceDoc> = model<ConversationTraceDoc>(
  'ConversationTrace',
  ConversationTraceSchema,
);
