/**
 * /eval — surface the offline eval + regression harness
 * to the operator. Mongo-only read of the persisted `EvalRun` history — NO
 * AI call in this command (mirrors `/score` / `/bandit` / `/cost`).
 *
 * `getLatestEvalRuns()` is the SAME reader the dashboard `/api/dashboard/eval`
 * endpoint calls (dashboard convention — see api.ts), so the Telegram card and
 * the dashboard tile always reconcile to the same numbers.
 *
 * Subcommands:
 *   /eval            — latest run for the default brand
 *   /eval <brand>    — latest run for a specific brand
 */

import type { Telegraf } from 'telegraf';
import { EvalRun } from '../../db/models/eval-run.js';
import { withBrand } from '../../db/brand-scope.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:eval');

interface EvalResultRow {
  fixture_id?: string;
  seeded_regression?: boolean;
  copy_quality?: {
    overall?: number;
    grounded?: number;
    on_voice?: number;
    no_oversell?: number;
    correct_price?: number;
  };
}

/** Lean shape of a persisted EvalRun doc — matches buildEvalRunDoc() in src/scripts/eval.ts. */
interface EvalRunLean {
  _id: unknown;
  brand?: string;
  createdAt?: Date;
  total_fixtures: number;
  intent_accuracy: number;
  route_accuracy: number;
  stage_accuracy: number;
  overall_routing_accuracy: number;
  copy_quality_score: number;
  copy_quality_dimensions?: {
    grounded?: number;
    on_voice?: number;
    no_oversell?: number;
    correct_price?: number;
  };
  results?: EvalResultRow[];
  // ---- Voice half — optional; absent on a earlier run. ----
  voice_quality_score?: number;
  voice_quality_dimensions?: {
    grounded?: number;
    objection_handling?: number;
    booking_appropriateness?: number;
  };
  connect_rate?: number;
  booking_rate?: number;
  voice_call_counts?: {
    dialed?: number;
    connected?: number;
    demo_booked?: number;
  };
  // ---- Few-shot on/off gating comparison — optional; a
  // earlier run simply omits this. ----
  few_shot_comparison?: {
    baseline_score?: number;
    with_few_shot_score?: number;
  };
}

export interface SeededRegressionRow {
  fixture_id: string;
  overall: number | null;
}

/** A single EvalRun, summarized for display. `seeded_regressions` and
 *  `baseline_copy_quality` are derived from `results` (not persisted fields)
 *  so the "score drop" caused by a seeded regression is visible from ONE run,
 *  without needing run-over-run history. */
