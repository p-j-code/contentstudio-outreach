/**
 * /outreach and /sequences Telegram commands.
 *
 *   /outreach status [limit] [brand] — list active sequences awaiting action
 *                                      (brand defaults to defaultBrand(); the
 *                                      positional shape mirrors /calls)
 *   /outreach approve <seq_id>       — dispatch the current pending touch
 *   /outreach reject  <seq_id>       — kill the sequence (status=failed)
 *   /outreach seed   [limit]         — manually enqueue first_touch jobs for ready leads
 *   /outreach limits [brand]         — per-channel send capacity left today / this week
 *
 *   /sequences list                  — show configured sequence strategies
 *   /sequences rank  [days]          — cross-score strategies by conversion outcomes
 */

import { Types } from 'mongoose';
import type { Context, Telegraf } from 'telegraf';
import { OutreachSequence } from '../../db/models/outreach-sequence.js';
import { Lead } from '../../db/models/lead.js';
import { approveTouch, rejectSequence } from '../../outreach/touch-runner.js';
import { listSequenceStrategies } from '../../outreach/sequences.js';
import { rankSequenceStrategies } from '../../outreach/sequence-ranker.js';
import { seedFirstTouches } from '../../jobs/workers/outreach.js';
import { channelUsage } from '../../engagement/channel-caps.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { defaultBrand } from '../../config/brand.js';
import { withBrand } from '../../db/brand-scope.js';
import { commandBrandsForChat } from '../operator-scope.js';

/** `[limit] [brand]` / `[brand]` positional parsing — same shape as
 *  calls.ts's parseNumAndBrand, so the two commands stay predictable. */
function parseLimitAndBrand(
  rest: string[],
  defaultLimit: number,
  maxLimit: number,
): { limit: number; brand: string } {
  let limit = defaultLimit;
  let brand = defaultBrand();
  const first = rest[0];
  if (first && /^\d+$/.test(first)) {
    limit = Math.max(1, Math.min(maxLimit, parseInt(first, 10)));
    if (rest[1]) brand = rest[1];
  } else if (first) {
    brand = first;
  }
  return { limit, brand };
}

export function registerOutreachCommand(tg: Telegraf): void {
  tg.command('outreach', (ctx) => outreachHandler(ctx));
  tg.command('sequences', (ctx) => sequencesHandler(ctx));
}

