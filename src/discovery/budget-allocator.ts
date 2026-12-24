/**
 * Revenue-weighted discovery budget allocator.
 *
 * Given the discovery ranker's per-source metrics over a window, decide how the
 * nightly discovery budget should be SPLIT across sources — instead of pouring
 * every nightly geo run into one hardcoded source. The split is:
 *
 *   1. weighted by each source's composite_score (the ranker's head-to-head
 *      quality/cost/volume/engagement/conversion blend), optionally tilted
 *      toward proven revenue efficiency (cost_per_won / cost_per_demo) where
 *      that data exists; and
 *   2. FLOORED — every source that has *any* historical run data keeps at least
 *      a configured minimum share, so a source that is temporarily behind on the
 *      leaderboard is never starved to zero and can keep collecting fresh
 *      performance data. This is the brief's explicit "gentle, floored" default.
 *
 * All functions here are PURE (no Mongo, no config, no BullMQ) so they unit-test
 * in isolation. The scheduler owns the DB read (rankProvidersOverWindow) and the
 * available()-filter; it feeds the resulting ProviderMetrics[] in here.
 *
 * Floor arithmetic (feasibility-guarded):
 *   Let N = number of eligible sources, f = floor share per source.
 *   If N*f <= 1  →  share_i = f + (1 - N*f) * rawShare_i
 *                   (every source gets at least f; the remainder is distributed
 *                    proportionally to composite/revenue weight).
 *   If N*f  > 1  →  the floor is infeasible; fall back to an equal split (1/N),
 *                   which still guarantees >= f is impossible so we give the
 *                   fairest degenerate answer instead.
 */

import type { DiscoverySource } from './types.js';
import type { ProviderMetrics } from './ranker.js';

/** Default minimum share for any source with historical run data. 10% keeps a
 *  trailing source alive for continued exploration (with 2–5 real sources,
 *  N*0.10 <= 0.50 stays comfortably feasible) without letting it crowd out the
 *  leader. Documented. */
export const DEFAULT_FLOOR_PCT = 0.1;

export interface AllocatorOptions {
  /** Per-source minimum share (0–1). Default DEFAULT_FLOOR_PCT. Values <= 0
   *  disable the floor entirely (pure proportional). */
  floorPct?: number;
  /** Tilt weights toward revenue efficiency (cost_per_won, then cost_per_demo)
   *  where finite data exists. Default false → composite-only (the
   *  gentle default). */
  revenueWeighted?: boolean;
}

export interface SourceShare {
  source: DiscoverySource;
  /** Fraction of the nightly discovery budget for this source. Shares over the
   *  returned array sum to ~1.0 (rounding aside). */
  share: number;
  /** The pre-floor weight this source contributed (composite, possibly
   *  revenue-tilted). Exposed for observability/tests. */
  weight: number;
}

/**
 * Compute per-source budget shares from ranker metrics.
 *
 * Only sources with `runs > 0` (i.e. actual historical discovery activity) are
 * eligible — a source that is available() but has never run has no data to
 * weight on, so it is left out (the caller falls back to its fixed default for
 * cold-start). Returns [] when no source has history, which is the caller's
 * signal to keep the current single-source behavior.
 */
export function allocateBudgetShares(
  metrics: ProviderMetrics[],
  opts: AllocatorOptions = {},
): SourceShare[] {
  const floorPct = opts.floorPct ?? DEFAULT_FLOOR_PCT;
  const revenueWeighted = opts.revenueWeighted ?? false;

  // Eligible = has real historical run data to weight on.
  const eligible = metrics.filter((m) => m.runs > 0);
  if (eligible.length === 0) return [];

  const revMult = revenueWeighted ? revenueMultipliers(eligible) : null;

  // Base weights. Clamp composite to >= 0; add a tiny epsilon so a source whose
  // composite rounds to exactly 0 still carries a sliver of proportional weight
  // (the floor then lifts it to floorPct regardless).
  const EPS = 1e-6;
  const weights = eligible.map((m, i) => {
    const composite = Math.max(m.composite_score, 0);
    const tilt = revMult ? revMult[i]! : 1;
    return Math.max(composite * tilt, 0) + EPS;
  });
  const weightSum = weights.reduce((a, b) => a + b, 0);

  const n = eligible.length;
  const flooredFeasible = floorPct > 0 && n * floorPct <= 1;

  const shares: SourceShare[] = eligible.map((m, i) => {
    const rawShare = weightSum > 0 ? weights[i]! / weightSum : 1 / n;
    let share: number;
    if (floorPct <= 0) {
      share = rawShare; // floor disabled → pure proportional
    } else if (flooredFeasible) {
      share = floorPct + (1 - n * floorPct) * rawShare;
    } else {
      // Floor infeasible for this many sources — fairest fallback is equal split.
      share = 1 / n;
    }
    return { source: m.source as DiscoverySource, share: round4(share), weight: round4(weights[i]! - EPS) };
  });

  return shares;
}

