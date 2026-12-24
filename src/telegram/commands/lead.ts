/**
 * /lead — manual lead management.
 *
 * Subcommands:
 *   /lead add "Business Name" [key=value ...]   — add a single lead
 *   /lead remove <id>                            — soft-delete a lead
 *   /lead show <id>                              — display details
 *   /lead list [pending|recent|all] [limit]      — list leads
 *   /lead review                                 — show pending-review queue
 *                                                  with approve/reject buttons
 *
 * For bulk CSV import: send the .csv file as an attachment with caption
 * `/lead import`. The document handler (lead-csv-upload-handler.ts) picks
 * it up. See docs/lead-import.md for the format.
 *
 * Add command supported keys:
 *   phone=+910000010223    ig=@handle           email=foo@bar.com
 *   website=https://...    area=Kothrud           city=Pune
 *   owner_name="Mr Sharma" notes="..."
 *
 * Examples:
 *   /lead add "Hearthside Kothrud" phone=+910000010223 ig=@hearthside_kothrud area=Kothrud
 *   /lead add "Windmill Bakers" ig=windmill_bakes notes="walked past store"
 *   /lead remove 65f3a1...
 *   /lead review
 */

import type { Context, Telegraf } from 'telegraf';
import { Markup } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { Message } from '../../db/models/message.js';
import { Account } from '../../db/models/account.js';
import { ConversationScore } from '../../db/models/conversation-score.js';
import { withBrand } from '../../db/brand-scope.js';
import { addManualLead, softDeleteLead } from '../../lead-management/manual-add.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { replyChunked } from '../paginate.js';
import { defaultBrand } from '../../config/brand.js';
import { commandBrandsForChat } from '../operator-scope.js';

const log = createLogger('cmd:lead');

export function registerLeadCommand(tg: Telegraf): void {
  tg.command('lead', (ctx) => handler(ctx));
}

async function handler(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const text = msg.text.replace(/^\/lead/, '').trim();
  const tokens = parseTokens(text);
  const sub = tokens[0] ?? '';

  if (sub === 'add') return handleAdd(ctx, tokens.slice(1));
  if (sub === 'remove') return handleRemove(ctx, tokens.slice(1), ctxUsername(ctx));
  if (sub === 'show') return handleShow(ctx, tokens.slice(1));
  if (sub === 'list') return handleList(ctx, tokens.slice(1));
  if (sub === 'note') return handleNote(ctx, tokens.slice(1));
  if (sub === 'review') return handleReview(ctx);
  if (sub === 'import') {
    await ctx.reply(
      `📥 *Bulk import*\n\n` +
        `Send your \`.csv\` file as an attachment, with caption \`/lead import\`.\n\n` +
        `Required header column: \`business_name\`\n` +
        `Optional: \`phone\`, \`ig_handle\`, \`website\`, \`email\`, \`area\`, \`city\`, \`owner_name\`, \`notes\`\n\n` +
        `Up to 500 rows per import. See \`docs/lead-import.md\` for full format.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  await ctx.reply(usage(), { parse_mode: 'Markdown' });
}

// ============================================================
// /lead add
// ============================================================
async function handleAdd(ctx: Context, args: string[]): Promise<void> {
  if (args.length === 0) {
    await ctx.reply(usage(), { parse_mode: 'Markdown' });
    return;
  }
  // First arg = business_name (may have been quoted; parseTokens already stripped quotes)
  const business_name = args[0]!;
  // Remaining = key=value pairs
  const fields = parseKeyValues(args.slice(1));

  const result = await addManualLead(
    {
      business_name,
      phone: fields.phone,
      ig_handle: fields.ig ?? fields.ig_handle,
      website: fields.website,
      email: fields.email,
      area: fields.area,
      city: fields.city,
      owner_name: fields.owner_name ?? fields.owner,
      notes: fields.notes,
    },
    commandBrandForChat(ctx),
  );

  if (result.outcome === 'invalid') {
    await ctx.reply(`❌ ${result.error}\n\n${usage()}`, { parse_mode: 'Markdown' });
    return;
  }
  if (result.outcome === 'duplicate') {
    await ctx.reply(
      `⚠️ *Duplicate.* \`${escapeMarkdownLegacy(business_name)}\` matches existing lead \`${result.existing_lead_id}\` on phone/IG/email/website.\n\n` +
        `View with \`/lead show ${result.existing_lead_id}\``,
      { parse_mode: 'Markdown' },
    );
    return;
  }
  await ctx.reply(
    `✅ *Added.* \`${escapeMarkdownLegacy(business_name)}\`\n\n` +
      `Lead ID: \`${result.lead_id}\`\n` +
      `Source: \`manual\` (auto-approved for engagement)\n\n` +
      `_Enrichment running in background. View later with_ \`/lead show ${result.lead_id}\``,
    { parse_mode: 'Markdown' },
  );
}

