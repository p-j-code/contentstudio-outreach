import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One row per (brand, channel, period). The persisted ledger behind
 * `outreach.channel_caps` — the per-CHANNEL send ceiling, distinct from the
 * per-ACCOUNT `daily_cap` in accounts.yaml and from the env-global
 * `agent.daily_send_cap`.
 *
 * Why a channel-level counter is not derivable from the account counters:
 * two WhatsApp accounts with `daily_cap: 2` each permit 4 WA sends a day, and
 * the env cap can't express "2 on WhatsApp but 40 on email" because it is one
 * number across every channel. This row is the only place that ceiling lives.
 *
 * Written ONLY through src/engagement/channel-caps.ts, which owns the atomic
 * reserve/release — mirroring the rule that `account-selector.ts` solely owns
 * the Account daily counter.
 */
const ChannelSendCounterSchema = new Schema(
  {
    /** Tenant/brand discriminator. Caps are per brand: one brand
     *  exhausting WhatsApp must never throttle another. */
    brand: { type: String, default: () => defaultBrand(), index: true },
    /** ChannelKind — 'email' | 'whatsapp' | 'instagram' | 'voice' | 'sms'.
     *  Deliberately a bare String, not an enum: ChannelKind widened to `string`
     * and a new adapter must not need a migration here. */
    channel: { type: String, required: true },
    period_kind: { type: String, enum: ['day', 'week'], required: true },
    /** IST boundary instant (midnight IST / Monday-midnight IST) as UTC. */
    period_start: { type: Date, required: true },
    count: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

// The admission CAS filters on exactly this key — unique so two concurrent
// first-sends of a period can't each insert their own row and double the cap.
ChannelSendCounterSchema.index(
  { brand: 1, channel: 1, period_kind: 1, period_start: 1 },
  { unique: true },
);

// Self-cleaning: a period row is dead weight once its window is long past.
// 90 days keeps enough history for a "why did we stall on the 3rd?" answer.
ChannelSendCounterSchema.index({ period_start: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

attachBrandGuard(ChannelSendCounterSchema, 'ChannelSendCounter');

export type ChannelSendCounterDoc = InferSchemaType<typeof ChannelSendCounterSchema>;
export const ChannelSendCounter: Model<ChannelSendCounterDoc> = model<ChannelSendCounterDoc>(
  'ChannelSendCounter',
  ChannelSendCounterSchema,
);
