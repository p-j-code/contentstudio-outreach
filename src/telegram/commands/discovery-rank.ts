/**
 * /discovery-rank — head-to-head provider leaderboard.
 *
 * Usage:
 *   /discovery-rank                  — last 30 days (or config default)
 *   /discovery-rank 7                — last 7 days
 *   /discovery-rank batch <prefix>   — single hybrid batch (id prefix, 8+ chars)
 *
 * Shows a ranked list of discovery sources by composite score. Components
 * are weighted per `scoring.discovery_ranking.weights` in agent.yaml — see
 * src/discovery/ranker.ts for scoring math.
 */

import type { Context, Telegraf } from 'telegraf';
import { DiscoveryRun } from '../../db/models/discovery-run.js';
import {
  rankProvidersOverWindow,
  loadWeightsFromConfig,
  type ProviderMetrics,
} from '../../discovery/ranker.js';
import { config } from '../../config/loader.js';
import { signalPerformance } from '../../enrichment/signal-performance.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:discovery-rank');

export function registerDiscoveryRankCommand(tg: Telegraf): void {
  tg.command('discovery_rank', (ctx) => handler(ctx));
  // Telegram doesn't allow hyphens in command names; users may try either form.
  // Telegraf treats /discovery-rank as plain text, so we also handle it via .hears().
  tg.hears(/^\/discovery-rank(\s+.*)?$/i, (ctx) => handler(ctx));
}

