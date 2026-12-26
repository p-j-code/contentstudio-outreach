import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const MessageSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true).
     *  message.ts is the SANCTIONED single-touch exception to the additive-only
     *  rule — brand field + index front + channel-widen all land. */
    brand: { type: String, default: () => defaultBrand(), index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    account_id: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    // enum widened to bare String. Inert widens
    // the producer types; InferSchemaType already infers `channel` as string.
    channel: { type: String, required: true },
    direction: { type: String, enum: ['outbound', 'inbound'], required: true },
    body: { type: String, required: true },
    body_normalized: String,
    intent_classification: {
      intent_id: { type: Schema.Types.ObjectId, ref: 'Intent' },
      confidence: Number,
    },
    variant_id: { type: Schema.Types.ObjectId, ref: 'Variant' },
    variant_label: { type: String, index: true }, // e.g. "KB:pricing_question/A" — used by bandit + ops debug
    source: { type: String, enum: ['kb', 'ai', 'manual'] },
    ai_model: String,
    ai_cost_inr: Number,
    sentiment: {
      label: { type: String, enum: ['positive', 'neutral', 'negative', 'confused'] },
      confidence: { type: Number, min: 0, max: 1 },
      classified_at: Date,
      classifier_model: String,
    },
    approval: {
      mode: { type: String, enum: ['auto', 'review'] },
      status: {
        type: String,
        enum: ['sending', 'sent', 'pending', 'approved', 'queued', 'rejected', 'edited', 'dispatch_failed'],
        default: 'pending',
      },
      approver_action_at: Date,
      original_draft: String,
    },
    sent_at: Date,
    delivered_at: Date,
    read_at: Date,
    replied_to_at: Date,
    // Outbound: set after successful channel adapter send (the wamid/mid the
    // provider returns). Inbound: set by handleInbound() from InboundMessage.
    // provider_message_id (the webhook's already-extracted wamid/mid/email
    // dedup key) — backs each webhook's DB dedup backstop query.
    provider_message_id: String,
    /** Outreach-engine-attached metadata (e.g. WhatsApp template name + params,
     *  sequence step info). Stored as Mixed so we don't bloat the schema for
     *  channels that don't need it. Read by orchestrator.executeDispatch when
     *  building the OutboundMessage. */
    outreach_metadata: { type: Schema.Types.Mixed, default: {} },
    /** count of grounding-check + price-guard issues found
     *  on this outbound draft BEFORE approval routing. >0 forces the draft to human
     *  review and fires an operator alert (createDraftAndRoute). Read as a penalty
     *  per flag by conversation scoring. 0 = clean, the common case.
     *  Additive-only field on the fan-out-sensitive Message schema. */
    hallucination_flags: { type: Number, default: 0 },
    /** Forensic detail behind hallucination_flags — exactly what the grounding-check
     *  (unsupported factual claims) and price-guard (₹ figures not matching a pricing
     *  tier) flagged. Absent when the draft passed clean (hallucination_flags === 0). */
    hallucination_check: {
      checked_at: Date,
      unsupported_claims: { type: [String], default: undefined },
      price_mismatches: { type: [String], default: undefined },
      unfilled_blanks: { type: [String], default: undefined },
    },
    /** stamped by `/shadow sent <draft_id>` when the operator
     *  confirms they manually sent a draft that guardSend held in shadow.
     *  Additive-only fields on the fan-out-sensitive Message schema (mirrors
     *  the hallucination_flags precedent). sent_manually_by is the confirming
     *  operator's Telegram user id — the audit-trail convention this phase
     *  establishes for operator-initiated actions. */
    sent_manually: { type: Boolean, default: false },
    sent_manually_at: Date,
    sent_manually_by: Number,
  },
  { timestamps: true }
);

// brand-fronted: brand-scoped approval-queue read.
MessageSchema.index({ brand: 1, 'approval.status': 1, createdAt: -1 });

// Hot field: dashboard `/today` + `/whatsapp` +
// `/channels` panels (src/dashboard/api.ts) all filter outbound Message rows
// by `{brand, direction, sent_at: {$gte, ...}}` — this compound index serves
// that shape directly instead of falling back to the brand-only index above.
MessageSchema.index({ brand: 1, direction: 1, sent_at: 1 });

// sparse UNIQUE index on the provider's native message id.
//   - SPARSE: outbound drafts have no provider_message_id until (if ever) sent,
//     so they are exempt from the index and never collide.
//   - UNIQUE: two rows that BOTH carry the same provider_message_id are rejected,
//     making handleInbound's `{provider_message_id, direction}` claim upsert an
//     atomic once-only guard even under concurrent BullMQ retries (the second
//     upsert loses the race with E11000 → treated as a duplicate claim).
// Also turns every webhook dedup lookup (Message.findOne({provider_message_id}))
// from a collection scan into an index hit. NFR (deploy-safe): non-local
// autoIndex is OFF (src/db/mongo.ts), so this index is built on canary/prod ONLY
// by the one-shot index-build script — NOT at boot. In `local`/tests
// (autoIndex on) it builds automatically.
MessageSchema.index({ provider_message_id: 1 }, { unique: true, sparse: true });

// Ops console thread read (src/ops/threads.ts getThread): every message in one
// conversation, ordered oldest-first by `sent_at` then `createdAt`. The bare
// `conversation_id: index:true` above can serve the equality match but leaves
// the sort to an in-memory pass; this compound serves match AND sort directly.
// The `createdAt` tail matters because an UNSENT draft has no `sent_at` — it is
// what keeps a pending draft ordered in place rather than at the epoch.
// Index-only addition: no schema field, so the fan-out-sensitive write paths
// are untouched. Non-local autoIndex is OFF (src/db/mongo.ts), so this is built
// by the one-shot `npm run build:indexes` (syncIndexes is declarative and picks
// it up automatically), NOT at boot.
MessageSchema.index({ brand: 1, conversation_id: 1, sent_at: 1, createdAt: 1 });

attachBrandGuard(MessageSchema, 'Message');

export type MessageDoc = InferSchemaType<typeof MessageSchema>;
export const Message: Model<MessageDoc> = model<MessageDoc>('Message', MessageSchema);
