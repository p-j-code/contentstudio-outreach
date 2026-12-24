/**
 * KB matcher — Layer 1 (matchInbound) + Layer 3 (semanticMatchAsync) of the
 * orchestrator's hierarchical call ordering.
 *
 * matchInbound's synchronous match strategy (in order, return first hit):
 *   1. Exact full-string match (case-insensitive) → confidence 1.0
 *   2. Word-boundary trigger match              → confidence 0.85
 *   3. Multi-trigger overlap (≥2 distinct triggers from same intent) → confidence 0.80
 *
 * Returns null when no method reaches threshold — caller falls through to
 * semanticMatchAsync() (an awaited embedding-based match, since it needs an
 * async query embed) and, if that also misses, to the AI planner.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createLogger } from '../utils/logger.js';
import { sampleVariant, recordVariantUse } from '../learning/bandit.js';
import { embedTexts, cosineSimilarity } from '../learning/embedding-client.js';
import { defaultBrand } from '../config/brand.js';
import { config } from '../config/loader.js';

const log = createLogger('kb-matcher');

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = join(__dirname, '..', '..', 'config');

/** Accept bar for Strategy 4 (semantic embedding match) — config-driven;
 *  was hardcoded to 0.78. */
function semanticMatchThreshold(): number {
  return config().agent.kb.semantic_match_threshold ?? 0.78;
}

/**
 * trust bar a KB match's `.confidence` must clear before the orchestrator
 * uses it AS-IS instead of falling through to the AI planner. Applies uniformly
 * to every match method (exact:1.0, word_boundary:0.85, multi_overlap:0.80,
 * semantic:<score>). Defaults identically to `semantic_match_threshold` (0.78),
 * so with no operator change every existing method still clears it — current
 * behavior is unchanged. Raising `ai_fallback_threshold` above a method's fixed
 * confidence (e.g. above 0.80) is what newly routes those matches to the planner
 * instead of auto-answering from KB copy.
 */
export function aiFallbackThreshold(): number {
  return config().agent.kb.ai_fallback_threshold ?? 0.78;
}

/** Pure predicate — kept side-effect-free so it's unit-testable without a full
 *  orchestrator turn (see tests/unit/config-completeness.test.mjs). */
export function isKbMatchTrusted(confidence: number): boolean {
  return confidence >= aiFallbackThreshold();
}

const MIN_TRIGGER_LENGTH_FOR_SUBSTRING = 4; // don't match 3-letter "yes" embedded inside other words

interface KbIntent {
  intent_key: string;
  description: string;
  triggers: string[];
  language?: string[];
  variants: KbVariant[];
}

interface KbVariant {
  variant_letter: string;
  copy_template: string;
  language: string;
  channel_constraints?: string[];
}

interface IntentWithEmbeddings extends KbIntent {
  /** One embedding per trigger phrase, lazily populated */
  trigger_embeddings?: number[][];
}

interface SemanticLinkage {
  /** Tenant/brand — passed straight through to embedTexts so the semantic
   *  embedding's AiCallLog row is brand-attributable. Set by the orchestrator from
   *  lead.brand. (KB match logic itself is brand-scoped, not here.) */
  brand?: string;
  lead_id?: string;
  conversation_id?: string;
  triggering_message_id?: string;
}

/**
 * Per-brand KB namespace. The KB is brand-specific copy: a
 * brand-A inbound must only ever match brand-A intents / triggers / variants —
 * and brand-A trigger embeddings. We namespace the in-memory singleton per
 * brand: each brand owns its own `intents` array (with its own
 * `trigger_embeddings`), so the exact / word-boundary / multi-overlap / semantic
 * tiers AND variant selection are all isolated *by construction* — a brand-B
 * embedding lives in a different array and can never be returned for a brand-A
 * query (no separate embedding-cache keying needed).
 *
 * defaultBrand() keeps the existing single-brand deployment byte-identical: it
 * loads config/kb/intents (+ config/kb/learned), exactly as before.
 */
interface BrandKb {
  intents: IntentWithEmbeddings[];
  loaded: boolean;
}
const kbByBrand = new Map<string, BrandKb>();

function getBrandKb(brand: string): BrandKb {
  let slot = kbByBrand.get(brand);
  if (!slot) {
    slot = { intents: [], loaded: false };
    kbByBrand.set(brand, slot);
  }
  return slot;
}

