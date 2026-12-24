/**
 * Lead discovery — strategies, provider rankings, and triggering runs.
 *
 * `runDiscovery` is the money-spending one: it enqueues 'discovery' jobs that
 * call paid provider APIs (Google Places). Everything else
 * here previews or reports.
 *
 * `previewAutoPick` deliberately only PREVIEWS the auto-picker's choice — the
 * Telegram `/discover auto` form picks AND dispatches in one step, which makes
 * it impossible to see what it would do without paying for it. The console
 * splits the two.
 */

import { Types } from 'mongoose';
import { enqueue } from '../jobs/queue.js';
import { listStrategies, getStrategy, pickAutoStrategy, BUILTIN_HYBRID_ALL } from '../discovery/strategies.js';
import { rankStrategiesOverWindow, loadWeightsFromConfig } from '../discovery/ranker.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:discovery');

/** Mirrors discover.ts's VALID_SOURCES, and the 'discovery' job payload union. */
export const VALID_SOURCES = ['mock', 'gmaps', 'referral', 'manual'] as const;
type DiscoverySource = (typeof VALID_SOURCES)[number];

const DEFAULT_GEO = 'Pune';
const MAX_RESULTS_CAP = 50;

/**
 * A real (paid) provider must not run in `local`, where keys are placeholders
 * and results would be junk. Mirrors discover.ts's isRealSourceBlockedInLocal.
 */
function isRealSourceBlockedInLocal(source: string): boolean {
  return env().AGENT_ENV === 'local' && source !== 'mock';
}

export async function listDiscoveryStrategies(): Promise<
  OpsResult<{
    strategies: { name: string; description: string | null; sources: string[]; available: boolean }[];
    valid_sources: readonly string[];
    hybrid_all: string;
  }>
> {
  const configured = listStrategies();

  return opsOk({
    valid_sources: VALID_SOURCES,
    hybrid_all: BUILTIN_HYBRID_ALL,
    strategies: configured.map((s) => {
      const x = s as unknown as Record<string, unknown>;
      const composition = (x['composition'] ?? []) as { source?: string }[];
      return {
        name: String(x['name'] ?? ''),
        description: (x['description'] as string | undefined) ?? null,
        sources: composition.map((c) => String(c.source ?? '')).filter(Boolean),
        available: true,
      };
    }),
  });
}

function windowSince(days: number): { since: Date; window: number } {
  const window = Math.min(Math.max(1, days), 180);
  return { since: new Date(Date.now() - window * 86400000), window };
}

/** Provider leaderboard over a window. Read-only aggregations, no API calls. */
export async function rankDiscovery(
  brand: string,
  days = 30,
): Promise<OpsResult<{ window_days: number; rankings: unknown[] }>> {
  const { since, window } = windowSince(days);
  const rankings = await rankStrategiesOverWindow({
    brand,
    since,
    weights: loadWeightsFromConfig(),
  });
  return opsOk({ window_days: window, rankings: rankings as unknown[] });
}

/**
 * What `/discover auto` WOULD pick — without dispatching anything.
 *
 * Telegram's auto form picks and dispatches in one step, so there is no way to
 * see the choice without paying for the run. Splitting them is the point of
 * this route.
 */
export async function previewAutoPick(
  brand: string,
  days = 30,
): Promise<OpsResult<{ picked: string | null; reason: string; considered: string[] }>> {
  const { since } = windowSince(days);
  const ranked = await rankStrategiesOverWindow({
    brand,
    since,
    weights: loadWeightsFromConfig(),
  });
  const candidates = listStrategies();

  // The picker needs run counts per strategy plus the ranked list; both come
  // straight off the ranking rows.
  const runsByStrategy: Record<string, number> = {};
  for (const row of ranked) {
    const r = row as unknown as Record<string, unknown>;
    runsByStrategy[String(r['strategy'])] = (r['runs'] as number | undefined) ?? 0;
  }

  const pick = pickAutoStrategy({
    candidates,
    history: {
      runs_by_strategy: runsByStrategy,
      ranked: ranked.map((row) => {
        const r = row as unknown as Record<string, unknown>;
        return {
          strategy: String(r['strategy']),
          composite_score: (r['composite_score'] as number | undefined) ?? 0,
        };
      }),
    },
  });

  if (!pick) return opsOk({ picked: null, reason: 'no eligible strategy', considered: [] });
  return opsOk({ picked: pick.picked.name, reason: pick.reason, considered: pick.considered });
}

