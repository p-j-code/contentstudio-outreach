/**
 * Discovery provider interface.
 *
 * Each provider connects to a different lead source (Google Maps, Instagram
 * search, referrals, etc.) and returns candidate leads matching
 * an ICP query (geo + business type filters).
 *
 * Workers iterate providers, dedup candidates against existing Leads,
 * and persist new ones with source attribution. Each new Lead triggers
 * an enrichment job downstream.
 */

export type DiscoverySource =
  | 'gmaps'
  | 'referral'
  | 'manual'
  | 'mock';

export interface CandidateLead {
  /** Where this candidate was found */
  source: DiscoverySource;

  business_name: string;
  owner_name?: string;

  channels: {
    whatsapp?: { number: string; verified?: boolean };
    instagram?: { handle: string; followers?: number };
    email?: { address: string };
    website?: string;
  };

  geo?: {
    city?: string;
    area?: string;
    state?: string;
    pincode?: string;
  };

  /** Initial signals collected during discovery (e.g. has_website inferred from existence of website channel) */
  signals?: {
    has_website?: boolean;
    ig_active?: boolean;
    celebration_focus?: boolean;
    festival_campaigns?: boolean;
    estimated_store_count?: number;
    // Negative hints (mirror config.icp.signals_negative). Drive ICP deductions
    // in src/enrichment/icp-scorer.ts. Discovery providers populate these
    // optimistically based on bio/caption/category — enrichment may confirm or clear.
    wholesale_only_hint?: boolean;
    online_only_hint?: boolean;
    non_bakery_primary_hint?: boolean;
  };

  /** Provider-specific metadata (e.g. place_id, ig user_id) preserved for later enrichment */
  source_metadata?: Record<string, unknown>;
}

export interface DiscoveryQuery {
  /** Free-form ICP description, e.g. "bakery in Kothrud Pune" */
  description?: string;
  /** Geographic constraint */
  geo: {
    city: string;
    area?: string;
    state?: string;
    /** Center point + radius for radius-based searches */
    lat?: number;
    lng?: number;
    radius_km?: number;
  };
  /** Max number of candidates to return per provider */
  max_results?: number;
  /** Business type / category filter, e.g. ['bakery_retailer'] */
  categories?: string[];
}

export interface DiscoveryResult {
  provider: string;
  ok: boolean;
  candidates: CandidateLead[];
  error?: string;
  /** Approximate cost in INR for this call (for budget tracking) */
  cost_inr?: number;
  /** INR spent on the IG author-classification gate during this provider call (0 when absent/disabled). */
  verification_cost_inr?: number;
  /** Per-reason drop counts from the verification gate, keyed by reason string. */
  verification_dropped?: Record<string, number>;
  /** Batches that fell back to all-unsure during the verification gate (real-mode degradation). 0 when absent or disabled. */
  verification_degraded_batches?: number;
}

export interface DiscoveryProvider {
  /** Unique provider name (lowercase_snake) */
  readonly name: string;
  /** DiscoverySource this provider populates */
  readonly source: DiscoverySource;
  /** Whether this provider is configured & ready (e.g. has API keys) */
  available(): boolean;
  /** Execute discovery for the given query */
  discover(query: DiscoveryQuery): Promise<DiscoveryResult>;
}
