import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand, isValidBrandSlug } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/** Stable provider id: 8–128 conservative URL/log-safe characters. */
export const DOCS_VIEW_EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/**
 * Durable idempotency receipt for docs-portal engagement events.
 *
 * The receipt and the corresponding Lead.deal_weight mutation commit in one
 * Mongo transaction. `{brand,event_id}` is therefore the authoritative claim:
 * a retry can observe either neither write or both writes, never a Redis-only
 * claim that outlives a failed database mutation.
 */
const DocsViewReceiptSchema = new Schema(
  {
    brand: {
      type: String,
      default: () => defaultBrand(),
      required: true,
      index: true,
      validate: { validator: isValidBrandSlug, message: 'invalid brand slug' },
    },
    event_id: {
      type: String,
      required: true,
      minlength: 8,
      maxlength: 128,
      match: DOCS_VIEW_EVENT_ID_RE,
    },
    event: { type: String, required: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    /** SHA-256 over the canonical identity-bearing payload fields. Used to
     * reject reuse of one event_id for a different lead/event/brand. */
    payload_hash: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    outcome: {
      type: String,
      enum: ['processing', 'applied', 'unmapped_event', 'lead_not_found'],
      required: true,
    },
    configured_delta: Number,
    applied_delta: Number,
    old_weight: Number,
    new_weight: Number,
    processed_at: Date,
  },
  { timestamps: true },
);

// Exactly one durable claim per provider event within a brand. Event ids are
// intentionally brand-local because the docs portal is a multi-brand sender.
DocsViewReceiptSchema.index(
  { brand: 1, event_id: 1 },
  { unique: true, name: 'brand_1_event_id_1' },
);
DocsViewReceiptSchema.index({ brand: 1, lead_id: 1, createdAt: -1 });

attachBrandGuard(DocsViewReceiptSchema, 'DocsViewReceipt');

export type DocsViewReceiptDoc = InferSchemaType<typeof DocsViewReceiptSchema>;
export const DocsViewReceipt: Model<DocsViewReceiptDoc> = model<DocsViewReceiptDoc>(
  'DocsViewReceipt',
  DocsViewReceiptSchema,
);