// ============================================================
// /lead remove
// ============================================================
async function handleRemove(ctx: Context, args: string[], removedBy: string): Promise<void> {
  const id = args[0];
  if (!id) {
    await ctx.reply('Usage: `/lead remove <id>`', { parse_mode: 'Markdown' });
    return;
  }
  if (!Types.ObjectId.isValid(id)) {
    await ctx.reply(`❌ Invalid lead id: \`${id}\``, { parse_mode: 'Markdown' });
    return;
  }
  const lead = await Lead.findOne({ _id: id, brand: { $in: commandBrandsForChat(ctx.chat?.id) } });
  if (!lead) {
    await ctx.reply(`❌ No lead with id \`${id}\``, { parse_mode: 'Markdown' });
    return;
  }
  if ((lead as { deleted_at?: Date }).deleted_at) {
    await ctx.reply(`⚠️ Lead \`${id}\` was already removed.`, { parse_mode: 'Markdown' });
    return;
  }

  // If messages exist, mention it (soft-delete still proceeds — data is retained).
  const brand = lead.brand ?? defaultBrand();
  const msgCount = await Message.countDocuments({ brand, lead_id: lead._id });

  const deleted = await softDeleteLead(id, removedBy, brand);
  if (!deleted) {
    await ctx.reply(`❌ Failed to delete lead \`${id}\`.`, { parse_mode: 'Markdown' });
    return;
  }
  const note =
    msgCount > 0
      ? `\n\n_Had ${msgCount} ${msgCount === 1 ? 'message' : 'messages'} — retained for analytics, but lead is no longer active._`
      : '';
  await ctx.reply(
    `🗑️ *Soft-deleted.* \`${escapeMarkdownLegacy(String(lead.business_name))}\`${note}\n\n` +
      `To undo: contact engineering — soft-deletes can be restored by clearing \`deleted_at\` in Mongo.`,
    { parse_mode: 'Markdown' },
  );
}

// ============================================================
// /lead show
// ============================================================
const SCORE_HISTORY_LIMIT = 5;

async function handleShow(ctx: Context, args: string[]): Promise<void> {
  const id = args[0];
  if (!id || !Types.ObjectId.isValid(id)) {
    await ctx.reply('Usage: `/lead show <id>`', { parse_mode: 'Markdown' });
    return;
  }
  const lead = await Lead.findOne({ _id: id, brand: { $in: commandBrandsForChat(ctx.chat?.id) } });
  if (!lead) {
    await ctx.reply(`❌ No lead with id \`${id}\``, { parse_mode: 'Markdown' });
    return;
  }

  const brand = lead.brand ?? defaultBrand();
  const [stickyAccount, recentScores] = await Promise.all([
    lead.sticky_account
      ? Account.findOne(withBrand(brand, { _id: lead.sticky_account })).select('account_key').lean()
      : null,
    ConversationScore.find(withBrand(brand, { lead_id: lead._id }))
      .sort({ createdAt: -1 })
      .limit(SCORE_HISTORY_LIMIT)
      .select('quality_score createdAt')
      .lean(),
  ]);

  await replyChunked(
    ctx,
    formatLeadDetail(lead.toObject() as Record<string, unknown>, {
      stickyAccountKey: stickyAccount?.account_key,
      recentScores,
    }),
    { parse_mode: 'Markdown' },
  );
}

