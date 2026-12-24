import type { Telegraf } from 'telegraf';
import { createLogger } from '../../utils/logger.js';
import { setHalt, getHaltReasons } from '../../engagement/halt-flag.js';

const log = createLogger('cmd:pause');

/**
 * Returns true if the operator-initiated pause halt reason is active.
 * Async because it reads from Redis.
 *
 * Callers that previously used the synchronous isPaused() must await this.
 */
export async function isPaused(): Promise<boolean> {
  const reasons = await getHaltReasons();
  return reasons.includes('paused');
}

export function registerPauseCommand(tg: Telegraf): void {
  tg.command('pause', async (ctx) => {
    await setHalt('paused', true);
    log.warn('KILL SWITCH activated via /pause');
    await ctx.reply(
      '🛑 *KILL SWITCH ON*\n\nAll outbound dispatch stopped (survives restart).\nInbound messages are parked on the queue and will process on resume.\nApprovals can still be made — they queue for when you resume.\n\nUse `/resume` to lift.',
      { parse_mode: 'Markdown' }
    );
  });

  tg.command('resume', async (ctx) => {
    await setHalt('paused', false);
    log.info('Kill switch lifted via /resume');
    await ctx.reply(
      '✅ Pause lifted. Outbound dispatch unblocked (other halt reasons may still apply — check /status).\n\nPending approved drafts will be dispatched on next outbound worker cycle.',
      { parse_mode: 'Markdown' },
    );
  });
}
