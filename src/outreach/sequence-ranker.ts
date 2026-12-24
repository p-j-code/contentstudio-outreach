/**
 * Sequence ranker — cross-scores outbound strategies by real conversion outcomes.
 *
 * Aggregates OutreachSequence rows by `strategy_name` over a window and computes
 * per-strategy reply / advance / demo / won rates, then a weighted composite.
 * Same shape as src/discovery/ranker.ts, but the outcome is conversion, not
 * lead-finding. Outputs feed pickAutoSequence (exploit) and `/sequences rank`.
 *
 * Weights come from scoring.sequence_ranking.weights (with sensible defaults).
 */

import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { Lead } from '../db/models/lead.js';
import { Types } from 'mongoose';
import { config } from '../config/loader.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('outreach:ranker');

const ADVANCED_STAGES = [
  'engaged', 'demo_booked', 'demo_done', 'negotiating', 'verbal_yes', 'won',
  'onboarding_kickoff', 'onboarding_in_progress', 'activated', 'healthy', 'expansion_ready',
];
/** Exported so other reconciling readers (e.g. the P5 dashboard WhatsApp panel's
 *  channel-attributed demo count) can reuse the exact same funnel-stage set
 *  rather than redefining it and risking drift. */
// 'no_show' counts as a demo-stage outcome: the sequence's job was to WIN the
// booking, and it did. Attendance is a separate (no-show-detector) concern.
export const DEMO_STAGES = ['demo_booked', 'no_show', 'demo_done', 'negotiating', 'verbal_yes', 'won'];

export interface SequenceMetrics {
  strategy: string;
  runs: number;
  replied: number;
  reply_rate: number;
  advanced: number;
  advance_rate: number;
  demo: number;
  demo_rate: number;
  won: number;
  won_rate: number;
  avg_touches_to_reply: number; // # of touches before the first reply (lower = better)
  components: { reply: number; advance: number; demo: number; won: number; efficiency: number };
  composite_score: number;
}

export interface SequenceRankerWeights {
  reply: number;
  advance: number;
  demo: number;
  won: number;
  efficiency: number; // 1 / (1 + avg_touches_to_reply)
}

const DEFAULT_WEIGHTS: SequenceRankerWeights = {
  reply: 0.20,
  advance: 0.20,
  demo: 0.25,
  won: 0.30,
  efficiency: 0.05,
};

function loadWeights(): SequenceRankerWeights {
  const c = config().agent.scoring?.sequence_ranking?.weights;
  if (!c) return DEFAULT_WEIGHTS;
  const sum = c.reply + c.advance + c.demo + c.won + c.efficiency;
  if (sum <= 0) return DEFAULT_WEIGHTS;
  return {
    reply: c.reply / sum,
    advance: c.advance / sum,
    demo: c.demo / sum,
    won: c.won / sum,
    efficiency: c.efficiency / sum,
  };
}

export async function rankSequenceStrategies(opts: {
  since: Date;
  until?: Date;
  weights?: SequenceRankerWeights;
  /** Optional brand scope. When supplied, only that
   *  brand's sequences are ranked; omitted for cross-brand ops views
   *  (weekly digest, /sequences rank) that intentionally show the pooled
   *  leaderboard. pickAutoSequence's exploit path always supplies it. */
  brand?: string;
}): Promise<SequenceMetrics[]> {
  const until = opts.until ?? new Date();
  const weights = opts.weights ?? loadWeights();

  // Pull all sequences in window, then aggregate in JS — the volume is small.
  const windowFilter = { started_at: { $gte: opts.since, $lte: until } };
  const seqs = await OutreachSequence.find(opts.brand ? withBrand(opts.brand, windowFilter) : windowFilter)
    .select('lead_id strategy_name status replied first_reply_at touches advanced_to_stage converted_won')
    .lean();

  // Lookup leads for current pipeline_stage (the source of truth for advance/demo/won).
  const leadIds = [...new Set(seqs.map((s) => String(s.lead_id)))].map((id) => new Types.ObjectId(id));
  const leads = await Lead.find({ _id: { $in: leadIds } })
    .select('pipeline_stage')
    .lean();
  const stageById = new Map<string, string>(
    leads.map((l) => [String(l._id), (l as { pipeline_stage?: string }).pipeline_stage ?? '']),
  );

  // Group by strategy_name.
  const byStrat = new Map<string, typeof seqs>();
  for (const s of seqs) {
    const k = s.strategy_name;
    const arr = byStrat.get(k) ?? [];
    arr.push(s);
    byStrat.set(k, arr);
  }

  const out: SequenceMetrics[] = [];
  for (const [strategy, rows] of byStrat) {
    const runs = rows.length;
    const replied = rows.filter((r) => r.replied).length;
    const stages = rows.map((r) => stageById.get(String(r.lead_id)) ?? '');
    const advanced = stages.filter((st) => ADVANCED_STAGES.includes(st)).length;
    const demo = stages.filter((st) => DEMO_STAGES.includes(st)).length;
    const won = stages.filter((st) => st === 'won').length;

    // Avg touches to first reply (only over replied sequences).
    const touchesToReplyVals = rows
      .filter((r) => r.replied && r.first_reply_at)
      .map((r) => {
        const t = (r.touches ?? []).filter(
          (tc) => tc.sent_at && tc.sent_at <= (r.first_reply_at as Date),
        ).length;
        return Math.max(1, t);
      });
    const avgTouchesToReply =
      touchesToReplyVals.length > 0
        ? touchesToReplyVals.reduce((a, b) => a + b, 0) / touchesToReplyVals.length
        : 0;

    const reply_rate = runs ? replied / runs : 0;
    const advance_rate = runs ? advanced / runs : 0;
    const demo_rate = runs ? demo / runs : 0;
    const won_rate = runs ? won / runs : 0;
    const efficiency = avgTouchesToReply > 0 ? 1 / (1 + avgTouchesToReply) : 0;

    const components = {
      reply: r2(reply_rate * 100),
      advance: r2(advance_rate * 100),
      demo: r2(demo_rate * 100),
      won: r2(won_rate * 100),
      efficiency: r2(efficiency * 100),
    };
    const composite_score = r2(
      components.reply * weights.reply +
        components.advance * weights.advance +
        components.demo * weights.demo +
        components.won * weights.won +
        components.efficiency * weights.efficiency,
    );

    out.push({
      strategy,
      runs,
      replied,
      reply_rate: r3(reply_rate),
      advanced,
      advance_rate: r3(advance_rate),
      demo,
      demo_rate: r3(demo_rate),
      won,
      won_rate: r3(won_rate),
      avg_touches_to_reply: r2(avgTouchesToReply),
      components,
      composite_score,
    });
  }
  out.sort((a, b) => b.composite_score - a.composite_score);
  log.info({ window_start: opts.since.toISOString(), strategies: out.length }, 'Sequences ranked');
  return out;
}

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
function r3(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}
