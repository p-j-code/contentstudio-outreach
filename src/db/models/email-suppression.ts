import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

const EmailSuppressionSchema = new Schema(
  {
    address: { type: String, required: true, unique: true, lowercase: true, trim: true },
    source: { type: String, required: true, enum: ['unsubscribe_link', 'hard_bounce', 'complaint', 'soft_bounce_threshold'] },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: false },
  },
  { timestamps: true },
);

export type EmailSuppressionDoc = InferSchemaType<typeof EmailSuppressionSchema>;
export const EmailSuppression: Model<EmailSuppressionDoc> =
  model<EmailSuppressionDoc>('EmailSuppression', EmailSuppressionSchema);

/**
 * True when `address` is on the global email suppression list (unsubscribe,
 * hard bounce, complaint). Normalizes to lowercase/trim to match how addresses
 * are stored. The single pre-send suppression check for email — used by the
 * dispatch recipient resolver so a suppressed address can never be sent to,
 * even across duplicate lead docs sharing one address.
 */
export async function isEmailSuppressed(address: string): Promise<boolean> {
  const norm = address.toLowerCase().trim();
  if (!norm) return false;
  return (await EmailSuppression.exists({ address: norm })) !== null;
}
