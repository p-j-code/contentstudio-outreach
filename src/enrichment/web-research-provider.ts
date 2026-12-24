/**
 * Deep-research enrichment provider (`lead_profile_from_web`).
 *
 * Fills the gap the rest of the pipeline assumes exists: actually RESEARCHING a
 * lead instead of scoring it from the thin signals a listing carries. Runs BEFORE icp_scorer so the score reflects real findings.
 *
 * What it does:
 *   1. Gathers research text — fetches the lead's website (homepage + a few
 *      common pages, best-effort, timeout-bounded, behind the SSRF guard).
 *   2. One AI extraction pass (task 'enrichment_summary', cheap model per config)
 *      turns that text into STRUCTURED insight: retailer-vs-wholesale, physical
 *      store count, product focus, decision-maker, contactable channels, and —
 *      most useful for outreach — detected_pains the sales stage can open on.
 *   3. Returns partial LeadEnrichment: fill-if-missing for channels/owner/geo,
 *      NEW signal keys, and the full structured blob under
 *      enrichment_data.web_research (authoritative — the ICP scorer prefers it).
 *
 * Robustness:
 *   - applicable() gates on having something to research AND not having researched
 *     recently (staleness window) → idempotent + no re-spend on every re-run.
 *   - Skips entirely in mock mode (mock_enrichment handles that path).
 *   - Every fetch is timeout-bounded and failures are swallowed; a dead website
 *     never blocks scoring. Hard inability to research → ok:false (soft), so the
 *     worker continues to the ICP scorer.
 */

import type {
  EnrichmentProvider,
  EnrichmentResult,
  LeadEnrichment,
  LeadHydrated,
} from './types.js';
import { aiClient } from '../conversation/ai-client.js';
import { defaultBrand } from '../config/brand.js';
import { withinLeadBudget } from './budget.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { normalizeUrl, checkHostnameSafe, hasMxRecord } from './url-guard.js';
import { isValidIndianPhone, normalizePhone } from './channel-validator.js';

const log = createLogger('enrichment:web-research');

// Test seam (lets tests replace the network).
let webFetch: typeof fetch = fetch;
export function __setWebFetch(f: typeof fetch): void {
  webFetch = f;
}

// Re-export SSRF guard seams so tests/unit/ssrf-guard.test.mjs import path stays stable.
export { __isBlockedHost, __normalizeUrl } from './url-guard.js';

/** Conservative per-call cost estimate in INR for the enrichment_summary task.
 *  Covers the most expensive provider in the fallback chain (Sonnet ~7k+700 tokens). */
const ENRICHMENT_CALL_ESTIMATE_INR = 3;

const STALENESS_DAYS = 30;
const PER_FETCH_TIMEOUT_MS = 8000;
const MAX_PAGES = 4;
const MAX_TEXT_CHARS = 7000; // cap fed to the LLM
const COMMON_PATHS = ['', '/about', '/about-us', '/contact', '/store-locator', '/stores'];

interface WebResearch {
  is_bakery: boolean;
  business_summary: string;
  estimated_store_count: number | null;
  has_physical_store: boolean;
  celebration_focus: boolean;
  festival_campaigns: boolean;
  wholesale_only: boolean;
  online_only: boolean;
  product_focus: string[];
  owner_or_decision_maker: string | null;
  detected_pains: string[];
  contact_email: string | null;
  contact_phone: string | null;
  city: string | null;
  area: string | null;
  confidence: number; // 0..1
}

