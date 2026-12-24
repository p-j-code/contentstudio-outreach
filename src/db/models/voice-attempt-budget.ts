import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One rolling-window attempt ledger per (brand, lead). A reserved entry is a
 * short lease held while the caller completes the last pre-provider checks; a
 * settled entry represents an authorized real-provider handoff. The array is
 * compacted on every reservation, so it stays bounded by the configured cap.
 */
const VoiceAttemptEntrySchema = new Schema(
  {
    token: { type: String, required: true },
    state: { type: String, enum: ['reserved', 'settled'], required: true },
    reserved_at: { type: Date, required: true },
    lease_expires_at: Date,
    settled_at: Date,
  },
  { _id: false },
);

const VoiceAttemptBudgetSchema = new Schema(
  {
    brand: { type: String, required: true, default: () => defaultBrand() },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    attempts: { type: [VoiceAttemptEntrySchema], default: [] },
  },
  { timestamps: true },
);

// The unique document is the serialization point for distributed reservations.
VoiceAttemptBudgetSchema.index({ brand: 1, lead_id: 1 }, { unique: true });

attachBrandGuard(VoiceAttemptBudgetSchema, 'VoiceAttemptBudget');

export type VoiceAttemptBudgetDoc = InferSchemaType<typeof VoiceAttemptBudgetSchema>;
export const VoiceAttemptBudget: Model<VoiceAttemptBudgetDoc> = model<VoiceAttemptBudgetDoc>(
  'VoiceAttemptBudget',
  VoiceAttemptBudgetSchema,
);
