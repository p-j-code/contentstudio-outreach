import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * Outbound account.
 *
 * Identity (channel, identifier, persona, roles, caps) comes from config/accounts.yaml.
 * Runtime state (daily counter, last_used, status changes) lives here in Mongo.
 *
 * On startup, accounts are synced YAML → Mongo (upsert), preserving runtime fields.
 */
const AccountSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },

    /** Matches the key in accounts.yaml, e.g. 'wa_official' */
    account_key: { type: String, required: true },

    channel: { type: String, required: true, index: true },
    persona: {
      type: String,
      required: true,
      index: true,
    },

    /** Phone number ID for WA, handle for IG, email address for email */
    identifier: { type: String, required: true },
    display_name: { type: String, required: true },

    /** Role tags from YAML — used for intent/stage matching during selection */
    roles: { type: [String], default: [] },

    // === Capacity ===
    daily_cap: { type: Number, default: 0 },           // WA + email total
    daily_cap_dm: { type: Number },                    // IG DM cap
    daily_cap_comments: { type: Number },              // IG comment cap

    working_hours: {
      start: String,                                    // "10:00"
      end: String,                                      // "20:00"
      tz: String,                                       // "Asia/Kolkata"
    },

    sequence_timing_days: { type: [Number], default: [] },

    // === Warmup (for cold email, IG, etc) ===
    warmup_curve: {
      week_1: Number,
      week_2: Number,
      week_3: Number,
      week_4_plus: Number,
    },
    /** When this account started warming. Used to compute current week's effective cap. */
    warming_started_at: Date,

    // === Runtime state (preserved across restarts) ===
    current_daily_count: { type: Number, default: 0 },
    current_daily_reset_at: { type: Date, default: () => new Date() },
    total_sent_lifetime: { type: Number, default: 0 },

    status: {
      type: String,
      enum: ['active', 'warming_up', 'paused', 'blocked', 'sunset'],
      default: 'active',
      index: true,
    },
    warming_up_until: Date,
    paused_reason: String,
    blocked_reason: String,

    last_used_at: { type: Date, index: true },
  },
  { timestamps: true }
);

// brand-fronted: brand-scoped account-selection read.
AccountSchema.index({ brand: 1, channel: 1, status: 1, persona: 1 });
// Account keys are tenant-local. The brand migration deliberately preserves
// the legacy global `account_key_1` unique until --drop-account-key is supplied,
// but this is the durable replacement it builds before removing that gate.
AccountSchema.index({ brand: 1, account_key: 1 }, { unique: true });

attachBrandGuard(AccountSchema, 'Account');

export type AccountDoc = InferSchemaType<typeof AccountSchema>;
export const Account: Model<AccountDoc> = model<AccountDoc>('Account', AccountSchema);
