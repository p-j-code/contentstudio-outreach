/**
 * Runtime brand resolver.
 *
 * 22 give every brand-scoped model a `brand` field whose default is
 * `() => defaultBrand()`. That puts this resolver on the hot path of EVERY
 * `.create()` in the `.mjs` suite — and that suite does NOT set DEFAULT_BRAND —
 * so the resolver MUST be total: it never throws, never `process.exit`s, and
 * always returns a valid `^[a-z0-9-]+$` slug.
 *
 * Resolution precedence (first VALID slug wins):
 *   1. config().agent.identity.brand_slug   — the configured value
 *   2. process.env.DEFAULT_BRAND            — ops/CI override (read DIRECTLY)
 *   3. 'acme'                            — last-resort fallback; the ONLY
 *                                             hardcoded brand literal
 *
 * Each candidate is validated against the SAME slug rule O1's migrate script
 * uses, so O2's compound-index keys line up with O1's backfilled values. A
 * present-but-invalid candidate is skipped with a single warn and resolution
 * falls through to the next source.
 */

import { config } from './loader.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('brand');

/**
 * Brand slug rule — MUST stay byte-identical to O1's
 * `migrate-add-brand.ts > BRAND_SLUG_RE` (`^[a-z0-9-]+$`). The brand becomes a
 * permanent compound-index key, so the runtime default and the O1 backfill
 * must agree on what a legal slug is.
 */
export const BRAND_SLUG_RE = /^[a-z0-9-]+$/;

/**
 * Last-resort fallback brand. This is the ONLY place a brand literal is
 * hardcoded in schema/app code; every other reference resolves through
 * defaultBrand(). It is itself a valid slug, which is what guarantees
 * defaultBrand() can always return a legal value.
 */
const FALLBACK_BRAND = 'acme';

/** Total predicate: true iff `value` is a non-empty `^[a-z0-9-]+$` slug. Never throws. */
export function isValidBrandSlug(value: unknown): value is string {
  return typeof value === 'string' && BRAND_SLUG_RE.test(value);
}

/**
 * Pure precedence picker: return the first candidate that is a valid slug.
 * `undefined`/absent sources are skipped silently; a present-but-invalid
 * candidate is skipped with a single warn and we fall through to the next.
 * Returns `undefined` when no candidate is valid (the caller supplies the
 * fallback).
 *
 * Total: no throw, no `process.*`, no DB/config reads — fully driven by its
 * argument, so tests assert precedence / invalid-skip / never-throw on it
 * directly (mirrors O1's resolveBrand/assertValidBrand split).
 */
export function pickBrand(candidates: ReadonlyArray<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    if (isValidBrandSlug(candidate)) return candidate;
    log.warn(
      { candidate },
      'Invalid brand_slug candidate — skipping and falling through to next source',
    );
  }
  return undefined;
}

/**
 * Resolve the runtime brand. NEVER throws, NEVER exits.
 *
 * Source 1 (config) is wrapped in try/catch and optional-chained: bad/partial
 * YAML or a missing `identity.brand_slug` key collapses to "absent → fall
 * through" instead of propagating. (Constructing config() calls env(), which
 * CAN process.exit on a bare environment — but by the time a model default
 * fires, config() is already a warm singleton, so this read won't re-trigger
 * env validation. The try/catch is defensive belt-and-braces regardless.)
 *
 * Source 2 (DEFAULT_BRAND) is read DIRECTLY off process.env — never via env() —
 * because env() exits on an incomplete environment and DEFAULT_BRAND isn't even
 * in EnvSchema.
 *
 * Source 3 is FALLBACK_BRAND, a known-valid slug, so a return value always
 * exists and always matches `^[a-z0-9-]+$`.
 */
export function defaultBrand(): string {
  let configured: string | undefined;
  try {
    configured = config().agent?.identity?.brand_slug;
  } catch {
    configured = undefined;
  }

  const fromEnv = process.env.DEFAULT_BRAND;

  return pickBrand([configured, fromEnv]) ?? FALLBACK_BRAND;
}
