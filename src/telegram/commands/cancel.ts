/**
 * /cancel — cancel an active edit session.
 *
 * If user tapped "Edit" on an approval card but no longer wants to edit,
 * /cancel clears the session. Without this, they'd have to wait 5 min
 * for the TTL or send some text (which would be captured as the edit).
 */

import type { Telegraf } from 'telegraf';
import { getEditSession, deleteEditSession } from '../sessions/edit-session.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:cancel');

export function registerCancelCommand(tg: Telegraf): void {
  tg.command('cancel', async (ctx) => {
    if (!ctx.from?.id) return;

    const session = await getEditSession(ctx.from.id);
    if (!session) {
      await ctx.reply('Nothing to cancel — no active edit session.');
      return;
    }

    await deleteEditSession(ctx.from.id);
    log.info({ userId: ctx.from.id, draft_id: session.draft_id }, 'Edit session cancelled');
    await ctx.reply(`❌ Edit cancelled for draft \`${session.draft_id}\``, { parse_mode: 'Markdown' });
  });
}
