/**
  * /parked — list and replay inbounds whose planner call failed.
 *
 * Subcommands:
  *   /parked            — list currently parked inbounds (newest first)
  *   /parked <parked_id> — replay planning for that one inbound
 *
 * A parked inbound is one the agent BANKED but never answered: `handleInbound`
 * persists the inbound as its idempotency claim before planning, so when the
 * planner dies the claim blocks every retry and the conversation is stuck. The
 * parked row is what makes it replayable.
 *
 * Resume is deliberately OPERATOR-TRIGGERED, never a cron — an automatic
 * re-drive would re-plan conversations you may already have answered by hand,
 * and in an `auto` approval stage that means a second real send. The replayed
 * draft still goes through the normal approval gate; resuming never bypasses
 * guardSend or review.
 *
 * Mongo-only + one planner call on an explicit replay — no AI on the listing path.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import {
  countParkedInbounds,
  dismissParkedInbound,
  listParkedInbounds,
  parkedInboundBrand,
  resumeParkedInbound,
} from '../../conversation/parking.js';
import { Lead } from '../../db/models/lead.js';
import { isValidBrandSlug } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';
import { replyChunked } from '../paginate.js';
import { commandBrandsForChat } from '../operator-scope.js';

const log = createLogger('cmd:parked');
const PAGE_SIZE = 10;

function usage(): string {
  return (
    '*Usage*\n' +
    '`/parked [page]` — list parked inbounds across your authorized brands\n' +
    '`/parked brand <brand> [page]` — list one authorized brand\n' +
    '`/parked <parked_id>` — replay planning for that inbound\n' +
    '`/parked dismiss <parked_id>` — mark an inbound answered manually'
  );
}

/** Human-readable failure reason for each ResumeResult.reason. */
function explainFailure(reason: string, error?: string): string {
  switch (reason) {
    case 'not_found':
      return '❌ No parked inbound with that id for this brand.';
    case 'already_resolved':
      return 'ℹ️ That inbound was already resumed successfully — nothing to do.';
    case 'claim_lost':
      return '⏳ That inbound is already being resumed (someone tapped it a moment ago).';
    case 'replay_failed':
      return `⚠️ Replay failed — the row is still parked, so you can retry once the cause is fixed.\n\`${escapeMarkdownLegacy(error ?? 'unknown error')}\``;
    default:
      return `⚠️ Resume failed: \`${escapeMarkdownLegacy(reason)}\``;
  }
}

