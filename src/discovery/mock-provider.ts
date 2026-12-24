/**
 * Mock discovery provider.
 *
 * Returns deterministic, plausible-looking bakery candidates for
 * the requested geo. Used when AI_PROVIDER_MODE=mock OR when no real provider
 * is configured for the requested source.
 *
 * Each call produces consistent output for a given (geo, max_results) seed —
 * so testing flows give repeatable lead sets across runs.
 *
 * Output candidates lack real contact info; phones/handles use clearly-fake
 * formats so they can't accidentally trigger real outbound (also guarded by
 * dry-run + whitelist at the dispatch layer).
 */

import { createHash } from 'node:crypto';
import type { DiscoveryProvider, DiscoveryQuery, DiscoveryResult, CandidateLead } from './types.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('discovery:mock');

const FAMILY_NAMES = [
  'Kulkarni', 'Patel', 'Sharma', 'Verma', 'Mehta', 'Shah', 'Gupta', 'Singh',
  'Joshi', 'Desai', 'Iyer', 'Reddy', 'Nair', 'Bhat', 'Rao',
];

const SUFFIXES = [
  'Bakers',
  'Breads & Cakes',
  'Bread House',
  'Cake Studio',
  'Sons',
  'Group',
  'Heritage',
  'Boutique',
];

const FIRST_NAMES = [
  'Rajesh', 'Amit', 'Vikram', 'Anil', 'Priya', 'Nikhil', 'Suresh', 'Manoj',
  'Pooja', 'Deepak', 'Ravi', 'Kavita', 'Arjun', 'Meera',
];

const PUNE_AREAS = [
  'Viman Nagar', 'Aundh', 'Baner', 'Hadapsar', 'Wakad',
  'Baner', 'Market Road', 'Kharadi', 'Koregaon Park', 'Kothrud',
];

export const mockDiscoveryProvider: DiscoveryProvider = {
  name: 'mock_discovery',
  source: 'mock',

  available(): boolean {
    return env().AI_PROVIDER_MODE === 'mock';
  },

  async discover(query: DiscoveryQuery): Promise<DiscoveryResult> {
    const maxResults = Math.min(query.max_results ?? 10, 30);
    const baseSeed = hashSeed(`${query.geo.city}:${query.geo.area ?? '*'}:${maxResults}`);

    const candidates: CandidateLead[] = [];
    for (let i = 0; i < maxResults; i++) {
      const seed = baseSeed + i;
      const familyIdx = seed % FAMILY_NAMES.length;
      const suffixIdx = (seed >>> 3) % SUFFIXES.length;
      const firstNameIdx = (seed >>> 5) % FIRST_NAMES.length;

      const family = FAMILY_NAMES[familyIdx]!;
      const suffix = SUFFIXES[suffixIdx]!;
      const ownerFirst = FIRST_NAMES[firstNameIdx]!;

      // Deterministic but unique-feeling per candidate. The number starts with 0
      // after +91, which no Indian phone number does, so it can't reach anyone.
      const phoneTail = (1000000 + (seed % 9000000)).toString();
      const handle = `sample_${family.toLowerCase()}_${suffix.split(/\s+/)[0]!.toLowerCase()}_${(seed % 99) + 1}`;
      const areaIdx = query.geo.area
        ? PUNE_AREAS.indexOf(query.geo.area)
        : (seed >>> 7) % PUNE_AREAS.length;
      const area = areaIdx >= 0 ? PUNE_AREAS[areaIdx]! : PUNE_AREAS[0]!;

      const storeCount = ((seed >>> 9) % 5) + 1;
      const hasWebsite = seed % 2 === 0;
      const igActive = seed % 3 !== 0;

      const candidate: CandidateLead = {
        source: 'mock',
        business_name: `${family} ${suffix}`,
        owner_name: ownerFirst,
        channels: {
          whatsapp: { number: `+91000${phoneTail}` },
          instagram: { handle, followers: 500 + ((seed >>> 4) % 50000) },
          ...(hasWebsite && {
            website: `https://${family.toLowerCase()}${suffix.split(/\s+/)[0]!.toLowerCase()}.example`,
          }),
        },
        geo: {
          city: query.geo.city,
          area,
          state: query.geo.state ?? 'Maharashtra',
        },
        signals: {
          has_website: hasWebsite,
          ig_active: igActive,
          celebration_focus: seed % 4 === 0,
          festival_campaigns: seed % 3 === 0,
          estimated_store_count: storeCount,
        },
        source_metadata: {
          mock_seed: seed,
          generated_at: new Date().toISOString(),
        },
      };

      candidates.push(candidate);
    }

    log.info(
      { count: candidates.length, geo: query.geo, max: maxResults },
      'Mock discovery generated candidates'
    );

    return {
      provider: this.name,
      ok: true,
      candidates,
      cost_inr: 0,
    };
  },
};

function hashSeed(s: string): number {
  const h = createHash('sha256').update(s).digest();
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}
