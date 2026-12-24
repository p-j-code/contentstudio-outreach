/**
 * Cross-source identity resolution.
 *
 * Exact-identifier dedup (dedup.ts) catches the same handle/phone/email/site.
 * But the same shop found on IG ("Lakeside Bakers") and GMaps ("Lakeside Bakers
 * Pvt Ltd", different phone) slips through and creates a duplicate lead. This
 * adds a fuzzy second pass: normalize names (strip bakery boilerplate,
 * punctuation, legal suffixes), then match within the same city/area using token
 * Jaccard similarity. A confident match means "merge as another sighting" rather
 * than "create new".
 *
 * Conservative by design: requires same city AND a high token-overlap threshold,
 * so we don't merge two genuinely different shops. Below the threshold we return
 * null and the caller creates a new lead.
 */

import { Lead } from '../db/models/lead.js';
import { config } from '../config/loader.js';
import type { CandidateLead } from './types.js';
import type { Types } from 'mongoose';

const BOILERPLATE = new Set([
  'bakers', 'baker', 'bakery', 'bakeries', 'bakes', 'bakehouse',
  'bread', 'breads', 'cake', 'cakes', 'confectioners', 'confectionery',
  'pvt', 'ltd', 'limited', 'private', 'llp', 'co', 'company', 'and', 'the', 'sons', 'bros', 'brothers',
]);

export interface IdentityMatch {
  lead_id: Types.ObjectId;
  score: number;
  matched_name: string;
}

/** Normalize a business name to a comparable token set. */
export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !BOILERPLATE.has(t));
}

export function normalizedName(name: string): string {
  return nameTokens(name).join(' ');
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function threshold(): number {
  return config().agent.discovery?.identity_resolution?.min_similarity ?? 0.6;
}

export function identityEnabled(): boolean {
  return config().agent.discovery?.identity_resolution?.enabled !== false;
}

/**
 * Find an existing Lead that is very likely the same business as `candidate`,
 * within the same city. Returns the best match above threshold, else null.
 * Scoped to the candidate's city to bound the scan and avoid cross-city merges.
 *
 * `brand` (brand scoping) additionally scopes the candidate pool
 * to that brand when supplied — without it, a same-city, similarly-named
 * business belonging to a DIFFERENT brand could be fuzzy-matched and merged
 * as "another sighting" of the wrong brand's lead. Optional and omitted by
 * default so existing single-brand callers/tests are unaffected; the
 * discovery worker always supplies it (see jobs/workers/discovery.ts).
 */
export async function findIdentityMatch(
  candidate: CandidateLead,
  brand?: string,
): Promise<IdentityMatch | null> {
  if (!identityEnabled()) return null;
  const city = candidate.geo?.city;
  if (!city || !candidate.business_name) return null;

  const candTokens = nameTokens(candidate.business_name);
  if (candTokens.length === 0) return null;

  // Candidate pool: same city, not deleted. City is indexed-ish via geo.city;
  // at small/medium lead volumes this scan is fine. Tighten with a text index if needed.
  const pool = await Lead.find({ ...(brand && { brand }), 'geo.city': city, deleted_at: null })
    .select('business_name geo.area')
    .lean();

  const minSim = threshold();
  let best: IdentityMatch | null = null;
  for (const lead of pool) {
    if (!lead.business_name) continue;
    let score = jaccard(candTokens, nameTokens(lead.business_name));
    // Small bonus when areas also match (disambiguates same-name shops across areas).
    const candArea = candidate.geo?.area?.toLowerCase();
    const leadArea = (lead.geo as { area?: string } | undefined)?.area?.toLowerCase();
    if (candArea && leadArea && candArea === leadArea) score = Math.min(1, score + 0.1);
    if (score >= minSim && (!best || score > best.score)) {
      best = { lead_id: lead._id as Types.ObjectId, score: Math.round(score * 100) / 100, matched_name: lead.business_name };
    }
  }
  return best;
}
