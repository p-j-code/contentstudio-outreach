/**
 * Grounding-check — the anti-hallucination half of the AI-quality spine.
 *
 * For an AI-generated draft it:
 *   1. Extracts the draft's factual claims via ONE cheap Haiku call
 *      (task 'grounding_extraction', ~₹0.05) — deterministic in mock mode.
 *      The planner `claims[]` are unioned in when available (no extra call).
 *   2. Cross-checks each NON-price claim against the grounding corpus
 *      (the docs_grounded RAG chunks that fed the planner + the brand's vetted
 *      KB variant copy). A claim whose salient content is absent from the corpus
 *      is "unsupported".
 *   3. Runs price-guard (deterministic, AI-free) over the body for wrong ₹ figures.
 *
 * A draft with any unsupported claim OR any price mismatch is FLAGGED. The caller
 * (orchestrator.createDraftAndRoute) sets Message.hallucination_flags, forces the
 * draft to human review, and alerts the operator. We NEVER silently hard-block a
 * send — a flag downgrades auto→review, nothing more.
 *
 * KB / cache / semantic / manual drafts are pre-vetted human copy, so they skip
 * the Haiku extraction + grounding cross-check entirely (preserving the KB
 * layer's "0 AI, ₹0" cost profile). price-guard still runs on them — it's free
 * and a stale KB price is worth catching.
 */

import { aiClient } from './ai-client.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { getAllIntents } from './kb-matcher.js';
import { runPriceGuard } from './price-guard.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { unfilledBlanks } from './template-vars.js';

const log = createLogger('grounding-check');

/** Fraction of a claim's salient tokens that must appear in the grounding corpus
 *  for it to count as supported. Below this → unsupported. */
const GROUNDING_SUPPORT_THRESHOLD = 0.5;
/** A claim with fewer salient tokens than this is too thin to fact-check
 *  (a short acknowledgement or open framing) — treated as grounded (pass). */
const MIN_SALIENT_TOKENS = 3;

// Function words (English + common Hinglish) that carry no checkable content.
const STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'your', 'have', 'will', 'aapke', 'aapko',
  'hain', 'hota', 'karte', 'karta', 'karna', 'aur', 'yeh', 'woh', 'agar',
  'kaafi', 'bhai', 'main', 'humari', 'humara', 'sakta', 'sakte', 'liye',
  'hoga', 'hogi', 'raha', 'rahe', 'been', 'they', 'them', 'their', 'here', 'there', 'what',
  'when', 'which', 'about', 'into', 'onto', 'also', 'just', 'like', 'more', 'most', 'some',
  'than', 'then', 'were', 'each', 'mein',
]);

export interface DraftSafetyInput {
  /** The exact draft body being routed. */
  body: string;
  brand: string;
  /** Draft origin. Only 'ai' triggers the Haiku extraction + grounding cross-check;
   *  'kb'/'manual' are pre-vetted and get price-guard only. */
  source: 'kb' | 'ai' | 'manual';
  /** docs_grounded RAG chunks that fed the planner (grounding corpus). */
  grounding_sources?: string[];
  /** Planner-extracted claims — unioned into the checked set for AI drafts. */
  planner_claims?: string[];
  lead_id?: string;
  conversation_id?: string;
  triggering_message_id?: string;
  /** Include the brand's vetted KB variant copy in the grounding corpus.
   *  Default true; tests disable it for a hermetic corpus. */
  include_kb_corpus?: boolean;
}

export interface DraftSafetyResult {
  flagged: boolean;
  flag_count: number;
  unsupported_claims: string[];
  price_mismatches: string[];
  /** Blanks such as {{first_name}} that nothing filled in. */
  unfilled_blanks: string[];
  /** Number of feature claims actually grounding-checked (excludes price/thin claims). */
  claims_checked: number;
  ai_cost_inr: number;
}

