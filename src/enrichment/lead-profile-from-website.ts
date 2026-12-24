/**
 * Website profile enricher (`lead_profile_from_website`).
 *
 * Parses a lead's own website (already discovered by an earlier provider —
 * `channels.website`) for business_name, owner_name, geo, and a store-count
 * signal, using parse5 (html-dom.ts) for HTML parsing. Runs AFTER webResearchProvider
 * (needs `channels.website` to already be populated by that provider or an
 * earlier one) and BEFORE icpScorerProvider (feeds `signals.has_website` /
 * `signals.estimated_store_count`, which the scorer consumes).
 *
 * Deliberately AI-free: everything here is deterministic DOM/text parsing, so
 * unlike webResearchProvider/igProfileEnricherProvider there is no mock-mode
 * skip and no external credential gate — `applicable()` only needs
 * `channels.website` to be populated.
 *
 * SSRF: every fetch (homepage + any discovered About/Contact link) goes
 * through the SAME guard sequence web-research-provider.ts uses — normalizeUrl
 * (scheme + literal-IP block), checkHostnameSafe (DNS-resolution block), and
 * redirect:'manual' (never follow a redirect to a private target). Links
 * discovered inside the fetched HTML are re-validated through normalizeUrl
 * before being followed — a page can't launder the guard by linking off-host.
 */

import type {
  EnrichmentProvider,
  EnrichmentResult,
  LeadEnrichment,
  LeadHydrated,
} from './types.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { parseHtml, type HtmlPage } from './html-dom.js';
import { normalizeUrl, checkHostnameSafe } from './url-guard.js';

const log = createLogger('enrichment:website-profile');

// Test seam — mirrors web-research-provider.ts's __setWebFetch.
let webFetch: typeof fetch = fetch;
export function __setWebFetch(f: typeof fetch): void {
  webFetch = f;
}

const STALENESS_DAYS = 30;
const PER_FETCH_TIMEOUT_MS = 8000;
const MAX_PAGES = 3; // homepage + about + contact, best-effort
const MAX_STORE_COUNT = 50; // sanity cap, mirrors icp-scorer's MAX_STORE_COUNT

const ABOUT_LINK_RE = /about/i;
const CONTACT_LINK_RE = /contact/i;
// Keyword match is case-insensitive; the captured name itself is matched
// case-SENSITIVELY (proper-noun capitalization) as a separate pass — a
// single /i regex would let lowercase filler words ("has been") satisfy the
// `[A-Z]` class in the name group too.
const OWNER_KEYWORD_RE = /\b(?:owner|founder|proprietor|managing director|director)\b\s*[:-]?\s*/i;
const OWNER_NAME_RE = /^([A-Z][A-Za-z.']+(?:\s+[A-Z][A-Za-z.']+){0,3})/;
const PIN_RE = /\b\d{6}\b/g;

// Common Indian cities/states — used as anchors to pull a best-effort geo
// guess out of unstructured contact/footer text. Not exhaustive; absence of a
// match is not a failure (geo is best-effort per acceptance criteria).
const KNOWN_CITIES = [
  'Mumbai', 'Navi Mumbai', 'Thane', 'Pune', 'Nagpur', 'Nashik',
  'New Delhi', 'Delhi', 'Bengaluru', 'Bangalore', 'Chennai', 'Kolkata',
  'Hyderabad', 'Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Jaipur',
  'Coimbatore', 'Indore', 'Bhopal', 'Lucknow', 'Kanpur', 'Varanasi',
  'Agra', 'Amritsar', 'Ludhiana', 'Chandigarh', 'Patna', 'Kochi',
  'Visakhapatnam',
];
const KNOWN_STATES = [
  'Maharashtra', 'Gujarat', 'Rajasthan', 'Karnataka', 'Tamil Nadu',
  'West Bengal', 'Telangana', 'Uttar Pradesh', 'Madhya Pradesh', 'Punjab',
  'Kerala', 'Andhra Pradesh', 'Haryana', 'Bihar', 'Delhi',
];

