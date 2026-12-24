/**
 * /decisions — the async decision queue.
 *
 *   /decisions list        — numbered open items
 *   /decisions approve N   — mark the Nth open item approved
 *   /decisions dismiss N   — mark the Nth open item dismissed
 *
 * N refers to the position in `list` (open items, oldest first).
 */

import type { Telegraf } from 'telegraf';
import { PendingDecision } from '../../db/models/pending-decision.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';

const log = createLogger('cmd:decisions');

export function registerDecisionsCommand(tg: Telegraf): void {
  tg.command('decisions', async (ctx) => {
    const text = ctx.message.text.replace('/decisions', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const sub = tokens[0];

    if (!sub || sub === 'list') {
      return ctx.reply(await renderList(), { parse_mode: 'Markdown' });
    }

    if (sub === 'approve' || sub === 'dismiss') {
      const arg = tokens[1] ?? '';
      const open = await openDecisions();
      let target: (typeof open)[number] | undefined;
      const nParsed = parseInt(arg, 10);
      if (Number.isInteger(nParsed) && nParsed >= 1) {
        target = open[nParsed - 1];
      } else if (arg.length >= 4 && /^[0-9a-f]+$/i.test(arg)) {
        target = open.find((d) => String((d as { _id: unknown })._id).toLowerCase().endsWith(arg.toLowerCase()));
      }
      if (!target) {
        if (!arg) {
          return ctx.reply(`Usage: \`/decisions ${sub} <N>\` or \`/decisions ${sub} <id>\``, { parse_mode: 'Markdown' });
        }
        return ctx.reply(
          /^\d+$/.test(arg)
            ? `No open decision #${arg}. There ${open.length === 1 ? 'is' : 'are'} ${open.length} open.`
            : `No open decision with id ending \`${arg}\`. Run \`/decisions list\` to see current decisions.`,
          { parse_mode: 'Markdown' },
        );
      }
      const n = Number.isInteger(nParsed) && nParsed >= 1 ? nParsed : open.indexOf(target) + 1;
      const status = sub === 'approve' ? 'approved' : 'dismissed';
      const result = await PendingDecision.updateOne(
        { _id: target._id, status: 'open' },
        { $set: { status, decided_at: new Date(), decided_by: ctx.from?.username ? `tg:${ctx.from.username}` : 'tg' } },
      );
      if (result.modifiedCount === 0) {
        return ctx.reply(
          `⚠️ Decision #${n} was already processed (list may have shifted — run \`/decisions list\` to refresh)`,
          { parse_mode: 'Markdown' },
        );
      }
      log.info({ id: String(target._id), status, by: ctx.from?.username }, '/decisions decision');
      return ctx.reply(`${status === 'approved' ? '✅ Approved' : '🗑️ Dismissed'} #${n}: ${escapeMarkdownLegacy(String((target as { summary?: string }).summary ?? ''))}`, { parse_mode: 'Markdown' });
    }

    return ctx.reply(usage(), { parse_mode: 'Markdown' });
  });
}

async function openDecisions() {
  return PendingDecision.find({ status: 'open' }).sort({ createdAt: 1 }).select('_id kind summary').lean();
}

async function renderList(): Promise<string> {
  const open = await openDecisions();
  if (open.length === 0) return '✅ No open decisions.';
  const lines = ['*Open decisions*'];
  open.forEach((d, i) => {
    const idSuffix = String((d as { _id: unknown })._id).slice(-6);
    lines.push(`${i + 1}. [\`${(d as { kind?: string }).kind ?? ''}\`] ${escapeMarkdownLegacy(String((d as { summary?: string }).summary ?? ''))} \`#${idSuffix}\``);
  });
  lines.push('\n`/decisions approve N` or `/decisions approve <id>` · `/decisions dismiss N`');
  return lines.join('\n');
}

function usage(): string {
  return [
    '*/decisions* — async decision queue',
    '`/decisions list` — numbered open items (shows id suffix for stable reference)',
    '`/decisions approve N` — approve the Nth item',
    '`/decisions approve <id>` — approve by last-6 id chars (stable, list-shift safe)',
    '`/decisions dismiss N` — dismiss the Nth item',
  ].join('\n');
}
