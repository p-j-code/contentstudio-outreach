/**
 * Google Maps / Places discovery provider.
 *
 * Migrated to **Places API (New) — Text Search**. The legacy Text Search +
 * per-result Place Details flow was retired by Google (legacy Places API can no
 * longer be enabled on new projects). Text Search (New) returns name, phone,
 * website, address components and rating in a SINGLE response, so the separate
 * Place Details call per result is no longer needed — cheaper and faster.
 *
 * Flow:
 *   1. Pick tonight's search term (see the category-rotation note below).
 *   2. POST places:searchText with a field mask, paginating via nextPageToken
 *      until we have at least `max_results` places (or hit the cost cap).
 *   3. Map EVERY place from the pages we fetched -> CandidateLead (source='gmaps').
 *      We deliberately do not truncate to `max_results` — see the note above the
 *      mapping loop.
 *
 * Auth: X-Goog-Api-Key header (GOOGLE_PLACES_API_KEY).
 * Cost: billed per request by field-mask tier. We request the contact fields
 *       (phone/website) once per page; pricing is per-call, not per-result.
 */

import type {
  DiscoveryProvider,
  DiscoveryQuery,
  DiscoveryResult,
  CandidateLead,
} from "./types.js";
import { createLogger } from "../utils/logger.js";
import { env } from "../utils/env.js";
import { config } from "../config/loader.js";
import { costCapReached } from "../jobs/workers/cost-rungs.js";

const log = createLogger("discovery:gmaps");

let gmapsFetch: typeof fetch = fetch;
export function __setGmapsFetch(f: typeof fetch): void {
  gmapsFetch = f;
}

const SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
// Field mask is REQUIRED on Text Search (New). Only request what we map below —
// extra fields raise the billing tier. These cover name/address/phone/website/
// rating + the id for dedup. `nextPageToken` must be requested to paginate.
const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.addressComponents",
  "places.nationalPhoneNumber",
  "places.internationalPhoneNumber",
  "places.websiteUri",
  "places.rating",
  "places.userRatingCount",
  "places.types",
  "places.googleMapsUri",
  "nextPageToken",
].join(",");
// Per-request cost (Text Search New, Pro tier w/ contact fields). Approx INR.
const SEARCH_COST_INR = 2.5;
const PAGE_SIZE = 20; // Text Search (New) max per page
const TIMEOUT_MS = 12000;
const DEFAULT_COST_CAP_INR = 50;

function costCapInr(): number {
  return config().agent.discovery?.cost_cap_inr_per_run ?? DEFAULT_COST_CAP_INR;
}

/** Places (New) signals quota exhaustion via HTTP 429 / RESOURCE_EXHAUSTED. */
function isQuotaExhausted(err: SearchTextResponse["error"]): boolean {
  return err?.code === 429 || err?.status === "RESOURCE_EXHAUSTED";
}

// ============================================================
// Nightly category rotation
// ============================================================
/**
 * WHY this lives at RUN time and not in the job payload:
 *
 * The nightly sweep registers ONE recurring BullMQ job per geo, and every run of
 * that job receives the same `data` payload until the server restarts (see
 * `registerCron` in src/jobs/scheduler.ts). The scheduler therefore CANNOT vary
 * `categories` per night. Before this rotation existed, that meant the byte-identical query
 * `"bakery in <Area>, <City>"` every single night: Google returned the
 * same page-1 places, every one was rejected downstream as a duplicate, and
 * lead supply flatlined after ~one night while still billing ~₹2.50/geo/night.
 * Silently — no error, no alert.
 *
 * So the term MUST be chosen here, inside discover(). Do NOT "simplify" this
 * back into the enqueued payload; it will silently stop rotating.
 */
const DEFAULT_CATEGORY_ROTATION = [
  "bakery",
  "bakers",
  "custom cakes",
  "bread shop",
  "cake shop",
  "pastry shop",
  "sourdough bakery",
  "eggless bakery",
  "cookie shop",
  "patisserie",
  "confectioner",
  "birthday cakes",
];

function categoryRotation(): string[] {
  const configured = config().agent.discovery?.gmaps?.category_rotation;
  const cleaned = (configured ?? []).map((c) => c.trim()).filter((c) => c.length > 0);
  // An empty/all-blank list in YAML must not zero out discovery — fall back.
  return cleaned.length > 0 ? cleaned : DEFAULT_CATEGORY_ROTATION;
}

/** FNV-1a 32-bit. Stable across processes and restarts (unlike a JS object hash
 *  or Math.random), which is what makes the rotation reproducible in tests. */
function localityHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Tonight's search term for `where`. Deterministic on purpose — no Math.random,
 * so a run is reproducible in tests and two workers handling the same geo on the
 * same night can't diverge onto different terms (and re-bill for it).
 *
 * The index mixes the IST day number with a hash of the locality so that
 * (a) consecutive nights hit DIFFERENT terms for a given geo, and (b) different
 * geos hit DIFFERENT terms on the same night — widening nightly coverage instead
 * of hammering one term across every area.
 *
 * Exported for tests.
 */