/**
 * Revenue-efficiency multiplier per eligible source, in [1, 2].
 *
 * Prefers cost_per_won (the ground truth) and falls back to cost_per_demo (the
 * leading proxy) where no source has closed yet. The best (cheapest-per-won)
 * source gets 2.0; others scale down toward 1.0 by the ratio bestCost/thisCost.
 * A source with no finite revenue signal gets a neutral 1.0.
 */
function revenueMultipliers(eligible: ProviderMetrics[]): number[] {
  const cpw = eligible.map((m) => m.cost_per_won);
  const cpd = eligible.map((m) => m.cost_per_demo);
  const anyWon = cpw.some((c) => Number.isFinite(c) && c > 0);
  const metric = anyWon ? cpw : cpd;
  const finite = metric.filter((c) => Number.isFinite(c) && c > 0);
  if (finite.length === 0) return eligible.map(() => 1);
  const best = Math.min(...finite);
  return metric.map((c) =>
    Number.isFinite(c) && c > 0 ? 1 + best / c : 1,
  );
}

/**
 * Turn a share distribution into a concrete per-geo source assignment.
 *
 * Uses the largest-remainder (Hamilton) method to convert fractional shares into
 * integer geo counts that sum EXACTLY to `geoCount`, then lays the sources out
 * in a stable, interleaved order (highest-share source first). Deterministic:
 * same shares + same geoCount → same array, so BullMQ job names/data stay stable
 * across restarts.
 *
 * Returns [] when shares is empty or geoCount <= 0 — the caller's signal to fall
 * back to its fixed single-source behavior.
 */
export function assignSourcesToGeos(
  shares: SourceShare[],
  geoCount: number,
): DiscoverySource[] {
  if (shares.length === 0 || geoCount <= 0) return [];

  // Sort by share desc (stable tiebreak on source name) so the layout is
  // deterministic and the top source leads.
  const sorted = [...shares].sort(
    (a, b) => b.share - a.share || a.source.localeCompare(b.source),
  );

  // Largest-remainder apportionment of geoCount seats across sources.
  const exact = sorted.map((s) => s.share * geoCount);
  const base = exact.map((e) => Math.floor(e));
  let assigned = base.reduce((a, b) => a + b, 0);
  let remaining = geoCount - assigned;

  // Hand out leftover seats to the largest fractional remainders first.
  const remainders = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  const counts = [...base];
  for (let k = 0; remaining > 0 && k < remainders.length; k++) {
    counts[remainders[k]!.i]!++;
    remaining--;
  }
  // If rounding still left seats (all remainders 0), give them to the top source.
  while (remaining > 0) {
    counts[0]!++;
    remaining--;
  }

  // Build the per-geo array by round-robin over sources with remaining counts,
  // top-share source first — spreads sources across geos rather than clumping.
  const out: DiscoverySource[] = [];
  const pool = counts.map((c, i) => ({ source: sorted[i]!.source, left: c }));
  while (out.length < geoCount) {
    let progressed = false;
    for (const p of pool) {
      if (p.left > 0) {
        out.push(p.source);
        p.left--;
        progressed = true;
        if (out.length >= geoCount) break;
      }
    }
    if (!progressed) break; // safety — should never happen (counts sum to geoCount)
  }
  return out;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : n;
}
