/**
 * /shadow sent <draft_id> — confirm a shadow-mode draft was sent manually.
 *
 * whitelist-guard.ts's shadow-mode reply (guardSend gate 4) asks the operator
 * to reply exactly this after copying a held-in-shadow draft out and sending
 * it by hand. This validates the draft is genuinely shadow-pending — never
 * actually dispatched (revertSendClaim leaves approval.status at 'approved')
 * and its channel is currently held in shadow for its brand — then stamps
 * sent_manually + the confirming operator's Telegram id + a timestamp and
 * exits shadow-pending state (approval.status -> 'sent').
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Message } from '../../db/models/message.js';
import { defaultBrand } from '../../config/brand.js';
import { isChannelHeldInShadow } from '../../engagement/whitelist-guard.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:shadow');

// Mirrors orchestrator.ts's DISPATCHABLE_STATUSES — a shadow-pending draft
// never actually reached 'sent' (guardSend's shadow branch reverts the claim
// back to 'approved' via revertSendClaim); 'rejected'/'sent' are excluded.
const SHADOW_ELIGIBLE_STATUSES = new Set(['pending', 'approved', 'queued', 'edited', 'dispatch_failed']);

function usageText(): string {
  return '*Usage*\n\n`/shadow sent <draft_id>` — confirm you manually sent a shadow-mode draft.';
}

export function registerShadowCommand(tg: Telegraf): void {
  tg.command('shadow', async (ctx) => {
    const text = ctx.message.text.replace('/shadow', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens[0] !== 'sent' || !tokens[1]) {
      await ctx.reply(usageText(), { parse_mode: 'Markdown' });
      return;
    }

    const draftId = tokens[1];
    if (!Types.ObjectId.isValid(draftId)) {
      await ctx.reply(`❌ Invalid draft ID: \`${draftId}\`\n\n${usageText()}`, { parse_mode: 'Markdown' });
      return;
    }

    const draft = await Message.findById(draftId).catch(() => null);
    if (!draft) {
      await ctx.reply(`❌ Draft \`${draftId}\` not found (may have expired)`, { parse_mode: 'Markdown' });
      return;
    }

    if (draft.sent_manually) {
      await ctx.reply(
        `ℹ️ Draft \`${draftId}\` was already marked sent manually` +
          `${draft.sent_manually_at ? ` (at \`${draft.sent_manually_at.toISOString()}\`)` : ''}.`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const status = draft.approval?.status;
    if (!status || !SHADOW_ELIGIBLE_STATUSES.has(status)) {
      await ctx.reply(
        `❌ Draft \`${draftId}\` is not shadow-pending (status: \`${status ?? 'unknown'}\`).`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const brand = draft.brand ?? defaultBrand();
    if (!isChannelHeldInShadow(brand, draft.channel)) {
      await ctx.reply(
        `❌ Draft \`${draftId}\`'s channel (\`${draft.channel}\`) is not currently held in shadow for \`${brand}\` — nothing to confirm.`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    if (!ctx.from?.id) {
      await ctx.reply('❌ Cannot identify operator — not recorded.', { parse_mode: 'Markdown' });
      return;
    }

    const sentAt = new Date();
    draft.sent_manually = true;
    draft.sent_manually_at = sentAt;
    draft.sent_manually_by = ctx.from.id;
    if (draft.approval) {
      draft.approval.status = 'sent';
      draft.approval.approver_action_at = sentAt;
    }
    draft.sent_at = draft.sent_at ?? sentAt;
    await draft.save();

    log.info(
      { draft_id: draftId, operator: ctx.from.id, brand, channel: draft.channel },
      'Shadow draft confirmed sent manually',
    );
    await ctx.reply(
      `✅ Logged \`${draftId}\` as sent manually by you. Exiting shadow-pending state.`,
      { parse_mode: 'Markdown' },
    );
  });
}