export function pickRotatedCategory(where: string, now: Date = new Date()): string {
  const list = categoryRotation();
  // IST day, not UTC: the index must roll over at IST midnight — an hour BEFORE
  // the 01:00 IST nightly cron fires — so one night maps to exactly one term.
  // A UTC day index would roll at 05:30 IST, i.e. mid-run-window.
  const istDay = Math.floor((now.getTime() + 5.5 * 3600_000) / 86_400_000);
  return list[(istDay + localityHash(where.toLowerCase())) % list.length]!;
}

export const gmapsDiscoveryProvider: DiscoveryProvider = {
  name: "gmaps_discovery",
  source: "gmaps",

  available(): boolean {
    return !!env().GOOGLE_PLACES_API_KEY;
  },

  async discover(query: DiscoveryQuery): Promise<DiscoveryResult> {
    const apiKey = env().GOOGLE_PLACES_API_KEY;
    if (!apiKey) {
      return {
        provider: this.name,
        ok: false,
        candidates: [],
        error: "missing_api_key",
      };
    }
    const maxResults = Math.min(query.max_results ?? 20, 60);
    const where = query.geo.area
      ? `${query.geo.area}, ${query.geo.city}`
      : query.geo.city;
    // An explicitly-supplied category (e.g. `/discover` with a category arg, or
    // a discovery_strategies recipe) always WINS — manual targeting must never
    // be silently overridden. Only the unattended nightly path, which can never
    // carry categories (fixed payload — see the rotation note above), falls
    // through to the rotation.
    const term = (query.categories?.[0] ?? pickRotatedCategory(where)).replace(
      /_/g,
      " ",
    );
    const textQuery = `${term} in ${where}`;

    let costInr = 0;
    let partialStopReason: string | undefined;
    const capInr = costCapInr();
    const candidates: CandidateLead[] = [];
    const seen = new Set<string>();
    try {
      const places: PlaceResult[] = [];
      let pageToken: string | undefined;
      // up to 3 pages = 60 results
      for (let page = 0; page < 3 && places.length < maxResults; page++) {
        // Hard per-run cost cap — stop BEFORE paying for another page once the
        // cap is reached. Whatever we already collected is still returned/persisted.
        if (costCapReached(costInr, capInr)) {
          partialStopReason = `cost_cap_reached (₹${costInr.toFixed(2)} ≥ ₹${capInr})`;
          log.warn({ where, term, cost_inr: costInr, cap_inr: capInr }, "Discovery cost cap reached — stopping early");
          break;
        }

        const body: SearchTextRequest = {
          textQuery,
          pageSize: PAGE_SIZE,
          languageCode: "en",
          regionCode: "IN",
        };
        if (pageToken) body.pageToken = pageToken;

        const data = await postJson<SearchTextResponse>(
          SEARCH_URL,
          body,
          apiKey,
        );

        if (!data || data.error) {
          const quotaExhausted = isQuotaExhausted(data?.error);
          const reason =
            data?.error?.status ?? data?.error?.message ?? "fetch_failed";
          if (quotaExhausted) {
            log.warn({ where, term, reason, cost_inr: costInr }, "Places API quota exhausted (429) — stopping early");
          }
          if (candidates.length === 0 && places.length === 0) {
            return {
              provider: this.name,
              ok: false,
              candidates: [],
              error: quotaExhausted ? `places_quota_exhausted:${reason}` : `places_error:${reason}`,
              cost_inr: costInr,
            };
          }
          partialStopReason = quotaExhausted ? `quota_exhausted:${reason}` : `places_error:${reason}`;
          break;
        }

        costInr += SEARCH_COST_INR;
        places.push(...(data.places ?? []));
        pageToken = data.nextPageToken;
        if (!pageToken) break;
        // New API tokens are usable almost immediately, but a brief pause avoids
        // an occasional INVALID_ARGUMENT on rapid succession.
        await sleep(1500);
      }

      // Return EVERY mapped place from the pages we actually fetched — do NOT
      // slice to maxResults. Billing is per REQUEST, not per result: a page
      // costs the same ₹2.50 whether we keep 10 of its 20 places or all 20.
      // The old `.slice(0, maxResults)` discarded ~half of every nightly page
      // (PAGE_SIZE=20 vs nightly max_results=10) that we had already paid for.
      // The worker banks the surplus (workers/discovery.ts PHASE B →
      // bankCandidates) and promotes only `remaining` of them, so no intake cap
      // is affected — the extras become free leads on later nights.
      for (const place of places) {
        const cand = mapPlaceToCandidate(place, query);
        if (!cand) continue;
        const key = place.id ?? cand.business_name;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(cand);
      }

      log.info(
        {
          where,
          term, // log the rotated term — this is how you spot a stuck rotation
          requested: maxResults,
          found: places.length,
          mapped: candidates.length, // may exceed `requested`; surplus is banked
          cost_inr: costInr,
          partial_stop_reason: partialStopReason,
        },
        "Places discovery complete",
      );
      // ok stays true on a partial stop (cap/quota) — whatever we collected is
      // real and gets persisted; `error` carries the reason for visibility
      // without the worker treating it as a failed run.
      return {
        provider: this.name,
        ok: true,
        candidates,
        cost_inr: costInr,
        ...(partialStopReason && { error: partialStopReason }),
      };
    } catch (err) {
      return {
        provider: this.name,
        ok: candidates.length > 0,
        candidates,
        error: `gmaps_threw: ${(err as Error).message}`,
        cost_inr: costInr,
      };
    }
  },
};