function formatLeadDetail(
  lead: Record<string, unknown>,
  extra: {
    stickyAccountKey?: string;
    recentScores: Array<{ quality_score?: number; createdAt?: Date }>;
  },
): string {
  const channels = (lead.channels ?? {}) as Record<string, Record<string, string>>;
  const geo = (lead.geo ?? {}) as Record<string, string>;
  const engagement = (lead.engagement ?? {}) as Record<string, unknown>;
  const signals = (lead.signals ?? {}) as Record<string, unknown>;
  const lines: string[] = [
    `🪪 *${escapeMarkdownLegacy(String(lead.business_name))}* \`${lead._id}\``,
    '',
    `Source: \`${lead.source}\` · Pipeline: \`${lead.pipeline_stage}\` · Tier: \`${lead.tier}\` (ICP ${lead.icp_score})`,
    `Review: \`${engagement.review_status ?? '—'}\` · Deal weight: \`${lead.deal_weight ?? 0}\``,
    `Sticky account: \`${extra.stickyAccountKey ?? '—'}\``,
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
  const sigParts: string[] = [];
  if (signals.celebration_focus) sigParts.push('celebration-cakes');
  if (signals.custom_cake_specialist) sigParts.push('custom-cake-specialist');
  if (signals.google_rating != null) {
    sigParts.push(`★${signals.google_rating}(${(signals.google_rating_count as number) ?? 0})`);
  }
  if (signals.bread_focus_vs_cake) sigParts.push(String(signals.bread_focus_vs_cake));
  if (signals.target_demographic) sigParts.push(`demo:${String(signals.target_demographic).replace(/`/g, "'")}`);
  if (sigParts.length > 0) lines.push(`🔖 Signals: \`${sigParts.join(' · ')}\``);
  if (lead.notes_manual) {
    lines.push('');
    lines.push(`📝 ${escapeMarkdownLegacy(String(lead.notes_manual).slice(0, 300))}`);
  }
  if (lead.persona_notes) {
    lines.push('');
    lines.push(`🧠 *Persona note (planner reads this):* ${escapeMarkdownLegacy(String(lead.persona_notes).slice(0, 300))}`);
  }
  if (lead.cold_touched_at) {
    const n = (lead.cold_touch_count as number) ?? 0;
    lines.push('');
    lines.push(`📤 Cold-touched: \`${new Date(lead.cold_touched_at as string).toISOString().slice(0, 10)}\` (${n} ${n === 1 ? 'touch' : 'touches'})`);
  }
  lines.push('');
  lines.push(`*Score history* (last ${extra.recentScores.length})`);
  if (extra.recentScores.length === 0) {
    lines.push('  _Not scored yet._');
  } else {
    for (const s of extra.recentScores) {
      const ts = s.createdAt ? new Date(s.createdAt).toISOString() : '?';
      lines.push(`  \`${ts}\` quality=\`${s.quality_score ?? '?'}\``);
    }
  }
  return lines.join('\n');
}

// Test-only export — mirrors review-button-handler.ts's _formatLeadDetailForTest.
export { formatLeadDetail as _formatLeadDetailForTest };