/**
 * Per-brand KB directory convention — PROVISIONAL (the O0 brand registry, phase
 * 39, may later declare KB paths explicitly):
 *   - defaultBrand() → config/kb/intents/        + config/kb/learned/        (unchanged)
 *   - <other brand>  → config/kb/<brand>/intents/ + config/kb/<brand>/learned/
 *
 * KB is FULLY per-brand with NO base-sharing (unlike config overlays,
 * where overlay-on-base merge is correct): KB content is brand-specific copy.
 * A brand with no directory therefore gets an EMPTY KB — never another brand's
 * intents (no cross-brand leak).
 */
function kbPathsForBrand(brand: string, configDir: string): { intentsDir: string; learnedDir: string } {
  if (brand === defaultBrand()) {
    return { intentsDir: join(configDir, 'kb', 'intents'), learnedDir: join(configDir, 'kb', 'learned') };
  }
  return {
    intentsDir: join(configDir, 'kb', brand, 'intents'),
    learnedDir: join(configDir, 'kb', brand, 'learned'),
  };
}

// ============================================================
// Loading
// ============================================================
export function loadKb(brand = defaultBrand(), configDir = CONFIG_DIR): void {
  const slot = getBrandKb(brand);
  const { intentsDir, learnedDir } = kbPathsForBrand(brand, configDir);
  let count = 0;
  slot.intents.length = 0;
  try {
    for (const file of readdirSync(intentsDir)) {
      if (!file.endsWith('.yaml')) continue;
      const raw = readFileSync(join(intentsDir, file), 'utf-8');
      const intent = parseYaml(raw) as KbIntent;
      if (!intent.intent_key || !intent.variants?.length) {
        log.warn({ brand, file }, 'Invalid intent — skipping');
        continue;
      }
      slot.intents.push({ ...intent, triggers: intent.triggers ?? [] });
      count++;
    }
    slot.loaded = true;
    // merge machine-promoted variants from <brand>/learned/ onto the
    // matching hand-authored intents (distinct variant_letters → bandit arms).
    const learnedAdded = loadLearnedOverlay(slot, learnedDir);
    log.info({ brand, count, intents: slot.intents.length, learned_variants: learnedAdded }, 'KB loaded');
  } catch (err) {
    // No KB directory for this brand → empty KB. Mark loaded so we don't re-read
    // (and warn) on every inbound. matchInbound returns null and the orchestrator
    // falls through to the brand-scoped planner. We NEVER fall back to another
    // brand's intents — serving brand-A copy to a brand-B lead violates.
    slot.loaded = true;
    log.warn(
      { brand, err: (err as Error).message },
      'KB load failed/empty for brand — proceeding with empty KB (no cross-brand fallback)',
    );
  }
}

/** Merge <brand>/learned/<intent>.yaml variants onto the brand's loaded intents.
 *  Learned variants append to the existing intent (skipping letter collisions);
 *  if the intent isn't hand-authored, the learned file stands alone. */
function loadLearnedOverlay(slot: BrandKb, dir: string): number {
  let added = 0;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return 0; // overlay dir may not exist yet — fine
  }
  for (const file of files) {
    if (!file.endsWith('.yaml')) continue;
    try {
      const parsed = parseYaml(readFileSync(join(dir, file), 'utf-8')) as KbIntent;
      if (!parsed.intent_key || !parsed.variants?.length) continue;
      const target = slot.intents.find((i) => i.intent_key === parsed.intent_key);
      if (target) {
        const letters = new Set(target.variants.map((v) => v.variant_letter));
        for (const v of parsed.variants) {
          if (letters.has(v.variant_letter)) continue;
          target.variants.push(v);
          letters.add(v.variant_letter);
          added++;
        }
      } else {
        slot.intents.push({ ...parsed, triggers: parsed.triggers ?? [] });
        added += parsed.variants.length;
      }
    } catch (err) {
      log.warn({ file, err: (err as Error).message }, 'Learned overlay file skipped');
    }
  }
  return added;
}

export function ensureKbLoaded(brand = defaultBrand()): void {
  const slot = getBrandKb(brand);
  if (!slot.loaded) loadKb(brand);
}

/** Number of KB intents currently loaded for a brand (loads on first call).
 *  Used by tests and the weekly digest's KB-hit-rate / intent-coverage report. */
export function kbIntentCount(brand = defaultBrand()): number {
  ensureKbLoaded(brand);
  return getBrandKb(brand).intents.length;
}

/** Current variant_letters for an intent (hand + already-promoted learned).
 *  Used by kb-promotion to pick a non-colliding letter. */
export function kbVariantLetters(intent_key: string, brand = defaultBrand()): string[] {
  ensureKbLoaded(brand);
  const intent = getBrandKb(brand).intents.find((i) => i.intent_key === intent_key);
  return intent ? intent.variants.map((v) => v.variant_letter) : [];
}

