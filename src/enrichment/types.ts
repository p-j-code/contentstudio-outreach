/**
 * Enrichment provider interface.
 *
 * Each provider fetches/computes data for a specific subset of Lead fields.
 * Workers iterate through registered providers, merge their outputs,
 * and update the Lead document.
 *
 * Providers should:
 *   - Be idempotent (safe to call multiple times)
 *   - Never overwrite manually-entered fields (orchestration handles this)
 *   - Return partial updates only — don't return the whole Lead
 *   - Fail gracefully (errors don't block other providers)
 */

import type { HydratedDocument } from 'mongoose';
import type { LeadDoc } from '../db/models/lead.js';

export type LeadHydrated = HydratedDocument<LeadDoc>;

/**
 * Partial update to apply to a Lead. Only set fields you want to update;
 * leave others undefined.
 */
export type LeadEnrichment = {
  business_name?: string;
  owner_name?: string;
  geo?: {
    city?: string;
    area?: string;
    state?: string;
    /** Verified coordinates from Places Details, lead_profile_from_gmaps_details. */
    lat?: number;
    lng?: number;
  };
  channels?: {
    whatsapp?: { number?: string; verified?: boolean; opted_in?: boolean };
    instagram?: { handle?: string; followers?: number; last_post_date?: Date };
    email?: { address?: string; verified?: boolean };
    website?: string;
  };
  signals?: {
    has_website?: boolean;
    ig_active?: boolean;
    celebration_focus?: boolean;
    festival_campaigns?: boolean;
    estimated_store_count?: number;
    detected_pains?: string[];
    /** ≥1 working contact channel (set by channel_validator, consumed by icp_scorer). */
    contactable?: boolean;
    /** Set by web-research when the lead has no email and neither AI extraction
     *  nor the website fallback found one — an explicit "stop waiting on
     *  email for this lead" marker consumed by readiness/routing logic. */
    email_unavailable?: boolean;
    /** lead_profile_from_gmaps_details (Places Details rating fields). */
    google_rating?: number;
    google_rating_count?: number;
    /** llm_signal_extractor (Gemini Flash pass over gathered raw text). */
    custom_cake_specialist?: boolean;
    bread_focus_vs_cake?: 'bread_focus' | 'cake_focus' | 'mixed';
    target_demographic?: string;
  };
  icp_score?: number;
  tier?: 'A' | 'B' | 'C' | 'rejected';
  /** Engagement-gate updates (ICP scorer flips this based on tier + config). */
  engagement?: {
    review_status?: 'approved' | 'pending_review' | 'rejected';
    reviewed_at?: Date;
    reviewed_by?: string;
  };
  /** Free-form data the provider wants to preserve for itself or other providers */
  enrichment_data?: Record<string, unknown>;
};

export interface EnrichmentResult {
  provider: string;
  ok: boolean;
  updates?: LeadEnrichment;
  error?: string;
  /** Whether to short-circuit subsequent providers (e.g. lead identified as bot/spam) */
  stop?: boolean;
}

export interface EnrichmentProvider {
  /** Unique provider name (lowercase_snake) */
  readonly name: string;
  /**
   * Whether this provider is applicable for the given lead.
   * Cheap providers should be permissive; expensive providers can gate
   * on existing data (e.g. only run IG enricher if there's an IG handle).
   */
  applicable(lead: LeadHydrated): boolean;
  /** Do the enrichment work. Throw on hard failure; return ok:false for soft failure. */
  enrich(lead: LeadHydrated): Promise<EnrichmentResult>;
}
