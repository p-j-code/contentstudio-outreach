/**
 * /strategies — manage and evaluate discovery strategies.
 *
 * Subcommands:
 *   /strategies                      — same as `list`
 *   /strategies list                 — show all configured strategies + the built-in hybrid_all
 *   /strategies rank [days]          — leaderboard across strategies over a window (default 30d)
 *   /strategies recommend            — show what /discover auto would pick right now, with reasoning
 *
 * Defined strategies live in `config/agent.yaml > discovery_strategies`. See
 * `src/discovery/strategies.ts` for the loader and auto-picker, and
 * `src/discovery/ranker.ts` for the scoring math.
 */

import type { Context, Telegraf } from 'telegraf';
import { mockDiscoveryProvider } from '../../discovery/mock-provider.js';
import { gmapsDiscoveryProvider } from '../../discovery/gmaps-provider.js';
import {
  BUILTIN_HYBRID_ALL,
  listStrategies,
  pickAutoStrategy,
  type DiscoveryStrategy,
} from '../../discovery/strategies.js';
import {
  loadWeightsFromConfig,
  rankStrategiesOverWindow,
  type StrategyMetrics,
} from '../../discovery/ranker.js';
import type { DiscoverySource } from '../../discovery/types.js';
import { config } from '../../config/loader.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:strategies');

const PROVIDER_AVAILABILITY: { source: DiscoverySource; available: () => boolean }[] = [
  { source: 'mock', available: () => mockDiscoveryProvider.available() },
  { source: 'gmaps', available: () => gmapsDiscoveryProvider.available() },
];

export function registerStrategiesCommand(tg: Telegraf): void {
  tg.command('strategies', (ctx) => handler(ctx));
}

async function handler(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const text = msg.text.replace(/^\/strategies/, '').trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? 'list';

  if (sub === 'list') return handleList(ctx);
  if (sub === 'rank') return handleRank(ctx, tokens.slice(1));
  if (sub === 'recommend') return handleRecommend(ctx);

  await ctx.reply(
    `Unknown subcommand \`${sub}\`. Use: \`list\`, \`rank [days]\`, or \`recommend\`.`,
    { parse_mode: 'Markdown' },
  );
}

// ============================================================
// /strategies list
// ============================================================
async function handleList(ctx: Context): Promise<void> {
  const strategies = listStrategies();
  const available = new Set(
    PROVIDER_AVAILABILITY.filter((p) => p.available()).map((p) => p.source),
  );

  const lines: string[] = ['📋 *Discovery strategies*', ''];

  if (strategies.length === 0) {
    lines.push('_No strategies configured. See `config/agent.yaml > discovery_strategies`._');
  } else {
    for (const s of strategies) {
      const runnable = s.composition.some((c) => available.has(c.source));
      const icon = runnable ? '✅' : '⛔';
      lines.push(`${icon} \`${s.name}\``);
      if (s.description) lines.push(`    _${s.description}_`);
      lines.push(
        `    Composition: ${s.composition
          .map((c) => `\`${c.source}\`(max ${c.max_results})`)
          .join(' + ')}`,
      );
      if (!runnable) {
        lines.push(`    ⚠️  _No provider in this strategy is configured/available._`);
      }
      lines.push('');
    }
  }

  lines.push('*Built-in:*');
  const hybridRunnable = available.size > 0;
  lines.push(
    `${hybridRunnable ? '✅' : '⛔'} \`${BUILTIN_HYBRID_ALL}\` — fans out to every available provider`,
  );
  if (hybridRunnable) {
    lines.push(`    Currently: ${[...available].map((s) => `\`${s}\``).join(', ')}`);
  }

  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

// ============================================================
// /strategies rank [days]
// ============================================================
async function handleRank(ctx: Context, args: string[]): Promise<void> {
  const defaultDays = config().agent.scoring?.discovery_ranking?.window_days_default ?? 30;
  const days =
    args[0] && !isNaN(parseInt(args[0], 10))
      ? Math.max(1, Math.min(180, parseInt(args[0], 10)))
      : defaultDays;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const weights = loadWeightsFromConfig();
  const ranked = await rankStrategiesOverWindow({ since, weights });
  const minSamples = config().agent.scoring.variant_score.min_sample_size ?? 5;

  log.info(
    { days, strategies_ranked: ranked.length },
    'Strategy rank requested',
  );

  if (ranked.length === 0) {
    await ctx.reply(
      `📊 *Strategy leaderboard — last ${days} days*\n\n_No strategy runs in this window. Try \`/discover strategy <name>\` or \`/discover auto\` first._`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  await ctx.reply(formatStrategyLeaderboard(ranked, days, minSamples, weights), {
    parse_mode: 'Markdown',
  });
}