const GROUNDING_SYSTEM_PROMPT = `You extract factual claims from a sales reply for fact-checking.
Return ONLY JSON: {"claims": ["<claim>", ...]}.
A claim is any statement a reader could verify: a named product feature, a specific price, a timeline, a stat, a capability. List each distinct claim as a short plain-English string. Do NOT include greetings, open questions, or generic value language ("we can help you"). If the reply asserts nothing factual, return {"claims": []}.`;

/**
 * Full safety evaluation for a single outbound draft. Never throws for expected
 * failures (AI error, bad JSON, config miss) — those degrade to a clean result
 * so the reply pipeline is never blocked; the caller wraps this in try/catch too.
 */
export async function evaluateDraftSafety(input: DraftSafetyInput): Promise<DraftSafetyResult> {
  const brand = input.brand || defaultBrand();

  // price-guard runs for every draft — deterministic, free, catches stale prices.
  const price_mismatches = safe(() => runPriceGuard(input.body, brand), [] as string[]);
  const unfilled_blanks = unfilledBlanks(input.body);

  let unsupported_claims: string[] = [];
  let claims_checked = 0;
  let ai_cost_inr = 0;

  if (input.source === 'ai') {
    // 1. Extract claims (Haiku) + union planner claims.
    let extracted: string[] = [];
    try {
      const res = await extractClaims(input.body, brand, {
        lead_id: input.lead_id,
        conversation_id: input.conversation_id,
        triggering_message_id: input.triggering_message_id,
      });
      extracted = res.claims;
      ai_cost_inr = res.cost_inr;
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Claim extraction failed — grounding check degraded to price-guard only');
    }
    const claims = dedupe([...extracted, ...(input.planner_claims ?? [])]);

    // 2. Cross-check non-price claims against the grounding corpus.
    const corpus = buildCorpus(input.grounding_sources ?? [], brand, input.include_kb_corpus !== false);
    const checked = crossCheckClaims(claims, corpus);
    unsupported_claims = checked.unsupported;
    claims_checked = checked.checked;
  }

  const flag_count = unsupported_claims.length + price_mismatches.length + unfilled_blanks.length;
  return {
    flagged: flag_count > 0,
    flag_count,
    unsupported_claims,
    price_mismatches,
    unfilled_blanks,
    claims_checked,
    ai_cost_inr,
  };
}

/**
 * Pure routing helper — a flagged draft is forced to human review; a clean draft
 * keeps its computed mode. Exported so the orchestrator wiring is unit-testable
 * without a DB. We downgrade auto→review; we NEVER hard-block a send.
 */
export function forcedReviewMode(
  mode: 'auto' | 'review',
  safety: Pick<DraftSafetyResult, 'flagged'>,
): 'auto' | 'review' {
  return safety.flagged ? 'review' : mode;
}

/**
 * Pure Telegram-alert text for a flagged draft. brand tag is prepended by
 * sendToOperator — this returns just the body. Lead-authored / AI-generated
 * fragments are Markdown-escaped (an unbalanced * / _ / ` trips a 400).
 */
export function buildHallucinationAlert(
  businessName: string,
  variantLabel: string,
  safety: Pick<DraftSafetyResult, 'unsupported_claims' | 'price_mismatches'> &
    Partial<Pick<DraftSafetyResult, 'unfilled_blanks'>>,
): string {
  const lines: string[] = [
    `⚠️ *Draft flagged — grounding / price check*`,
    ``,
    `Lead: \`${escapeMarkdownLegacy(businessName)}\``,
    `Variant: \`${escapeMarkdownLegacy(variantLabel)}\``,
  ];
  if (safety.price_mismatches.length > 0) {
    lines.push(``, `*Price mismatch:*`);
    for (const p of safety.price_mismatches) lines.push(`• ${escapeMarkdownLegacy(p)}`);
  }
  if (safety.unfilled_blanks?.length) {
    lines.push(``, `*Blanks to fill in by hand:*`);
    for (const b of safety.unfilled_blanks) lines.push(`• ${escapeMarkdownLegacy(b)}`);
  }
  if (safety.unsupported_claims.length > 0) {
    lines.push(``, `*Unsupported claims:*`);
    for (const c of safety.unsupported_claims) lines.push(`• ${escapeMarkdownLegacy(c)}`);
  }
  lines.push(``, `Forced to *review* — approve, edit, or reject in the card above.`);
  return lines.join('\n');
}

