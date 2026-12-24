/**
 * /traces — ConversationTrace visibility & curation.
 *
 *   /traces stats               — aggregates of last 30d: edit-kind histogram,
 *                                  decision mix, outcome distribution.
 *   /traces approve <trace_id>  — flip approved_for_training to true. Operator's
 *                                  explicit gold-star for a specific trace.
 *   /traces export              — count of traces ready for training selection
 *                                  (approved_for_training=true OR did_convert=true).
 *   /traces refresh             — manually trigger outcome_refresh now.
 *
 * This is operator-facing curation, not analytics — keep replies short and
 * actionable. For deep analytics, query Mongo directly.
 */

import { Types } from 'mongoose';
import type { Context, Telegraf } from 'telegraf';
import { ConversationTrace } from '../../db/models/conversation-trace.js';
import { refreshTraceOutcomes } from '../../conversation-traces/outcome-refresh.js';
import { withBrand } from '../../db/brand-scope.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:traces');

export function registerTracesCommand(tg: Telegraf): void {
  tg.command('traces', async (ctx) => {
    const msg = ctx.message;
    if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
    const text = msg.text.replace(/^\/traces/, '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const sub = (tokens[0] ?? 'stats').toLowerCase();

    try {
      if (sub === 'stats') return ctx.reply(await formatStats(30), { parse_mode: 'Markdown' });
      if (sub === 'export') return ctx.reply(await formatExport(), { parse_mode: 'Markdown' });
      if (sub === 'refresh') return ctx.reply(await formatRefresh(), { parse_mode: 'Markdown' });
      if (sub === 'approve') return ctx.reply(await handleApprove(ctx, tokens[1]), { parse_mode: 'Markdown' });
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    } catch (err) {
      log.error({ err: (err as Error).message, sub }, '/traces command failed');
      return ctx.reply('❌ Command failed. Check logs.');
    }
  });
}

function usage(): string {
  return [
    '*Usage:*',
    '`/traces stats`               — last 30d summary',
    '`/traces approve <trace_id>`  — mark a trace as training-grade',
    '`/traces export`              — count ready for training',
    '`/traces refresh`             — trigger outcome refresh now',
  ].join('\n');
}

async function formatStats(days: number): Promise<string> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const traces = await ConversationTrace.find(withBrand(defaultBrand(), { createdAt: { $gte: since } }))
    .select('operator_decision edit_kind outcome approved_for_training task channel cost_inr')
    .lean();

  if (traces.length === 0) {
    return `📒 *Conversation traces — last ${days}d*\n\nNo traces captured yet.\nTrace capture fires on every approved/auto-sent AI-generated draft.`;
  }

  // Edit-kind histogram
  const editHist: Record<string, number> = { verbatim: 0, minor: 0, major: 0, rewrite: 0 };
  // Decision mix
  const decisionHist: Record<string, number> = {};
  // Outcome counts (best-effort: many outcomes won't be refreshed yet)
  let didReply = 0;
  let didDemo = 0;
  let didConvert = 0;
  let approvedForTraining = 0;
  let totalCost = 0;
  const taskCount: Record<string, number> = {};
  const channelCount: Record<string, number> = {};

  for (const t of traces) {
    if (t.edit_kind && editHist[t.edit_kind] !== undefined) {
      editHist[t.edit_kind] = (editHist[t.edit_kind] ?? 0) + 1;
    }
    if (t.operator_decision) decisionHist[t.operator_decision] = (decisionHist[t.operator_decision] ?? 0) + 1;
    if (t.outcome?.did_reply) didReply++;
    if (t.outcome?.did_demo) didDemo++;
    if (t.outcome?.did_convert) didConvert++;
    if (t.approved_for_training) approvedForTraining++;
    if (typeof t.cost_inr === 'number') totalCost += t.cost_inr;
    if (t.task) taskCount[t.task] = (taskCount[t.task] ?? 0) + 1;
    if (t.channel) channelCount[t.channel] = (channelCount[t.channel] ?? 0) + 1;
  }

  const n = traces.length;
  const lines: string[] = [];
  lines.push(`📒 *Conversation traces — last ${days}d*`, '');
  lines.push(`*Captured:* ${n} traces`);
  lines.push(`*Total AI cost:* ₹${totalCost.toFixed(2)}`);
  lines.push('');
  lines.push('*Edit kind:*');
  lines.push(`  ✓ verbatim:  ${editHist['verbatim']}  (${pct(editHist['verbatim'] ?? 0, n)})`);
  lines.push(`  ✎ minor:     ${editHist['minor']}  (${pct(editHist['minor'] ?? 0, n)})`);
  lines.push(`  ✏ major:     ${editHist['major']}  (${pct(editHist['major'] ?? 0, n)})`);
  lines.push(`  ↻ rewrite:   ${editHist['rewrite']}  (${pct(editHist['rewrite'] ?? 0, n)})`);
  lines.push('');
  lines.push('*Operator decision:*');
  for (const [k, v] of Object.entries(decisionHist)) {
    lines.push(`  ${k.replace(/_/g, ' ')}: ${v}  (${pct(v, n)})`);
  }
  lines.push('');
  lines.push('*Outcome (denormalized; may lag up to 7d):*');
  lines.push(`  replied:   ${didReply}  (${pct(didReply, n)})`);
  lines.push(`  demo:      ${didDemo}  (${pct(didDemo, n)})`);
  lines.push(`  converted: ${didConvert}  (${pct(didConvert, n)})`);
  lines.push('');
  lines.push(`*Approved for training:* ${approvedForTraining}  (${pct(approvedForTraining, n)})`);
  if (Object.keys(taskCount).length > 1) {
    lines.push('', '*By task:*');
    for (const [k, v] of Object.entries(taskCount)) lines.push(`  ${k}: ${v}`);
  }
  if (Object.keys(channelCount).length > 1) {
    lines.push('', '*By channel:*');
    for (const [k, v] of Object.entries(channelCount)) lines.push(`  ${k}: ${v}`);
  }
  return lines.join('\n');
}