// ============================================================
// Matching
// ============================================================
export interface KbMatch {
  intent: KbIntent;
  variant: KbVariant;
  confidence: number;
  method: 'exact' | 'word_boundary' | 'multi_overlap' | 'semantic';
  embedding_cost_inr?: number; // set only on method:'semantic'; undefined on exact/word_boundary/multi_overlap
}

// channel widened to `string` (ChannelKind is now `string`); pickVariant
// already takes `string`, so this is annotation-only — no behavioral change.
// `brand` selects the brand's KB slice; defaulted so the single-brand
// path is byte-identical and pre-brand callers compile unchanged.
export async function matchInbound(body: string, channel: string, brand = defaultBrand()): Promise<KbMatch | null> {
  ensureKbLoaded(brand);
  const intents = getBrandKb(brand).intents;
  if (intents.length === 0) return null;

  const normalized = normalize(body);
  if (!normalized) return null;

  // Strategy 1: Exact full-string
  for (const intent of intents) {
    for (const trigger of intent.triggers) {
      if (normalize(trigger) === normalized) {
        const variant = await pickVariant(intent, channel, brand);
        if (variant) {
          log.info({ brand, intent: intent.intent_key, method: 'exact', trigger }, 'KB match');
          return { intent, variant, confidence: 1.0, method: 'exact' };
        }
      }
    }
  }

  // Strategy 2: Word-boundary trigger match
  // Sort longer triggers first so "data migrate" wins over just "data"
  const allTriggers = intents
    .flatMap((intent) => intent.triggers.map((t) => ({ intent, trigger: t, normalized: normalize(t) })))
    .filter((t) => t.normalized.length >= MIN_TRIGGER_LENGTH_FOR_SUBSTRING)
    .sort((a, b) => b.normalized.length - a.normalized.length);

  for (const { intent, trigger, normalized: trigNorm } of allTriggers) {
    if (wordBoundaryMatch(normalized, trigNorm)) {
      const variant = await pickVariant(intent, channel, brand);
      if (variant) {
        log.info({ brand, intent: intent.intent_key, method: 'word_boundary', trigger }, 'KB match');
        return { intent, variant, confidence: 0.85, method: 'word_boundary' };
      }
    }
  }

  // Strategy 3: Multi-trigger overlap (≥2 distinct triggers from same intent)
  for (const intent of intents) {
    if (intent.triggers.length < 2) continue;
    let matched = 0;
    for (const trigger of intent.triggers) {
      const trigNorm = normalize(trigger);
      if (trigNorm.length >= MIN_TRIGGER_LENGTH_FOR_SUBSTRING && wordBoundaryMatch(normalized, trigNorm)) {
        matched++;
      }
    }
    if (matched >= 2) {
      const variant = await pickVariant(intent, channel, brand);
      if (variant) {
        log.info({ brand, intent: intent.intent_key, method: 'multi_overlap', matched }, 'KB match');
        return { intent, variant, confidence: 0.80, method: 'multi_overlap' };
      }
    }
  }

  // Semantic matching (embedding-based) needs an async query embed, so it can't
  // live in this synchronous 3-tier match — it's exposed separately as
  // semanticMatchAsync(), below, and the orchestrator awaits it as its own step
  // after this fast/sync path misses and before falling through to the planner.
  return null;
}

/**
 * Pre-compute trigger embeddings for all intents (called once at startup or after KB reload).
 * Optional — semantic matching is skipped if embeddings aren't populated.
 */
export async function precomputeKbEmbeddings(brand = defaultBrand()): Promise<void> {
  ensureKbLoaded(brand);
  const intents = getBrandKb(brand).intents;
  log.info({ brand, count: intents.length }, 'Pre-computing trigger embeddings');

  for (const intent of intents) {
    if (intent.triggers.length === 0) continue;
    try {
      // Brand the embed so its AiCallLog row attributes to this brand.
      const result = await embedTexts(intent.triggers, { brand });
      intent.trigger_embeddings = result.vectors;
    } catch (err) {
      log.warn({ brand, intent: intent.intent_key, err: (err as Error).message }, 'Failed to embed triggers');
    }
  }
  log.info({ brand, intents: intents.filter((i) => i.trigger_embeddings).length }, 'Embedding pre-compute complete');
}

/**
 * Async semantic match — call from orchestrator AFTER fast paths failed but BEFORE planner.
 * Returns null if no intent crosses the threshold.
 */
