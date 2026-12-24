/**
 * /sources — The design operator surface: per-source discovery ROI plus the
 * live revenue-weighted budget-allocation share (src/discovery/budget-
 * allocator.ts). Mirrors `/calls`'s read-only command pattern:
 * Mongo-only reads, ZERO AI calls.
 *
 * Reads the SAME `getSourceRoiPanel()` (src/dashboard/api.ts) the dashboard's
 * `GET /api/dashboard/source-roi` endpoint calls — one reader, two surfaces,
 * so the numbers always reconcile (mirrors the `/calls` + dashboard
 * Calls-panel precedent).
 *
 * Usage:
 *   /sources                — last 60 days (mirrors /close · /retention's
 *                              default window), default brand
 *   /sources 30              — last 30 days, default brand
 *   /sources 30 <brand>      — last 30 days, explicit brand
 */

import type { Telegraf } from 'telegraf';
import { getSourceRoiPanel, type SourceRoiRow } from '../../dashboard/api.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:sources');

const DEFAULT_DAYS = 60;
const MAX_DAYS = 365;

function parseDaysAndBrand(tokens: string[]): { days: number; brand: string } {
  let days = DEFAULT_DAYS;
  let brand = defaultBrand();
  const first = tokens[0];
  if (first && /^\d+$/.test(first)) {
    days = Math.max(1, Math.min(parseInt(first, 10), MAX_DAYS));
    if (tokens[1]) brand = tokens[1];
  } else if (first) {
    brand = first;
  }
  return { days, brand };
}

export function formatSourceRoi(rows: SourceRoiRow[], brand: string, days: number): string {
  const lines: string[] = [`📡 *Source ROI — last ${days} days* (\`${brand}\`)`, ''];

  if (rows.length === 0) {
    lines.push('_No discovery activity in this window._');
    return lines.join('\n');
  }

  rows.forEach((r, idx) => {
    const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `  ${idx + 1}.`;
    const costPerDemo = r.cost_per_demo !== null ? `₹${r.cost_per_demo.toFixed(2)}` : '—';
    const costPerWon = r.cost_per_won !== null ? `₹${r.cost_per_won.toFixed(2)}` : '—';
    lines.push(`${medal} \`${r.source}\``);
    lines.push(`    Leads: ${r.leads} · Demos: ${r.demos} · Won: ${r.won}`);
    lines.push(
      `    Cost/demo: ${costPerDemo} · Cost/won: ${costPerWon} · Alloc share: ${(r.allocation_share * 100).toFixed(1)}%`,
    );
    lines.push('');
  });

  lines.push(
    '_Alloc share is the current revenue-weighted, floored budget-allocator split over this window ' +
      '(src/discovery/budget-allocator.ts) — 0% means the source has no run history in window yet._',
  );
  return lines.join('\n');
}

export function registerSourcesCommand(tg: Telegraf): void {
  tg.command('sources', async (ctx) => {
    const text = ctx.message.text.replace('/sources', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const { days, brand } = parseDaysAndBrand(tokens);

    log.info({ brand, days }, '/sources queried');
    const panel = await getSourceRoiPanel(brand, days);
    await ctx.reply(formatSourceRoi(panel.sources, brand, panel.window_days), { parse_mode: 'Markdown' });
  });
}