function formatStrategyLeaderboard(
  ranked: StrategyMetrics[],
  days: number,
  minSamples: number,
  weights: ReturnType<typeof loadWeightsFromConfig>,
): string {
  const lines: string[] = [];
  lines.push(`📊 *Strategy leaderboard — last ${days} days*`);
  lines.push('');

  ranked.forEach((m, idx) => {
    const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `  ${idx + 1}.`;
    const lowSample = m.runs < minSamples;
    const sampleNote = lowSample ? ` ⚠️ low sample (${m.runs}/${minSamples})` : '';
    lines.push(`${medal} \`${m.strategy}\` — composite *${m.composite_score.toFixed(1)}*${sampleNote}`);
    lines.push(
      `    ${m.runs} invocations · ₹${m.total_cost_inr.toFixed(2)} · ${m.candidates_found} cand · ${m.new_leads} new`,
    );
    const costPerA = Number.isFinite(m.cost_per_tier_a)
      ? `₹${m.cost_per_tier_a.toFixed(2)}`
      : '—';
    const costPerNew = m.cost_per_new_lead > 0 ? `₹${m.cost_per_new_lead.toFixed(2)}` : '—';
    lines.push(`    Cost/new: ${costPerNew} · Cost/tier-A: ${costPerA}`);
    lines.push(
      `    Avg ICP: ${m.avg_icp_score.toFixed(1)} · Tier A: ${m.tier_a} (${(m.tier_a_rate * 100).toFixed(0)}%) · Pass: ${(m.icp_pass_rate * 100).toFixed(0)}%`,
    );
    lines.push(
      `    Reply: ${(m.reply_rate * 100).toFixed(0)}% · Demo: ${(m.demo_rate * 100).toFixed(0)}% · Closed: ${m.leads_won}`,
    );
    lines.push(
      `    _cost ${m.components.cost.toFixed(0)} · qual ${m.components.quality.toFixed(0)} · vol ${m.components.volume.toFixed(0)} · eng ${m.components.engagement.toFixed(0)} · conv ${m.components.conversion.toFixed(0)}_`,
    );
    lines.push('');
  });

  lines.push(
    `_Weights: cost ${pct(weights.cost)} · quality ${pct(weights.quality)} · volume ${pct(weights.volume)} · engagement ${pct(weights.engagement)} · conversion ${pct(weights.conversion)}_`,
  );
  lines.push(`_Low-sample threshold: ${minSamples} invocations_`);
  return lines.join('\n');
}

// ============================================================
// /strategies recommend
// ============================================================
async function handleRecommend(ctx: Context): Promise<void> {
  const availableSources = new Set(
    PROVIDER_AVAILABILITY.filter((p) => p.available()).map((p) => p.source),
  );
  const candidates = listStrategies().filter((s) =>
    s.composition.some((c) => availableSources.has(c.source)),
  );

  if (candidates.length === 0) {
    await ctx.reply(
      `🤖 *No runnable strategies right now.*\n\nNo configured provider reports \`available()=true\`. Set \`AI_PROVIDER_MODE=mock\` or add API keys.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const days = config().agent.scoring?.discovery_ranking?.window_days_default ?? 30;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const ranked = await rankStrategiesOverWindow({ since });
  const minSamples = config().agent.scoring.variant_score.min_sample_size ?? 5;

  const runs_by_strategy: Record<string, number> = {};
  for (const r of ranked) runs_by_strategy[r.strategy] = r.runs;
  const under_sampled = candidates.filter(
    (s) => (runs_by_strategy[s.name] ?? 0) < minSamples,
  );

  // Use deterministic RNG (always picks first under-sampled or top-ranked) so
  // /strategies recommend is repeatable. The actual /discover auto uses real
  // randomness — recommend just shows the *most likely* pick.
  const pick = pickAutoStrategy({
    candidates,
    history: {
      runs_by_strategy,
      ranked: ranked.map((r) => ({ strategy: r.strategy, composite_score: r.composite_score })),
    },
    rng: () => 0,
  });

  const lines: string[] = [];
  lines.push(`🎯 *Recommendation*`);
  lines.push('');
  if (pick) {
    lines.push(`Next \`/discover auto\` would pick: *\`${pick.picked.name}\`*`);
    lines.push('');
    lines.push(describePickReason(pick.picked, pick.reason, ranked, under_sampled.length));
  } else {
    lines.push('_No pick — empty candidate set._');
  }

  lines.push('');
  lines.push(`*Top-ranked (last ${days} days):*`);
  if (ranked.length === 0) {
    lines.push('_No data yet._');
  } else {
    ranked.slice(0, 3).forEach((r, i) => {
      const flag = r.runs < minSamples ? ' ⚠️ low sample' : '';
      lines.push(
        `  ${i + 1}. \`${r.strategy}\` — composite ${r.composite_score.toFixed(1)} (${r.runs} invocations)${flag}`,
      );
    });
  }

  if (under_sampled.length > 0) {
    lines.push('');
    lines.push(`*Under-sampled (will be explored first):*`);
    for (const s of under_sampled) {
      lines.push(
        `  • \`${s.name}\` — ${runs_by_strategy[s.name] ?? 0}/${minSamples} invocations`,
      );
    }
  }

  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

function describePickReason(
  picked: DiscoveryStrategy,
  reason: 'explore_undersampled' | 'exploit_top' | 'explore_random' | 'no_history',
  ranked: { strategy: string; composite_score: number; runs: number }[],
  undersampledCount: number,
): string {
  switch (reason) {
    case 'explore_undersampled':
      return `_Why:_ \`${picked.name}\` is in the under-sampled set (${undersampledCount} strategies need more data). The auto-picker prioritizes exploration here — we don't have enough runs yet to trust a rank.`;
    case 'exploit_top': {
      const top = ranked[0];
      const second = ranked[1];
      const gap = top && second ? top.composite_score - second.composite_score : 0;
      return (
        `_Why:_ \`${picked.name}\` is the top-ranked strategy (composite ${top?.composite_score.toFixed(1) ?? '—'})` +
        (second ? `, ahead of \`${second.strategy}\` by ${gap.toFixed(1)} points.` : '.')
      );
    }
    case 'explore_random':
      return `_Why:_ ε-greedy random exploration — all strategies are sampled, this pick avoids over-committing to the current leader.`;
    case 'no_history':
      return `_Why:_ no ranking history available; deterministic fallback pick.`;
  }
}

// ============================================================
// Helpers
// ============================================================
function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}