// ============================================================
// Internals
// ============================================================

async function extractClaims(
  body: string,
  brand: string,
  ids: { lead_id?: string; conversation_id?: string; triggering_message_id?: string },
): Promise<{ claims: string[]; cost_inr: number }> {
  const result = await aiClient().call({
    task: 'grounding_extraction',
    brand,
    system: GROUNDING_SYSTEM_PROMPT,
    user: body,
    max_tokens: 400,
    temperature: 0,
    ...(ids.lead_id && { lead_id: ids.lead_id }),
    ...(ids.conversation_id && { conversation_id: ids.conversation_id }),
    ...(ids.triggering_message_id && { triggering_message_id: ids.triggering_message_id }),
  });
  return { claims: parseClaims(result.text), cost_inr: result.cost_inr };
}

/** Robust parse of the extraction response: strips markdown fences / preamble,
 *  accepts `{claims:[...]}` or a bare array, returns [] on any failure. */
export function parseClaims(text: string | undefined): string[] {
  if (!text) return [];
  let raw = text.trim();
  // Strip ```json … ``` fences.
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) raw = fence[1].trim();
  // Fall back to the first {...} or [...] span if there's surrounding prose.
  if (!raw.startsWith('{') && !raw.startsWith('[')) {
    const span = raw.match(/[[{][\s\S]*[\]}]/);
    if (span) raw = span[0];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : (parsed as { claims?: unknown })?.claims;
    if (!Array.isArray(arr)) return [];
    return arr.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim());
  } catch {
    return [];
  }
}

/** Build the grounding corpus (lowercased) from RAG chunks + optional KB variants. */
function buildCorpus(groundingSources: string[], brand: string, includeKb: boolean): string {
  const parts = [...groundingSources];
  if (includeKb) {
    try {
      for (const intent of getAllIntents(brand)) {
        for (const v of intent.variants) {
          if (v.copy_template) parts.push(v.copy_template);
        }
      }
    } catch (err) {
      log.debug({ err: (err as Error).message, brand }, 'KB corpus unavailable — grounding on RAG chunks only');
    }
  }
  return parts.join('\n').toLowerCase();
}

interface CrossCheck {
  unsupported: string[];
  checked: number;
}

/** Token-overlap grounding: a non-price claim is unsupported when too few of its
 *  salient tokens appear anywhere in the corpus. Price-bearing claims are skipped
 *  (price-guard owns them); thin claims are treated as grounded. */
export function crossCheckClaims(claims: string[], corpusLower: string): CrossCheck {
  const unsupported: string[] = [];
  let checked = 0;
  for (const claim of claims) {
    if (hasCurrency(claim)) continue; // price-guard territory
    const salient = salientTokens(claim);
    if (salient.length < MIN_SALIENT_TOKENS) continue; // too thin to fact-check
    checked++;
    if (corpusLower.length === 0) {
      // No corpus at all → cannot ground a factual claim → unsupported (safe: forces review).
      unsupported.push(claim);
      continue;
    }
    const supported = salient.filter((t) => corpusLower.includes(t)).length;
    if (supported / salient.length < GROUNDING_SUPPORT_THRESHOLD) unsupported.push(claim);
  }
  return { unsupported, checked };
}

function hasCurrency(s: string): boolean {
  return /₹|(?:\bRs\.?\s?\d)/i.test(s);
}

function salientTokens(claim: string): string[] {
  const seen = new Set<string>();
  for (const tok of claim.toLowerCase().split(/[^a-z0-9]+/)) {
    if (tok.length >= 4 && !STOPWORDS.has(tok)) seen.add(tok);
  }
  return [...seen];
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const it of items) {
    const key = it.trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(it.trim());
  }
  return out;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'grounding-check sub-step failed — non-fatal');
    return fallback;
  }
}
