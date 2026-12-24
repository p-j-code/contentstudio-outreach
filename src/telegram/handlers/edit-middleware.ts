/**
 * Middleware that captures text messages as draft edits when the sending user
 * has an active edit session.
 *
 * Runs BEFORE command handlers in the Telegraf pipeline. If a user has an
 * active edit session and sends non-command text, this:
 *   1. Updates the draft's body in Mongo
 *   2. Saves original_draft (if not already saved)
 *   3. Marks approval.status = 'edited'
 *   4. Deletes the session
 *   5. Re-sends the approval card with the new body
 *   6. Returns WITHOUT calling next() — message is fully consumed
 *
 * If no session, passes through to the next handler.
 */

import type { Telegraf, Context } from 'telegraf';
import { Message } from '../../db/models/message.js';
import { Lead } from '../../db/models/lead.js';
import { defaultBrand } from '../../config/brand.js';
import { getEditSession, deleteEditSession } from '../sessions/edit-session.js';
import { buildApprovalCard } from '../cards/approval-card.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('edit-middleware');

export function registerEditMiddleware(tg: Telegraf): void {
  tg.use(async (ctx: Context, next) => {
    // Only handle text messages
    const textMsg = ctx.message && 'text' in ctx.message ? ctx.message : null;
    if (!textMsg || !ctx.from) return next();

    // Skip commands — they have their own handlers
    if (textMsg.text.startsWith('/')) return next();

    const session = await getEditSession(ctx.from.id);
    if (!session) return next();

    // We have an active edit session — capture this message as the edit
    const newBody = textMsg.text.trim();
    if (newBody.length === 0) {
      await ctx.reply('Empty message — edit not applied. Send the edited text or /cancel.');
      return;
    }

    log.info(
      { userId: ctx.from.id, draft_id: session.draft_id, newBodyPreview: newBody.slice(0, 60) },
      'Capturing message as edit'
    );

    const draft = await Message.findById(session.draft_id).catch(() => null);
    if (!draft) {
      await ctx.reply(`❌ Draft \`${session.draft_id}\` not found — it may have expired.`, {
        parse_mode: 'Markdown',
      });
      await deleteEditSession(ctx.from.id);
      return;
    }

    if (draft.approval) {
      // Preserve original draft on first edit
      if (!draft.approval.original_draft) {
        draft.approval.original_draft = draft.body;
      }
      draft.approval.status = 'edited';
      draft.approval.approver_action_at = new Date();
    }
    draft.body = newBody;
    await draft.save();

    await deleteEditSession(ctx.from.id);

    // Strip the ORIGINAL approval card's inline keyboard — without this, two
    // live button sets exist for the same draft: rejecting the new card left
    // the old card's ✅ Send tappable, resurrecting the draft. The stored
    // original_message_id/original_chat_id exist precisely for this. Best-effort
    // (the card may be too old for Telegram to edit); the status gate in
    // dispatchApprovedDraft is the hard backstop against a stale Send.
    if (session.original_message_id && session.original_chat_id) {
      try {
        await ctx.telegram.editMessageReplyMarkup(
          session.original_chat_id,
          session.original_message_id,
          undefined,
          undefined,
        );
      } catch (err) {
        log.warn(
          { err: (err as Error).message, draft_id: session.draft_id },
          'Could not strip old approval-card keyboard — stale Send still blocked by dispatch status gate',
        );
      }
    }

    // Re-show the approval card so the user can Send the edited version
    try {
      const lead = await Lead.findById(draft.lead_id);
      const card = buildApprovalCard({
        // Brand tag — prefer the draft's own brand, fall back to the
        // lead's, then defaultBrand(). Display only; brand is already resolved.
        brand: draft.brand ?? lead?.brand ?? defaultBrand(),
        draft_id: String(draft._id),
        stage: 'edited_draft',
        lead_summary: lead ? `${lead.business_name} (${lead.pipeline_stage})` : `Lead ${String(draft.lead_id)}`, // allowlist: escaped inside buildApprovalCard()
        deal_weight: lead?.deal_weight ?? 0,
        channel_label: String(draft.channel),
        variant_label: 'manually edited',
        body: draft.body,
      });

      await ctx.reply(card.text, {
        parse_mode: 'Markdown',
        reply_markup: card.keyboard,
      });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Failed to render edited approval card');
      await ctx.reply(`✏️ Draft edited. Use \`/status\` to verify.`, { parse_mode: 'Markdown' });
    }
  });
}
