/**
 * Discovery provider ranker.
 *
 * Computes per-provider performance metrics over a time window and a composite
 * score for head-to-head comparison. Pure scoring math lives in `scoreMetrics()`;
 * the DB-aware wrapper `rankProvidersOverWindow()` aggregates from DiscoveryRun
 * + Lead collections and feeds the math.
 *
 * Composite scoring components (each normalized to 0–100, then weighted):
 *
 *   cost        = 100 * (1 − cost_per_tier_a / max_cost_per_tier_a)
 *                 (falls back to cost_per_new_lead if no tier-A yet)
 *   quality     = avg_icp_score                       (already 0–100)
 *   volume      = 100 * (new_leads / max_new_leads)
 *   engagement  = 100 * reply_rate
 *   conversion  = 100 * close_rate                    (0 early; demo_rate
 *                                                      used as proxy if no
 *                                                      closes anywhere)
 *
 * Weights live in config.agent.scoring.discovery_ranking (with sensible
 * defaults if absent). Early on, conversion contributes ≈0 to everyone equally,
 * so quality + cost dominate; weights matter more as pipeline data accrues.
 */

import type { PipelineStage } from 'mongoose';
import { DiscoveryRun } from '../db/models/discovery-run.js';
import { Lead } from '../db/models/lead.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('discovery:ranker');

// ============================================================
// Types
// ============================================================

export interface ProviderRawCounts {
  source: string;
  // Run aggregates
  runs: number;
  total_cost_inr: number;
  candidates_found: number;
  duplicates_skipped: number;
  // Lead aggregates (leads where first_discovered_via === source AND
  // first sighting was inside the window)
  new_leads: number;
  sum_icp_score: number;
  tier_a: number;
  tier_b: number;
  tier_c: number;
  tier_rejected: number;
  leads_touched: number;       // pipeline_stage > 'cold'
  leads_engaged: number;       // engaged or further
  leads_demo_booked: number;   // demo_booked or further
  leads_won: number;
}

export interface ProviderMetrics extends ProviderRawCounts {
  // Quality
  avg_icp_score: number;
  icp_pass_rate: number;       // (tier A+B+C) / new_leads
  tier_a_rate: number;
  // Cost efficiency
  cost_per_candidate: number;
  cost_per_new_lead: number;
  cost_per_tier_a: number;     // Infinity if zero tier-A
  // ROI efficiency — same Infinity-on-zero guard as
  // cost_per_tier_a. Additive only: these do NOT feed the composite_score math.
  // Consumed by src/discovery/budget-allocator.ts for revenue-weighted budget
  // allocation and surfaced (read-only) by /discovery_rank.
  cost_per_demo: number;       // Infinity if zero demos booked
  cost_per_won: number;        // Infinity if zero closes
  // Conversion
  reply_rate: number;
  demo_rate: number;
  close_rate: number;
  // Composite components (each 0–100) and final score
  components: {
    cost: number;
    quality: number;
    volume: number;
    engagement: number;
    conversion: number;
  };
  composite_score: number;
}

export interface RankerWeights {
  cost: number;
  quality: number;
  volume: number;
  engagement: number;
  conversion: number;
}

const DEFAULT_WEIGHTS: RankerWeights = {
  cost: 0.40,
  quality: 0.30,
  volume: 0.10,
  engagement: 0.15,
  conversion: 0.05,
};

// ============================================================
// Pure scoring (testable without DB)
// ============================================================

/**
 * Score a set of providers head-to-head. Pure function over raw counts.
 *
 * Normalization is relative: the best cost-per-tier-A across providers gets
 * cost=100, others scale down. Quality is absolute (ICP score is already 0–100).
 * Returns providers sorted by composite_score descending.
 */