export const webResearchProvider: EnrichmentProvider = {
  name: 'lead_profile_from_web',

  applicable(lead: LeadHydrated): boolean {
    if (env().AI_PROVIDER_MODE === 'mock') return false; // mock_enrichment owns that path
    if (config().agent.enrichment?.web_research?.enabled === false) return false;

    // Need something to research.
    const ch = (lead.channels ?? {}) as { website?: string };
    const hasWebsite = typeof ch.website === 'string' && ch.website.length > 0;
    if (!hasWebsite) return false;

    // Staleness: don't re-research within the window.
    const prev = (lead.enrichment_data as { web_research?: { researched_at?: string } } | undefined)
      ?.web_research?.researched_at;
    if (prev) {
      const ageDays = (Date.now() - new Date(prev).getTime()) / (24 * 60 * 60 * 1000);
      if (ageDays < (config().agent.enrichment?.web_research?.staleness_days ?? STALENESS_DAYS)) {
        return false;
      }
    }
    return true;
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const budget = await withinLeadBudget(String(lead._id), ENRICHMENT_CALL_ESTIMATE_INR);
    if (!budget.ok) {
      return { provider: this.name, ok: false, error: `lead_budget_exceeded:${budget.spent}/${budget.cap}` };
    }
    const ch = (lead.channels ?? {}) as {
      website?: string;
      whatsapp?: { number?: string };
      email?: { address?: string };
    };
    const website = ch.website;

    // ---- 1. Gather research text ----
    const sources: string[] = [];
    let webText = '';
    let pagesFetched: FetchedPage[] = [];
    if (website) {
      const fetched = await fetchSiteText(website);
      webText = fetched.text;
      sources.push(...fetched.fetched);
      pagesFetched = fetched.pages;
    }
    const researchText = webText ? `WEBSITE CONTENT:
${webText}`.slice(0, MAX_TEXT_CHARS) : '';

    if (researchText.trim().length < 80) {
      return { provider: this.name, ok: false, error: 'no_research_text' };
    }

    // ---- 2. AI extraction ----
    let parsed: WebResearch;
    let cost_inr = 0;
    try {
      const result = await aiClient().call({
        task: 'enrichment_summary',
        // brand of the lead being researched (directly in scope here).
        brand: lead.brand ?? defaultBrand(),
        system: EXTRACTION_SYSTEM,
        user: `Business name: ${lead.business_name ?? 'unknown'}\nKnown city: ${
          (lead.geo as { city?: string } | undefined)?.city ?? 'unknown'
        }\n\n${researchText}`,
        max_tokens: 700,
        temperature: 0,
        lead_id: String(lead._id),
      });
      cost_inr = result.cost_inr ?? 0;
      const extracted = extractJson(result.text ?? '');
      if (!extracted) {
        return { provider: this.name, ok: false, error: 'extraction_parse_failed' };
      }
      parsed = normalize(extracted);
    } catch (err) {
      // Soft failure — let the ICP scorer still run on existing signals.
      return { provider: this.name, ok: false, error: `ai_call_failed: ${(err as Error).message}` };
    }

    // ---- 3. Map to LeadEnrichment ----
    const updates: LeadEnrichment = {};

    // Fill-if-missing contact + identity.
    if (parsed.owner_or_decision_maker) updates.owner_name = parsed.owner_or_decision_maker;

    // Phone: previously parsed but discarded — fill channels.whatsapp.number
    // when the lead has none yet. channel_validator (runs next in the pipeline)
    // verifies it before it counts toward `contactable`.
    const phoneBackfill = computePhoneBackfill(ch.whatsapp?.number, parsed.contact_phone);
    if (phoneBackfill) {
      updates.channels = { ...(updates.channels ?? {}), whatsapp: phoneBackfill };
    }

    // Email: prefer what the AI extraction parsed out of the research text. If
    // that came up empty and the lead still has no email (the common gmaps
    // case — Places API never returns one), fall back to reading the pages we
    // already fetched (SSRF-guarded, no second fetch) for a published address,
    // MX-validated before we trust it. If that also finds nothing, mark the
    // lead explicitly so readiness/routing stop waiting on an email that will
    // never arrive.
    let emailUnavailable = false;
    if (parsed.contact_email) {
      updates.channels = { ...(updates.channels ?? {}), email: { address: parsed.contact_email.toLowerCase() } };
    } else if (!ch.email?.address && website) {
      const fallbackEmail = await findWebsiteEmailFallback(pagesFetched);
      if (fallbackEmail) {
        updates.channels = { ...(updates.channels ?? {}), email: { address: fallbackEmail } };
      } else {
        emailUnavailable = true;
      }
    }

    if (parsed.city || parsed.area) {
      updates.geo = {
        ...(parsed.city ? { city: parsed.city } : {}),
        ...(parsed.area ? { area: parsed.area } : {}),
      };
    }

    // Signals: emit the keys we learned. The worker's merge fills only absent
    // keys; the authoritative copy lives in enrichment_data.web_research, which
    // the ICP scorer prefers over optimistic discovery guesses.
    const signals: NonNullable<LeadEnrichment['signals']> & Record<string, unknown> = {};
    if (website) signals.has_website = true;
    if (parsed.celebration_focus) signals.celebration_focus = true;
    if (parsed.festival_campaigns) signals.festival_campaigns = true;
    if (parsed.estimated_store_count != null) signals.estimated_store_count = parsed.estimated_store_count;
    if (parsed.detected_pains.length > 0) signals.detected_pains = parsed.detected_pains;
    // Negative hints (mirror config.icp.signals_negative).
    if (parsed.wholesale_only) (signals as Record<string, unknown>).wholesale_only_hint = true;
    if (parsed.online_only) (signals as Record<string, unknown>).online_only_hint = true;
    if (!parsed.is_bakery)
      (signals as Record<string, unknown>).non_bakery_primary_hint = true;
    if (emailUnavailable) signals.email_unavailable = true;
    if (Object.keys(signals).length > 0) updates.signals = signals;

    // Authoritative structured findings (preserved by the patched mergeIntoLead).
    updates.enrichment_data = {
      web_research: {
        ...parsed,
        sources_fetched: sources,
        researched_at: new Date().toISOString(),
        cost_inr,
      },
    };

    log.info(
      {
        lead_id: String(lead._id),
        retailer: parsed.is_bakery,
        stores: parsed.estimated_store_count,
        pains: parsed.detected_pains.length,
        cost_inr,
        sources: sources.length,
      },
      'Web research complete',
    );

    return { provider: this.name, ok: true, updates };
  },
};

