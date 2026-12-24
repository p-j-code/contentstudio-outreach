/**
 * Google Places details enricher (`lead_profile_from_gmaps_details`,
 *).
 *
 * For leads discovered via `gmaps` (which stamp `source_metadata.place_id` —
 * see `mapPlaceToCandidate` in src/discovery/gmaps-provider.ts), calls the
 * Places Details (New) endpoint for that single place to fill verified geo
 * coordinates (`geo.lat`/`geo.lng` — NOT returned by Text Search, the only
 * genuinely new data this call adds), `channels.website` (fallback safety
 * net — Text Search usually already set this at discovery time), and
 * rating-derived signals (`signals.google_rating`/`google_rating_count`).
 *
 * CREDENTIAL: reuses GOOGLE_PLACES_API_KEY — the SAME key
 * src/discovery/gmaps-provider.ts already requires. No second credential.
 *
 * No-ops cleanly (never throws) for any lead without a `place_id` — i.e.
 * every non-gmaps lead, and any gmaps lead predating this field.
 *
 * MODE SPLIT (mirrors lead-profile-from-instagram.ts's `available()`-gated
 * pattern): `applicable()` bypasses the credential requirement in mock mode
 * (never require a real key for unit tests) and `enrich()` takes a pure,
 * hash-seeded synthetic-details branch — zero network calls. In live mode
 * with no key, `applicable()` returns false — skipped, not fabricated.
 *
 * Runs alongside lead_profile_from_ig/lead_profile_from_website — after
 * lead_profile_from_web, before channel_validator/icp_scorer.
 */

import type {
  EnrichmentProvider,
  EnrichmentResult,
  LeadEnrichment,
  LeadHydrated,
} from './types.js';
import { config } from '../config/loader.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { withinLeadBudget } from './budget.js';
import { createHash } from 'node:crypto';

const log = createLogger('enrichment:gmaps-details');

// Test-only seam — mirrors gmaps-provider.ts's __setGmapsFetch. DO NOT call
// from production code.
let gmapsDetailsFetch: typeof fetch = fetch;
export function __setGmapsDetailsFetch(f: typeof fetch): void {
  gmapsDetailsFetch = f;
}

const STALENESS_DAYS = 30;
const TIMEOUT_MS = 12000;
const DETAILS_URL = 'https://places.googleapis.com/v1/places';
const FIELD_MASK = 'id,location,websiteUri,rating,userRatingCount';
/** Places Details (New) — location+website+rating fields tier. Approx INR. */
const DETAILS_COST_INR = 0.85;

interface PlaceDetails {
  lat?: number;
  lng?: number;
  website?: string;
  rating?: number;
  rating_count?: number;
}