export function scoreMetrics(
  raws: ProviderRawCounts[],
  weights: RankerWeights = DEFAULT_WEIGHTS,
): ProviderMetrics[] {
  if (raws.length === 0) return [];

  // Derive per-provider rates first.
  const derived = raws.map((r): Omit<ProviderMetrics, 'components' | 'composite_score'> => {
    const avg_icp = r.new_leads > 0 ? r.sum_icp_score / r.new_leads : 0;
    const tier_passed = r.tier_a + r.tier_b + r.tier_c;
    return {
      ...r,
      avg_icp_score: round2(avg_icp),
      icp_pass_rate: r.new_leads > 0 ? round3(tier_passed / r.new_leads) : 0,
      tier_a_rate: r.new_leads > 0 ? round3(r.tier_a / r.new_leads) : 0,
      cost_per_candidate:
        r.candidates_found > 0 ? round2(r.total_cost_inr / r.candidates_found) : 0,
      cost_per_new_lead: r.new_leads > 0 ? round2(r.total_cost_inr / r.new_leads) : 0,
      cost_per_tier_a:
        r.tier_a > 0 ? round2(r.total_cost_inr / r.tier_a) : Number.POSITIVE_INFINITY,
      cost_per_demo:
        r.leads_demo_booked > 0
          ? round2(r.total_cost_inr / r.leads_demo_booked)
          : Number.POSITIVE_INFINITY,
      cost_per_won:
        r.leads_won > 0 ? round2(r.total_cost_inr / r.leads_won) : Number.POSITIVE_INFINITY,
      reply_rate: r.new_leads > 0 ? round3(r.leads_touched / r.new_leads) : 0,
      demo_rate: r.new_leads > 0 ? round3(r.leads_demo_booked / r.new_leads) : 0,
      close_rate: r.new_leads > 0 ? round3(r.leads_won / r.new_leads) : 0,
    };
  });

  // Cross-provider normalization. Guard against degenerate cases.
  const maxNewLeads = Math.max(1, ...derived.map((d) => d.new_leads));
  const anyTierA = derived.some((d) => d.tier_a > 0);
  const anyCloses = derived.some((d) => d.leads_won > 0);

  // For cost component, lower is better. Use the min finite cost_per_tier_a
  // as the "best" (score=100). If no provider has tier-A yet, fall back to
  // cost_per_new_lead. If neither metric is finite anywhere, cost component = 0.
  const costMetric = (d: (typeof derived)[number]) =>
    anyTierA ? d.cost_per_tier_a : d.cost_per_new_lead;
  const finiteCosts = derived.map(costMetric).filter((c) => Number.isFinite(c) && c > 0);
  const minCost = finiteCosts.length > 0 ? Math.min(...finiteCosts) : 0;

  const enriched = derived.map((d): ProviderMetrics => {
    const cm = costMetric(d);
    // Cost component (0–100), where higher = cheaper.
    //   cm = 0 (free provider, e.g. mock with no cost tracked) → 100 (best).
    //   cm matches minCost → 100.
    //   cm > minCost → scaled down by ratio.
    //   cm is Infinity (no tier-A AND fallback to cost_per_new_lead also 0/0) → 0.
    // Before this fix, cm=0 hit `(minCost / 0) * 100 = Infinity` and polluted
    // the composite. Now a free provider correctly gets the maximum cost score.
    let cost: number;
    if (cm === 0) {
      cost = 100; // free is as cost-efficient as it gets
    } else if (minCost > 0 && Number.isFinite(cm)) {
      cost = round2((minCost / cm) * 100);
    } else {
      cost = 0;
    }
    const quality = round2(d.avg_icp_score); // already 0–100
    const volume = round2((d.new_leads / maxNewLeads) * 100);
    const engagement = round2(d.reply_rate * 100);
    // If nobody has closed yet, conversion is effectively unmeasurable —
    // use demo_rate as a leading proxy so the component isn't dead weight.
    const conversion = anyCloses ? round2(d.close_rate * 100) : round2(d.demo_rate * 100);

    const components = { cost, quality, volume, engagement, conversion };
    const composite_score = round2(
      components.cost * weights.cost +
        components.quality * weights.quality +
        components.volume * weights.volume +
        components.engagement * weights.engagement +
        components.conversion * weights.conversion,
    );

    return { ...d, components, composite_score };
  });

  enriched.sort((a, b) => b.composite_score - a.composite_score);
  return enriched;
}

// ============================================================
// DB-aware wrapper
// ============================================================