async function outreachHandler(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const text = msg.text.replace(/^\/outreach/, '').trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? 'status';

  if (sub === 'approve') {
    const id = tokens[1];
    if (!id || !Types.ObjectId.isValid(id)) {
      await ctx.reply('Usage: `/outreach approve <sequence_id>`', { parse_mode: 'Markdown' });
      return;
    }
    const sequence = await OutreachSequence.findOne({
      _id: id,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    })
      .select('brand')
      .lean();
    if (!sequence) {
      await ctx.reply('❌ Sequence not found in this chat’s authorized brand scope.');
      return;
    }
    const r = await approveTouch(new Types.ObjectId(id), sequence.brand ?? defaultBrand());
    await ctx.reply(r.ok ? `✅ Approved & dispatched.` : `❌ ${r.reason}`);
    return;
  }
  if (sub === 'reject') {
    const id = tokens[1];
    if (!id || !Types.ObjectId.isValid(id)) {
      await ctx.reply('Usage: `/outreach reject <sequence_id>`', { parse_mode: 'Markdown' });
      return;
    }
    const sequence = await OutreachSequence.findOne({
      _id: id,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    })
      .select('brand')
      .lean();
    if (!sequence) {
      await ctx.reply('❌ Sequence not found in this chat’s authorized brand scope.');
      return;
    }
    const r = await rejectSequence(
      new Types.ObjectId(id),
      tokens.slice(2).join(' ') || undefined,
      sequence.brand ?? defaultBrand(),
    );
    await ctx.reply(r.ok ? `🗑️ Sequence rejected.` : `❌ ${r.reason}`);
    return;
  }
  if (sub === 'seed') {
    const limit = tokens[1] ? Math.max(1, Math.min(500, parseInt(tokens[1], 10))) : 50;
    const { seeded } = await seedFirstTouches(limit);
    await ctx.reply(`🌱 Seeded ${seeded} first_touch job${seeded === 1 ? '' : 's'}.`);
    return;
  }
  if (sub === 'limits') {
    // Per-channel send capacity left today / this week. Mongo reads only — no
    // AI call (stored-data commands never call the model).
    //
    // Without this the caps are invisible: a capped channel refuses inside
    // reserveSendCounter and the draft reverts to `approved` with only a
    // log.warn, which is exactly the silent-drop shape this repo treats as a
    // bug. `/outreach limits` is where you find out you're out of WhatsApp.
    const brand = tokens[1] ?? defaultBrand();
    const lines = [`📊 *Channel send limits* — ${escapeMarkdownLegacy(brand)}`, ''];
    let anyCapped = false;
    for (const channel of ['email', 'whatsapp', 'instagram', 'voice', 'sms'] as const) {
      const usage = await channelUsage(brand, channel);
      if (!usage) {
        lines.push(`\`${channel}\` — uncapped`);
        continue;
      }
      anyCapped = true;
      const parts: string[] = [];
      if (usage.daily) parts.push(`day ${usage.daily.used}/${usage.daily.cap}`);
      if (usage.weekly) parts.push(`week ${usage.weekly.used}/${usage.weekly.cap}`);
      const exhausted =
        (usage.daily && usage.daily.used >= usage.daily.cap) ||
        (usage.weekly && usage.weekly.used >= usage.weekly.cap);
      lines.push(`${exhausted ? '🔴' : '🟢'} \`${channel}\` — ${parts.join(' · ')}`);
    }
    if (!anyCapped) {
      lines.push('', '_No channel caps set. Add `outreach.channel_caps` in `config/agent.yaml`._');
    } else {
      lines.push(
        '',
        '_Counts cold/proactive sends only — replies, bookings and payment links are exempt._',
        '_Day resets at IST midnight; week resets Monday IST midnight._',
      );
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
    return;
  }
  // default: status [limit] [brand]
  //
  // Brand-scoped (never do a brand-scoped read without a brand
  // clause). The attachBrandGuard pre(/^find/) hook only WARNs, it does not
  // auto-scope — this query was unscoped, emitting that warning on every
  // `/outreach` call and listing every brand's sequences together.
  //
  // The optional trailing brand token mirrors `/calls recent [n] [brand]`
  // (commands/calls.ts parseNumAndBrand): scoping to defaultBrand() alone would
  // have swapped one bug for another, making a second brand's sequences
  // invisible with no way to ask for them.
  const { limit, brand } = parseLimitAndBrand(tokens.slice(1), 20, 50);
  const active = await OutreachSequence.find(withBrand(brand, { status: 'active' }))
    .sort({ updatedAt: -1 })
    .limit(limit)
    .lean();
  if (active.length === 0) {
    await ctx.reply('📬 *No active outreach sequences.*', { parse_mode: 'Markdown' });
    return;
  }
  const leadIds = active.map((s) => s.lead_id as Types.ObjectId);
  // _id-scoped to sequences already filtered by brand above, so this can't leak
  // across brands — but carry the clause anyway so the guard hook stays quiet and
  // the intent is explicit at the call site.
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
    .select('business_name tier')
    .lean();
  const nameById = new Map(
    leads.map((l) => [String(l._id), { name: l.business_name, tier: (l as { tier?: string }).tier }]),
  );
  const lines = [`📬 *Active outreach sequences (${active.length})*`, ''];
  for (const s of active) {
    const meta = nameById.get(String(s.lead_id));
    const touches = s.touches ?? [];
    const last = touches[touches.length - 1];
    const pending = last?.approval_status === 'pending';
    lines.push(
      `${pending ? '⏳' : '▶️'} \`${escapeMarkdownLegacy(String(meta?.name ?? '?'))}\` (${meta?.tier ?? '?'}) — step ${s.current_step}/${s.total_steps} · \`${s.strategy_name}\``,
    );
    if (pending && last) {
      lines.push(`   pending ${last.channel} · approve: \`/outreach approve ${s._id}\``);
    } else if (last?.sent_at) {
      const days = Math.round((Date.now() - new Date(last.sent_at).getTime()) / 864e5);
      lines.push(`   last touched ${days}d ago on ${last.channel}`);
    }
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

async function sequencesHandler(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg || !('text' in msg) || typeof msg.text !== 'string') return;
  const text = msg.text.replace(/^\/sequences/, '').trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? 'list';

  if (sub === 'rank') {
    const days = tokens[1] ? Math.max(1, Math.min(365, parseInt(tokens[1], 10))) : 60;
    const ranked = await rankSequenceStrategies({ since: new Date(Date.now() - days * 864e5) });
    if (ranked.length === 0) {
      await ctx.reply(`🏁 *Sequence leaderboard — last ${days}d*\n\n_No completed sequences in window._`, {
        parse_mode: 'Markdown',
      });
      return;
    }
    const lines = [`🏁 *Sequence leaderboard — last ${days}d*`, ''];
    ranked.forEach((m, i) => {
      const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `  ${i + 1}.`;
      lines.push(`${medal} \`${m.strategy}\` — composite *${m.composite_score.toFixed(1)}*`);
      lines.push(
        `    ${m.runs} runs · reply ${(m.reply_rate * 100).toFixed(0)}% · demo ${(m.demo_rate * 100).toFixed(0)}% · won ${(m.won_rate * 100).toFixed(0)}%`,
      );
      if (m.avg_touches_to_reply > 0)
        lines.push(`    avg touches to reply: ${m.avg_touches_to_reply.toFixed(1)}`);
    });
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
    return;
  }

  // default: list
  const strategies = listSequenceStrategies();
  if (strategies.length === 0) {
    await ctx.reply('No sequence strategies configured. Add them under `outreach.sequences` in agent.yaml.', {
      parse_mode: 'Markdown',
    });
    return;
  }
  const lines = ['🧭 *Configured sequence strategies*', ''];
  for (const s of strategies) {
    lines.push(`• \`${s.name}\` — ${s.description ?? ''}`);
    for (const st of s.steps) {
      lines.push(`    step ${st.step}: ${st.channel_priority.join('→')} · +${st.days_after_prev}d · ${st.angle}`);
    }
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}
