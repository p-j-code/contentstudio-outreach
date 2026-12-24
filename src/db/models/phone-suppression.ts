import { Schema, model, Types, type InferSchemaType, type Model } from 'mongoose';

/**
 * The reasons a number lands on the SINGLE global phone-suppression list.
 *   - opt_out       — inbound STOP / unsubscribe on WhatsApp (orchestrator opt-out capture)
 *   - dnd_registry  — flagged by the DND-registry scrub (India NDNC stand-in)
 *   - voice_opt_out — a `do_not_call` outcome spoken mid-call on the voice channel
 * All three feed ONE list, checked by isPhoneSuppressed() on EVERY channel, so a
 * suppression captured on one channel (e.g. voice) blocks every other (WhatsApp,
 * email-adjacent phone reuse) — there is no per-channel suppression list.
 */
export const PHONE_SUPPRESSION_SOURCES = ['opt_out', 'dnd_registry', 'voice_opt_out'] as const;
export type PhoneSuppressionSource = (typeof PHONE_SUPPRESSION_SOURCES)[number];

const PhoneSuppressionSchema = new Schema(
  {
    // Normalized: digits only (E.164 without the leading +).
    // e.g. '+91 00000 10001' → '910000010001'
    number: { type: String, required: true, unique: true },
    source: {
      type: String,
      required: true,
      enum: PHONE_SUPPRESSION_SOURCES,
    },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: false },
  },
  { timestamps: true },
);

export type PhoneSuppressionDoc = InferSchemaType<typeof PhoneSuppressionSchema>;
export const PhoneSuppression: Model<PhoneSuppressionDoc> =
  model<PhoneSuppressionDoc>('PhoneSuppression', PhoneSuppressionSchema);

/**
 * True when `number` (any format — E.164, spaced, etc.) is on the global
 * phone suppression list (opt-out). Normalizes to digits-only to match how
 * numbers are stored (see schema comment above). The single suppression check
 * for WhatsApp — used by the dispatch recipient resolver, the channel
 * selector, and opt-in capture so a suppressed number can never be offered,
 * sent to, or silently re-opted-in, even across duplicate lead docs sharing
 * one number. Mirrors isEmailSuppressed() in email-suppression.ts.
 */
export async function isPhoneSuppressed(number: string): Promise<boolean> {
  const norm = number.replace(/\D/g, '');
  if (!norm) return false;
  return (await PhoneSuppression.exists({ number: norm })) !== null;
}

/**
 * Upsert `number` onto the global phone-suppression list — the ONE insert path
 * for phone suppression, mirroring EmailSuppression's upsert. Every caller
 * (WhatsApp opt-out capture in orchestrator.ts, the voice `do_not_call` outcome,
 * a future DND-registry backfill) routes through here so there is a single list
 * and a single write shape; do NOT hand-roll a parallel PhoneSuppression.updateOne
 * elsewhere. Normalizes to digits-only to match how numbers are stored (schema
 * comment above). Idempotent (upsert on the unique `number`); returns false for an
 * empty/garbage number (nothing suppressed).
 */
export async function suppressPhone(
  number: string,
  source: PhoneSuppressionSource,
  lead_id?: Types.ObjectId | string,
): Promise<boolean> {
  const norm = number.replace(/\D/g, '');
  if (!norm) return false;
  await PhoneSuppression.updateOne(
    { number: norm },
    { $set: { number: norm, source, ...(lead_id ? { lead_id } : {}) } },
    { upsert: true },
  );
  return true;
}
