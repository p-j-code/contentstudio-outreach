/**
 * Inline-button handler for agent questions — the one-tap answer.
 *
 * `mq:<taskId>:<optionIndex>` carries an INDEX rather than the answer text,
 * for two reasons: Telegram caps `callback_data` at 64 bytes (an answer like
 * "no — hold at the list price" plus a 24-char id would not fit), and an index
 * cannot be forged into an answer the question never offered. The text is read
 * back from the stored `question.options` at tap time, so what gets recorded is
 * exactly what was displayed.
 *
 * Authorization mirrors the approval handler: the task is looked up scoped to
 * the brands this chat may act on, and a foreign-brand id is treated as
 * not-found rather than refused, so the id space cannot be probed.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { LeadTask } from '../../db/models/lead-task.js';
import { answerQuestion } from '../../manual/questions.js';
import { commandBrandsForChat } from '../operator-scope.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('handler:manual');

/**
 * Serialises taps per task. A double-tap on two different options would
 * otherwise race: both would pass the "not yet answered" check, and the second
 * could run a follow-up ACTION (a lead merge, a stage revert) on the back of an
 * answer the first had already superseded.
 */
const inFlight = new Set<string>();

export function registerManualHandlers(tg: Telegraf): void {
  tg.action(/^mq:([a-f0-9]{24}):(\d{1,2})$/, async (ctx) => {
    const taskId = ctx.match[1] as string;
    const optionIndex = Number(ctx.match[2]);

    if (inFlight.has(taskId)) {
      await ctx.answerCbQuery('Already answering…');
      return;
    }
    inFlight.add(taskId);

    try {
      await ctx.answerCbQuery('Recording…');

      const task = await LeadTask.findOne({
        _id: new Types.ObjectId(taskId),
        brand: { $in: commandBrandsForChat(ctx.chat?.id) },
      }).catch(() => null);

      if (!task) {
        await ctx.reply(`❌ Question \`${taskId}\` not found.`, { parse_mode: 'Markdown' });
        return;
      }

      if (task.question?.answer) {
        // Clear the keyboard so a stale card can't be tapped again.
        await ctx.editMessageReplyMarkup(undefined).catch(() => {});
        await ctx.reply(
          `ℹ️ Already answered: _${escapeMarkdownLegacy(String(task.question.answer).slice(0, 200))}_`,
          { parse_mode: 'Markdown' },
        );
        return;
      }

      const options = (task.question?.options ?? []) as string[];
      const answer = options[optionIndex];
      if (!answer) {
        await ctx.reply('❌ That option is no longer available — answer with `/answer <id> <text>`.', {
          parse_mode: 'Markdown',
        });
        return;
      }

      const brand = task.brand as string;
      const actorId = String(ctx.from?.id ?? 'tg');
      const result = await answerQuestion(brand, taskId, answer, {
        kind: 'telegram',
        id: actorId,
        label: ctx.from?.username ? `tg:@${ctx.from.username}` : `tg:${actorId}`,
      });

      // Clear the keyboard whatever the outcome — the card has been acted on.
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});

      if (!result.ok) {
        await ctx.reply(`❌ ${escapeMarkdownLegacy(result.reason)}`, { parse_mode: 'Markdown' });
        return;
      }

      const lines = [
        `✅ Answered: *${escapeMarkdownLegacy(answer)}*`,
        ...(result.data.action_result ? [escapeMarkdownLegacy(result.data.action_result)] : []),
        ...(result.data.agent_resumed
          ? [
              result.data.outreach_resumed
                ? '🤖 The agent has the lead back and outreach is re-armed.'
                : '🤖 The agent has the lead back.',
            ]
          : []),
      ];
      await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });

      log.info(
        { task_id: taskId, brand, action_ran: Boolean(result.data.action_result), from: ctx.from?.username },
        'Question answered via inline button',
      );
    } catch (err) {
      log.error({ err: (err as Error).message, task_id: taskId }, 'Question callback failed');
      await ctx.reply('❌ Something went wrong recording that. Try `/answer <id> <text>`.', {
        parse_mode: 'Markdown',
      });
    } finally {
      inFlight.delete(taskId);
    }
  });

  log.info('Manual-outreach callback handlers registered');
}
