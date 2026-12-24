/**
 * Price-guard — deterministic, AI-free check that a draft never quotes a
 * ₹ figure that contradicts the canonical `pricing_tiers` in agent.yaml.
 *
 * Two orthogonal checks, both intentionally conservative so we don't false-flag
 * value-framing figures ("₹500 per order", "14 din trial"):
 *
 *   1. Tier-adjacent  — "<TierName> … ₹<amount>" (tier name FOLLOWED within a
 *      short window by a ₹ figure). If that amount ≠ the tier's configured price,
 *      it's a mismatch (e.g. "Starter … ₹7,777" when Starter is ₹1,999).
 *   2. Monthly-suffixed — any "₹<amount>/mo" (or per-month synonym) whose amount
 *      matches NO configured tier price. Catches a wrong monthly price stated
 *      without naming the tier.
 *
 * A bare ₹ figure that is neither tier-adjacent nor monthly-suffixed is NOT a
 * pricing claim and is left alone. price-guard runs on every draft (KB, cache,
 * semantic, AI) because it costs nothing and a stale KB variant price is exactly
 * the kind of thing it should catch.
 *
 * A THIRD check — broader than the two above by design — scans
 * for discount/percentage-off/waived-fee language. Per the NFR "never send a
 * discount without operator approval" and approval_matrix.yaml's
 * global_overrides.max_auto_discount_pct:0, ANY actually-offered discount is
 * unsafe to auto-send, so an over-detection here just costs an unnecessary
 * review, never a wrongly blocked send. The one deliberate exception: a
 * DEFENSIVE/negated mention ("no discount applied unless separately
 * approved" — exactly what proposal-generator.ts's own system prompt asks the
 * AI to write) is the OPPOSITE of an offer and is not flagged, so a correctly
 * non-discounted proposal doesn't force review on every send. This check
 * reuses runPriceGuard()'s existing return channel — the caller
 * (grounding-check.ts's evaluateDraftSafety) already treats every entry in
 * that array as "forces review" via forcedReviewMode(), so a detected
 * discount rides the SAME auto->review pipeline as a wrong ₹ figure, with no
 * separate wiring, and regardless of the draft's resolved mode (including a
 * stage that auto-flipped to 'auto').
 */

import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('price-guard');

/** Currency-figure fragment: ₹ symbol or a word-boundaried "Rs"/"Rs." */
const CURRENCY = String.raw`(?:₹|\bRs\.?\s?)`;
/** Rupee amount with optional thousands separators, e.g. 1,999 or 7999 */
const AMOUNT = String.raw`([\d][\d,]*)`;
/** Monthly-price suffixes seen in Hinglish sales copy. */
const MONTHLY_SUFFIX = String.raw`(?:/\s*mo|/\s*month|per\s+month|monthly|/\s*maah|/\s*mahina|p\/m)\b`;

/** Percentage-off / discount-rate language, e.g. "20% off", "10% discount",
 *  "15% waiver". */
const DISCOUNT_PCT = String.raw`\b(\d{1,3})\s*%\s*(?:off|discount|waiver|concession|reduction)\b`;
/** Bare discount/concession words, even without an attached percentage —
 *  "special price", "reduced price" included since they imply an
 *  off-tier-price offer. */
const DISCOUNT_WORD = String.raw`\b(?:discount|concession|special\s+price|reduced\s+price)\b`;
/** "Waive the setup fee" / "waived onboarding charge" — a fee waiver is a
 *  discount by another name. */
const WAIVED_FEE = String.raw`\bwaiv(?:e|ed|ing)\b[\s\S]{0,30}?\b(?:fee|charge|setup|onboarding)\b`;
/** "Free setup" / "free first month" — a complimentary drop of a normally
 *  charged item is also a discount. */
const FREE_FEE = String.raw`\bfree\b[\s\S]{0,20}?\b(?:setup|onboarding|first\s+month)\b`;
/** Chars scanned immediately before a discount-word match for a negation
 *  ("no discount applied", "not offering a discount") — see file header. */
const NEGATION_WINDOW_CHARS = 20;

/** True when the text immediately before `matchStart` ends in a negation
 *  word, i.e. the match is a defensive/compliance statement, not an offer. */
function isNegatedContext(body: string, matchStart: number): boolean {
  const before = body.slice(Math.max(0, matchStart - NEGATION_WINDOW_CHARS), matchStart);
  return /\b(?:no|not|without|never)\s+$/i.test(before);
}

function parseAmount(raw: string): number | null {
  const n = Number.parseInt(raw.replace(/,/g, ''), 10);
  return Number.isNaN(n) ? null : n;
}

function titleCase(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1);
}