async function formatExport(): Promise<string> {
  const brand = defaultBrand();
  const eligible = await ConversationTrace.countDocuments(
    withBrand(brand, { $or: [{ approved_for_training: true }, { 'outcome.did_convert': true }] }),
  );
  const goldStar = await ConversationTrace.countDocuments(withBrand(brand, { approved_for_training: true }));
  const convertedOnly = await ConversationTrace.countDocuments(
    withBrand(brand, { approved_for_training: { $ne: true }, 'outcome.did_convert': true }),
  );
  return [
    '📤 *Training-eligible traces*',
    '',
    `*Total eligible:* ${eligible}`,
    `  Gold-starred by operator: ${goldStar}`,
    `  Converted leads (auto): ${convertedOnly}`,
    '',
    eligible < 100
      ? '_Not enough for fine-tuning yet. Need ~500+ for a reasonable training run; ~1000+ for meaningful gains over base Sonnet._'
      : '_Consider exporting + few-shot retrieval, not fine-tuning, until count is 1000+._',
  ].join('\n');
}

async function formatRefresh(): Promise<string> {
  const stats = await refreshTraceOutcomes(500);
  return [
    '🔄 *Outcome refresh complete*',
    '',
    `Scanned:           ${stats.scanned}`,
    `Updated:           ${stats.updated}`,
    `Terminal-skipped:  ${stats.terminal_skipped}`,
  ].join('\n');
}

async function handleApprove(_ctx: Context, traceId?: string): Promise<string> {
  if (!traceId || !Types.ObjectId.isValid(traceId)) {
    return '❌ Usage: `/traces approve <trace_id>`';
  }
  const updated = await ConversationTrace.findByIdAndUpdate(
    traceId,
    { $set: { approved_for_training: true } },
    { returnDocument: 'after' },
  );
  if (!updated) return `❌ Trace \`${traceId}\` not found.`;
  return `⭐ Trace \`${traceId}\` marked training-grade.\n_Will be selected for future few-shot retrieval / training exports._`;
}

function pct(n: number, total: number): string {
  if (total === 0) return '0%';
  return `${((n / total) * 100).toFixed(0)}%`;
}
