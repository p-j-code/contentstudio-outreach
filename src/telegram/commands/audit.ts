/**
 * /audit <lead_id> — single audit-trail view across every existing collection
 * that records something happening to a lead. Mongo-only, ZERO AI calls,
 * mirrors /score / /calls's read-only discipline.
 *
 * Sections:
 *   Discovery   — first_discovered_via/_strategy + discovered_via_attempts
 *                 (already denormalized onto Lead — no extra query needed).
 *   Enrichment  — AiCallLog rows for the AI-driven enrichment providers
 *                 (llm_signal_extraction,
 *                 enrichment_summary) tied to this lead, brand-scoped.
 *   Messages    — most recent Message timeline, brand-scoped.
 *   Score /     — ConversationScore history + the mechanical (zero-AI)
 *   deal-weight   turning_points already persisted on Lead.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { Message } from '../../db/models/message.js';
import { ConversationScore } from '../../db/models/conversation-score.js';
import { AiCallLog } from '../../db/models/ai-call-log.js';
import { withBrand } from '../../db/brand-scope.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';
import { replyChunked } from '../paginate.js';

const log = createLogger('cmd:audit');

/** AI-driven enrichment tasks (see src/jobs/workers/enrichment.ts's provider
 *  registry) — the other providers (mock, website, gmaps-details, channel
 *  validator, icp scorer) are deterministic/zero-AI and leave no AiCallLog row. */
const ENRICHMENT_TASKS = ['llm_signal_extraction', 'enrichment_summary'];

const MESSAGE_LIMIT = 15;
const SCORE_LIMIT = 5;
const ENRICHMENT_LIMIT = 10;
const DISCOVERY_ATTEMPTS_LIMIT = 10;

export function registerAuditCommand(tg: Telegraf): void {
  tg.command('audit', async (ctx) => {
    const text = ctx.message.text.replace('/audit', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const id = tokens[0];

    if (!id) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }
    if (!Types.ObjectId.isValid(id)) {
      return ctx.reply(`❌ Invalid lead ID: \`${id}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    const lead = await Lead.findById(id);
    if (!lead) {
      return ctx.reply(`❌ No lead with id \`${id}\``, { parse_mode: 'Markdown' });
    }

    log.info({ lead_id: id }, '/audit queried');
    return replyChunked(ctx, await formatAudit(lead), { parse_mode: 'Markdown' });
  });
}

async function formatAudit(lead: InstanceType<typeof Lead>): Promise<string> {
  const brand = String(lead.brand ?? '?');
  const leadId = lead._id;

  const [enrichmentCalls, messages, scores] = await Promise.all([
    AiCallLog.find(withBrand(brand, { lead_id: leadId, task: { $in: ENRICHMENT_TASKS } }))
      .sort({ createdAt: -1 })
      .limit(ENRICHMENT_LIMIT)
      .select('task model cost_inr succeeded createdAt')
      .lean(),
    Message.find(withBrand(brand, { lead_id: leadId }))
      .sort({ createdAt: -1 })
      .limit(MESSAGE_LIMIT)
      .select('direction channel variant_label body createdAt')
      .lean(),
    ConversationScore.find(withBrand(brand, { lead_id: leadId }))
      .sort({ createdAt: -1 })
      .limit(SCORE_LIMIT)
      .select('quality_score signals.pipeline_stage_at_score signals.deal_weight_at_score createdAt')
      .lean(),
  ]);

  const lines: string[] = [];
  lines.push(brandTag(brand));
  lines.push(`🔎 *Audit trail* — ${escapeMarkdownLegacy(String(lead.business_name))} \`${String(leadId)}\``);
  lines.push('');
  lines.push(`Pipeline: \`${lead.pipeline_stage}\` · Tier: \`${lead.tier}\` · Deal weight: \`${lead.deal_weight}\``);
  lines.push('');

  // --- Discovery ---------------------------------------------------------
  lines.push('*Discovery*');
  lines.push(`  First source: \`${lead.first_discovered_via ?? '?'}\`${lead.first_discovered_strategy ? ` (strategy \`${lead.first_discovered_strategy}\`)` : ''}`);
  const attempts = (lead.discovered_via_attempts ?? []).slice(-DISCOVERY_ATTEMPTS_LIMIT);
  if (attempts.length === 0) {
    lines.push('  _No discovery attempts recorded._');
  } else {
    for (const a of attempts) {
      lines.push(`  \`${a.ts ? new Date(a.ts).toISOString() : '?'}\` — ${a.source ?? '?'}`);
    }
  }
  lines.push('');

  // --- Enrichment ----------------------------------------------------------
  lines.push('*Enrichment runs (AI-driven providers)*');
  if (enrichmentCalls.length === 0) {
    lines.push('  _No AI-driven enrichment calls recorded (deterministic providers leave no log)._');
  } else {
    for (const c of enrichmentCalls) {
      const ts = c.createdAt ? new Date(c.createdAt).toISOString() : '?';
      lines.push(`  \`${ts}\` — ${c.task} (${c.model ?? '?'}) ${c.succeeded === false ? '✗' : '✓'} ₹${(c.cost_inr ?? 0).toFixed(3)}`);
    }
  }
  lines.push('');

  // --- Message timeline ------------------------------------------------
  lines.push(`*Message timeline* (last ${messages.length})`);
  if (messages.length === 0) {
    lines.push('  _No messages yet._');
  } else {
    for (const m of messages.slice().reverse()) {
      const ts = m.createdAt ? new Date(m.createdAt).toISOString() : '?';
      const arrow = m.direction === 'inbound' ? '←' : '→';
      const preview = escapeMarkdownLegacy(String(m.body ?? '').slice(0, 60));
      const variant = m.variant_label ? ` \`${m.variant_label}\`` : '';
      lines.push(`  \`${ts}\` ${arrow} [${m.channel}]${variant} ${preview}`);
    }
  }
  lines.push('');

  // --- Score / deal-weight history ---------------------------------------
  lines.push('*Score history*');
  if (scores.length === 0) {
    lines.push('  _Not scored yet._');
  } else {
    for (const s of scores) {
      const ts = s.createdAt ? new Date(s.createdAt).toISOString() : '?';
      lines.push(`  \`${ts}\` quality=\`${s.quality_score}\` stage=\`${s.signals?.pipeline_stage_at_score ?? '?'}\` deal_weight=\`${s.signals?.deal_weight_at_score ?? '?'}\``);
    }
  }
  lines.push('');

  lines.push('*Deal-weight turning points (mechanical)*');
  const turningPoints = lead.turning_points ?? [];
  if (turningPoints.length === 0) {
    lines.push('  _No swing ≥20 recorded._');
  } else {
    for (const tp of turningPoints) {
      const delta = tp.delta ?? 0;
      const sign = delta >= 0 ? '+' : '';
      lines.push(`  Turn ${tp.turn ?? '?'}: ${escapeMarkdownLegacy(tp.event ?? '')} (${sign}${delta})`);
    }
  }

  return lines.join('\n');
}

function usage(): string {
  return '*Usage*\n\n`/audit <lead_id>` — discovery + enrichment + messages + score history in one view';
}