export function registerParkedCommand(tg: Telegraf): void {
  tg.command('parked', async (ctx) => {
    const text = ctx.message.text.replace(/^\/parked(?:@\w+)?/, '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const authorizedBrands = commandBrandsForChat(ctx.chat?.id);
    if (authorizedBrands.length === 0) {
      log.warn({ chat_id: ctx.chat?.id }, 'Rejected /parked from a chat with no authorized brand');
      return ctx.reply('❌ This chat is not authorized for any brand.');
    }

    // ── List mode ────────────────────────────────────────────────────────────
    const brandMode = tokens[0] === 'brand';
    const requestedBrand = brandMode ? tokens[1] : undefined;
    const pageToken = brandMode ? tokens[2] : tokens[0];
    const listMode = tokens.length === 0 || brandMode || /^\d+$/.test(pageToken ?? '');
    if (listMode) {
      if (brandMode && (!requestedBrand || !isValidBrandSlug(requestedBrand))) {
        return ctx.reply(`❌ Invalid brand.\n\n${usage()}`, { parse_mode: 'Markdown' });
      }
      if (requestedBrand && !authorizedBrands.includes(requestedBrand)) {
        return ctx.reply('❌ This chat is not authorized for that brand.');
      }
      const brands = requestedBrand ? [requestedBrand] : authorizedBrands;
      const page = Math.max(1, Number.parseInt(pageToken ?? '1', 10) || 1);
      const [parked, total] = await Promise.all([
        listParkedInbounds(brands, PAGE_SIZE, (page - 1) * PAGE_SIZE),
        countParkedInbounds(brands),
      ]);
      if (parked.length === 0) {
        return ctx.reply(
          `✅ No parked inbounds${page > 1 ? ` on page ${page}` : ''} for the selected brand scope.`,
          { parse_mode: 'Markdown' },
        );
      }

      // One lookup for all the lead names rather than N per row.
      const leadIds = parked.map((p) => p.lead_id);
      const leads = await Lead.find({ brand: { $in: brands }, _id: { $in: leadIds } })
        .select('business_name brand')
        .lean();
      const nameById = new Map(leads.map((l) => [String(l._id), l.business_name ?? 'Unknown']));

      const lines = parked.map((p) => {
        const name = nameById.get(String(p.lead_id)) ?? 'Unknown';
        const attempts = p.resume_attempts ?? 0;
        return (
          `\`${String(p._id)}\`\n` +
          `  ${brandTag(p.brand)} ${escapeMarkdownLegacy(name)} · ${escapeMarkdownLegacy(String(p.payload?.channel ?? '?'))}` +
          ` · ${p.status === 'resuming' ? '⏳ resuming' : '🅿️ parked'}` +
          (attempts > 0 ? ` · ${attempts} attempt${attempts === 1 ? '' : 's'}` : '') +
          `\n  _${escapeMarkdownLegacy((p.error ?? '').slice(0, 120))}_`
        );
      });

      return replyChunked(
        ctx,
        `*Parked inbounds* (${total} total · page ${page}/${Math.max(1, Math.ceil(total / PAGE_SIZE))})\n` +
          `_These were received but never answered — the planner failed._\n\n` +
          lines.join('\n\n') +
          `\n\nReplay: \`/parked <parked_id>\` · Manually answered: \`/parked dismiss <parked_id>\`` +
          (total > page * PAGE_SIZE ? ` · Next: \`/parked ${page + 1}\`` : ''),
        { parse_mode: 'Markdown' },
      );
    }

    // ── Replay mode ──────────────────────────────────────────────────────────
    const dismiss = tokens[0] === 'dismiss';
    const parkedId = dismiss ? tokens[1] : tokens[0];
    if (!parkedId) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }
    if (!Types.ObjectId.isValid(parkedId)) {
      return ctx.reply(`❌ Invalid parked id: \`${escapeMarkdownLegacy(parkedId)}\`\n\n${usage()}`, {
        parse_mode: 'Markdown',
      });
    }

    const brand = await parkedInboundBrand(parkedId, authorizedBrands);
    if (!brand) {
      return ctx.reply('❌ No parked inbound with that id in this chat’s authorized brand scope.');
    }

    if (dismiss) {
      const operator = ctx.from?.username ? `tg:${ctx.from.username}` : `tg:${ctx.from?.id ?? 'unknown'}`;
      const result = await dismissParkedInbound(parkedId, brand, operator);
      if (!result.ok) {
        return ctx.reply(explainFailure(result.reason), { parse_mode: 'Markdown' });
      }
      log.info({ parked_id: parkedId, brand, operator }, 'Parked inbound dismissed as manually answered');
      return ctx.reply(`${brandTag(brand)} ✅ Marked \`${parkedId}\` resolved without replay.`, {
        parse_mode: 'Markdown',
      });
    }

    await ctx.reply(`⏳ Replaying planning for \`${parkedId}\`…`, { parse_mode: 'Markdown' });

    const result = await resumeParkedInbound(parkedId, brand);
    if (!result.ok) {
      log.warn({ parked_id: parkedId, reason: result.reason }, 'Resume did not complete');
      return ctx.reply(explainFailure(result.reason, result.error), { parse_mode: 'Markdown' });
    }

    log.info({ parked_id: parkedId, lead_id: result.lead_id }, 'Parked inbound resumed via /parked');
    return ctx.reply(
      `${brandTag(brand)} ✅ Resumed \`${parkedId}\`.\n` +
        `The turn was re-planned for lead \`${result.lead_id}\` — any draft it produced is in the normal approval queue.`,
      { parse_mode: 'Markdown' },
    );
  });
}