export const websiteProfileEnricherProvider: EnrichmentProvider = {
  name: 'lead_profile_from_website',

  applicable(lead: LeadHydrated): boolean {
    if (config().agent.enrichment?.website_profile?.enabled === false) return false;

    const ch = (lead.channels ?? {}) as { website?: string };
    if (!ch.website || !ch.website.trim()) return false;

    const prev = (lead.enrichment_data as { website_profile?: { researched_at?: string } } | undefined)
      ?.website_profile?.researched_at;
    if (prev) {
      const ageDays = (Date.now() - new Date(prev).getTime()) / (24 * 60 * 60 * 1000);
      if (ageDays < (config().agent.enrichment?.website_profile?.staleness_days ?? STALENESS_DAYS)) {
        return false;
      }
    }
    return true;
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const ch = (lead.channels ?? {}) as { website?: string };
    const website = ch.website;
    if (!website) return { provider: this.name, ok: false, error: 'no_website' };

    const base = normalizeUrl(website);
    if (!base) return { provider: this.name, ok: false, error: 'invalid_or_blocked_url' };

    const homepageHtml = await fetchHtml(base);
    if (!homepageHtml) {
      log.info({ lead_id: String(lead._id), website: base }, 'Website unreachable or non-HTML — skipping');
      return { provider: this.name, ok: false, error: 'fetch_failed' };
    }

    const fetched = [base];
    const page = parseHtml(homepageHtml);
    const htmlsForText: string[] = [homepageHtml];

    // Best-effort About page fetch (owner_name source).
    const aboutUrl = findLink(page, base, ABOUT_LINK_RE);
    if (aboutUrl && fetched.length < MAX_PAGES) {
      const aboutHtml = await fetchHtml(aboutUrl);
      if (aboutHtml) {
        fetched.push(aboutUrl);
        htmlsForText.push(aboutHtml);
      }
    }

    // Best-effort Contact page fetch (geo/store-count source).
    const contactUrl = findLink(page, base, CONTACT_LINK_RE);
    if (contactUrl && contactUrl !== aboutUrl && fetched.length < MAX_PAGES) {
      const contactHtml = await fetchHtml(contactUrl);
      if (contactHtml) {
        fetched.push(contactUrl);
        htmlsForText.push(contactHtml);
      }
    }

    const business_name = extractBusinessName(page);
    const owner_name = extractOwnerName(htmlsForText);
    const geo = extractGeo(htmlsForText);
    const estimated_store_count = extractStoreCount(htmlsForText);

    const updates: LeadEnrichment = {
      ...(business_name && { business_name }),
      ...(owner_name && { owner_name }),
      ...(geo && { geo }),
      signals: {
        has_website: true,
        ...(estimated_store_count != null && { estimated_store_count }),
      },
      enrichment_data: {
        website_profile: {
          business_name: business_name ?? null,
          owner_name: owner_name ?? null,
          geo: geo ?? null,
          estimated_store_count: estimated_store_count ?? null,
          pages_fetched: fetched,
          researched_at: new Date().toISOString(),
        },
      },
    };

    log.info(
      {
        lead_id: String(lead._id),
        business_name,
        owner_name,
        geo,
        estimated_store_count,
        pages_fetched: fetched.length,
      },
      'Website profile enrichment complete',
    );

    return { provider: this.name, ok: true, updates };
  },
};

// ============================================================
// SSRF-guarded fetch (mirrors web-research-provider.ts's fetchWithTimeout)
// ============================================================

async function fetchHtml(url: string): Promise<string | null> {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!(await checkHostnameSafe(hostname))) return null;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), PER_FETCH_TIMEOUT_MS);
  try {
    const res = await webFetch(url, {
      signal: controller.signal,
      redirect: 'manual',
      headers: { 'user-agent': 'ContentStudioOutreach/1.0 (+https://acme.example)' },
    });
    // Treat ALL redirects as fetch failures — we do not follow them.
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) return null;
    if (!res.ok) return null;
    const ctype = res.headers.get('content-type') ?? '';
    if (!ctype.includes('text/html')) return null; // non-HTML (PDF, image, etc.) — degrade
    return await res.text();
  } catch {
    return null; // timeout / DNS / TLS / connection-refused — swallow, never throw
  } finally {
    clearTimeout(t);
  }
}