async function handler(ctx: Context): Promise<void> {
  // Defensive narrowing — both /command and /hears paths land here with a text message.
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const text = msg.text;
  const argsText = text.replace(/^\/discovery[_-]rank/, '').trim();
  const tokens = argsText.split(/\s+/).filter(Boolean);

  const defaultDays = config().agent.scoring?.discovery_ranking?.window_days_default ?? 30;

  // --- Subcommand: signal performance / conversion lift ---
  if (tokens[0] === 'signals') {
    const days = tokens[1] ? Math.max(1, Math.min(365, parseInt(tokens[1], 10))) : 90;
    const r = await signalPerformance({ since: new Date(Date.now() - days * 864e5) });
    const lines = [
      `📈 *Signal performance — last ${days}d*`,
      '',
      `Base advance rate: ${(r.base_rate * 100).toFixed(0)}% (${r.advanced_leads}/${r.total_leads})`,
      '',
    ];
    for (const s of r.signals) {
      lines.push(`\`${s.signal}\` — lift *${s.lift}* (${s.advanced_with}/${s.leads_with}) → _${s.recommendation}_`);
    }
    if (r.has_research_lift) {
      lines.push('', `web_research lift: *${r.has_research_lift.lift}* → _${r.has_research_lift.recommendation}_`);
    }
    const topWin = r.outcome_mining.winning_themes[0];
    const topLoss = r.outcome_mining.losing_themes[0];
    if (topWin || topLoss) {
      lines.push('', `_Recurring post-mortem themes (${r.outcome_mining.won_count}W/${r.outcome_mining.lost_count}L, last ${r.outcome_mining.window_days}d):_`);
      if (topWin) lines.push(`  winning: "${escapeMarkdownLegacy(topWin.theme)}" (${topWin.count}x)`);
      if (topLoss) lines.push(`  losing: "${escapeMarkdownLegacy(topLoss.theme)}" (${topLoss.count}x)`);
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
    return;
  }

  let since: Date;
  let until = new Date();
  let strategy_run_id: string | undefined;
  let headerLabel: string;

  if (tokens[0] === 'batch') {
    const prefix = tokens[1];
    if (!prefix || prefix.length < 8) {
      await ctx.reply(
        '❌ `/discovery-rank batch <id-prefix>` — provide at least 8 characters of the batch ID.',
        { parse_mode: 'Markdown' },
      );
      return;
    }
    // Resolve prefix to a full batch id (regex on the indexed field is OK at this volume).
    const matchingRun = await DiscoveryRun.findOne({
      strategy_run_id: new RegExp('^' + escapeRegex(prefix)),
    })
      .sort({ started_at: 1 })
      .lean();
    if (!matchingRun) {
      await ctx.reply(`❌ No hybrid batch found with prefix \`${prefix}\``, {
        parse_mode: 'Markdown',
      });
      return;
    }
    strategy_run_id = matchingRun.strategy_run_id ?? undefined;
    // Tight window around the batch — from first run to now.
    since = matchingRun.started_at ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    headerLabel = `hybrid batch \`${(strategy_run_id ?? '').slice(0, 8)}\``;
  } else {
    const days = tokens[0] ? Math.max(1, Math.min(180, parseInt(tokens[0], 10))) : defaultDays;
    if (tokens[0] && isNaN(parseInt(tokens[0], 10))) {
      await ctx.reply(
        '❌ First argument must be a number of days, or `batch <id>`.\n\n' +
          'Examples:\n`/discovery-rank`\n`/discovery-rank 7`\n`/discovery-rank batch a1b2c3d4`',
        { parse_mode: 'Markdown' },
      );
      return;
    }
    since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    headerLabel = `last ${days} days`;
  }

  log.info({ since, until, strategy_run_id }, 'Running discovery rank');

  const weights = loadWeightsFromConfig();
  const ranked = await rankProvidersOverWindow({ since, until, strategy_run_id, weights });

  if (ranked.length === 0) {
    await ctx.reply(
      `📊 *Discovery leaderboard — ${headerLabel}*\n\n_No discovery runs in this window._`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  await ctx.reply(formatLeaderboard(ranked, headerLabel, weights), { parse_mode: 'Markdown' });
}

// ============================================================
// Formatting
// ============================================================
function formatLeaderboard(
  ranked: ProviderMetrics[],
  headerLabel: string,
  weights: ReturnType<typeof loadWeightsFromConfig>,
): string {
  const lines: string[] = [];
  lines.push(`📊 *Discovery leaderboard — ${headerLabel}*`);
  lines.push('');

  ranked.forEach((m, idx) => {
    const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `  ${idx + 1}.`;
    lines.push(`${medal} \`${m.source}\` — composite *${m.composite_score.toFixed(1)}*`);
    lines.push(
      `    ${m.runs} runs · ₹${m.total_cost_inr.toFixed(2)} · ${m.candidates_found} cand · ${m.new_leads} new`,
    );
    const costPerA = Number.isFinite(m.cost_per_tier_a) ? `₹${m.cost_per_tier_a.toFixed(2)}` : '—';
    const costPerNew = m.cost_per_new_lead > 0 ? `₹${m.cost_per_new_lead.toFixed(2)}` : '—';
    lines.push(
      `    Cost/new: ${costPerNew} · Cost/tier-A: ${costPerA}`,
    );
    lines.push(
      `    Avg ICP: ${m.avg_icp_score.toFixed(1)} · Tier A: ${m.tier_a} (${(m.tier_a_rate * 100).toFixed(0)}%) · Pass: ${(m.icp_pass_rate * 100).toFixed(0)}%`,
    );
    lines.push(
      `    Reply: ${(m.reply_rate * 100).toFixed(0)}% · Demo: ${(m.demo_rate * 100).toFixed(0)}% · Closed: ${m.leads_won}`,
    );
    // Component breakdown — helps the operator see WHY one source ranks above another
    lines.push(
      `    _components: cost ${m.components.cost.toFixed(0)} · quality ${m.components.quality.toFixed(0)} · vol ${m.components.volume.toFixed(0)} · eng ${m.components.engagement.toFixed(0)} · conv ${m.components.conversion.toFixed(0)}_`,
    );
    lines.push('');
  });

  lines.push(
    `_Weights: cost ${pct(weights.cost)} · quality ${pct(weights.quality)} · volume ${pct(weights.volume)} · engagement ${pct(weights.engagement)} · conversion ${pct(weights.conversion)}_`,
  );
  return lines.join('\n');
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
