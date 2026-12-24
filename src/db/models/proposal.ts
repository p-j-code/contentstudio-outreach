import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';
import { PROPOSAL_TIERS } from '../../conversation/proposal-schema.js';

/**
 * One record per AI-generated pricing proposal. Mirrors
 * conversation-score.ts's brand/withBrand pattern exactly.
 *
 * `tier`'s enum is imported from proposal-schema.ts's PROPOSAL_TIERS so the
 * DB-layer enum can never drift from the Zod schema that validated it
 * (mirrors CallLog importing VOICE_CALL_OUTCOMES from voice-schema.ts).
 */
const ProposalSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document at
     *  insert time via defaultBrand(). Optional (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation', index: true },

    tier: { type: String, enum: PROPOSAL_TIERS as unknown as string[], required: true },
    line_items: {
      type: [
        {
          description: { type: String, required: true },
          amount_inr: { type: Number, required: true },
        },
      ],
      required: true,
    },
    total_price_inr: { type: Number, required: true },
    terms: { type: String, required: true },
    validity_days: { type: Number, required: true },

    status: {
      type: String,
      enum: ['draft', 'approved', 'sent'],
      default: 'draft',
      index: true,
    },

    /** Links to the outbound Message this proposal was routed to approval as
     *  (createProposalDraft in proposal-generator.ts). Absent only in the
     *  pathological case where generation succeeded but draft creation threw. */
    message_id: { type: Schema.Types.ObjectId, ref: 'Message' },

    /** price-guard mismatches found in the generated body, if any (
     *  "a wrong price is caught, never silently sent"). Empty/absent = clean. */
    price_mismatches: { type: [String], default: undefined },

    ai_cost_inr: Number,
    ai_model: String,

    /** Razorpay Payment Link tied to this proposal. Absent until
     *  createPaymentLink() runs — `id`/`short_url` come straight from Razorpay's
     *  Payment Links API response (or the deterministic mock in local/no-keys),
     *  never invented here. `amount_inr` is always `total_price_inr` above — the
     *  link is never independently priced (src/close/payment-link.ts). */
    payment_link: {
      id: String,
      short_url: String,
      amount_inr: Number,
      status: {
        type: String,
        enum: ['created', 'paid', 'expired', 'cancelled'],
        default: 'created',
      },
    },
  },
  { timestamps: true },
);

// brand-fronted: brand-scoped proposal reads (status queue, lead history).
ProposalSchema.index({ brand: 1, lead_id: 1, createdAt: -1 });
ProposalSchema.index({ brand: 1, status: 1, createdAt: -1 });

attachBrandGuard(ProposalSchema, 'Proposal');

export type ProposalDoc = InferSchemaType<typeof ProposalSchema>;
export const Proposal: Model<ProposalDoc> = model<ProposalDoc>('Proposal', ProposalSchema);