// ============================================================
// /lead note — set/show/clear the planner-read persona note
// ============================================================
async function handleNote(ctx: Context, args: string[]): Promise<void> {
  const id = args[0];
  if (!id || !Types.ObjectId.isValid(id)) {
    await ctx.reply(
      'Usage: `/lead note <id> <text>`\n' +
        '`/lead note <id>` — show current note · `/lead note <id> clear` — wipe it',
      { parse_mode: 'Markdown' },
    );
    return;
  }
  const lead = await Lead.findOne({ _id: id, brand: { $in: commandBrandsForChat(ctx.chat?.id) } });
  if (!lead) {
    await ctx.reply(`❌ No lead with id \`${id}\``, { parse_mode: 'Markdown' });
    return;
  }

  // Recover the free-text note from the RAW message so spaces/punctuation/quotes
  // survive (parseTokens would have split + de-quoted them). The id is a 24-char
  // hex ObjectId, so indexOf locates it unambiguously.
  const raw =
    ctx.message && 'text' in ctx.message && typeof ctx.message.text === 'string'
      ? ctx.message.text
      : '';
  const note = raw.slice(raw.indexOf(id) + id.length).trim();

  if (!note) {
    const current = (lead as { persona_notes?: string }).persona_notes;
    await ctx.reply(
      current
        ? `🧠 *Persona note* for \`${escapeMarkdownLegacy(String(lead.business_name))}\`:\n\n${escapeMarkdownLegacy(current)}`
        : `_No persona note set for_ \`${id}\`.\nAdd one: \`/lead note ${id} <text>\``,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  if (note.toLowerCase() === 'clear') {
    await Lead.updateOne(
      withBrand(lead.brand ?? defaultBrand(), { _id: lead._id }),
      { $unset: { persona_notes: 1 } },
    );
    log.info({ lead_id: id }, 'Persona note cleared');
    await ctx.reply(`🧹 Cleared persona note for \`${escapeMarkdownLegacy(String(lead.business_name))}\`.`, {
      parse_mode: 'Markdown',
    });
    return;
  }

  await Lead.updateOne(
    withBrand(lead.brand ?? defaultBrand(), { _id: lead._id }),
    { $set: { persona_notes: note } },
  );
  log.info({ lead_id: id, len: note.length }, 'Persona note saved');
  await ctx.reply(
    `🧠 *Saved persona note* for \`${escapeMarkdownLegacy(String(lead.business_name))}\`.\n` +
      `_The planner reads this before generating replies._\n\n` +
      `${escapeMarkdownLegacy(note.slice(0, 300))}`,
    { parse_mode: 'Markdown' },
  );
}

// ============================================================
// /lead list
// ============================================================
async function handleList(ctx: Context, args: string[]): Promise<void> {
  const filter = args[0] ?? 'recent';
  const limit = Math.min(20, Math.max(1, parseInt(args[1] ?? '10', 10) || 10));

  const query: Record<string, unknown> = {
    brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    deleted_at: null,
  };
  if (filter === 'pending') {
    query['engagement.review_status'] = 'pending_review';
    query.tier = { $in: ['A', 'B'] };
  } else if (filter === 'all') {
    // no filter
  } else if (filter !== 'recent') {
    await ctx.reply(`Filter must be \`recent\` (default), \`pending\`, or \`all\`.`, {
      parse_mode: 'Markdown',
    });
    return;
  }

  const leads = await Lead.find(query).sort({ createdAt: -1 }).limit(limit).lean();
  if (leads.length === 0) {
    await ctx.reply(`_No leads matching filter \`${filter}\`._`, { parse_mode: 'Markdown' });
    return;
  }
  const lines = [`📋 *Leads — ${filter}* (showing ${leads.length})`, ''];
  for (const l of leads) {
    const r = (l.engagement as { review_status?: string })?.review_status ?? '—';
    lines.push(
      `• \`${l._id}\` · *${escapeMarkdownLegacy(String(l.business_name))}* · tier \`${l.tier}\` · review \`${r}\``,
    );
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

// ============================================================
// /lead review — pending queue with inline approve/reject
// ============================================================
async function handleReview(ctx: Context): Promise<void> {
  const pending = await Lead.find({
    brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    'engagement.review_status': 'pending_review',
    tier: { $in: ['A', 'B'] },
    deleted_at: null,
  })
    .sort({ tier: 1, createdAt: -1 }) // A first, then B; newest first within tier
    .limit(10)
    .lean();

  if (pending.length === 0) {
    await ctx.reply(`✨ _Nothing pending review._`, { parse_mode: 'Markdown' });
    return;
  }

  await ctx.reply(`🔎 *${pending.length} ${pending.length === 1 ? 'lead' : 'leads'} pending review*`, {
    parse_mode: 'Markdown',
  });

  // Send one card per lead with inline buttons. Capping at 10 keeps the chat
  // navigable; the operator can run /lead review again after acting on a batch.
  for (const lead of pending) {
    const id = String(lead._id);
    const ch = (lead.channels ?? {}) as Record<string, Record<string, string>>;
    const geo = (lead.geo ?? {}) as Record<string, string>;
    const channelStr =
      ch.whatsapp?.number
        ? `📱 ${ch.whatsapp.number}`
        : ch.instagram?.handle
          ? `📷 @${ch.instagram.handle}`
          : ch.email?.address
            ? `✉️ ${ch.email.address}`
            : '_(no contact channel)_';
    const text =
      `*${escapeMarkdownLegacy(String(lead.business_name))}* — tier \`${lead.tier}\` (ICP ${lead.icp_score})\n` +
      `${channelStr}\n` +
      `${escapeMarkdownLegacy([geo.area, geo.city].filter(Boolean).join(', ') || '—')} · source \`${lead.source}\``;

    await ctx.reply(text, {
      parse_mode: 'Markdown',
      reply_markup: Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Approve', `review:approve:${id}`),
          Markup.button.callback('🚫 Reject', `review:reject:${id}`),
          Markup.button.callback('🔍 Details', `review:show:${id}`),
        ],
      ]).reply_markup,
    });
  }

  log.info({ pending_count: pending.length }, 'Review queue presented');
}

// ============================================================
// Helpers
// ============================================================
function parseTokens(text: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|(\S+)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    tokens.push(match[1] ?? match[2] ?? '');
  }
  return tokens;
}

/** Dedicated brand chats create under their one tenant; shared/default chats
 * retain the historical default-brand behavior. */
function commandBrandForChat(ctx: Context): string {
  const brands = commandBrandsForChat(ctx.chat?.id);
  const fallback = defaultBrand();
  return brands.includes(fallback) ? fallback : (brands[0] ?? fallback);
}

function parseKeyValues(tokens: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tokens) {
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).toLowerCase();
    const v = t.slice(eq + 1);
    out[k] = v;
  }
  return out;
}

function ctxUsername(ctx: Context): string {
  return ctx.from?.username ? `tg:${ctx.from.username}` : `tg:${ctx.from?.id ?? 'unknown'}`;
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/lead add "Name" [key=val ...]`\n' +
    '`/lead remove <id>` · `/lead show <id>` · `/lead list [pending|recent|all]`\n' +
    '`/lead note <id> <text>` — set the persona note the planner reads\n' +
    '`/lead review` — approve/reject pending tier A/B leads\n' +
    '`/lead import` — bulk CSV (then send file with that caption)\n\n' +
    '*Add keys:* `phone`, `ig`, `email`, `website`, `area`, `city`, `owner_name`, `notes`\n\n' +
    '*Examples:*\n' +
    '`/lead add "Hearthside Kothrud" phone=+910000010223 ig=@hearthside_kothrud area=Kothrud`\n' +
    '`/lead add "Windmill Bakers" ig=windmill_bakes notes="walked by"`'
  );
}
