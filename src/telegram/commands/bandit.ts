/**
 * /bandit — inspect Thompson sampling stats per (intent, variant) arm.
 *
 * Subcommands:
 *   /bandit list  [brand]         — all arms sorted by mean estimate (best to worst)
 *   /bandit show <intent_key>     — all variants of one intent with their stats
 *   /bandit recent                — most recently used arms
 *
 * arms are per-(brand, intent, variant), so every row is labelled
 * with its brand via the uniform `brandTag`. `/bandit list <brand>` filters to one
 * brand (brand-correct read via `withBrand`). Display only — no AI, Mongo-only read.
 */

import type { Telegraf } from 'telegraf';
import { VariantStats } from '../../db/models/variant-stats.js';
import { withBrand } from '../../db/brand-scope.js';
import { brandTag } from '../brand-tag.js';

/** Minimal arm shape the formatters need — a lean VariantStats row. */
interface ArmRow {
  brand?: string;
  intent_key: string;
  variant_letter: string;
  alpha: number;
  beta: number;
  total_uses?: number;
  total_scored?: number;
  last_used_at?: Date | string | null;
}

export function registerBanditCommand(tg: Telegraf): void {
  tg.command('bandit', async (ctx) => {
    const text = ctx.message.text.replace('/bandit', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0 || tokens[0] === 'list') {
      // Optional brand filter: `/bandit` or `/bandit list` (all brands) | `/bandit list <brand>`.
      const brandArg = tokens[0] === 'list' ? tokens[1] : tokens[0];
      return ctx.reply(await listArms(brandArg), { parse_mode: 'Markdown' });
    }

    if (tokens[0] === 'recent') {
      return ctx.reply(await recentArms(), { parse_mode: 'Markdown' });
    }

    if (tokens[0] === 'show' && tokens[1]) {
      return ctx.reply(await showIntent(tokens[1]), { parse_mode: 'Markdown' });
    }

    return ctx.reply(usage(), { parse_mode: 'Markdown' });
  });
}

async function listArms(brandArg?: string): Promise<string> {
  // Brand-correct read: when a brand is given, scope via withBrand (
  // anti-pattern: never a brand-scoped read without a brand clause). No arg → all brands.
  const arms = (await VariantStats.find(brandArg ? withBrand(brandArg) : {}).lean()) as unknown as ArmRow[];
  return formatArmsList(arms, brandArg);
}

/**
 * Pure formatter (exported for tests): render the arms list with a per-row brand
 * tag. Each line shows which brand the arm belongs to — the requirement that
 * the operator can always tell which brand an arm is for.
 */
export function formatArmsList(arms: ArmRow[], brandArg?: string): string {
  if (arms.length === 0) {
    return brandArg
      ? `_No bandit arms for brand \`${brandArg}\` yet._`
      : '_No bandit arms yet. Arms initialize on first variant use._';
  }

  // Sort by mean estimate (alpha/(alpha+beta)) descending
  const sorted = arms
    .map((a) => ({ ...a, mean: a.alpha / (a.alpha + a.beta) }))
    .sort((a, b) => b.mean - a.mean);

  const header = brandArg ? `🎰 *Bandit arms — ${brandTag(brandArg)}* (${sorted.length})` : `🎰 *Bandit arms* (${sorted.length})`;
  const lines: string[] = [header, '', '`mean   uses scored intent/variant`'];
  for (const a of sorted) {
    const mean = a.mean.toFixed(3);
    const uses = String(a.total_uses ?? 0).padStart(4);
    const scored = String(a.total_scored ?? 0).padStart(6);
    // Brand tag per row so a mixed-brand list is unambiguous.
    lines.push(`${brandTag(a.brand ?? '?')} \`${mean}  ${uses} ${scored} ${a.intent_key}/${a.variant_letter}\``);
  }
  lines.push('');
  lines.push(`_alpha + beta — Beta(α,β) shape. As scored count grows, variance shrinks._`);
  return lines.join('\n');
}

async function showIntent(intent_key: string): Promise<string> {
  const arms = await VariantStats.find({ intent_key }).lean();
  if (arms.length === 0) {
    return `_No arms for intent \`${intent_key}\`. Either typo, or no variants of this intent have been used yet._`;
  }

  const sorted = arms
    .map((a) => ({
      ...a,
      mean: a.alpha / (a.alpha + a.beta),
      variance: variance(a.alpha, a.beta),
    }))
    .sort((a, b) => b.mean - a.mean);

  const lines: string[] = [`🎰 *Intent \`${intent_key}\`*`, ''];

  for (const a of sorted) {
    const recent = (a.recent_scores ?? []).slice(-5);
    const recentStr = recent.length > 0 ? recent.map((s) => Math.round(s)).join(', ') : '_(none)_';
    const avg =
      (a.total_scored ?? 0) > 0
        ? ((a.sum_scores ?? 0) / (a.total_scored ?? 1)).toFixed(1)
        : '?';

    lines.push(`${brandTag(a.brand ?? '?')} *Variant ${a.variant_letter}*`);
    lines.push(`  Mean estimate: \`${a.mean.toFixed(3)}\` · stddev \`${Math.sqrt(a.variance).toFixed(3)}\``);
    lines.push(`  Beta(α=\`${a.alpha.toFixed(2)}\`, β=\`${a.beta.toFixed(2)}\`)`);
    lines.push(`  Uses: \`${a.total_uses ?? 0}\` · Scored: \`${a.total_scored ?? 0}\` · Success: \`${a.success_uses ?? 0}\``);
    lines.push(`  Avg quality: \`${avg}\` · Recent: ${recentStr}`);
    lines.push('');
  }

  if (sorted.length > 1) {
    const winner = sorted[0]!;
    lines.push(`_Current leader: variant ${winner.variant_letter} (mean ${winner.mean.toFixed(3)})._`);
  }
  return lines.join('\n');
}

async function recentArms(): Promise<string> {
  const arms = await VariantStats.find({ last_used_at: { $exists: true } })
    .sort({ last_used_at: -1 })
    .limit(10)
    .lean();
  if (arms.length === 0) return '_No arms used yet._';

  const lines: string[] = ['🎰 *Most recently used arms*', ''];
  for (const a of arms) {
    const mean = (a.alpha / (a.alpha + a.beta)).toFixed(3);
    const when = a.last_used_at ? new Date(a.last_used_at).toISOString().replace('T', ' ').slice(0, 19) : '?';
    lines.push(`${brandTag(a.brand ?? '?')} \`${a.intent_key}/${a.variant_letter}\` mean=\`${mean}\` (last used ${when})`);
  }
  return lines.join('\n');
}

function variance(alpha: number, beta: number): number {
  const ab = alpha + beta;
  return (alpha * beta) / (ab * ab * (ab + 1));
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/bandit list` — all arms by mean estimate (every row brand-tagged)\n' +
    '`/bandit list <brand>` — arms for one brand only\n' +
    '`/bandit show <intent_key>` — variants of one intent\n' +
    '`/bandit recent` — last 10 arms used'
  );
}
