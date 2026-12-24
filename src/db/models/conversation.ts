import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One Conversation per (lead, channel) pair.
 * Holds metadata that's stable across messages — sticky account, total turn count,
 * last interaction time, lifecycle markers.
 *
 * Individual messages live in the `messages` collection referencing this conversation_id.
 */
const ConversationSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    /** FK to the PERSON this conversation is with. Optional during the
     *  additive rollout: the migration backfills it to the lead's primary Contact,
     *  and the resolution step starts populating it on new conversations. The
     *  unique index stays (lead_id, channel) until every conversation has a
     *  contact_id; only then does it flip to (contact_id, channel). Messages do
     *  NOT carry contact_id — they inherit it via conversation_id, keeping the
     *  Message write paths untouched. */
    contact_id: { type: Schema.Types.ObjectId, ref: 'Contact', index: true },
    channel: { type: String, required: true },
    sticky_account_id: { type: Schema.Types.ObjectId, ref: 'Account' },

    started_at: { type: Date, required: true, default: () => new Date() },
    last_inbound_at: Date,
    last_outbound_at: Date,
    last_activity_at: { type: Date, index: true },

    total_turns: { type: Number, default: 0 },
    total_outbound: { type: Number, default: 0 },
    total_inbound: { type: Number, default: 0 },

    /** Aggregated signals — recomputed periodically */
    avg_sentiment: { type: String, enum: ['positive', 'neutral', 'negative', 'confused', 'unknown'], default: 'unknown' },
    closed: { type: Boolean, default: false },
    closed_reason: String,
    closed_at: Date,
  },
  { timestamps: true }
);

// Conversations are keyed per PERSON. Unique on
// (contact_id, channel) — partial so any conversation still lacking a contact_id
// (pre-migration drift) is simply excluded from the constraint rather than
// colliding on null. lead_id + channel kept as a NON-unique index for the
// business-level rollups (deal-weight, scoring) that group by lead.
ConversationSchema.index(
  { contact_id: 1, channel: 1 },
  { unique: true, partialFilterExpression: { contact_id: { $type: 'objectId' } } },
);
// brand-fronted: brand-scoped business-level rollup index.
ConversationSchema.index({ brand: 1, lead_id: 1, channel: 1 });
// Fallback for pre-migration leads that do not yet have a primary Contact. The
// contact-backed unique above owns normal conversations; this partial unique
// keeps the atomic proactive upsert from racing duplicate legacy rows.
ConversationSchema.index(
  { brand: 1, lead_id: 1, channel: 1, contact_id: 1 },
  // MongoDB does not support `$exists:false` in a partial-index expression.
  // A normal unique compound is safe here: missing contact_id indexes as null,
  // enforcing one legacy row, while real contacts remain distinct by id.
  { unique: true },
);

attachBrandGuard(ConversationSchema, 'Conversation');

export type ConversationDoc = InferSchemaType<typeof ConversationSchema>;
export const Conversation: Model<ConversationDoc> = model<ConversationDoc>('Conversation', ConversationSchema);
