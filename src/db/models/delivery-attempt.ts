import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * Durable hand-off record around the irreversible provider call.
 *
 * Message.approval.status coordinates workers, but it cannot by itself distinguish
 * "a worker is currently sending" from "the provider may have accepted the send
 * and Mongo failed before Message was finalized". One record per draft preserves
 * that distinction without widening the heavily-shared Message schema.
 */
const DeliveryAttemptSchema = new Schema(
  {
    brand: { type: String, default: () => defaultBrand(), required: true, index: true },
    draft_id: { type: Schema.Types.ObjectId, ref: 'Message', required: true, unique: true },
    account_id: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    channel: { type: String, required: true },
    idempotency_key: { type: String, required: true, unique: true },
    state: {
      type: String,
      enum: ['prepared', 'provider_call_started', 'accepted', 'delivery_unknown', 'failed', 'finalized'],
      required: true,
      default: 'prepared',
    },
    provider_message_id: String,
    error: String,
    started_at: Date,
    accepted_at: Date,
    finalized_at: Date,
  },
  { timestamps: true },
);

DeliveryAttemptSchema.index({ brand: 1, state: 1, updatedAt: 1 });

attachBrandGuard(DeliveryAttemptSchema, 'DeliveryAttempt');

export type DeliveryAttemptDoc = InferSchemaType<typeof DeliveryAttemptSchema>;
export const DeliveryAttempt: Model<DeliveryAttemptDoc> = model<DeliveryAttemptDoc>(
  'DeliveryAttempt',
  DeliveryAttemptSchema,
);
