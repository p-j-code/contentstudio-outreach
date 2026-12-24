/**
 * /sentiment — inspect or explicitly re-classify a message's stored sentiment.
 * Mirrors /score / /calls's read-only Mongo pattern for the default view.
 *
 * Subcommands:
 *   /sentiment <message_id>             — show the stored classification (Mongo-only, ZERO AI)
 *   /sentiment <message_id> reclassify  — explicit re-run via sentiment-classifier.ts,
 *                                         persists over the stored value. NEVER fired
 *                                         automatically on plain read.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Message, type MessageDoc } from '../../db/models/message.js';
import { Lead } from '../../db/models/lead.js';
import { withBrand } from '../../db/brand-scope.js';
import { classifySentiment } from '../../conversation/sentiment-classifier.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:sentiment');

export function registerSentimentCommand(tg: Telegraf): void {
  tg.command('sentiment', async (ctx) => {
    const text = ctx.message.text.replace('/sentiment', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const id = tokens[0]!;
    if (!Types.ObjectId.isValid(id)) {
      return ctx.reply(`❌ Invalid message ID: \`${id}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    const message = await Message.findById(id);
    if (!message) {
      return ctx.reply(`❌ Message \`${id}\` not found`, { parse_mode: 'Markdown' });
    }

    const sub = tokens[1];
    if (sub === 'reclassify') {
      log.info({ message_id: id }, 'Explicit /sentiment reclassify requested');
      return ctx.reply(await reclassify(message), { parse_mode: 'Markdown' });
    }
    if (sub) {
      return ctx.reply(`❌ Unknown subcommand \`${sub}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    return ctx.reply(await formatCard(message), { parse_mode: 'Markdown' });
  });
}

// ============================================================
// Default view — Mongo-only, zero AI
// ============================================================
async function formatCard(message: MessageDoc & { _id: unknown }): Promise<string> {
  const brand = String(message.brand ?? '?');
  const lead = message.lead_id
    ? await Lead.findOne(withBrand(brand, { _id: message.lead_id })).select('business_name').lean()
    : null;

  const lines: string[] = [];
  lines.push(brandTag(brand));
  lines.push(`💬 *Message sentiment* — \`${String(message._id).slice(-8)}\``);
  lines.push('');
  if (lead) lines.push(`Lead: ${escapeMarkdownLegacy(String(lead.business_name))} \`${String(message.lead_id)}\``);
  lines.push(`Direction: \`${message.direction}\` · Channel: \`${message.channel}\``);
  lines.push('');
  lines.push(`*Body*\n${escapeMarkdownLegacy(String(message.body ?? '').slice(0, 500))}`);
  lines.push('');

  const s = message.sentiment as MessageDoc['sentiment'] | undefined;
  if (s?.label) {
    lines.push('*Stored classification*');
    lines.push(`  Label: \`${s.label}\` · Confidence: \`${(s.confidence ?? 0).toFixed(2)}\``);
    lines.push(`  Model: \`${s.classifier_model ?? '?'}\``);
    if (s.classified_at) lines.push(`  Classified: \`${new Date(s.classified_at).toISOString()}\``);
  } else {
    lines.push('_No sentiment classification stored for this message._');
  }
  lines.push('');
  lines.push(`_Re-run with_ \`/sentiment ${String(message._id)} reclassify\``);

  return lines.join('\n');
}

// ============================================================
// Explicit reclassify — the ONLY path that fires an AI call
// ============================================================
async function reclassify(message: MessageDoc & { _id: unknown }): Promise<string> {
  const before = message.sentiment as MessageDoc['sentiment'] | undefined;
  const result = await classifySentiment(
    String(message.body ?? ''),
    message.lead_id ? String(message.lead_id) : undefined,
    message.brand ? String(message.brand) : undefined,
  );

  if (!result) {
    return `❌ Reclassification failed for \`${String(message._id)}\` — AI call errored. Stored value unchanged.`;
  }

  await Message.updateOne(
    { _id: message._id },
    {
      $set: {
        sentiment: {
          label: result.label,
          confidence: result.confidence,
          classified_at: new Date(),
          classifier_model: result.model,
        },
      },
    },
  );
  log.info({ message_id: String(message._id), label: result.label }, 'Sentiment reclassified via /sentiment');

  const lines: string[] = [];
  lines.push(brandTag(String(message.brand ?? '?')));
  lines.push(`🔄 *Reclassified* — \`${String(message._id).slice(-8)}\``);
  lines.push('');
  lines.push(`Before: \`${before?.label ?? '—'}\` (\`${(before?.confidence ?? 0).toFixed(2)}\`)`);
  lines.push(`After:  \`${result.label}\` (\`${result.confidence.toFixed(2)}\`)`);
  if (result.reason) lines.push(`Reason: ${escapeMarkdownLegacy(result.reason)}`);
  lines.push(`Cost: \`₹${result.cost_inr.toFixed(4)}\``);

  return lines.join('\n');
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/sentiment <message_id>` — show stored classification (no AI call)\n' +
    '`/sentiment <message_id> reclassify` — explicitly re-run the classifier and persist the result'
  );
}
