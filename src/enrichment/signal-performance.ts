/**
 * Signal performance (close the feedback loop).
 *
 * Answers "which signals actually predict conversion?" so the ICP weights in
 * agent.yaml stop being guesses. For each signal it computes lift =
 * P(advanced | signal present) / P(advanced overall). Lift > 1 means the signal
 * is predictive; ~1 means it's noise; < 1 means it's anti-predictive.
 *
 * "Advanced" = the lead reached a real sales stage (engaged or beyond). This is
 * ADVISORY: it needs a meaningful number of advanced leads before the numbers
 * mean anything (gated by min_sample), and it recommends weight changes rather
 * than applying them — a human keeps the wheel.
 */

import { Lead } from '../db/models/lead.js';
import { mineOutcomes, type OutcomeMiningReport } from '../learning/outcome-mining.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('enrichment:signal-performance');

const ADVANCED_STAGES = [
  'engaged', 'demo_booked', 'demo_done', 'negotiating', 'verbal_yes', 'won',
  'onboarding_kickoff', 'onboarding_in_progress', 'activated', 'healthy', 'expansion_ready',
];

const BOOLEAN_SIGNALS = [
  'has_website', 'ig_active', 'celebration_focus', 'festival_campaigns',
  'wholesale_only_hint', 'online_only_hint', 'non_bakery_primary_hint', 'contactable',
] as const;

export interface SignalLift {
  signal: string;
  leads_with: number;
  advanced_with: number;
  rate_with: number; // P(advanced | signal)
  lift: number; // rate_with / base_rate
  recommendation: 'increase' | 'keep' | 'decrease' | 'insufficient_data';
}

export interface SignalReport {
  total_leads: number;
  advanced_leads: number;
  base_rate: number;
  min_sample: number;
  signals: SignalLift[];
  has_research_lift?: SignalLift; // leads with web_research vs without
  /** Recurring won/lost post-mortem themes, surfaced
   *  alongside lead-signal lift rather than as a disconnected third report — same
   *  advisory-only philosophy: ranks and returns, never applies anything itself. */
  outcome_mining: OutcomeMiningReport;
}

export async function signalPerformance(opts?: {
  since?: Date;
  min_sample?: number;
  /** Optional brand filter (brand scoping). When supplied, only
   *  that brand's Leads feed the lift computation. Omitted (undefined) by the
   *  pre-existing caller (`/discovery_rank signals`) to preserve its current
   *  cross-brand-pooled behavior unchanged. */
  brand?: string;
}): Promise<SignalReport> {
  const minSample = opts?.min_sample ?? 10;
  const match: Record<string, unknown> = { deleted_at: null };
  if (opts?.since) match.createdAt = { $gte: opts.since };
  if (opts?.brand) match.brand = opts.brand;

  const leads = await Lead.find(match)
    .select('signals pipeline_stage enrichment_data')
    .lean();

  const total = leads.length;
  const advanced = (l: { pipeline_stage?: string }) =>
    ADVANCED_STAGES.includes(l.pipeline_stage ?? '');
  const advancedCount = leads.filter(advanced).length;
  const baseRate = total > 0 ? advancedCount / total : 0;

  const signals: SignalLift[] = [];
  for (const key of BOOLEAN_SIGNALS) {
    const withSig = leads.filter(
      (l) => Boolean((l.signals as Record<string, unknown> | undefined)?.[key]),
    );
    signals.push(buildLift(key, withSig, advanced, baseRate, minSample));
  }

  // detected_pains presence (array non-empty)
  const withPains = leads.filter((l) => {
    const p = (l.signals as { detected_pains?: unknown[] } | undefined)?.detected_pains;
    return Array.isArray(p) && p.length > 0;
  });
  signals.push(buildLift('detected_pains_present', withPains, advanced, baseRate, minSample));

  // web_research presence
  const withResearch = leads.filter(
    (l) => Boolean((l.enrichment_data as { web_research?: unknown } | undefined)?.web_research),
  );
  const has_research_lift = buildLift('web_research_present', withResearch, advanced, baseRate, minSample);

  signals.sort((a, b) => b.lift - a.lift);

  // Delegates to the outcome-mining aggregation rather than re-deriving
  // it — same trailing-window semantics, computed here from `since` when given.
  const now = new Date();
  const outcome_mining = await mineOutcomes(
    opts?.since
      ? { windowDays: daysBetween(opts.since, now), now, brand: opts?.brand }
      : { now, brand: opts?.brand },
  );

  log.info({ total, advancedCount, baseRate: round3(baseRate) }, 'Signal performance computed');

  return {
    total_leads: total,
    advanced_leads: advancedCount,
    base_rate: round3(baseRate),
    min_sample: minSample,
    signals,
    has_research_lift,
    outcome_mining,
  };
}

function daysBetween(since: Date, until: Date): number {
  return Math.max(1, Math.round((until.getTime() - since.getTime()) / (24 * 3600_000)));
}

export function buildLift(
  signal: string,
  withSig: Array<{ pipeline_stage?: string }>,
  advanced: (l: { pipeline_stage?: string }) => boolean,
  baseRate: number,
  minSample: number,
): SignalLift {
  const leads_with = withSig.length;
  const advanced_with = withSig.filter(advanced).length;
  const rate_with = leads_with > 0 ? advanced_with / leads_with : 0;
  const lift = baseRate > 0 ? rate_with / baseRate : 0;
  let recommendation: SignalLift['recommendation'];
  if (baseRate <= 0 || leads_with < minSample) recommendation = 'insufficient_data';
  else if (lift >= 1.25) recommendation = 'increase';
  else if (lift <= 0.75) recommendation = 'decrease';
  else recommendation = 'keep';
  return {
    signal,
    leads_with,
    advanced_with,
    rate_with: round3(rate_with),
    lift: round2(lift),
    recommendation,
  };
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
function round3(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}
