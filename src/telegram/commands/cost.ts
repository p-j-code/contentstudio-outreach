/**
 * /cost — AI spend visibility for the operator.
 *
 * Subcommands:
 *   /cost            — today's live spend + last 7 days + budget %
 *   /cost today      — same as no-args
 *   /cost history    — last 14 days from DailyCostRollup
 *   /cost cache      — Anthropic prompt-cache hit rate per task (last 7 days).
 *                      Verifies prompt-caching savings empirically. Hit rate
 *                      should be >40% within a week for high-frequency tasks
 *                      (planner, conversation) — if it's near 0, caching isn't
 *                      activating and something needs fixing.
 */

import type { Telegraf } from 'telegraf';
import { AiCallLog } from '../../db/models/ai-call-log.js';
import { DailyCostRollup } from '../../db/models/daily-cost-rollup.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';
import { env } from '../../utils/env.js';
import { escapeMarkdownLegacy } from '../../telegram/markdown.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:cost');

function todayIstStart(): Date {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowUtc = new Date();
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);
  const dateStr = nowIst.toISOString().slice(0, 10);
  return new Date(`${dateStr}T00:00:00.000+05:30`);
}

function todayIstDateStr(): string {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowUtc = new Date();
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);
  return nowIst.toISOString().slice(0, 10); // "YYYY-MM-DD" in IST
}

export function lastNIstDateStrings(n: number): string[] {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowUtc = new Date();
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);
  const result: string[] = [];
  for (let i = 1; i <= n; i++) {
    const past = new Date(nowIst.getTime() - i * 24 * 60 * 60 * 1000);
    result.push(past.toISOString().slice(0, 10));
  }
  return result;
  // Returns n descending YYYY-MM-DD strings in IST, starting from yesterday.
  // IST has no DST; subtracting 86400000 ms per day is exact.
}

/**
 * Today's live spend for ONE brand (the aggregate carries a hand-written
 * `$match: { brand }`; the `modeFilter` mock branch is PRESERVED — merged into the
 * same `$match` so `/cost` still works in mock mode where rows are `mode:'mock'`).
 * Absent brand → defaultBrand() (single-brand identical).
 */
export async function todaySpend(
  brand: string = defaultBrand(),
): Promise<{ total: number; byModel: { ai_model: string; cost: number }[] }> {
  const start = todayIstStart();
  const modeFilter = env().AI_PROVIDER_MODE === 'mock' ? {} : { mode: 'live' as const };
  const rows = await AiCallLog.aggregate([
    { $match: { brand, createdAt: { $gte: start }, ...modeFilter, cost_inr: { $exists: true, $ne: null } } },
    { $group: { _id: '$model', cost: { $sum: '$cost_inr' } } },
  ]);
  const total = rows.reduce((s: number, r: { cost: number }) => s + r.cost, 0);
  const byModel = rows.map((r: { _id: string | null; cost: number }) => ({
    ai_model: r._id ?? 'unknown',
    cost: r.cost,
  }));
  byModel.sort((a, b) => b.cost - a.cost);
  return { total, byModel };
}

/** Live spend for ONE brand on a given IST date (history fallback for days the
 *  rollup cron hasn't finalized).: explicit `$match: { brand }`. */
