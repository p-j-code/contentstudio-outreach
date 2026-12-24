/**
 * /contact — inspect people at a business and link businesses that turned out
 * to be the same shop (the operator-confirmed half of the soft-match).
 *
 * Subcommands:
 *   /contact list <leadId>                 — people at this business
 *   /contact show <contactId>              — one person's details
 *   /contact link <sourceLeadId> <targetLeadId>
 *                                          — re-parent everything under source
 *                                            onto target, retire source. Used to
 *                                            confirm a soft-match proposal.
 */

import type { Context, Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { Contact } from '../../db/models/contact.js';
import { relinkBusiness } from '../../conversation/soft-match.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { createLogger } from '../../utils/logger.js';
import { commandBrandsForChat } from '../operator-scope.js';

const log = createLogger('cmd:contact');

export function registerContactCommand(tg: Telegraf): void {
  tg.command('contact', (ctx) => handler(ctx));
}

async function handler(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const tokens = msg.text.replace(/^\/contact(?:@\w+)?/, '').trim().split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? '';

  if (sub === 'list') return handleList(ctx, tokens[1]);
  if (sub === 'show') return handleShow(ctx, tokens[1]);
  if (sub === 'link') return handleLink(ctx, tokens[1], tokens[2], ctxUsername(ctx));

  await ctx.reply(usage(), { parse_mode: 'Markdown' });
}

async function handleList(ctx: Context, leadId?: string): Promise<void> {
  if (!leadId || !Types.ObjectId.isValid(leadId)) {
    await ctx.reply('Usage: `/contact list <leadId>`', { parse_mode: 'Markdown' });
    return;
  }
  const brands = commandBrandsForChat(ctx.chat?.id);
  const lead = await Lead.findOne({ _id: leadId, brand: { $in: brands } }).select('business_name brand').lean();
  if (!lead) {
    await ctx.reply(`❌ No lead with id \`${leadId}\``, { parse_mode: 'Markdown' });
    return;
  }
  const contacts = await Contact.find({ brand: lead.brand, business_id: leadId })
    .sort({ is_primary: -1, createdAt: 1 })
    .lean();
  if (contacts.length === 0) {
    await ctx.reply(`_No contacts for_ \`${escapeMarkdownLegacy(String(lead.business_name))}\`.`, {
      parse_mode: 'Markdown',
    });
    return;
  }
  const lines = [`👥 *Contacts — ${escapeMarkdownLegacy(String(lead.business_name))}* (${contacts.length})`, ''];
  for (const c of contacts) {
    const ch = (c.channels ?? {}) as Record<string, Record<string, string>>;
    const chBits = [
      ch.whatsapp?.number ? `📱 ${ch.whatsapp.number}` : '',
      ch.instagram?.handle ? `📷 @${ch.instagram.handle}` : ch.instagram?.igsid ? `📷 igsid:${ch.instagram.igsid}` : '',
      ch.email?.address ? `✉️ ${ch.email.address}` : '',
    ].filter(Boolean).join('  ');
    lines.push(
      `• \`${c._id}\`${c.is_primary ? ' ⭐' : ''} *${c.name ?? '—'}*${c.role ? ` (${c.role})` : ''}\n  ${chBits || '_(no channel)_'}`,
    );
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

async function handleShow(ctx: Context, contactId?: string): Promise<void> {
  if (!contactId || !Types.ObjectId.isValid(contactId)) {
    await ctx.reply('Usage: `/contact show <contactId>`', { parse_mode: 'Markdown' });
    return;
  }
  const c = await Contact.findOne({ _id: contactId, brand: { $in: commandBrandsForChat(ctx.chat?.id) } }).lean();
  if (!c) {
    await ctx.reply(`❌ No contact with id \`${contactId}\``, { parse_mode: 'Markdown' });
    return;
  }
  const ch = (c.channels ?? {}) as Record<string, Record<string, string>>;
  const lines = [
    `👤 *${c.name ?? 'Unnamed contact'}*${c.is_primary ? ' ⭐ primary' : ''} \`${c._id}\``,
    `Business: \`${c.business_id}\``,
    c.role ? `Role: \`${c.role}\`` : '',
    c.language_preference ? `Language: \`${c.language_preference}\`` : '',
    `First seen: \`${c.first_seen_via ?? '—'}\``,
    '',
    ch.whatsapp?.number ? `📱 \`${ch.whatsapp.number}\`` : '',
    ch.instagram?.handle ? `📷 \`@${ch.instagram.handle}\`` : '',
    ch.instagram?.igsid ? `📷 igsid \`${ch.instagram.igsid}\`` : '',
    ch.email?.address ? `✉️ \`${ch.email.address}\`` : '',
  ].filter(Boolean);
  if (c.persona_notes) {
    lines.push('', `🧠 ${escapeMarkdownLegacy(String(c.persona_notes).slice(0, 300))}`);
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

async function handleLink(
  ctx: Context,
  sourceId?: string,
  targetId?: string,
  operator = 'unknown',
): Promise<void> {
  if (!sourceId || !targetId || !Types.ObjectId.isValid(sourceId) || !Types.ObjectId.isValid(targetId)) {
    await ctx.reply('Usage: `/contact link <sourceLeadId> <targetLeadId>`', { parse_mode: 'Markdown' });
    return;
  }
  const brands = commandBrandsForChat(ctx.chat?.id);
  const [source, target] = await Promise.all([
    Lead.findOne({ _id: sourceId, brand: { $in: brands } }).select('business_name brand').lean(),
    Lead.findOne({ _id: targetId, brand: { $in: brands } }).select('business_name brand').lean(),
  ]);
  if (!source) {
    await ctx.reply(`❌ Source lead \`${sourceId}\` not found.`, { parse_mode: 'Markdown' });
    return;
  }
  if (!target) {
    await ctx.reply(`❌ Target lead \`${targetId}\` not found.`, { parse_mode: 'Markdown' });
    return;
  }
  if (source.brand !== target.brand) {
    log.warn({ source: sourceId, target: targetId, source_brand: source.brand, target_brand: target.brand }, 'Rejected cross-brand contact link');
    await ctx.reply('❌ Source and target must belong to the same authorized brand.');
    return;
  }

  const result = await relinkBusiness(
    new Types.ObjectId(sourceId),
    new Types.ObjectId(targetId),
    operator,
    source.brand,
  );
  if (!result.ok) {
    await ctx.reply(`❌ Link failed: \`${result.reason}\``, { parse_mode: 'Markdown' });
    return;
  }
  log.info({ source: sourceId, target: targetId, operator, ...result }, 'Businesses linked');
  await ctx.reply(
    `🔗 *Linked.* \`${escapeMarkdownLegacy(String(source.business_name))}\` → \`${escapeMarkdownLegacy(String(target.business_name))}\`\n\n` +
      `Moved: ${result.contacts_moved} contact(s), ${result.conversations_moved} conversation(s), ` +
      `${result.messages_moved} message(s).\n` +
      `Source lead retired (soft-deleted, marked do_not_contact).`,
    { parse_mode: 'Markdown' },
  );
}

function ctxUsername(ctx: Context): string {
  return ctx.from?.username ? `tg:${ctx.from.username}` : `tg:${ctx.from?.id ?? 'unknown'}`;
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/contact list <leadId>` — people at a business\n' +
    '`/contact show <contactId>` — one person\'s details\n' +
    '`/contact link <sourceLeadId> <targetLeadId>` — merge a provisional lead into a known business'
  );
}