export interface RunDiscoveryInput {
  source?: string;
  strategy?: string;
  geo?: string;
  max_results?: number;
  categories?: string[];
}

/**
 * Enqueue discovery. SPENDS MONEY on every real provider.
 *
 * Two shapes: a single `source`, or a named `strategy` that fans out across
 * several providers. Returns the enqueued job ids so the operator can see the
 * blast radius of what they just triggered.
 */
export async function runDiscovery(
  brand: string,
  input: RunDiscoveryInput,
  actor: OpsActor,
): Promise<OpsResult<{ jobs: { source: string; job_id: string | null; max_results: number }[]; geo: string }>> {
  const geo = input.geo?.trim() || DEFAULT_GEO;
  const maxResults = Math.min(Math.max(1, input.max_results ?? 10), MAX_RESULTS_CAP);

  // ---- strategy fan-out ----
  if (input.strategy) {
    const strategy =
      input.strategy === BUILTIN_HYBRID_ALL
        ? { name: BUILTIN_HYBRID_ALL, composition: VALID_SOURCES.filter((s) => !isRealSourceBlockedInLocal(s)).map((source) => ({ source })) }
        : getStrategy(input.strategy);

    if (!strategy) return opsFail('not_found', `unknown strategy "${input.strategy}"`);

    const composition = ((strategy as unknown as Record<string, unknown>)['composition'] ?? []) as {
      source?: string;
      max_results?: number;
    }[];
    const runnable = composition.filter((c) => c.source && !isRealSourceBlockedInLocal(c.source));
    if (runnable.length === 0) {
      return opsFail('conflict', 'no provider in this strategy can run in the current environment');
    }

    // One strategy_run_id groups the fan-out so /discovery-rank can compare the
    // providers head to head — the same grouping the Telegram strategy path does.
    const strategyRunId = new Types.ObjectId().toHexString();
    const jobs: { source: string; job_id: string | null; max_results: number }[] = [];
    for (const step of runnable) {
      const max = Math.min(step.max_results ?? maxResults, MAX_RESULTS_CAP);
      const jobId = await enqueue('discovery', {
        source: step.source as DiscoverySource,
        geo,
        max_results: max,
        strategy_run_id: strategyRunId,
        strategy_name: input.strategy,
        ...(input.categories?.length && { categories_override: input.categories }),
      });
      jobs.push({ source: String(step.source), job_id: jobId ?? null, max_results: max });
    }

    log.warn(
      { actor: actor.label, strategy: input.strategy, geo, jobs: jobs.length, brand, strategy_run_id: strategyRunId },
      'Discovery strategy dispatched from ops console',
    );
    return opsOk({ jobs, geo });
  }

  // ---- single source ----
  const source = input.source ?? 'mock';
  if (!(VALID_SOURCES as readonly string[]).includes(source)) {
    return opsFail('invalid', `source must be one of ${VALID_SOURCES.join(', ')}`);
  }
  if (isRealSourceBlockedInLocal(source)) {
    return opsFail('conflict', `"${source}" cannot run in the local environment — only "mock" is permitted`);
  }

  const jobId = await enqueue('discovery', {
    source: source as DiscoverySource,
    geo,
    max_results: maxResults,
    ...(input.categories?.length && { categories_override: input.categories }),
  });

  log.warn(
    { actor: actor.label, source, geo, max_results: maxResults, brand },
    'Discovery run dispatched from ops console',
  );
  return opsOk({ jobs: [{ source, job_id: jobId ?? null, max_results: maxResults }], geo });
}