export const gmapsDetailsEnricherProvider: EnrichmentProvider & { available(): boolean } = {
  name: 'lead_profile_from_gmaps_details',

  /** True when the shared Places credential (discovery's GOOGLE_PLACES_API_KEY) is present. */
  available(): boolean {
    return Boolean(env().GOOGLE_PLACES_API_KEY);
  },

  applicable(lead: LeadHydrated): boolean {
    if (config().agent.enrichment?.gmaps_details?.enabled === false) return false;
    const placeId = gmapsPlaceId(lead);
    if (!placeId) return false;

    const mock = env().AI_PROVIDER_MODE === 'mock';
    // Live mode requires the real credential; mock mode contributes
    // deterministic output regardless (never requires a real key for tests).
    if (!mock && !this.available()) return false;

    const prev = (lead.enrichment_data as { gmaps_details?: { researched_at?: string } } | undefined)
      ?.gmaps_details?.researched_at;
    if (prev) {
      const ageDays = (Date.now() - new Date(prev).getTime()) / (24 * 60 * 60 * 1000);
      if (ageDays < (config().agent.enrichment?.gmaps_details?.staleness_days ?? STALENESS_DAYS)) {
        return false;
      }
    }
    return true;
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const placeId = gmapsPlaceId(lead);
    if (!placeId) return { provider: this.name, ok: false, error: 'no_place_id' };

    const budget = await withinLeadBudget(String(lead._id), DETAILS_COST_INR);
    if (!budget.ok) {
      return { provider: this.name, ok: false, error: `lead_budget_exceeded:${budget.spent}/${budget.cap}` };
    }

    let details: PlaceDetails | null;
    if (this.available()) {
      try {
        details = await fetchPlaceDetails(placeId);
      } catch (err) {
        log.warn({ lead_id: String(lead._id), place_id: placeId, err: (err as Error).message }, 'Places details fetch failed');
        return { provider: this.name, ok: false, error: `places_fetch_failed: ${(err as Error).message}` };
      }
    } else {
      details = buildMockDetails(placeId);
    }

    if (!details) {
      log.info({ lead_id: String(lead._id), place_id: placeId }, 'Place details unavailable — skipping');
      return { provider: this.name, ok: false, error: 'place_details_unavailable' };
    }

    const updates: LeadEnrichment = {
      ...((details.lat !== undefined && details.lng !== undefined) && {
        geo: { lat: details.lat, lng: details.lng },
      }),
      ...(details.website && { channels: { website: details.website } }),
      signals: {
        ...(details.rating !== undefined && { google_rating: details.rating }),
        ...(details.rating_count !== undefined && { google_rating_count: details.rating_count }),
      },
      enrichment_data: {
        gmaps_details: {
          place_id: placeId,
          lat: details.lat ?? null,
          lng: details.lng ?? null,
          rating: details.rating ?? null,
          rating_count: details.rating_count ?? null,
          researched_at: new Date().toISOString(),
          cost_inr: this.available() ? DETAILS_COST_INR : 0,
        },
      },
    };

    log.info(
      { lead_id: String(lead._id), place_id: placeId, lat: details.lat, lng: details.lng, rating: details.rating },
      'Places details enrichment complete',
    );

    return { provider: this.name, ok: true, updates };
  },
};

// ============================================================
// place_id resolution
// ============================================================

function gmapsPlaceId(lead: LeadHydrated): string | null {
  const sm = (lead.source_metadata ?? {}) as Record<string, unknown>;
  const placeId = sm.place_id;
  return typeof placeId === 'string' && placeId.trim() ? placeId.trim() : null;
}

// ============================================================
// Live-mode Places Details fetch (injectable — see __setGmapsDetailsFetch)
// ============================================================

interface PlaceDetailsResponse {
  id?: string;
  location?: { latitude?: number; longitude?: number };
  websiteUri?: string;
  rating?: number;
  userRatingCount?: number;
  error?: { code?: number; message?: string; status?: string };
}

async function fetchPlaceDetails(placeId: string): Promise<PlaceDetails | null> {
  const apiKey = env().GOOGLE_PLACES_API_KEY!;
  const url = `${DETAILS_URL}/${encodeURIComponent(placeId)}`;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await gmapsDetailsFetch(url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': FIELD_MASK,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(t);
  }

  const data = (await res.json()) as PlaceDetailsResponse;
  if (!res.ok || data.error) {
    throw new Error(`places_${data.error?.status ?? res.status}`);
  }
  if (!data.id) return null;

  return {
    lat: data.location?.latitude,
    lng: data.location?.longitude,
    website: data.websiteUri,
    rating: data.rating,
    rating_count: data.userRatingCount,
  };
}

// ============================================================
// Mock-mode synthetic details (no GOOGLE_PLACES_API_KEY, AI_PROVIDER_MODE=mock)
// ============================================================

// Roughly the Pune area — plausible-looking jitter, not real geocoding.
const MOCK_LAT_BASE = 18.5204;
const MOCK_LNG_BASE = 73.8567;

/** Deterministic: same place_id always yields the same synthetic details. */
function buildMockDetails(placeId: string): PlaceDetails {
  const seed = hashSeed(placeId);
  return {
    lat: MOCK_LAT_BASE + ((seed % 2000) - 1000) / 10_000,
    lng: MOCK_LNG_BASE + (((seed >>> 4) % 2000) - 1000) / 10_000,
    rating: Math.round((3.5 + (seed % 15) / 10) * 10) / 10,
    rating_count: 10 + (seed % 490),
  };
}

function hashSeed(s: string): number {
  const h = createHash('sha256').update(s).digest();
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}