export async function rankProvidersOverWindow(opts: {
  /** Inclusive lower bound on DiscoveryRun.started_at and Lead.createdAt. */
  since: Date;
  /** Optional upper bound (default: now). */
  until?: Date;
  /** Filter to a single strategy_run_id for per-batch ranking. */
  strategy_run_id?: string;
  weights?: RankerWeights;
  /** Optional brand filter (dashboard/`/sources` panel).
   *  Aggregations are NOT auto-scoped by query middleware, so this adds an
   *  explicit `$match:{brand}` as the first stage of both the DiscoveryRun and
   *  Lead pipelines when provided. Omitted (undefined) by every pre-existing
   *  caller (the nightly scheduler, `/discovery-rank`) to preserve their
   *  current cross-brand ranking behavior unchanged. */
  brand?: string;
}): Promise<ProviderMetrics[]> {
  const until = opts.until ?? new Date();
  const weights = opts.weights ?? loadWeightsFromConfig();

  // --- Aggregate DiscoveryRun stats per source ---
  const runMatch: Record<string, unknown> = {
    started_at: { $gte: opts.since, $lte: until },
  };
  if (opts.strategy_run_id) runMatch.strategy_run_id = opts.strategy_run_id;
  if (opts.brand) runMatch.brand = opts.brand;

  const runStages: PipelineStage[] = [
    { $match: runMatch },
    {
      $group: {
        _id: '$source',
        runs: { $sum: 1 },
        total_cost_inr: { $sum: '$cost_inr' },
        candidates_found: { $sum: '$candidates_found' },
        duplicates_skipped: { $sum: '$duplicates_skipped' },
      },
    },
  ];
  const runAgg = (await DiscoveryRun.aggregate(runStages)) as Array<{
    _id: string;
    runs: number;
    total_cost_inr: number;
    candidates_found: number;
    duplicates_skipped: number;
  }>;

  // --- Aggregate Lead stats per first_discovered_via ---
  const leadMatch: Record<string, unknown> = {
    first_discovered_via: { $exists: true, $ne: null },
    createdAt: { $gte: opts.since, $lte: until },
  };
  // For per-batch ranking, restrict to leads attributed to a run from this batch.
  if (opts.strategy_run_id) {
    const batchRunIds = await DiscoveryRun.find(
      { strategy_run_id: opts.strategy_run_id },
      { _id: 1 },
    ).lean();
    leadMatch.first_discovery_run_id = { $in: batchRunIds.map((r) => r._id) };
  }
  if (opts.brand) leadMatch.brand = opts.brand;

  const leadStages: PipelineStage[] = [
    { $match: leadMatch },
    {
      $group: {
        _id: '$first_discovered_via',
        new_leads: { $sum: 1 },
        sum_icp_score: { $sum: { $ifNull: ['$icp_score', 0] } },
        tier_a: { $sum: { $cond: [{ $eq: ['$tier', 'A'] }, 1, 0] } },
        tier_b: { $sum: { $cond: [{ $eq: ['$tier', 'B'] }, 1, 0] } },
        tier_c: { $sum: { $cond: [{ $eq: ['$tier', 'C'] }, 1, 0] } },
        tier_rejected: { $sum: { $cond: [{ $eq: ['$tier', 'rejected'] }, 1, 0] } },
        leads_touched: {
          $sum: {
            $cond: [{ $not: { $eq: ['$pipeline_stage', 'cold'] } }, 1, 0],
          },
        },
        leads_engaged: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'engaged',
                    'demo_booked',
                    // 'no_show' still counts as demo_booked-or-further for source
                    // ROI: this source DID produce a booked demo. Without it,
                    // cost_per_demo/demo_rate silently under-credit any source
                    // whose leads booked and then didn't attend.
                    'no_show',
                    'demo_done',
                    'negotiating',
                    'verbal_yes',
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
        leads_demo_booked: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'demo_booked',
                    // 'no_show' still counts as demo_booked-or-further for source
                    // ROI: this source DID produce a booked demo. Without it,
                    // cost_per_demo/demo_rate silently under-credit any source
                    // whose leads booked and then didn't attend.
                    'no_show',
                    'demo_done',
                    'negotiating',
                    'verbal_yes',
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
        leads_won: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ];
  const leadAgg = (await Lead.aggregate(leadStages)) as Array<{
    _id: string;
    new_leads: number;
    sum_icp_score: number;
    tier_a: number;
    tier_b: number;
    tier_c: number;
    tier_rejected: number;
    leads_touched: number;
    leads_engaged: number;
    leads_demo_booked: number;
    leads_won: number;
  }>;

  // --- Merge by source ---
  const sources = new Set<string>([
    ...runAgg.map((r) => r._id),
    ...leadAgg.map((l) => l._id),
  ]);
  const raws: ProviderRawCounts[] = [];
  for (const source of sources) {
    const runRow = runAgg.find((r) => r._id === source);
    const leadRow = leadAgg.find((l) => l._id === source);
    raws.push({
      source,
      runs: runRow?.runs ?? 0,
      total_cost_inr: round2(runRow?.total_cost_inr ?? 0),
      candidates_found: runRow?.candidates_found ?? 0,
      duplicates_skipped: runRow?.duplicates_skipped ?? 0,
      new_leads: leadRow?.new_leads ?? 0,
      sum_icp_score: leadRow?.sum_icp_score ?? 0,
      tier_a: leadRow?.tier_a ?? 0,
      tier_b: leadRow?.tier_b ?? 0,
      tier_c: leadRow?.tier_c ?? 0,
      tier_rejected: leadRow?.tier_rejected ?? 0,
      leads_touched: leadRow?.leads_touched ?? 0,
      leads_engaged: leadRow?.leads_engaged ?? 0,
      leads_demo_booked: leadRow?.leads_demo_booked ?? 0,
      leads_won: leadRow?.leads_won ?? 0,
    });
  }

  const ranked = scoreMetrics(raws, weights);
  log.info(
    {
      window_start: opts.since.toISOString(),
      window_end: until.toISOString(),
      provider_count: ranked.length,
      hybrid_batch_id: opts.strategy_run_id,
    },
    'Discovery providers ranked',
  );
  return ranked;
}

// ============================================================
// Strategy-level ranking
// ============================================================

/**
 * Strategy metrics extend ProviderMetrics with strategy-specific context.
 * `strategy` is the name; the underlying composite math is identical to the
 * provider ranker, which means a strategy that runs only gmaps will score
 * identically to the gmaps provider on equivalent data (intentional —
 * gives operators a consistent reading).
 */
export interface StrategyMetrics extends Omit<ProviderMetrics, 'source'> {
  strategy: string;
}

export async function rankStrategiesOverWindow(opts: {
  since: Date;
  until?: Date;
  weights?: RankerWeights;
  /** Optional brand filter — mirrors rankProvidersOverWindow's
   *  `brand` opt exactly: aggregations are NOT auto-scoped by query middleware,
   *  so this adds an explicit `$match:{brand}` as the first stage of all three
   *  pipelines below when provided. Omitted (undefined) by every pre-existing
   *  caller (the Telegram /discover + /strategies commands) to preserve their
   *  current cross-brand ranking behavior unchanged. */
  brand?: string;
}): Promise<StrategyMetrics[]> {
  const until = opts.until ?? new Date();
  const weights = opts.weights ?? loadWeightsFromConfig();

  // --- DiscoveryRun → group by strategy_name ---
  const runMatch: Record<string, unknown> = {
    started_at: { $gte: opts.since, $lte: until },
    strategy_name: { $exists: true, $ne: null },
  };
  if (opts.brand) runMatch.brand = opts.brand;
  const runStages: PipelineStage[] = [
    { $match: runMatch },
    {
      $group: {
        _id: '$strategy_name',
        runs: { $sum: 1 },
        total_cost_inr: { $sum: '$cost_inr' },
        candidates_found: { $sum: '$candidates_found' },
        duplicates_skipped: { $sum: '$duplicates_skipped' },
      },
    },
  ];
  const runAgg = (await DiscoveryRun.aggregate(runStages)) as Array<{
    _id: string;
    runs: number;
    total_cost_inr: number;
    candidates_found: number;
    duplicates_skipped: number;
  }>;

  // For strategy "runs" we want number of *strategy invocations*, not the
  // number of per-provider DiscoveryRuns. Compute that separately: distinct
  // strategy_run_id count per strategy_name.
  const invocationMatch: Record<string, unknown> = {
    started_at: { $gte: opts.since, $lte: until },
    strategy_name: { $exists: true, $ne: null },
    strategy_run_id: { $exists: true, $ne: null },
  };
  if (opts.brand) invocationMatch.brand = opts.brand;
  const invocationStages: PipelineStage[] = [
    { $match: invocationMatch },
    { $group: { _id: { name: '$strategy_name', run: '$strategy_run_id' } } },
    { $group: { _id: '$_id.name', invocations: { $sum: 1 } } },
  ];
  const invAgg = (await DiscoveryRun.aggregate(invocationStages)) as Array<{
    _id: string;
    invocations: number;
  }>;
  const invocationsByName = new Map(invAgg.map((r) => [r._id, r.invocations]));

  // --- Lead → group by first_discovered_strategy ---
  const leadMatch: Record<string, unknown> = {
    first_discovered_strategy: { $exists: true, $ne: null },
    createdAt: { $gte: opts.since, $lte: until },
  };
  if (opts.brand) leadMatch.brand = opts.brand;
  const leadStages: PipelineStage[] = [
    { $match: leadMatch },
    {
      $group: {
        _id: '$first_discovered_strategy',
        new_leads: { $sum: 1 },
        sum_icp_score: { $sum: { $ifNull: ['$icp_score', 0] } },
        tier_a: { $sum: { $cond: [{ $eq: ['$tier', 'A'] }, 1, 0] } },
        tier_b: { $sum: { $cond: [{ $eq: ['$tier', 'B'] }, 1, 0] } },
        tier_c: { $sum: { $cond: [{ $eq: ['$tier', 'C'] }, 1, 0] } },
        tier_rejected: { $sum: { $cond: [{ $eq: ['$tier', 'rejected'] }, 1, 0] } },
        leads_touched: {
          $sum: { $cond: [{ $not: { $eq: ['$pipeline_stage', 'cold'] } }, 1, 0] },
        },
        leads_engaged: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'engaged',
                    'demo_booked',
                    // 'no_show' still counts as demo_booked-or-further for source
                    // ROI: this source DID produce a booked demo. Without it,
                    // cost_per_demo/demo_rate silently under-credit any source
                    // whose leads booked and then didn't attend.
                    'no_show',
                    'demo_done',
                    'negotiating',
                    'verbal_yes',
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
        leads_demo_booked: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'demo_booked',
                    // 'no_show' still counts as demo_booked-or-further for source
                    // ROI: this source DID produce a booked demo. Without it,
                    // cost_per_demo/demo_rate silently under-credit any source
                    // whose leads booked and then didn't attend.
                    'no_show',
                    'demo_done',
                    'negotiating',
                    'verbal_yes',
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
        leads_won: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$pipeline_stage',
                  [
                    'won',
                    'onboarding_kickoff',
                    'onboarding_in_progress',
                    'activated',
                    'healthy',
                    'expansion_ready',
                  ],
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ];
  const leadAgg = (await Lead.aggregate(leadStages)) as Array<{
    _id: string;
    new_leads: number;
    sum_icp_score: number;
    tier_a: number;
    tier_b: number;
    tier_c: number;
    tier_rejected: number;
    leads_touched: number;
    leads_engaged: number;
    leads_demo_booked: number;
    leads_won: number;
  }>;

  const strategies = new Set<string>([
    ...runAgg.map((r) => r._id),
    ...leadAgg.map((l) => l._id),
  ]);
  const raws: ProviderRawCounts[] = [];
  for (const strategy of strategies) {
    const runRow = runAgg.find((r) => r._id === strategy);
    const leadRow = leadAgg.find((l) => l._id === strategy);
    raws.push({
      // Stash strategy name in `source` so scoreMetrics works without changes.
      source: strategy,
      // Override .runs after scoring with the invocation count (more meaningful
      // for a strategy than the per-provider DiscoveryRun count).
      runs: invocationsByName.get(strategy) ?? runRow?.runs ?? 0,
      total_cost_inr: round2(runRow?.total_cost_inr ?? 0),
      candidates_found: runRow?.candidates_found ?? 0,
      duplicates_skipped: runRow?.duplicates_skipped ?? 0,
      new_leads: leadRow?.new_leads ?? 0,
      sum_icp_score: leadRow?.sum_icp_score ?? 0,
      tier_a: leadRow?.tier_a ?? 0,
      tier_b: leadRow?.tier_b ?? 0,
      tier_c: leadRow?.tier_c ?? 0,
      tier_rejected: leadRow?.tier_rejected ?? 0,
      leads_touched: leadRow?.leads_touched ?? 0,
      leads_engaged: leadRow?.leads_engaged ?? 0,
      leads_demo_booked: leadRow?.leads_demo_booked ?? 0,
      leads_won: leadRow?.leads_won ?? 0,
    });
  }

  const scored = scoreMetrics(raws, weights);
  return scored.map((m) => ({ ...m, strategy: m.source } satisfies StrategyMetrics));
}

// ============================================================
// Config helpers
// ============================================================

export function loadWeightsFromConfig(): RankerWeights {
  const fromConfig = config().agent.scoring?.discovery_ranking?.weights;
  if (!fromConfig) return DEFAULT_WEIGHTS;
  // Normalize to sum=1 to avoid bias when weights don't add up.
  const sum =
    fromConfig.cost + fromConfig.quality + fromConfig.volume + fromConfig.engagement + fromConfig.conversion;
  if (sum <= 0) return DEFAULT_WEIGHTS;
  return {
    cost: fromConfig.cost / sum,
    quality: fromConfig.quality / sum,
    volume: fromConfig.volume / sum,
    engagement: fromConfig.engagement / sum,
    conversion: fromConfig.conversion / sum,
  };
}

// ============================================================
// Small numeric helpers
// ============================================================
function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : n;
}
function round3(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n;
}
