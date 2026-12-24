import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

const BanditCreditSchema = new Schema(
  {
    conversation_id: { type: Schema.Types.ObjectId, required: true, index: true },
    intent_key: { type: String, required: true },
    variant_letter: { type: String, required: true },
    quality_score_at_credit: { type: Number, required: true },
    credited_at: { type: Date, required: true },
    // Audit-only brand stamp, recovered from the outbound Message at
    // credit time. NOT part of the unique key: a conversation_id belongs to one
    // lead → one brand, so {conversation_id,intent_key,variant_letter} is already
    // brand-unique transitively. Optional/no default — never required.
    brand: { type: String },
  },
  { timestamps: false },
);

// Unique key is intentionally brand-LESS — it is already brand-unique
// transitively via conversation_id. Do NOT add brand here (no index migration).
BanditCreditSchema.index(
  { conversation_id: 1, intent_key: 1, variant_letter: 1 },
  { unique: true },
);

export type BanditCreditDoc = InferSchemaType<typeof BanditCreditSchema>;
export const BanditCredit: Model<BanditCreditDoc> = model<BanditCreditDoc>(
  'BanditCredit',
  BanditCreditSchema,
);
