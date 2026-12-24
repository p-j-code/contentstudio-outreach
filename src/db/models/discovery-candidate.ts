/**
 * DiscoveryCandidate — the candidate "bank".
 *
 * WHY THIS EXISTS
 * ---------------
 * A provider call costs the same whether the operator asked for 3 leads or 30, and
 * it usually returns more candidates than were requested. Without a bank that
 * surplus would be discarded after it had been paid for.
 *
 * The bank fixes that: every candidate a paid call returned is stored here.
 * `max_results` now governs how many we PROMOTE to Leads (i.e. surface for
 * review) per run; the rest wait in the bank. The next discovery call drains the
 * bank FIRST and only calls the provider again if the bank can't satisfy the request.
 *
 * COST ATTRIBUTION
 * ----------------
 * On promotion, the resulting Lead is credited to `origin_run_id` /
 * `origin_strategy` — the run that paid to find it — not the run that
 * drained the bank. This keeps cost-per-tier-A honest in src/discovery/ranker.ts:
 * the paid run gets credited with every lead it eventually
 * produced, and the cheap bank-draining run isn't falsely flattered as "free
 * leads".
 *
 * EXPIRY
 * ------
 * Listings go stale (numbers change, businesses close). Banked candidates
 * expire after `discovery.bank.ttl_days` (default 14) and are skipped on drain.
 * We expire by sweep (status flip) rather than Mongo TTL delete, so expired rows
 * remain for analytics on bank hit/miss rates.
 */

import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const DiscoveryCandidateSchema = new Schema(
  {
    /** Tenant/brand discriminator (brand scoping). Thunk default
     *  resolves per-document at insert time via defaultBrand(), mirroring every
     *  other brand-scoped model (Lead, DiscoveryRun, ...). Without this, two
     *  candidates from different brands that happen to share a contact
     *  identifier (phone/IG handle/email/website) could dedupe/merge against
     *  each other across brands. */
    brand: { type: String, default: () => defaultBrand(), index: true },

    // --- Denormalized dedup identifiers (indexed; mirror channels on the payload) ---
    ig_handle: { type: String, index: true },
    whatsapp_number: { type: String, index: true },
    email: { type: String, index: true },
    website: { type: String, index: true },

    // --- Routing / drain filters ---
    /** Which provider produced this candidate. A bank-first drain matches the
     *  source of the incoming /discover call (a gmaps call drains gmaps
     *  candidates). */
    source: { type: String, required: true, index: true },
    geo_city: { type: String, index: true },
    geo_area: { type: String },

    // --- The full CandidateLead payload, stored verbatim for later promotion ---
    candidate: { type: Schema.Types.Mixed, required: true },

    // --- Origin attribution: the run/strategy that PAID for this candidate ---
    origin_run_id: { type: Schema.Types.ObjectId, index: true },
    origin_source: { type: String },
    origin_strategy: { type: String },

    /** Verification annotation carried from the IG gate (business_type,
     *  confidence, geo_confidence, ...). Mixed because shape is provider-specific. */
    verification: { type: Schema.Types.Mixed },


    // --- Lifecycle ---
    status: {
      type: String,
      enum: ['banked', 'promoting', 'promoted', 'expired', 'duplicate'],
      default: 'banked',
      index: true,
    },
    banked_at: { type: Date, default: Date.now, index: true },
    promoted_at: Date,
    promoted_lead_id: { type: Schema.Types.ObjectId },
    expires_at: { type: Date, index: true },
  },
  { timestamps: true },
);

// Drain query: freshest *banked* candidates for a (source, geo_city).
DiscoveryCandidateSchema.index({ status: 1, source: 1, geo_city: 1, banked_at: -1 });
// Expiry sweep.
DiscoveryCandidateSchema.index({ status: 1, expires_at: 1 });
// Brand-scoped drain/dedup lookups.
DiscoveryCandidateSchema.index({ brand: 1, status: 1, source: 1, geo_city: 1, banked_at: -1 });

attachBrandGuard(DiscoveryCandidateSchema, 'DiscoveryCandidate');

export type DiscoveryCandidateDoc = InferSchemaType<typeof DiscoveryCandidateSchema>;
export const DiscoveryCandidate: Model<DiscoveryCandidateDoc> = model<DiscoveryCandidateDoc>(
  'DiscoveryCandidate',
  DiscoveryCandidateSchema,
);
