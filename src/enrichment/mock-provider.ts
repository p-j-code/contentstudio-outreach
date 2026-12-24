/**
 * Mock enrichment provider.
 *
 * Used when AI_PROVIDER_MODE=mock OR no real enrichment providers are configured.
 * Fills plausible-but-deterministic data so the pipeline can be exercised
 * end-to-end without external API access.
 *
 * Output is deterministic by lead identifier — same lead always gets the same
 * fake data across runs (helpful for testing).
 */

import { createHash } from 'node:crypto';
import type { EnrichmentProvider, EnrichmentResult, LeadEnrichment, LeadHydrated } from "./types.js";
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('enrichment:mock');

const PUNE_AREAS = [
  'Viman Nagar',
  'Aundh',
  'Baner',
  'Hadapsar',
  'Wakad',
  'Baner',
  'Market Road',
];

const BUSINESS_PATTERNS = [
  'Bakers',
  'Breads & Cakes',
  'Bread House',
  'Cake Studio',
  'Sons',
  'Group',
];

const OWNER_NAMES = ['Kulkarni', 'Patel', 'Sharma', 'Verma', 'Mehta', 'Shah', 'Gupta', 'Singh'];

export const mockEnrichmentProvider: EnrichmentProvider = {
  name: 'mock_enrichment',

  applicable(lead: LeadHydrated): boolean {
    // Only run when AI is in mock mode (this provider is the dev/test fallback)
    return env().AI_PROVIDER_MODE === 'mock';
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const seed = hashSeed(String(lead._id));
    const updates: LeadEnrichment = {};

    // Business name (only if not already real-looking)
    if (!lead.business_name || lead.business_name.startsWith('Unknown')) {
      const ownerLast = OWNER_NAMES[seed % OWNER_NAMES.length];
      const pattern = BUSINESS_PATTERNS[(seed >>> 3) % BUSINESS_PATTERNS.length];
      updates.business_name = `${ownerLast} ${pattern}`;
    }

    // Owner name
    if (!lead.owner_name) {
      const first = ['Rajesh', 'Amit', 'Vikram', 'Anil', 'Priya', 'Nikhil'][(seed >>> 4) % 6];
      updates.owner_name = first;
    }

    // Geo — always Pune-area (target market)
    if (!lead.geo?.city) {
      updates.geo = {
        city: 'Pune',
        area: PUNE_AREAS[(seed >>> 5) % PUNE_AREAS.length],
        state: 'Maharashtra',
      };
    }

    // Signals — deterministic from seed but varied across leads
    const es = (lead.signals ?? {}) as {
      has_website?: boolean;
      ig_active?: boolean;
      celebration_focus?: boolean;
      festival_campaigns?: boolean;
      estimated_store_count?: number;
    };
    updates.signals = {
      has_website: es.has_website ?? seed % 2 === 0,
      ig_active: es.ig_active ?? seed % 3 !== 0, // most are IG-active
      celebration_focus: es.celebration_focus ?? seed % 4 === 0, // 25% celebration cakes
      festival_campaigns: es.festival_campaigns ?? seed % 3 === 0,
      estimated_store_count: es.estimated_store_count ?? ((seed >>> 6) % 5) + 1,
    };

    log.info(
      {
        lead_id: String(lead._id),
        business: updates.business_name,
        area: updates.geo?.area,
        signals: updates.signals,
      },
      'Mock enrichment applied'
    );

    return { provider: this.name, ok: true, updates };
  },
};

function hashSeed(s: string): number {
  const h = createHash('sha256').update(s).digest();
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}