// ============================================================
// Research-text gathering
// ============================================================

/** A page fetched by fetchSiteText, raw HTML retained for email-lookup fallback
 *  (htmlToText strips mailto: hrefs, so plain-text extraction can't see them). */
interface FetchedPage {
  url: string;
  path: string;
  html: string;
}

/** Fetch a site's homepage + a few common pages, best-effort, return stripped text. */
async function fetchSiteText(rawUrl: string): Promise<{ text: string; fetched: string[]; pages: FetchedPage[] }> {
  const base = normalizeUrl(rawUrl);
  if (!base) return { text: '', fetched: [], pages: [] };
  const fetched: string[] = [];
  const chunks: string[] = [];
  const pages: FetchedPage[] = [];

  for (const path of COMMON_PATHS) {
    if (fetched.length >= MAX_PAGES) break;
    const url = path ? safeJoin(base, path) : base;
    if (!url) continue;
    const html = await fetchWithTimeout(url);
    if (!html) continue;
    const text = htmlToText(html);
    if (text.length > 40) {
      chunks.push(`[${path || '/'}] ${text}`);
      fetched.push(url);
      pages.push({ url, path, html });
    }
  }
  return { text: chunks.join('\n').slice(0, MAX_TEXT_CHARS), fetched, pages };
}

async function fetchWithTimeout(url: string): Promise<string | null> {
  // DNS pre-resolution check — catches public hostnames resolving to private IPs.
  // url is already normalizeUrl'd by fetchSiteText so the scheme/literal-IP guard
  // has already passed; this adds the DNS-resolution layer.
  const hostname = new URL(url).hostname;
  if (!await checkHostnameSafe(hostname)) return null;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), PER_FETCH_TIMEOUT_MS);
  try {
    const res = await webFetch(url, {
      signal: controller.signal,
      redirect: 'manual',
      headers: { 'user-agent': 'ContentStudioOutreach/1.0 (+https://acme.example)' },
    });
    // Treat ALL redirects as fetch failures — we do not follow them.
    // 'opaqueredirect' type has status 0 in the Fetch; 3xx is the HTTP status.
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) return null;
    if (!res.ok) return null;
    const ctype = res.headers.get('content-type') ?? '';
    if (!ctype.includes('text/html') && !ctype.includes('text/plain')) return null;
    return await res.text();
  } catch {
    return null; // timeout / DNS / TLS — swallow, a dead site is not fatal
  } finally {
    clearTimeout(t);
  }
}

/** Crude but dependency-free HTML → text: drop scripts/styles/tags, collapse ws. */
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

// ============================================================
// Extraction prompt + parsing
// ============================================================

const EXTRACTION_SYSTEM = `You research bakeries for a B2B sales pipeline selling software to independent BAKERIES in India.
Read the provided website content and extract a structured profile. Be conservative: if something is not evident, use null / false / empty array — never guess.

Respond with ONLY a JSON object (no prose, no markdown fences) matching exactly:
{
  "is_bakery": boolean,        // sells baked goods to end consumers (not purely wholesale/factory/non-bakery)
  "business_summary": string,            // 1-2 sentences
  "estimated_store_count": number|null,  // physical retail outlets, if stated/inferable
  "has_physical_store": boolean,
  "celebration_focus": boolean,
  "festival_campaigns": boolean,         // runs festival/seasonal campaigns (Diwali, Christmas, etc.)
  "wholesale_only": boolean,
  "online_only": boolean,                // no physical presence
  "product_focus": string[],             // e.g. ["bread","cakes","celebration cakes","eggless cakes"]
  "owner_or_decision_maker": string|null,
  "detected_pains": string[],            // sales-relevant gaps, e.g. "no online catalog", "manual WhatsApp orders", "no e-commerce", "outdated website", "no loyalty program"
  "contact_email": string|null,
  "contact_phone": string|null,
  "city": string|null,
  "area": string|null,
  "confidence": number                   // 0..1 overall confidence in this profile
}`;

function extractJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  // Tolerate accidental fences or surrounding prose: grab the first {...} block.
  const fenced = text.replace(/```json|```/g, '');
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalize(o: Record<string, unknown>): WebResearch {
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean) : [];
  const bool = (v: unknown): boolean => v === true;
  const numOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;
  const strOrNull = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;

  return {
    is_bakery: bool(o.is_bakery),
    business_summary: strOrNull(o.business_summary) ?? '',
    estimated_store_count: numOrNull(o.estimated_store_count),
    has_physical_store: bool(o.has_physical_store),
    celebration_focus: bool(o.celebration_focus),
    festival_campaigns: bool(o.festival_campaigns),
    wholesale_only: bool(o.wholesale_only),
    online_only: bool(o.online_only),
    product_focus: arr(o.product_focus),
    owner_or_decision_maker: strOrNull(o.owner_or_decision_maker),
    detected_pains: arr(o.detected_pains),
    contact_email: strOrNull(o.contact_email),
    contact_phone: strOrNull(o.contact_phone),
    city: strOrNull(o.city),
    area: strOrNull(o.area),
    confidence: typeof o.confidence === 'number' ? Math.min(1, Math.max(0, o.confidence)) : 0.5,
  };
}

// ============================================================
// URL helpers
// ============================================================

// isBlockedHost and normalizeUrl live in url-guard.ts (shared with channel-validator).

function safeJoin(base: string, path: string): string | null {
  try {
    return new URL(path, base).toString();
  } catch {
    return null;
  }
}

// ============================================================
// Phone backfill
// ============================================================

/** Pure: decide whether to backfill a web-research-parsed phone number into
 *  channels.whatsapp.number. Fill-if-missing (never overwrites an existing
 *  number) and only accepts values that pass Indian-mobile validation —
 *  mirrors channel_validator's isValidIndianPhone/normalizePhone so a garbage
 *  LLM extraction never lands in the lead's contact channel. */
export function computePhoneBackfill(
  existingNumber: string | undefined,
  parsedPhone: string | null,
): { number: string } | null {
  if (existingNumber) return null;
  if (!parsedPhone || !isValidIndianPhone(parsedPhone)) return null;
  return { number: normalizePhone(parsedPhone) };
}

// ============================================================
// Website email-lookup fallback
// ============================================================

/** Domains/patterns a found email must never resolve to — tracking pixels,
 *  CMS boilerplate, placeholder addresses commonly present in page markup. */
const EMAIL_JUNK_PATTERN = /(sentry\.io|wixpress\.com|example\.com|godaddy\.com|schema\.org|w3\.org|gstatic\.com|googleapis\.com|placeholder|yourdomain|\.(?:png|jpe?g|gif|svg|webp)$)/i;

/** Extract a plausible published email from raw (unstripped) HTML — preferring
 *  an explicit `mailto:` link over a bare in-text match, since the former is
 *  an unambiguous "contact us at" signal while the latter can be noise. */
export function extractEmailFromHtml(html: string): string | null {
  const mailto = html.match(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);
  if (mailto?.[1] && !EMAIL_JUNK_PATTERN.test(mailto[1])) return mailto[1].toLowerCase();

  const generic = html.match(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/);
  if (generic?.[0] && !EMAIL_JUNK_PATTERN.test(generic[0])) return generic[0].toLowerCase();

  return null;
}

/** /contact-first ordering — a published address is most likely to live there. */
function orderPagesForEmailLookup(pages: FetchedPage[]): FetchedPage[] {
  return [...pages].sort((a, b) => Number(!a.path.includes('contact')) - Number(!b.path.includes('contact')));
}

/**
 * Website email fallback for leads with no email (the common gmaps
 * case — Places API never returns one). Scans the pages already fetched by
 * fetchSiteText via the SSRF-guarded fetchWithTimeout (no second fetch),
 * preferring /contact, and MX-validates the candidate's domain before
 * accepting it — a domain with no MX record can't receive mail, so it's
 * almost certainly a false positive rather than a real contact channel.
 */
export async function findWebsiteEmailFallback(pages: FetchedPage[]): Promise<string | null> {
  for (const page of orderPagesForEmailLookup(pages)) {
    const candidate = extractEmailFromHtml(page.html);
    if (!candidate) continue;
    const domain = candidate.split('@')[1];
    if (domain && (await hasMxRecord(domain))) return candidate;
  }
  return null;
}