export interface EvalRunSummary {
  id: string;
  brand: string;
  created_at: Date;
  total_fixtures: number;
  intent_accuracy: number;
  route_accuracy: number;
  stage_accuracy: number;
  overall_routing_accuracy: number;
  copy_quality_score: number;
  copy_quality_dimensions: {
    grounded: number;
    on_voice: number;
    no_oversell: number;
    correct_price: number;
  };
  seeded_regressions: SeededRegressionRow[];
  /** Average copy-quality of non-seeded, scored fixtures — null if none were scored. */
  baseline_copy_quality: number | null;
  // ---- Voice half — undefined (not 0) means "no voice run
  // happened", so a earlier run never renders a fake zeroed voice section. ----
  voice_quality_score?: number;
  voice_quality_dimensions?: {
    grounded?: number;
    objection_handling?: number;
    booking_appropriateness?: number;
  };
  connect_rate?: number;
  booking_rate?: number;
  voice_call_counts?: {
    dialed?: number;
    connected?: number;
    demo_booked?: number;
  };
  // ---- Few-shot on/off gating comparison — undefined (not
  // a fake pair of zeros) means "this run didn't compute it". ----
  few_shot_comparison?: {
    baseline_score?: number;
    with_few_shot_score?: number;
  };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

export function summarizeEvalRun(doc: EvalRunLean): EvalRunSummary {
  const results = doc.results ?? [];
  const seeded_regressions: SeededRegressionRow[] = results
    .filter((r) => r.seeded_regression === true)
    .map((r) => ({ fixture_id: r.fixture_id ?? '?', overall: r.copy_quality?.overall ?? null }));

  const baselineScored = results.filter(
    (r) => r.seeded_regression !== true && typeof r.copy_quality?.overall === 'number',
  );
  const baseline_copy_quality =
    baselineScored.length > 0
      ? round(baselineScored.reduce((s, r) => s + (r.copy_quality?.overall ?? 0), 0) / baselineScored.length)
      : null;

  return {
    id: String(doc._id),
    brand: doc.brand ?? defaultBrand(),
    created_at: doc.createdAt ?? new Date(0),
    total_fixtures: doc.total_fixtures,
    intent_accuracy: doc.intent_accuracy,
    route_accuracy: doc.route_accuracy,
    stage_accuracy: doc.stage_accuracy,
    overall_routing_accuracy: doc.overall_routing_accuracy,
    copy_quality_score: doc.copy_quality_score,
    copy_quality_dimensions: {
      grounded: doc.copy_quality_dimensions?.grounded ?? 0,
      on_voice: doc.copy_quality_dimensions?.on_voice ?? 0,
      no_oversell: doc.copy_quality_dimensions?.no_oversell ?? 0,
      correct_price: doc.copy_quality_dimensions?.correct_price ?? 0,
    },
    seeded_regressions,
    baseline_copy_quality,
    ...(doc.voice_quality_score !== undefined && { voice_quality_score: doc.voice_quality_score }),
    ...(doc.voice_quality_dimensions !== undefined && { voice_quality_dimensions: doc.voice_quality_dimensions }),
    ...(doc.connect_rate !== undefined && { connect_rate: doc.connect_rate }),
    ...(doc.booking_rate !== undefined && { booking_rate: doc.booking_rate }),
    ...(doc.voice_call_counts !== undefined && { voice_call_counts: doc.voice_call_counts }),
    ...(doc.few_shot_comparison !== undefined && { few_shot_comparison: doc.few_shot_comparison }),
  };
}

/** Newest-first EvalRun history for one brand. Shared by `/eval` and the
 *  dashboard `/api/dashboard/eval` endpoint — one reader, two surfaces. */
export async function getLatestEvalRuns(
  brand: string = defaultBrand(),
  limit = 10,
): Promise<EvalRunSummary[]> {
  const rows = (await EvalRun.find(withBrand(brand, {}))
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean()) as unknown as EvalRunLean[];
  return rows.map(summarizeEvalRun);
}

// ============================================================
// Formatting
// ============================================================
export function formatEvalCard(latest: EvalRunSummary, previous?: EvalRunSummary): string {
  const lines: string[] = [];
  lines.push(brandTag(latest.brand));
  lines.push(`📈 *Eval run* — \`${latest.id.slice(-8)}\` (${latest.total_fixtures} fixtures)`);
  lines.push('');
  lines.push('*Routing accuracy*');
  lines.push(
    `  intent ${round(latest.intent_accuracy)}% · route ${round(latest.route_accuracy)}% · ` +
      `stage ${round(latest.stage_accuracy)}% · *ALL 3 ${round(latest.overall_routing_accuracy)}%*`,
  );
  lines.push('');
  lines.push(`*Copy quality:* ${round(latest.copy_quality_score)}/100`);
  const d = latest.copy_quality_dimensions;
  // Metric names carry underscores, so they MUST sit inside a `code` span —
  // bare, each one opens an italic entity Telegram never sees closed and the
  // whole /eval reply is rejected with a 400.
  lines.push(
    `  \`grounded=${round(d.grounded)} on_voice=${round(d.on_voice)} ` +
      `no_oversell=${round(d.no_oversell)} correct_price=${round(d.correct_price)}\``,
  );

  if (previous) {
    const routingDelta = round(latest.overall_routing_accuracy - previous.overall_routing_accuracy);
    const copyDelta = round(latest.copy_quality_score - previous.copy_quality_score);
    lines.push('');
    lines.push(
      `Δ vs previous run: routing ${routingDelta >= 0 ? '+' : ''}${routingDelta}pts · ` +
        `copy ${copyDelta >= 0 ? '+' : ''}${copyDelta}pts`,
    );
  }

  lines.push('');
  if (latest.seeded_regressions.length > 0) {
    lines.push('⚠️ *Seeded regression(s) detected in this run:*');
    for (const r of latest.seeded_regressions) {
      lines.push(`  \`${r.fixture_id}\` scored ${r.overall ?? '?'}/100`);
    }
    if (latest.baseline_copy_quality !== null) {
      const drop = round(latest.baseline_copy_quality - latest.copy_quality_score);
      lines.push(
        `  baseline (non-regression drafts): ${latest.baseline_copy_quality}/100 → aggregate dragged to ` +
          `${round(latest.copy_quality_score)}/100 (−${drop}pts)`,
      );
    }
  } else {
    lines.push('✅ No seeded regressions in this run.');
  }

  if (latest.voice_quality_score !== undefined) {
    lines.push('');
    lines.push(`*Voice quality:* ${round(latest.voice_quality_score)}/100`);
    const vd = latest.voice_quality_dimensions;
    if (vd) {
      lines.push(
        `  \`grounded=${round(vd.grounded ?? 0)} objection_handling=${round(vd.objection_handling ?? 0)} ` +
          `booking_appropriateness=${round(vd.booking_appropriateness ?? 0)}\``,
      );
    }
    if (latest.connect_rate !== undefined || latest.booking_rate !== undefined) {
      lines.push(
        `  \`connect_rate=${round((latest.connect_rate ?? 0) * 100)}% booking_rate=${round((latest.booking_rate ?? 0) * 100)}%\``,
      );
    }
  }

  if (latest.few_shot_comparison) {
    const { baseline_score, with_few_shot_score } = latest.few_shot_comparison;
    lines.push('');
    lines.push('*Few-shot gate:*');
    lines.push(`  baseline ${baseline_score ?? '?'}/100 → with-few-shot ${with_few_shot_score ?? '?'}/100`);
    if (typeof baseline_score === 'number' && typeof with_few_shot_score === 'number') {
      lines.push(with_few_shot_score >= baseline_score ? '  ✅ no regression' : '  ⚠️ regressed');
    }
  }

  lines.push('');
  lines.push(`Run at: \`${latest.created_at.toISOString()}\``);
  return lines.join('\n');
}

// ============================================================
// Command
// ============================================================
export function registerEvalCommand(tg: Telegraf): void {
  tg.command('eval', async (ctx) => {
    const text = ctx.message.text.replace('/eval', '').trim();
    const brandArg = text.split(/\s+/).filter(Boolean)[0];
    const brand = brandArg && brandArg.length > 0 ? brandArg : defaultBrand();

    const runs = await getLatestEvalRuns(brand, 2);
    log.info({ brand, found: runs.length }, '/eval queried');

    if (runs.length === 0) {
      return ctx.reply(
        `${brandTag(brand)}\n📈 *Eval* — no eval runs yet for this brand.\n\n` +
          'Run `npm run eval` to seed the first offline eval + regression run.',
        { parse_mode: 'Markdown' },
      );
    }

    return ctx.reply(formatEvalCard(runs[0]!, runs[1]), { parse_mode: 'Markdown' });
  });
}
