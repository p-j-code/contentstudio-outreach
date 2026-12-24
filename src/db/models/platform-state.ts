import { Schema, model, type InferSchemaType, type Model } from 'mongoose';

/**
 * Local mirror of Meta's asynchronously-changing platform state.
 *
 * One document per entity, upserted from BOTH webhook events (push) and the
 * hourly reconcile job (pull). Last-write-wins by `state_updated_at` — the
 * timestamp of the originating event, NOT the Mongo write time — so a stale
 * reconcile can never clobber a fresher webhook (or vice-versa).
 *
 * Three entity types share one collection (mirrors the single-model-per-
 * collection convention in conversation-score.ts), discriminated by
 * `entity_type` + keyed by `entity_key`:
 *
 *   template      entity_key = `${name}/${language}`
 *                 status (APPROVED/REJECTED/PENDING/PAUSED/DISABLED/LIMIT_EXCEEDED),
 *                 category, quality_rating, reason
 *   phone_number  entity_key = phone_number_id
 *                 quality_rating (GREEN/YELLOW/RED), messaging_limit_tier,
 *                 status (CONNECTED/...), name_status, flagged, restrictions[]
 *   waba          entity_key = waba_id
 *                 account_review_status, restrictions[]
 *
 * `canSend()` reads this collection on every outbound; it is never written from
 * the send path (read-only there). Writers are the platform-events worker and
 * the reconcile job only.
 */

export type PlatformEntityType = 'template' | 'phone_number' | 'waba';

export type TemplateStatus =
  | 'APPROVED'
  | 'REJECTED'
  | 'PENDING'
  | 'PAUSED'
  | 'DISABLED'
  | 'LIMIT_EXCEEDED'
  | 'UNKNOWN';

export type QualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

const RestrictionSchema = new Schema(
  {
    type: { type: String, required: true }, // e.g. RESTRICTED_BIZ_INITIATED_MESSAGING
    expiration: { type: Date }, // null/absent = indefinite
  },
  { _id: false },
);

const PlatformStateSchema = new Schema(
  {
    entity_type: {
      type: String,
      enum: ['template', 'phone_number', 'waba'],
      required: true,
      index: true,
    },
    /** Stable per-entity key. (type, key) is unique — see compound index below. */
    entity_key: { type: String, required: true },

    // ---- template ----
    name: { type: String },
    language: { type: String },
    status: { type: String }, // TemplateStatus
    category: { type: String }, // MARKETING / UTILITY / AUTHENTICATION
    reason: { type: String }, // rejection / pause reason, if any
    /** The template's components as Meta stores them (BODY/HEADER/FOOTER/BUTTONS).
     *  Captured by reconcile so we can diff + build an improved resubmission. */
    components: { type: Schema.Types.Mixed },

    // ---- template resubmit lifecycle (written by template-lifecycle, NOT by
    //      the LWW state path — these are our metadata, not Meta's) ----
    resubmit_attempts: { type: Number, default: 0 }, // how many fixes we've submitted for this template
    last_resubmitted_at: { type: Date },
    superseded_by: { type: String }, // name of the newer version submitted to replace this one
    /** A pending operator proposal awaiting `/platform submit`. Shape:
     *  { new_name, language, category, components, rationale, change_summary,
     *    appeal_recommendation, created_at } */
    pending_proposal: { type: Schema.Types.Mixed },
    /** Idempotency marker written before the Meta POST. Cleared by runBookkeeping
     *  on success or by the catch block on failure. If present on a subsequent
     *  call with the same new_name, we skip the POST and replay bookkeeping. */
    submit_in_flight: { type: Schema.Types.Mixed }, // { new_name: string; ts: Date } | absent

    // ---- phone_number ----
    phone_number_id: { type: String },
    messaging_limit_tier: { type: String }, // TIER_250 / TIER_1K / TIER_10K / ...
    name_status: { type: String }, // APPROVED / PENDING / ...
    flagged: { type: Boolean }, // true after a FLAGGED event, cleared by UNFLAGGED

    // ---- waba ----
    account_review_status: { type: String }, // APPROVED / PENDING / ...

    // ---- shared ----
    quality_rating: { type: String }, // QualityRating (templates carry one too)
    number_status: { type: String }, // CONNECTED / etc (phone_number connectivity)
    restrictions: { type: [RestrictionSchema], default: [] },

    /** Event time from Meta (webhook timestamp or reconcile run time). The
     *  last-write-wins comparator — NOT Mongo's `updatedAt`. */
    state_updated_at: { type: Date, required: true, index: true },

    /** Where the current value came from, for the dashboard + debugging. */
    source: { type: String, enum: ['webhook', 'reconcile'], required: true },
  },
  { timestamps: true },
);

// One document per (entity_type, entity_key). Upserts target this key.
PlatformStateSchema.index({ entity_type: 1, entity_key: 1 }, { unique: true });

export type PlatformStateDoc = InferSchemaType<typeof PlatformStateSchema>;
export const PlatformState: Model<PlatformStateDoc> = model<PlatformStateDoc>(
  'PlatformState',
  PlatformStateSchema,
);