export async function spendForIstDate(dateStr: string, brand: string = defaultBrand()): Promise<number> {
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(`${dateStr}T23:59:59.999+05:30`);
  type AggRow = { total: number };
  const agg = await AiCallLog.aggregate<AggRow>([
    { $match: { brand, createdAt: { $gte: start, $lte: end }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
    { $group: { _id: null, total: { $sum: '$cost_inr' } } },
  ]);
  return agg[0]?.total ?? 0;
}

/**
 * Discover the brands that have AiCallLog rows in a window. `distinct('brand')` is
 * intentionally cross-brand (it ENUMERATES brands rather than reading one brand's
 * data) — it is not the brand-scoped read the NFR-2 rule targets. `modeFilter`
 * mirrors the read it feeds (mock branch preserved).
 */
async function brandsInWindow(match: Record<string, unknown>): Promise<string[]> {
  const brands = await AiCallLog.distinct('brand', match);
  return brands.filter((b): b is string => typeof b === 'string' && b.length > 0).sort();
}

/** Summed live spend across ALL brands for one IST date (history fallback). Each
 *  per-brand read still carries its own `$match: { brand }`. */
async function spendForIstDateAllBrands(dateStr: string): Promise<number> {
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(`${dateStr}T23:59:59.999+05:30`);
  const brands = await brandsInWindow({ createdAt: { $gte: start, $lte: end }, mode: 'live' });
  let total = 0;
  for (const brand of brands) total += await spendForIstDate(dateStr, brand);
  return total;
}

function bar(pct: number): string {
  const filled = Math.min(Math.round(pct / 10), 10);
  return '█'.repeat(filled) + '░'.repeat(Math.max(10 - filled, 0));
}

/**
 * Daily-history lines for a set of IST dates. `DailyCostRollup` now holds one row
 * PER (brand, date), so each date can map to multiple rows — sum them for a combined
 * daily total (and sum the per-brand ceilings for the bar denominator). Dates with no
 * finalized rollup fall back to a live, brand-discovering sum. Single-brand → one row
 * per date → identical to the previous per-date line.
 */
async function dailyHistoryLines(dates: string[], baseCeiling: number): Promise<string[]> {
  const docs = await DailyCostRollup.find({ date: { $in: dates } }).lean();
  const byDate = new Map<string, typeof docs>();
  for (const d of docs) {
    const key = d.date as string;
    const arr = byDate.get(key) ?? [];
    arr.push(d);
    byDate.set(key, arr);
  }

  const lines: string[] = [];
  for (const dateStr of dates) {
    const dayDocs = byDate.get(dateStr) ?? [];
    const rolled = dayDocs.filter((x) => x.rolled_up);
    let effectiveTotal: number;
    let effectiveCeiling: number;
    let discoveryTotal = 0;
    if (rolled.length > 0) {
      effectiveTotal = rolled.reduce((s, x) => s + ((x.total_cost_inr as number) ?? 0), 0);
      effectiveCeiling = rolled.reduce((s, x) => s + ((x.ceiling_inr as number | undefined) ?? baseCeiling), 0);
      // Discovery (gmaps) spend — a separate bucket, never summed into
      // the AI total/ceiling above (go-live; see DailyCostRollup schema).
      discoveryTotal = rolled.reduce((s, x) => s + ((x.discovery_cost_inr as number | undefined) ?? 0), 0);
    } else {
      effectiveTotal = await spendForIstDateAllBrands(dateStr);
      effectiveCeiling = baseCeiling;
    }
    const dayPct = effectiveCeiling > 0 ? (effectiveTotal / effectiveCeiling) * 100 : 0;
    const discoverySuffix = discoveryTotal > 0 ? `  _(+₹${discoveryTotal.toFixed(2)} discovery)_` : '';
    lines.push(`  ${dateStr}  ₹${effectiveTotal.toFixed(2)}  ${bar(dayPct)} ${dayPct.toFixed(1)}%${discoverySuffix}`);
  }
  return lines;
}

async function formatTodayAndHistory(): Promise<string> {
  const baseCeiling = config().agent.ai.cost_ceiling_inr_per_day;
  const start = todayIstStart();
  const modeFilter = env().AI_PROVIDER_MODE === 'mock' ? {} : { mode: 'live' as const };

  // Brands that spent today, each rolled up via its own brand-scoped aggregate.
  const brands = await brandsInWindow({ createdAt: { $gte: start }, ...modeFilter });
  const perBrand: Array<{ brand: string; total: number; byModel: { ai_model: string; cost: number }[]; ceiling: number; pct: number }> = [];
  let grandTotal = 0;
  for (const brand of brands) {
    const { total, byModel } = await todaySpend(brand);
    const ceiling = config().forBrand(brand).agent.ai.cost_ceiling_inr_per_day;
    const pct = ceiling > 0 ? (total / ceiling) * 100 : 0;
    perBrand.push({ brand, total, byModel, ceiling, pct });
    grandTotal += total;
  }

  const lines: string[] = ['💰 *AI Spend — Today*', ''];

  if (perBrand.length === 0) {
    lines.push('_No spend data yet for today._');
  } else {
    // Grand-total line only when more than one brand spent (single-brand stays lean).
    if (perBrand.length > 1) {
      lines.push(`Grand total: ₹${grandTotal.toFixed(2)}  |  ${perBrand.length} brands`);
      lines.push('');
    }
    for (const b of perBrand) {
      // Align the per-brand label to the uniform brandTag — /cost was
      // already per-brand; only the LABEL format is unified here.
      lines.push(`${brandTag(b.brand)}  ₹${b.total.toFixed(2)}  |  ${b.pct.toFixed(1)}% of ₹${b.ceiling}`);
      for (const m of b.byModel) {
        lines.push(`  ${escapeMarkdownLegacy(m.ai_model)}  ₹${m.cost.toFixed(2)}`);
      }
      lines.push('');
    }
  }

  lines.push('*Last 7 days* (all brands)');
  lines.push(...(await dailyHistoryLines(lastNIstDateStrings(7), baseCeiling)));

  return lines.join('\n');
}

async function formatHistory14(): Promise<string> {
  const baseCeiling = config().agent.ai.cost_ceiling_inr_per_day;
  const lines: string[] = ['💰 *AI Spend — Last 14 days* (all brands)', ''];
  lines.push(...(await dailyHistoryLines(lastNIstDateStrings(14), baseCeiling)));
  return lines.join('\n');
}

/**
 * Anthropic prompt-cache hit rate per task over the last N days, for ONE brand.
 * Reads from AiCallLog where cache_read_tokens / cache_write_tokens were
 * populated by callAnthropic in ai-client.ts.
 *
 * the aggregate carries a hand-written `$match: { brand }`; the `modeFilter`
 * mock branch is PRESERVED (merged into the same `$match`). Absent brand →
 * defaultBrand(). The per-brand report blocks are assembled by `formatCacheReport`.
 */
export async function formatCacheStats(days = 7, brand: string = defaultBrand()): Promise<string> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const modeFilter = env().AI_PROVIDER_MODE === 'mock' ? {} : { mode: 'live' as const };

  const rows = await AiCallLog.aggregate<{
    _id: string;
    calls: number;
    cache_read: number;
    cache_write: number;
    uncached_input: number;
  }>([
    {
      $match: {
        brand,
        createdAt: { $gte: since },
        ...modeFilter,
        $or: [
          { cache_read_tokens: { $gt: 0 } },
          { cache_write_tokens: { $gt: 0 } },
          { input_tokens: { $gt: 0 } },
        ],
      },
    },
    {
      $group: {
        _id: '$task',
        calls: { $sum: 1 },
        cache_read: { $sum: { $ifNull: ['$cache_read_tokens', 0] } },
        cache_write: { $sum: { $ifNull: ['$cache_write_tokens', 0] } },
        uncached_input: { $sum: { $ifNull: ['$input_tokens', 0] } },
      },
    },
    { $sort: { calls: -1 } },
  ]);

  if (rows.length === 0) {
    return `📦 *Prompt cache — last ${days}d — ${escapeMarkdownLegacy(brand)}*\n\nNo AI calls in window.`;
  }

  const lines: string[] = [`📦 *Anthropic prompt cache — last ${days}d — ${escapeMarkdownLegacy(brand)}*`, ''];
  for (const r of rows) {
    const totalInput = r.cache_read + r.cache_write + r.uncached_input;
    if (totalInput === 0) continue;
    const hitRate = (r.cache_read / totalInput) * 100;
    const status = hitRate >= 40 ? '✅' : hitRate >= 10 ? '⚠️' : '❌';
    lines.push(
      `${status} \`${escapeMarkdownLegacy(r._id)}\`  ${hitRate.toFixed(1)}% hit  ` +
        `(${r.calls} calls, ${(r.cache_read / 1000).toFixed(1)}k cached / ` +
        `${(totalInput / 1000).toFixed(1)}k total tokens)`,
    );
  }
  lines.push('');
  lines.push('_Hit rate >40% = caching is working. <10% = cache not activating;_');
  lines.push('_check that the task\'s system prompt is ≥1024 tokens and stable._');
  return lines.join('\n');
}

/**
 * `/cost cache` report — one cache-stats block per brand with spend in the window.
 * Single-brand → one block (≈ the previous output, brand-labelled). Each block is
 * a brand-scoped aggregate.
 */
async function formatCacheReport(days = 7): Promise<string> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const modeFilter = env().AI_PROVIDER_MODE === 'mock' ? {} : { mode: 'live' as const };
  const brands = await brandsInWindow({ createdAt: { $gte: since }, ...modeFilter });
  if (brands.length === 0) {
    return `📦 *Prompt cache — last ${days}d*\n\nNo AI calls in window.`;
  }
  const blocks: string[] = [];
  for (const brand of brands) {
    blocks.push(await formatCacheStats(days, brand));
  }
  return blocks.join('\n\n');
}

export function registerCostCommand(tg: Telegraf): void {
  tg.command('cost', async (ctx) => {
    const text = ctx.message.text.replace('/cost', '').trim();
    const sub = text.toLowerCase();

    try {
      if (sub === 'history') {
        const reply = await formatHistory14();
        return ctx.reply(reply, { parse_mode: 'Markdown' });
      }
      if (sub === 'cache') {
        const reply = await formatCacheReport(7);
        return ctx.reply(reply, { parse_mode: 'Markdown' });
      }

      // Default: /cost or /cost today
      const reply = await formatTodayAndHistory();
      return ctx.reply(reply, { parse_mode: 'Markdown' });
    } catch (err) {
      log.error({ err: (err as Error).message }, '/cost command failed');
      return ctx.reply('❌ Failed to fetch cost data. Check logs.');
    }
  });
}