export async function semanticMatchAsync(
  body: string,
  channel: string,
  linkage?: SemanticLinkage,
): Promise<KbMatch | null> {
  // The brand that SELECTS the KB slice MUST equal the brand attributed on the
  // query embed's AiCallLog row — both derive from linkage.brand (set by the
  // orchestrator from lead.brand). defaultBrand() keeps the single-brand path
  // identical. This is why brand isn't a separate param: a mismatch between the
  // KB-selection brand and the embed-linkage brand would be a latent leak.
  const brand = linkage?.brand ?? defaultBrand();
  ensureKbLoaded(brand);
  const intents = getBrandKb(brand).intents;
  const embeddedIntents = intents.filter((i) => i.trigger_embeddings && i.trigger_embeddings.length > 0);
  if (embeddedIntents.length === 0) return null;

  const normalized = normalize(body);
  if (!normalized) return null;

  let queryVec: number[];
  let embeddingCostInr = 0;
  try {
    const result = await embedTexts([normalized], linkage);
    if (!result.vectors[0]) return null;
    queryVec = result.vectors[0];
    embeddingCostInr = result.cost_inr;
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Semantic match query embed failed');
    return null;
  }

  let bestIntent: IntentWithEmbeddings | null = null;
  let bestScore = 0;

  for (const intent of embeddedIntents) {
    if (!intent.trigger_embeddings) continue;
    for (const tEmb of intent.trigger_embeddings) {
      const sim = cosineSimilarity(queryVec, tEmb);
      if (sim > bestScore) {
        bestScore = sim;
        bestIntent = intent;
      }
    }
  }

  if (bestIntent && bestScore >= semanticMatchThreshold()) {
    const variant = await pickVariant(bestIntent, channel, brand);
    if (variant) {
      log.info({ brand, intent: bestIntent.intent_key, method: 'semantic', similarity: bestScore.toFixed(3) }, 'KB match');
      return { intent: bestIntent, variant, confidence: bestScore, method: 'semantic', embedding_cost_inr: embeddingCostInr };
    }
  }

  return null;
}

// ============================================================
// Variant selection
// ============================================================
// `brand` is threaded into the bandit calls as a forward-compatible
// seam (per-brand arms). It does NOT change VariantStats keying or
// the Beta math here. Crucially, customer-facing isolation holds regardless: the
// chosen variant is selected from THIS brand's intent's variants, so the copy
// sent is always this brand's copy even while the bandit arm stays shared.
async function pickVariant(intent: KbIntent, channel: string, brand = defaultBrand()): Promise<KbVariant | undefined> {
  const compatible = intent.variants.filter((v) => {
    if (!v.channel_constraints || v.channel_constraints.length === 0) return true;
    return v.channel_constraints.includes('any') || v.channel_constraints.includes(channel);
  });
  if (compatible.length === 0) return undefined;
  if (compatible.length === 1) {
    // Single variant — still record use for stats but no sampling needed
    void recordVariantUse(intent.intent_key, compatible[0]!.variant_letter, brand).catch(() => {
      /* best-effort, swallow */
    });
    return compatible[0];
  }

  // Thompson sample across compatible variants
  try {
    const sampled = await sampleVariant(
      compatible.map((v) => ({ intent_key: intent.intent_key, variant_letter: v.variant_letter })),
      brand,
    );
    if (!sampled) {
      void recordVariantUse(intent.intent_key, compatible[0]!.variant_letter, brand).catch(() => { /* best-effort */ });
      return compatible[0];
    }

    const chosen = compatible.find((v) => v.variant_letter === sampled.variant_letter);
    if (!chosen) {
      void recordVariantUse(intent.intent_key, compatible[0]!.variant_letter, brand).catch(() => { /* best-effort */ });
      return compatible[0];
    }

    // Record the use (fire-and-forget — already chosen)
    void recordVariantUse(intent.intent_key, chosen.variant_letter, brand).catch(() => {
      /* best-effort */
    });

    return chosen;
  } catch (err) {
    // If bandit fails (e.g. Mongo down), fall back deterministically
    log.warn({ err: (err as Error).message, intent_key: intent.intent_key }, 'Bandit sample failed — falling back to first variant');
    void recordVariantUse(intent.intent_key, compatible[0]!.variant_letter, brand).catch(() => { /* best-effort */ });
    return compatible[0];
  }
}

// ============================================================
// Helpers
// ============================================================
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Check whether `trigger` appears in `text` with word boundaries on both sides.
 * Examples:
 *   wordBoundaryMatch("kitne ka hai", "kitne") → true
 *   wordBoundaryMatch("kitnemore karna", "kitne") → false  (no space after)
 *   wordBoundaryMatch("yes okay", "yes") → true
 */
