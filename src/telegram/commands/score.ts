/**
 * /score — inspect or trigger conversation scoring.
 *
 * Subcommands:
 *   /score <conv_id>       — compute + persist + display score for one conversation
 *   /score batch [days]    — trigger batch scoring of active conversations (default last 7 days)
 *   /score top             — top 10 highest-scoring conversations
 *   /score bottom          — bottom 10 lowest-scoring (operator alerts)
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { scoreConversation } from '../../learning/score-conversation.js';
import { enqueue } from '../../jobs/queue.js';
import { ConversationScore, type ConversationScoreDoc } from '../../db/models/conversation-score.js';
import { Lead, type LeadDoc } from '../../db/models/lead.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';
import { replyChunked } from '../paginate.js';

const log = createLogger('cmd:score');

export function registerScoreCommand(tg: Telegraf): void {
  tg.command('score', async (ctx) => {
    const text = ctx.message.text.replace('/score', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const first = tokens[0]!;

    if (first === 'batch') {
      const days = tokens[1] ? parseInt(tokens[1], 10) : 7;
      const jobId = await enqueue('analytics', {
        kind: 'score_active_conversations',
        within_days: days,
      });
      log.info({ days, jobId }, 'Batch scoring enqueued via /score batch');
      return ctx.reply(
        `📊 Batch scoring queued (last ${days} days). Job \`${jobId}\``,
        { parse_mode: 'Markdown' },
      );
    }

    if (first === 'top' || first === 'bottom') {
      return replyChunked(ctx, await listScores(first as 'top' | 'bottom'), { parse_mode: 'Markdown' });
    }

    // Otherwise interpret as conversation_id
    if (!Types.ObjectId.isValid(first)) {
      return ctx.reply(`❌ Invalid conversation ID: \`${first}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    const result = await scoreConversation(first);
    if (!result) {
      return ctx.reply(`❌ Conversation \`${first}\` not found`, { parse_mode: 'Markdown' });
    }

    // scoreConversation()'s return shape (ScoreOutcome) doesn't carry post_mortem
    // — it's persisted separately (score-conversation.ts's dot-notation $set, so a
    // rescore never clobbers an earlier AI-generated post-mortem). Fetch the
    // persisted doc here just for that section (lead_id along for the sake of
    // the mechanical turning-points lookup below, which lives on Lead, not here).
    const scoreDoc = await ConversationScore.findOne({ conversation_id: result.conversation_id })
      .select('post_mortem lead_id')
      .lean();

    // Mechanical (zero-AI) turning_points are
    // persisted on Lead by deal-weight.ts's recalcDealWeight() — a lead-scoped
    // signal, not conversation-scoped, so it's a separate read from post_mortem.
    const leadDoc = scoreDoc?.lead_id
      ? await Lead.findById(scoreDoc.lead_id).select('turning_points').lean()
      : null;

    return replyChunked(
      ctx,
      formatScoreCard(result, scoreDoc?.post_mortem, leadDoc?.turning_points),
      { parse_mode: 'Markdown' },
    );
  });
}

// ============================================================
// Format the score card
// ============================================================
function formatScoreCard(
  r: Awaited<ReturnType<typeof scoreConversation>>,
  postMortem?: ConversationScoreDoc['post_mortem'],
  mechanicalTurningPoints?: LeadDoc['turning_points'],
): string {
  if (!r) return '❌ No result';
  const d = r.dimensions;
  const ver =
    r.verdict === 'won' ? '🏆 won' :
    r.verdict === 'lost' ? '💔 lost' :
    r.verdict === 'parked' ? '⏸️ parked' :
    '⏳ ongoing';

  const bar = (n: number) => '█'.repeat(Math.round(n / 10)) + '░'.repeat(10 - Math.round(n / 10));

  const lines: string[] = [];
  lines.push(brandTag(r.brand));
  lines.push(`📊 *Conversation score* — \`${r.conversation_id.slice(-8)}\``);
  lines.push('');
  lines.push(`Quality: *${r.quality_score}/100* · ${ver}`);
  lines.push('');
  lines.push('*Dimensions*');
  lines.push(`\`outcome    ${bar(d.outcome_score)} ${pad(d.outcome_score)}\``);
  lines.push(`\`engagement ${bar(d.engagement_score)} ${pad(d.engagement_score)}\``);
  lines.push(`\`sentiment  ${bar(d.sentiment_arc)} ${pad(d.sentiment_arc)}\``);
  lines.push(`\`progress   ${bar(d.progress_velocity)} ${pad(d.progress_velocity)}\``);
  lines.push(`\`cost       ${bar(d.cost_efficiency)} ${pad(d.cost_efficiency)}\``);
  lines.push(`\`quality    ${bar(d.message_quality)} ${pad(d.message_quality)}\``);
  lines.push(`\`friction   ${bar(d.friction_score)} ${pad(d.friction_score)}\``);
  lines.push('');
  lines.push('*Underlying signals*');
  lines.push(`  Outbound: \`${r.signals.total_outbound}\` · Inbound: \`${r.signals.total_inbound}\``);
  lines.push(`  Reply ratio: \`${(r.signals.total_outbound > 0 ? r.signals.total_inbound / r.signals.total_outbound : 0).toFixed(2)}\``);
  lines.push(`  Days since first touch: \`${r.signals.days_since_first_touch.toFixed(1)}\``);
  lines.push(`  AI cost total: \`₹${r.signals.ai_cost_inr_total.toFixed(2)}\``);
  lines.push(`  Operator minutes (est): \`${r.signals.founder_minutes_involved.toFixed(1)}\``);
  if (r.signals.sentiment_first_msg) {
    lines.push(`  Sentiment: \`${r.signals.sentiment_first_msg}\` → \`${r.signals.sentiment_last_msg ?? '?'}\``);
  }
  lines.push(`  Approval first-pass: \`${(r.signals.approval_first_pass_rate * 100).toFixed(0)}%\``);
  lines.push(`  Drafts edited / rejected: \`${r.signals.drafts_edited}\` / \`${r.signals.drafts_rejected}\``);
  lines.push(`  Hallucination flags: \`${r.signals.hallucination_flags}\``);

  const postMortemLines = formatPostMortemSection(postMortem);
  if (postMortemLines.length > 0) {
    lines.push('');
    lines.push(...postMortemLines);
  }

  const mechanicalLines = formatMechanicalTurningPointsSection(mechanicalTurningPoints);
  if (mechanicalLines.length > 0) {
    lines.push('');
    lines.push(...mechanicalLines);
  }

  return lines.join('\n');
}

// ============================================================
// Mechanical turning points — a deterministic,
// zero-AI companion to the post-mortem's AI-inferred `key_turning_points`
// above. Persisted on Lead by deal-weight.ts's recalcDealWeight() every time
// a single recalc swings deal_weight by >=20; rendered in its own section,
// clearly labeled "(mechanical)" so an operator never confuses it with the
// AI-generated list. Empty/undefined (no lead, or no swing ever crossed the
// threshold) renders nothing, same omit-if-empty discipline as the post-mortem.
// ============================================================
function formatMechanicalTurningPointsSection(turningPoints?: LeadDoc['turning_points']): string[] {
  if (!turningPoints || turningPoints.length === 0) return [];

  const lines: string[] = ['*Turning points (mechanical, deal-weight swings ≥20)*'];
  for (const tp of turningPoints) {
    const delta = tp.delta ?? 0;
    const sign = delta >= 0 ? '+' : '';
    lines.push(`  Turn ${tp.turn ?? '?'}: ${escapeMarkdownLegacy(tp.event ?? '')} (${sign}${delta})`);
  }
  return lines;
}

// ============================================================
// Post-mortem section — hypothesis_if_lost /
// winning_signals_if_won / key_turning_points, when present. Absent on any
// non-terminal conversation (post_mortem is only ever populated once a
// conversation reaches won/lost/churned — see score-conversation.ts's
// shouldEnqueuePostMortem) — in that case this returns [] and the caller
// omits the section entirely rather than printing an empty header.
// ============================================================
function formatPostMortemSection(postMortem?: ConversationScoreDoc['post_mortem']): string[] {
  const hasHypothesis = !!postMortem?.hypothesis_if_lost;
  const winningSignals = postMortem?.winning_signals_if_won ?? [];
  const turningPoints = postMortem?.key_turning_points ?? [];

  if (!hasHypothesis && winningSignals.length === 0 && turningPoints.length === 0) {
    return [];
  }

  const lines: string[] = ['*Post-mortem*'];

  if (hasHypothesis) {
    lines.push(`  Hypothesis (lost): ${escapeMarkdownLegacy(postMortem!.hypothesis_if_lost!)}`);
  }

  if (winningSignals.length > 0) {
    lines.push('  Winning signals:');
    for (const s of winningSignals) {
      lines.push(`    • ${escapeMarkdownLegacy(s)}`);
    }
  }

  if (turningPoints.length > 0) {
    lines.push('  Key turning points:');
    for (const kp of turningPoints) {
      const delta = kp.deal_weight_delta ?? 0;
      const sign = delta >= 0 ? '+' : '';
      lines.push(`    Turn ${kp.turn}: ${escapeMarkdownLegacy(kp.event ?? '')} (${sign}${delta})`);
    }
  }

  return lines;
}

function pad(n: number): string {
  return String(Math.round(n)).padStart(3, ' ');
}

// ============================================================
// Top / bottom scoring list
// ============================================================
async function listScores(mode: 'top' | 'bottom'): Promise<string> {
  const sortOrder = mode === 'top' ? -1 : 1;
  const scores = await ConversationScore.find({})
    .sort({ quality_score: sortOrder })
    .limit(10)
    .lean();

  if (scores.length === 0) {
    return '_No scores computed yet. Try `/score batch` to score active conversations._';
  }

  const title = mode === 'top' ? 'Top 10 conversations by quality' : 'Bottom 10 — needs attention';
  const lines: string[] = [`📊 *${title}*`, ''];

  for (const s of scores) {
    const lead = await Lead.findById(s.lead_id).select('business_name pipeline_stage').lean();
    const business = (lead as { business_name?: string } | null)?.business_name ?? '?';
    const stage = (lead as { pipeline_stage?: string } | null)?.pipeline_stage ?? '?';
    // Per-row brand tag — scores span brands; show which is which.
    lines.push(
      `${brandTag((s as { brand?: string }).brand ?? '?')} \`${s.quality_score}/100\` · ${escapeMarkdownLegacy(business)} \`[${stage}]\``
    );
    lines.push(`  \`/score ${String(s.conversation_id)}\``);
  }
  return lines.join('\n');
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/score <conv_id>` — score one conversation\n' +
    '`/score batch [days]` — batch score recent activity (default 7 days)\n' +
    '`/score top` — top 10 highest-scoring\n' +
    '`/score bottom` — bottom 10 lowest-scoring (needs attention)'
  );
}
