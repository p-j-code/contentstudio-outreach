/**
 * Inline-button callback handler for the /lead review queue.
 * Callback data format: `review:<action>:<lead_id>`
 *
 * Actions:
 *   approve — flip engagement.review_status = 'approved'
 *   reject  — flip to 'rejected'; lead won't be engaged
 *   show    — reply with full lead detail (re-uses formatLeadDetail logic
 *             inline; this is read-only and safe to repeat)
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { defaultBrand } from '../../config/brand.js';
import { commandBrandsForChat, isChatAuthorizedForBrand } from '../operator-scope.js';

const log = createLogger('review-handler');

export function registerReviewButtonHandlers(tg: Telegraf): void {
  tg.action(/^review:(approve|reject|show):(.+)$/, async (ctx) => {
    const action = (ctx.match[1] ?? '') as 'approve' | 'reject' | 'show';
    const leadId = ctx.match[2] ?? '';
    const username = ctx.from?.username
      ? `tg:${ctx.from.username}`
      : `tg:${ctx.from?.id ?? 'unknown'}`;

    log.info({ action, leadId, from: ctx.from?.username }, 'Review callback received');
    await ctx.answerCbQuery(`${action}: processing...`);

    if (!Types.ObjectId.isValid(leadId)) {
      await ctx.reply(`❌ Invalid lead id \`${leadId}\``, { parse_mode: 'Markdown' });
      return;
    }
    const lead = await Lead.findOne({
      _id: leadId,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    });
    if (!lead) {
      await ctx.reply(`❌ Lead \`${leadId}\` not found`, { parse_mode: 'Markdown' });
      return;
    }
    if (
      ctx.chat !== undefined &&
      !isChatAuthorizedForBrand(ctx.chat.id, lead.brand ?? defaultBrand())
    ) {
      log.warn({ chat_id: ctx.chat.id, brand: lead.brand, leadId }, 'Rejected cross-brand review callback');
      await ctx.reply('❌ This chat is not authorized for that brand.');
      return;
    }
    if ((lead as { deleted_at?: Date }).deleted_at) {
      await ctx.reply(
        `⚠️ Lead \`${leadId}\` was deleted. Skipping ${action}.`,
        { parse_mode: 'Markdown' },
      );
      try {
        await ctx.editMessageReplyMarkup(undefined);
      } catch {
        // editing may fail if card is too old — ignore
      }
      return;
    }

    if (action === 'show') {
      await ctx.reply(formatLeadDetail(lead.toObject()), { parse_mode: 'Markdown' });
      return;
    }

    // approve / reject — write the state, strip the buttons from the card
    const currentStatus =
      (lead as { engagement?: { review_status?: string } }).engagement?.review_status ?? '—';
    if (currentStatus !== 'pending_review') {
      await ctx.reply(
        `⚠️ Lead \`${leadId}\` is already \`${currentStatus}\` — no change.`,
        { parse_mode: 'Markdown' },
      );
      try {
        await ctx.editMessageReplyMarkup(undefined);
      } catch {
        // ignore
      }
      return;
    }

    const eng = (lead.engagement ?? {}) as Record<string, unknown>;
    eng.review_status = action === 'approve' ? 'approved' : 'rejected';
    eng.reviewed_at = new Date();
    eng.reviewed_by = username;
    lead.engagement = eng as typeof lead.engagement;
    lead.markModified('engagement');

    // If rejecting, also mark pipeline as 'lost' so dashboards reflect reality.
    if (action === 'reject' && (lead.pipeline_stage === 'cold' || lead.pipeline_stage === 'touched')) {
      lead.pipeline_stage = 'lost';
    }
    await lead.save();

    const icon = action === 'approve' ? '✅' : '🚫';
    const verb = action === 'approve' ? 'Approved' : 'Rejected';
    try {
      await ctx.editMessageReplyMarkup(undefined);
    } catch {
      // ignore — original card might be stale
    }
    await ctx.reply(
      `${icon} ${verb} *${escapeMarkdownLegacy(String(lead.business_name))}* \`${leadId}\` (by ${username})`,
      { parse_mode: 'Markdown' },
    );
  });
}

// ============================================================
// Local copy of formatLeadDetail (the lead command's helper is not exported;
// inlining keeps coupling low and is small).
// ============================================================
function formatLeadDetail(lead: Record<string, unknown>): string {
  const channels = (lead.channels ?? {}) as Record<string, Record<string, string>>;
  const geo = (lead.geo ?? {}) as Record<string, string>;
  const engagement = (lead.engagement ?? {}) as Record<string, unknown>;
  const lines: string[] = [
    `🪪 *${escapeMarkdownLegacy(String(lead.business_name))}* \`${lead._id}\``,
    '',
    `Source: \`${lead.source}\` · Pipeline: \`${lead.pipeline_stage}\` · Tier: \`${lead.tier}\` (ICP ${lead.icp_score})`,
    `Review: \`${engagement.review_status ?? '—'}\``,
  ];
  if (lead.deleted_at) lines.push(`⚠️  *Deleted at* \`${lead.deleted_at}\``);
  lines.push('');
  if (geo.city || geo.area) lines.push(`Geo: \`${[geo.area, geo.city].filter(Boolean).join(', ')}\``);
  if (lead.owner_name) lines.push(`Owner: \`${escapeMarkdownLegacy(String(lead.owner_name))}\``);
  lines.push('');
  if (channels.whatsapp?.number) lines.push(`📱 \`${channels.whatsapp.number}\``);
  if (channels.instagram?.handle) lines.push(`📷 \`@${channels.instagram.handle}\``);
  if (channels.email?.address) lines.push(`✉️ \`${channels.email.address}\``);
  if (channels.website) lines.push(`🌐 \`${channels.website}\``);
  if (lead.notes_manual) {
    lines.push('');
    lines.push(`📝 ${escapeMarkdownLegacy(String(lead.notes_manual).slice(0, 300))}`);
  }
  return lines.join('\n');
}

export { formatLeadDetail as _formatLeadDetailForTest };