/**
 * Read the brand's canonical tier→price map. Best-effort: any config read failure
 * (or an absent `pricing_tiers` block) yields an empty map, which makes price-guard
 * a safe no-op rather than throwing on the reply path.
 */
export function pricingTiersFor(brand: string = defaultBrand()): Record<string, number> {
  try {
    const tiers = config().forBrand(brand).agent.pricing_tiers;
    return tiers ?? {};
  } catch (err) {
    log.warn({ err: (err as Error).message, brand }, 'pricing_tiers read failed — price-guard no-op');
    return {};
  }
}

/**
 * Discount / percentage-off / waived-fee language scan. Pure +
 * synchronous, no config/tiers dependency — runs regardless of whether the
 * brand has pricing_tiers configured. Returns human-readable descriptions
 * (empty = clean); every entry forces the draft to review via the same
 * flag-count mechanism runPriceGuard()'s tier checks already use.
 */
export function detectDiscountLanguage(body: string): string[] {
  if (!body) return [];
  const found = new Set<string>();

  // Percentage-off is inherently affirmative (a specific rate stated) — no
  // negation check needed; "no 20% off" is not a phrase anyone writes.
  const pctRe = new RegExp(DISCOUNT_PCT, 'gi');
  let m: RegExpExecArray | null;
  while ((m = pctRe.exec(body)) !== null) {
    found.add(`Discount language detected: "${m[0].trim()}" — any discount requires operator approval (max_auto_discount_pct is 0)`);
  }

  const wordRe = new RegExp(DISCOUNT_WORD, 'gi');
  while ((m = wordRe.exec(body)) !== null) {
    if (isNegatedContext(body, m.index)) continue;
    found.add(`Discount language detected: "${m[0].trim()}" — any discount requires operator approval (max_auto_discount_pct is 0)`);
  }

  const waiveRe = new RegExp(WAIVED_FEE, 'gi');
  while ((m = waiveRe.exec(body)) !== null) {
    if (isNegatedContext(body, m.index)) continue;
    found.add(`Waived-fee language detected: "${m[0].trim()}" — treated as a discount, requires operator approval`);
  }

  const freeRe = new RegExp(FREE_FEE, 'gi');
  while ((m = freeRe.exec(body)) !== null) {
    if (isNegatedContext(body, m.index)) continue;
    found.add(`Waived-fee language detected: "${m[0].trim()}" — treated as a discount, requires operator approval`);
  }

  return [...found];
}

/**
 * Regex-check `body` against the brand's pricing tiers, plus the
 * brand-independent discount-language scan. Returns a list of human-readable
 * mismatch descriptions (empty = clean). Pure + synchronous; the tier map can
 * be injected (tests) or resolved from config (production).
 */
export function runPriceGuard(
  body: string,
  brand: string = defaultBrand(),
  tiers: Record<string, number> = pricingTiersFor(brand),
): string[] {
  if (!body) return [];

  const mismatches = new Set<string>();
  const entries = Object.entries(tiers);

  if (entries.length > 0) {
    const validPrices = new Set(entries.map(([, price]) => price));

    // 1. Tier-adjacent: tier name then a ₹ figure within ~40 chars (lazy → nearest).
    for (const [name, price] of entries) {
      const re = new RegExp(
        String.raw`\b${escapeRegex(name)}\b[\s\S]{0,40}?${CURRENCY}${AMOUNT}`,
        'gi',
      );
      let m: RegExpExecArray | null;
      while ((m = re.exec(body)) !== null) {
        const rawAmt = m[1];
        if (rawAmt === undefined) continue;
        const amt = parseAmount(rawAmt);
        if (amt !== null && amt !== price) {
          mismatches.add(`${titleCase(name)} quoted as ₹${rawAmt} but the configured price is ₹${price}`);
        }
      }
    }

    // 2. Monthly-suffixed figures matching no tier price.
    const monthlyRe = new RegExp(String.raw`${CURRENCY}${AMOUNT}\s*${MONTHLY_SUFFIX}`, 'gi');
    let mm: RegExpExecArray | null;
    while ((mm = monthlyRe.exec(body)) !== null) {
      const rawAmt = mm[1];
      if (rawAmt === undefined) continue;
      const amt = parseAmount(rawAmt);
      if (amt !== null && !validPrices.has(amt)) {
        mismatches.add(`₹${rawAmt}/mo does not match any configured pricing tier (${entries.map(([n, p]) => `${titleCase(n)} ₹${p}`).join(', ')})`);
      }
    }
  }

  // 3. Discount/waived-fee language — always runs, independent of pricing_tiers.
  for (const d of detectDiscountLanguage(body)) mismatches.add(d);

  return [...mismatches];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
