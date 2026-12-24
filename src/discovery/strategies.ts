/**
 * Discovery strategies — declarative recipes for HOW to do discovery.
 *
 * A strategy is a named combination of providers with per-provider budgets.
 * Examples (defined in config/agent.yaml > discovery_strategies):
 *
 *   hybrid_all      → all available providers in parallel (built-in fallback)
 *
 * Running a strategy spawns one DiscoveryRun per provider in the composition,
 * all tagged with the same strategy_run_id and strategy_name. The ranker can
 * then aggregate at the strategy level (see rankStrategiesOverWindow in
 * src/discovery/ranker.ts).
 *
 * Auto-picker (ε-greedy):
 *   - Under-sampled strategies (runs < min_sample_size) always picked first
 *     (explore phase). Picks uniformly among them.
 *   - Once all strategies have enough samples: exploit top-ranked with
 *     prob = scoring.bandit.exploit_ratio (default 0.80); else pick randomly.
 *   - This is intentionally simpler than Thompson sampling — at the volumes
 *     we expect (50-200 strategy runs over months, continuous-valued composite
 *     scores), ε-greedy is sufficient and more interpretable for the operator.
 */

import { config } from '../config/loader.js';
import type { DiscoverySource } from './types.js';
import { createLogger } from '../utils/logger.js';
import type { ProviderMetrics } from './ranker.js';

const log = createLogger('discovery:strategies');

// ============================================================
// Types
// ============================================================
export interface StrategyComponent {
  source: DiscoverySource;
  max_results: number;
  /** Reserved for future weighted ranking (e.g., a 70/30 ig/gmaps split should
   *  weight gmaps' results lower in any per-strategy composite). Currently
   *  unused at runtime but available to the ranker if you want to. */
  weight?: number;
}

export interface DiscoveryStrategy {
  name: string;
  description?: string;
  composition: StrategyComponent[];
}

/**
 * Built-in strategy: fan out to every provider that reports available().
 * Acts as the fallback for `/discover hybrid` so legacy users keep working.
 * Lazily resolved (we don't know which providers are available at config-load
 * time — keys can be set after process start in some env setups).
 */
export const BUILTIN_HYBRID_ALL = 'hybrid_all';

// ============================================================
// Loading + validation
// ============================================================
export function listStrategies(): DiscoveryStrategy[] {
  const raw = config().agent.discovery_strategies ?? {};
  const out: DiscoveryStrategy[] = [];
  for (const [name, def] of Object.entries(raw)) {
    if (!def || !Array.isArray(def.composition) || def.composition.length === 0) {
      log.warn({ name }, 'Skipping malformed strategy (missing composition)');
      continue;
    }
    out.push({
      name,
      description: def.description,
      composition: def.composition.map((c) => ({
        source: c.source,
        max_results: Math.max(1, Math.min(50, c.max_results ?? 10)),
        ...(c.weight !== undefined && { weight: c.weight }),
      })),
    });
  }
  return out;
}

export function getStrategy(name: string): DiscoveryStrategy | null {
  return listStrategies().find((s) => s.name === name) ?? null;
}

/**
 * Resolve `BUILTIN_HYBRID_ALL` into a real strategy at call time by inspecting
 * which providers report available(). Callers pass the list of (source,
 * available) pairs because the strategies module shouldn't import the worker's
 * PROVIDERS map (would create a circular dep).
 */
export function resolveHybridAllStrategy(
  availableSources: DiscoverySource[],
  maxPerProvider: number,
): DiscoveryStrategy {
  return {
    name: BUILTIN_HYBRID_ALL,
    description: 'Built-in: fan out to every available provider',
    composition: availableSources.map((source) => ({
      source,
      max_results: maxPerProvider,
    })),
  };
}

// ============================================================
// Auto-picker
// ============================================================
export interface StrategyHistorySnapshot {
  /** Map: strategy_name → number of completed runs in the lookback window. */
  runs_by_strategy: Record<string, number>;
  /** Ranked list with composite scores. Pre-sorted desc. */
  ranked: { strategy: string; composite_score: number }[];
}

export interface AutoPickResult {
  picked: DiscoveryStrategy;
  /** Why this strategy: 'explore_undersampled' | 'exploit_top' | 'explore_random'.
   *  Drives the human-readable reasoning in /strategies recommend. */
  reason: 'explore_undersampled' | 'exploit_top' | 'explore_random' | 'no_history';
  /** Candidate strategies the picker considered (the under-sampled set, or the
   *  full set in exploit mode). */
  considered: string[];
}

export interface AutoPickerOpts {
  /** Strategies to choose from. Caller passes pre-filtered (e.g., only those
   *  whose composition's first provider is available). */
  candidates: DiscoveryStrategy[];
  history: StrategyHistorySnapshot;
  /** Min runs before a strategy is considered "sampled enough" to be ranked.
   *  Defaults to scoring.variant_score.min_sample_size if absent. */
  min_sample_size?: number;
  /** ε-greedy exploit probability. Defaults to scoring.bandit.exploit_ratio. */
  exploit_ratio?: number;
  /** Optional deterministic RNG for tests. Returns [0, 1). */
  rng?: () => number;
}

export function pickAutoStrategy(opts: AutoPickerOpts): AutoPickResult | null {
  if (opts.candidates.length === 0) return null;
  const cfg = config().agent;
  const minSamples = opts.min_sample_size ?? cfg.scoring.variant_score.min_sample_size ?? 5;
  const exploitRatio = opts.exploit_ratio ?? cfg.scoring.bandit.exploit_ratio ?? 0.8;
  const rng = opts.rng ?? Math.random;

  // explore under-sampled. Any strategy with < minSamples runs is
  // a priority to try (we don't know enough to rank it yet).
  const underSampled = opts.candidates.filter(
    (s) => (opts.history.runs_by_strategy[s.name] ?? 0) < minSamples,
  );
  if (underSampled.length > 0) {
    const picked = underSampled[Math.floor(rng() * underSampled.length)]!;
    return {
      picked,
      reason: 'explore_undersampled',
      considered: underSampled.map((s) => s.name),
    };
  }

  // ε-greedy. With prob exploitRatio, take the top-ranked strategy
  // that's in our candidate set. Otherwise random pick.
  if (opts.history.ranked.length === 0) {
    // All sampled but no ranking data — pick first candidate as deterministic fallback.
    return {
      picked: opts.candidates[0]!,
      reason: 'no_history',
      considered: opts.candidates.map((s) => s.name),
    };
  }

  if (rng() < exploitRatio) {
    // Find the highest-ranked candidate.
    const candidateNames = new Set(opts.candidates.map((s) => s.name));
    const topRanked = opts.history.ranked.find((r) => candidateNames.has(r.strategy));
    if (topRanked) {
      const picked = opts.candidates.find((s) => s.name === topRanked.strategy)!;
      return {
        picked,
        reason: 'exploit_top',
        considered: opts.candidates.map((s) => s.name),
      };
    }
    // Fall through to random if no overlap between ranked and candidates.
  }

  // ε-explore: uniform random
  const picked = opts.candidates[Math.floor(rng() * opts.candidates.length)]!;
  return {
    picked,
    reason: 'explore_random',
    considered: opts.candidates.map((s) => s.name),
  };
}