function wordBoundaryMatch(text: string, trigger: string): boolean {
  if (text === trigger) return true;
  // Escape regex chars in the trigger
  const escaped = trigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');
  return re.test(text);
}

export function kbStats(brand = defaultBrand()): { loaded: boolean; intents: number; embeddedIntents: number } {
  const slot = getBrandKb(brand);
  return {
    loaded: slot.loaded,
    intents: slot.intents.length,
    embeddedIntents: slot.intents.filter((i) => i.trigger_embeddings).length,
  };
}

/** Return all loaded KB intents for a brand. Read-only — do not mutate. */
export function getAllIntents(brand = defaultBrand()): ReadonlyArray<IntentWithEmbeddings> {
  ensureKbLoaded(brand);
  return getBrandKb(brand).intents;
}

/** Look up one intent by key within a brand. Returns undefined if not found. */
export function getIntent(intent_key: string, brand = defaultBrand()): IntentWithEmbeddings | undefined {
  ensureKbLoaded(brand);
  return getBrandKb(brand).intents.find((i) => i.intent_key === intent_key);
}

export interface KbIntentClassification {
  intent_key: string;
  method: 'exact' | 'word_boundary' | 'multi_overlap';
}

/**
 * Variant-free, DB-free intent classification for the offline eval harness.
 *
 * Mirrors matchInbound's first three deterministic tiers (exact → word-boundary →
 * multi-overlap) using the SAME normalize() + wordBoundaryMatch() primitives and the
 * SAME loaded trigger set, but performs NO Thompson sampling and NO channel-variant
 * selection — so it is fully deterministic and needs no Mongo/Redis connection.
 * matchInbound stays the production reply path (it additionally picks a bandit
 * variant); this is a pure, read-only classifier used to measure intent-routing
 * accuracy against fixtures. The semantic tier is intentionally excluded — the eval
 * treats a would-be semantic-only hit as a planner fall-through, the conservative
 * offline assumption (semantic match needs precomputed embeddings the eval doesn't
 * warm). Returns null when no deterministic tier fires (caller ⇒ planner route).
 */
export function matchKbIntent(body: string, brand = defaultBrand()): KbIntentClassification | null {
  ensureKbLoaded(brand);
  const intents = getBrandKb(brand).intents;
  if (intents.length === 0) return null;

  const normalized = normalize(body);
  if (!normalized) return null;

  // Tier 1 — exact full-string
  for (const intent of intents) {
    for (const trigger of intent.triggers) {
      if (normalize(trigger) === normalized) {
        return { intent_key: intent.intent_key, method: 'exact' };
      }
    }
  }

  // Tier 2 — word-boundary trigger match (longest trigger first, as matchInbound sorts)
  const allTriggers = intents
    .flatMap((intent) => intent.triggers.map((t) => ({ intent, normalized: normalize(t) })))
    .filter((t) => t.normalized.length >= MIN_TRIGGER_LENGTH_FOR_SUBSTRING)
    .sort((a, b) => b.normalized.length - a.normalized.length);
  for (const { intent, normalized: trigNorm } of allTriggers) {
    if (wordBoundaryMatch(normalized, trigNorm)) {
      return { intent_key: intent.intent_key, method: 'word_boundary' };
    }
  }

  // Tier 3 — multi-trigger overlap (≥2 distinct triggers from the same intent)
  for (const intent of intents) {
    if (intent.triggers.length < 2) continue;
    let matched = 0;
    for (const trigger of intent.triggers) {
      const trigNorm = normalize(trigger);
      if (trigNorm.length >= MIN_TRIGGER_LENGTH_FOR_SUBSTRING && wordBoundaryMatch(normalized, trigNorm)) {
        matched++;
      }
    }
    if (matched >= 2) return { intent_key: intent.intent_key, method: 'multi_overlap' };
  }

  return null;
}

/**
 * Reload a brand's KB from disk. Drops that brand's in-memory intents and
 * trigger embeddings, re-reads from its KB directory (the default brand's is
 * config/kb/intents/*.yaml; see kbPathsForBrand). Useful after editing YAML
 * files to pick up changes without restarting the agent.
 *
 * Returns stats after reload. Embeddings are NOT auto-precomputed —
 * caller should run precomputeKbEmbeddings(brand) if semantic match is in use.
 */
export function reloadKb(brand = defaultBrand(), configDir = CONFIG_DIR): ReturnType<typeof kbStats> {
  const slot = getBrandKb(brand);
  slot.intents.length = 0;
  slot.loaded = false;
  loadKb(brand, configDir);
  return kbStats(brand);
}