// ============================================================
// Mapping
// ============================================================
function mapPlaceToCandidate(
  place: PlaceResult,
  query: DiscoveryQuery,
): CandidateLead | null {
  const name = place.displayName?.text;
  if (!name) return null;

  const phoneRaw = place.internationalPhoneNumber ?? place.nationalPhoneNumber;
  const website = place.websiteUri;
  const { city, area, state } = parseAddressComponents(
    place.addressComponents,
    query,
  );

  const channels: CandidateLead["channels"] = {};
  if (phoneRaw && looksIndianMobile(phoneRaw)) {
    channels.whatsapp = { number: normalizeIndianPhone(phoneRaw) };
  }
  if (website) channels.website = website;

  // Skip uncontactable places — they'd only create un-dedupable noise.
  if (!channels.whatsapp && !channels.website) return null;

  return {
    source: "gmaps",
    business_name: name,
    channels,
    geo: { city: city ?? query.geo.city, area: area ?? query.geo.area, state },
    signals: { has_website: Boolean(website) },
    source_metadata: {
      place_id: place.id,
      types: place.types,
      rating: place.rating,
      user_ratings_total: place.userRatingCount,
      maps_url: place.googleMapsUri,
    },
  };
}

function parseAddressComponents(
  components: AddressComponent[] | undefined,
  query: DiscoveryQuery,
): { city?: string; area?: string; state?: string } {
  if (!components) return { city: query.geo.city, area: query.geo.area };
  let city: string | undefined;
  let area: string | undefined;
  let state: string | undefined;
  for (const c of components) {
    const types = c?.types ?? [];
    if (types.includes("locality")) city = c.longText;
    else if (
      types.includes("sublocality") ||
      types.includes("sublocality_level_1")
    )
      area = c.longText;
    else if (types.includes("administrative_area_level_1")) state = c.longText;
  }
  return { city: city ?? query.geo.city, area: area ?? query.geo.area, state };
}

/**
 * Reduce a raw phone string to its 10-digit Indian subscriber number, or null.
 * Handles: +91 / 91 country code, a leading 0 trunk prefix (common in Google's
 * `nationalPhoneNumber`, e.g. "0XXXXX XXXXX"), spaces and punctuation.
 */
function toIndianSubscriber(raw: string): string | null {
  let d = raw.replace(/[^\d]/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2); // +91 / 91 prefix
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1); // trunk 0 prefix
  if (d.length === 10 && /^[6-9]\d{9}$/.test(d)) return d; // valid mobile
  return null;
}
function looksIndianMobile(raw: string): boolean {
  return toIndianSubscriber(raw) !== null;
}
function normalizeIndianPhone(raw: string): string {
  const ten = toIndianSubscriber(raw);
  return ten ? `+91${ten}` : raw;
}

async function postJson<T>(
  url: string,
  body: unknown,
  apiKey: string,
): Promise<T | null> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await gmapsFetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      body: JSON.stringify(body),
    });
    // New API returns a JSON error body (with `error`) on non-2xx — parse it so
    // discover() can surface the status instead of a bare null.
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ============================================================
// Places API (New) — Text Search response shapes (minimal)
// ============================================================
interface SearchTextRequest {
  textQuery: string;
  pageSize?: number;
  pageToken?: string;
  languageCode?: string;
  regionCode?: string;
}
interface LocalizedText {
  text: string;
  languageCode?: string;
}
interface AddressComponent {
  longText: string;
  shortText: string;
  types: string[];
}
interface PlaceResult {
  id?: string;
  displayName?: LocalizedText;
  formattedAddress?: string;
  addressComponents?: AddressComponent[];
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  rating?: number;
  userRatingCount?: number;
  types?: string[];
  googleMapsUri?: string;
}
interface SearchTextResponse {
  places?: PlaceResult[];
  nextPageToken?: string;
  error?: { code?: number; message?: string; status?: string };
}