// ============================================================
// Link discovery
// ============================================================

function findLink(page: HtmlPage, base: string, keywordRe: RegExp): string | null {
  for (const link of page.links()) {
    if (!link.href) continue;
    if (!keywordRe.test(link.href) && !keywordRe.test(link.text())) continue;
    const resolved = resolveAndGuard(link.href, base);
    if (resolved) return resolved;
  }
  return null;
}

/** Resolve a possibly-relative href against base, then re-run it through the
 *  SAME SSRF guard applied to the initial fetch — a page can't link its way
 *  off-host to a private target and have this provider follow it unchecked. */
function resolveAndGuard(href: string, base: string): string | null {
  try {
    const abs = new URL(href, base).toString();
    return normalizeUrl(abs);
  } catch {
    return null;
  }
}

// ============================================================
// Extraction
// ============================================================

function extractBusinessName(page: HtmlPage): string | undefined {
  const ogSiteName = page.metaProperty('og:site_name')?.trim();
  if (ogSiteName) return ogSiteName;
  const ogTitle = page.metaProperty('og:title')?.trim();
  if (ogTitle) return cleanTitle(ogTitle);
  const title = page.title()?.trim();
  if (title) return cleanTitle(title);
  return undefined;
}

function cleanTitle(t: string): string {
  return t.split(/[|\-–—]/)[0]!.trim();
}

/** Best-effort: absence of a match is not a failure. */
function extractOwnerName(htmls: string[]): string | undefined {
  for (const html of htmls) {
    const text = htmlToText(html);
    const keywordMatch = OWNER_KEYWORD_RE.exec(text);
    if (!keywordMatch) continue;
    const rest = text.slice(keywordMatch.index + keywordMatch[0].length);
    const nameMatch = OWNER_NAME_RE.exec(rest);
    const name = nameMatch?.[1]?.trim();
    if (name && name.split(/\s+/).length <= 4) return name;
  }
  return undefined;
}

/** Best-effort geo guess: find a known city name in the fetched text, take the
 *  comma-separated segment just before it as `area`, and any known state name
 *  present anywhere in the same text as `state`. */
function extractGeo(htmls: string[]): { city?: string; area?: string; state?: string } | undefined {
  for (const html of htmls) {
    const text = htmlToText(html);
    for (const city of KNOWN_CITIES) {
      const re = new RegExp(`\\b${escapeRegExp(city)}\\b`, 'i');
      const m = re.exec(text);
      if (!m) continue;

      // Area guess: the last 1-2 words immediately before the city, trimmed
      // of the separating comma — e.g. "...Stores Market Road, Pune" → "Market Road".
      const before = text.slice(Math.max(0, m.index - 60), m.index).replace(/,\s*$/, '').trim();
      const areaWords = before.split(/\s+/).filter(Boolean).slice(-2);
      const area = areaWords.length > 0 && areaWords.every((w) => /^[A-Z]/.test(w)) ? areaWords.join(' ') : undefined;
      const state = KNOWN_STATES.find((s) => new RegExp(`\\b${escapeRegExp(s)}\\b`, 'i').test(text));

      return {
        city,
        ...(area && { area }),
        ...(state && { state }),
      };
    }
  }
  return undefined;
}

/** Proxy for "count of store-locator-style entries": distinct 6-digit Indian
 *  PIN codes found across the fetched pages (each physical outlet's address
 *  block carries its own PIN). Best-effort — absence is not a failure. */
function extractStoreCount(htmls: string[]): number | undefined {
  const pins = new Set<string>();
  for (const html of htmls) {
    const text = htmlToText(html);
    for (const m of text.matchAll(PIN_RE)) pins.add(m[0]);
  }
  if (pins.size === 0) return undefined;
  return Math.min(pins.size, MAX_STORE_COUNT);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Crude but dependency-free HTML → text: drop scripts/styles/tags, collapse ws.
 *  Mirrors web-research-provider.ts's htmlToText. */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
