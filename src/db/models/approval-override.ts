import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

/**
 * Runtime per-approval-stage mode override.
 *
 * The approval_matrix.yaml is the static default; this collection lets the
 * auto-flip job (or an operator via /approval) promote a stage review→auto
 * (or revert it) without editing config. resolveApprovalMode consults an
 * in-memory cache of these rows — but kill_switch / shadow_mode / low-confidence
 * / high-value safety checks always win over an override.
 *
 * One row per (brand, stage) (compound unique). Absence of a row = use the
 * matrix default. brand is optional/defaulted per NFR-1 — the required:true
 * flip is explicitly out of scope until.
 */
const ApprovalOverrideSchema = new Schema(
  {
    brand: { type: String, index: true },
    stage: { type: String, required: true, index: true },
    mode: { type: String, enum: ['auto', 'review'], required: true },
    source: { type: String, enum: ['auto_flip', 'manual'], required: true, default: 'auto_flip' },
    set_by: String, // 'approval_autoflip' or 'tg:<username>'
    reason: String,
    // snapshot of the evidence at flip time (audit)
    consecutive_at_flip: Number,
    approval_rate_at_flip: Number,
    sample_at_flip: Number,
  },
  { timestamps: true },
);

// Compound unique per (brand, stage) — replaces the old single-field stage_1
// unique. brand is optional/defaulted; the compound still enforces one override
// row per brand+stage combination. Old stage_1 unique is dropped by
// migrate-add-brand.ts (STALE_UNIQUE_INDEXES entry, gated:false) before this
// index is built by buildBrandIndexes(), preventing E11000 on the live DB.
ApprovalOverrideSchema.index({ brand: 1, stage: 1 }, { unique: true });

export type ApprovalOverrideDoc = InferSchemaType<typeof ApprovalOverrideSchema>;
export const ApprovalOverride: Model<ApprovalOverrideDoc> = model<ApprovalOverrideDoc>(
  'ApprovalOverride',
  ApprovalOverrideSchema,
);
