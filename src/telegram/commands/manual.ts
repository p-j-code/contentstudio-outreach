/**
 * The manual-outreach command family — the operator's half of the loop, on a
 * phone.
 *
 *   /mytasks              what I owe, and anything the agent is waiting on me for
 *   /done <ref> [note]    close a task
 *   /snooze <ref> <when>  push it back
 *   /answer <ref> <text>  answer an agent question (hands the lead back)
 *   /log <lead> …         record a call/DM/meeting that happened off-system
 *   /manual …             own / handback / next / show, per lead
 *   /sendnow <ref>        send the prepared message on a task now
 *   /hold <ref> [when]    "not yet" — push the deadline, re-arm the warning
 *   /never <ref>          this one is mine; the agent must never send it
 *
 * DESIGN NOTE — REFERENCES. Every one of these takes a `<ref>` that may be a full
 * ObjectId, the last 6 characters of one, or (for leads) a substring of the
 * business name. Requiring a 24-character hex id is fine in a web console with
 * copy-paste; it is unusable standing outside a shop having just hung up, which
 * is exactly when these commands get typed. `resolveTaskRef` / `resolveLeadRef`
 * do that widening once, and report ambiguity rather than guessing.
 *
 * All of these are thin wrappers over `src/manual/*`, the same modules the web
 * console calls. Neither surface owns any rule the other doesn't get.
 */

import type { Context, Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { LeadTask } from '../../db/models/lead-task.js';
import { withBrand } from '../../db/brand-scope.js';
import { defaultBrand } from '../../config/brand.js';
import {
  cancelTask,
  completeTask,
  createTask,
  getTaskCounts,
  listTasks,
  nextActionForLead,
  reassignTask,
  snoozeTask,
  type TaskView,
} from '../../manual/tasks.js';
import { answerQuestion } from '../../manual/questions.js';
import {
  logManualTouch,
  MANUAL_TOUCH_CHANNELS,
  MANUAL_TOUCH_OUTCOMES,
  type ManualTouchChannel,
  type ManualTouchOutcome,
} from '../../manual/touch-log.js';
import { getLeadOwnership, setLeadOwnership } from '../../manual/ownership.js';
import { allowAutoSend, holdTask, neverAutoSend, sendTaskNow } from '../../manual/escalation.js';
import { describeControl, readOutreachControl } from '../../manual/ownership-state.js';
import { createLogger } from '../../utils/logger.js';
import { commandBrandsForChat } from '../operator-scope.js';
import { escapeMarkdownLegacy } from '../escape.js';
import type { OpsActor, OpsResult } from '../../ops/types.js';

const log = createLogger('cmd:manual');

// ============================================================
// Shared helpers
// ============================================================

function actorFor(ctx: Context): OpsActor {
  const id = String(ctx.from?.id ?? 'tg');
  const label = ctx.from?.username ? `tg:@${ctx.from.username}` : `tg:${id}`;
  return { kind: 'telegram', id, label };
}

/** The brand this chat operates on. Multi-brand chats fall back to the default —
 *  the same simplification `/approval` documents. */
function brandFor(ctx: Context): string {
  const brands = commandBrandsForChat(ctx.chat?.id);
  return brands.includes(defaultBrand()) ? defaultBrand() : (brands[0] ?? defaultBrand());
}

function args(ctx: Context, command: string): string[] {
  const text = (ctx.message as { text?: string } | undefined)?.text ?? '';
  return text.replace(new RegExp(`^/${command}(@\\S+)?`), '').trim().split(/\s+/).filter(Boolean);
}

function rest(ctx: Context, command: string, skip: number): string {
  const text = (ctx.message as { text?: string } | undefined)?.text ?? '';
  const stripped = text.replace(new RegExp(`^/${command}(@\\S+)?`), '').trim();
  const tokens = stripped.split(/\s+/).filter(Boolean);
  return tokens.slice(skip).join(' ');
}

function shortId(id: unknown): string {
  return String(id).slice(-6);
}

/**
 * Resolve a task reference: full id, last-6 suffix, or a 1-based position in the
 * open queue (as printed by /mytasks).
 */
async function resolveTaskRef(
  brand: string,
  ref: string,
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  if (!ref) return { ok: false, reason: 'no task reference given' };
  if (Types.ObjectId.isValid(ref)) return { ok: true, id: ref };

  const open = await LeadTask.find(withBrand(brand, { status: 'open' }))
    .sort({ due_at: 1, priority: -1, createdAt: 1 })
    .select('_id')
    .lean();

  const n = parseInt(ref, 10);
  if (/^\d+$/.test(ref) && Number.isInteger(n) && n >= 1 && n <= open.length) {
    return { ok: true, id: String(open[n - 1]!._id) };
  }

  const matches = open.filter((t) => String(t._id).toLowerCase().endsWith(ref.toLowerCase()));
  if (matches.length === 1) return { ok: true, id: String(matches[0]!._id) };
  if (matches.length > 1) return { ok: false, reason: `\`${ref}\` matches ${matches.length} tasks — use more characters` };
  return { ok: false, reason: `no open task matching \`${ref}\` — run \`/mytasks\`` };
}

/** Resolve a lead reference: full id, last-6 suffix, or a business-name substring. */
async function resolveLeadRef(
  brand: string,
  ref: string,
): Promise<{ ok: true; id: string; name: string } | { ok: false; reason: string }> {
  if (!ref) return { ok: false, reason: 'no lead given' };

  if (Types.ObjectId.isValid(ref)) {
    const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(ref), deleted_at: null }))
      .select('business_name')
      .lean();
    if (!lead) return { ok: false, reason: `no lead with id \`${ref}\`` };
    return { ok: true, id: ref, name: (lead as { business_name?: string }).business_name ?? ref };
  }

  // Name substring. Escaped before it reaches the regex: an unescaped operator
  // typing "(" would otherwise throw a regex error rather than find nothing.
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const byName = await Lead.find(
    withBrand(brand, { business_name: { $regex: escaped, $options: 'i' }, deleted_at: null }),
  )
    .select('business_name')
    .limit(6)
    .lean();

  const bySuffix =
    /^[0-9a-f]{4,}$/i.test(ref)
      ? (await Lead.find(withBrand(brand, { deleted_at: null })).select('_id business_name').lean()).filter((l) =>
          String(l._id).toLowerCase().endsWith(ref.toLowerCase()),
        )
      : [];

  const all = [...byName, ...bySuffix].filter(
    (l, i, arr) => arr.findIndex((x) => String(x._id) === String(l._id)) === i,
  );

  if (all.length === 1) {
    return { ok: true, id: String(all[0]!._id), name: (all[0] as { business_name?: string }).business_name ?? '' };
  }
  if (all.length > 1) {
    const names = all
      .slice(0, 5)
      .map((l) => `${escapeMarkdownLegacy(String((l as { business_name?: string }).business_name ?? ''))} \`#${shortId(l._id)}\``)
      .join('\n');
    return { ok: false, reason: `\`${escapeMarkdownLegacy(ref)}\` matches ${all.length} leads:\n${names}` };
  }
  return { ok: false, reason: `no lead matching \`${escapeMarkdownLegacy(ref)}\`` };
}

/**
 * Relative-time parser for `/snooze` and `/next`.
 *
 * Accepts `2h`, `30m`, `3d`, `1w`, `tomorrow`, `tomorrow 10:00`, `monday`,
 * `YYYY-MM-DD`, `YYYY-MM-DD HH:MM`. Interpreted in IST, because that is the
 * business day everything else in this repo is keyed to and "tomorrow 10am"
 * means 10am where the shops are.
 */
const IST_OFFSET_MS = 5.5 * 3600_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function parseWhen(raw: string, now = new Date()): Date | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;

  const rel = /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days|w|week|weeks)$/.exec(s);
  if (rel) {
    const n = parseInt(rel[1]!, 10);
    const unit = rel[2]!;
    const ms = unit.startsWith('m') && unit !== 'month' ? 60_000 : unit.startsWith('h') ? 3600_000 : unit.startsWith('d') ? 86_400_000 : 7 * 86_400_000;
    return new Date(now.getTime() + n * ms);
  }

  // Everything below is a CALENDAR expression, so it is computed in IST-space
  // and converted back at the end.
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const atIst = (y: number, mo: number, d: number, hh = 10, mm = 0): Date =>
    new Date(Date.UTC(y, mo, d, hh, mm) - IST_OFFSET_MS);

  const timeMatch = /(\d{1,2}):(\d{2})/.exec(s);
  const hh = timeMatch ? Math.min(23, parseInt(timeMatch[1]!, 10)) : 10;
  const mm = timeMatch ? Math.min(59, parseInt(timeMatch[2]!, 10)) : 0;

  if (s.startsWith('today')) {
    return atIst(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), hh, mm);
  }
  if (s.startsWith('tomorrow') || s.startsWith('tom')) {
    return atIst(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() + 1, hh, mm);
  }

  const weekday = WEEKDAYS.findIndex((d) => s.startsWith(d.slice(0, 3)));
  if (weekday >= 0) {
    // Always the NEXT occurrence — "monday" said on a Monday means next Monday,
    // never five minutes ago.
    const delta = ((weekday - istNow.getUTCDay() + 7) % 7) || 7;
    return atIst(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() + delta, hh, mm);
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) {
    return atIst(parseInt(iso[1]!, 10), parseInt(iso[2]!, 10) - 1, parseInt(iso[3]!, 10), hh, mm);
  }

  return null;
}

function istStamp(d: Date | string | null): string {
  if (!d) return '—';
  return new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ');
}

async function replyResult<T>(ctx: Context, result: OpsResult<T>, onOk: (data: T) => string): Promise<void> {
  if (!result.ok) {
    await ctx.reply(`❌ ${result.reason}`, { parse_mode: 'Markdown' });
    return;
  }
  await ctx.reply(onOk(result.data), { parse_mode: 'Markdown' });
}

function taskLine(t: TaskView, i: number): string {
  const icon =
    t.kind === 'question' ? '❓' : t.kind === 'call' ? '📞' : t.kind === 'meeting' ? '🤝' : t.kind === 'send' ? '✉️' : '🔁';
  const who = t.owner === 'agent' ? ' 🤖' : '';
  const due = t.due_at ? `${t.overdue ? '⚠️ ' : ''}${istStamp(t.due_at)}` : 'someday';
  return `${i + 1}. ${icon}${who} *${escapeMarkdownLegacy(t.business_name ?? '?')}* — ${escapeMarkdownLegacy(t.title)}\n    ${due} · \`#${shortId(t.id)}\``;
}

// ============================================================
// /mytasks
// ============================================================

export function registerMyTasksCommand(tg: Telegraf): void {
  tg.command('mytasks', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'mytasks');
    const scope = tokens[0];

    const filter =
      scope === 'agent'
        ? { owner: 'agent' as const }
        : scope === 'all'
          ? {}
          : { owner: 'operator' as const };

    const [result, counts] = await Promise.all([listTasks(brand, { ...filter, limit: 30 }), getTaskCounts(brand)]);
    if (!result.ok) {
      await ctx.reply(`❌ ${result.reason}`);
      return;
    }

    if (result.data.tasks.length === 0) {
      await ctx.reply(
        scope === 'agent' ? '✅ Nothing queued for the agent.' : '✅ Nothing on your list.',
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const header =
      `*Your outreach* — ${counts.overdue} overdue · ${counts.due_today} today · ` +
      `${counts.questions_open} question${counts.questions_open === 1 ? '' : 's'} · ${counts.agent_owned} with the agent`;

    const lines = [
      header,
      '',
      ...result.data.tasks.map((t, i) => taskLine(t, i)),
      '',
      '`/done N` · `/snooze N 2h` · `/answer N <text>`',
    ];
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
  });
}

// ============================================================
// /done, /snooze
// ============================================================

export function registerDoneCommand(tg: Telegraf): void {
  tg.command('done', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'done');
    if (tokens.length === 0) {
      await ctx.reply('Usage: `/done <N|id> [outcome note]`', { parse_mode: 'Markdown' });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    const note = rest(ctx, 'done', 1);
    await replyResult(
      ctx,
      await completeTask(brand, ref.id, { ...(note && { outcome_note: note }) }, actorFor(ctx)),
      (t) => `✅ Done — ${escapeMarkdownLegacy(t.title)}`,
    );
  });
}

export function registerSnoozeCommand(tg: Telegraf): void {
  tg.command('snooze', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'snooze');
    if (tokens.length < 2) {
      await ctx.reply('Usage: `/snooze <N|id> <2h|tomorrow|monday|2026-09-01 15:00>`', { parse_mode: 'Markdown' });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    const when = parseWhen(rest(ctx, 'snooze', 1));
    if (!when) {
      await ctx.reply("❌ I couldn't read that time. Try `2h`, `tomorrow 10:00`, `monday`, or `2026-09-01 15:00`.", {
        parse_mode: 'Markdown',
      });
      return;
    }
    await replyResult(
      ctx,
      await snoozeTask(brand, ref.id, when.toISOString(), actorFor(ctx)),
      (t) => `😴 Snoozed to ${istStamp(t.due_at)} IST — ${escapeMarkdownLegacy(t.title)}`,
    );
  });
}

// ============================================================
// /answer
// ============================================================

export function registerAnswerCommand(tg: Telegraf): void {
  tg.command('answer', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'answer');
    if (tokens.length < 2) {
      await ctx.reply('Usage: `/answer <N|id> <your answer>`', { parse_mode: 'Markdown' });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    const answer = rest(ctx, 'answer', 1);
    await replyResult(ctx, await answerQuestion(brand, ref.id, answer, actorFor(ctx)), (r) =>
      r.agent_resumed
        ? `✅ Answered. The agent has the lead back${r.outreach_resumed ? ' and outreach is re-armed' : ''}.`
        : '✅ Answered.',
    );
  });
}

// ============================================================
// /log — record a touch that happened off-system
// ============================================================

export function registerLogCommand(tg: Telegraf): void {
  tg.command('log', async (ctx) => {
    const brand = brandFor(ctx);
    const raw = rest(ctx, 'log', 0);

    // `/log <lead> <channel> [outcome] | <what happened>` — the pipe separates
    // the structured head from free text, so the note can contain spaces,
    // punctuation and newlines without any quoting rules to remember.
    const [head, ...bodyParts] = raw.split('|');
    const body = bodyParts.join('|').trim();
    const tokens = (head ?? '').trim().split(/\s+/).filter(Boolean);

    if (tokens.length < 2 || !body) {
      await ctx.reply(logUsage(), { parse_mode: 'Markdown' });
      return;
    }

    const lead = await resolveLeadRef(brand, tokens[0]!);
    if (!lead.ok) {
      await ctx.reply(`❌ ${lead.reason}`, { parse_mode: 'Markdown' });
      return;
    }

    const channel = tokens[1]!.toLowerCase();
    if (!(MANUAL_TOUCH_CHANNELS as readonly string[]).includes(channel)) {
      await ctx.reply(`❌ Unknown channel \`${escapeMarkdownLegacy(channel)}\`.\n\n${logUsage()}`, {
        parse_mode: 'Markdown',
      });
      return;
    }

    // Third token is an outcome when it names one; otherwise it was part of the
    // head by mistake and we simply don't set an outcome.
    const maybeOutcome = tokens[2]?.toLowerCase();
    const outcome =
      maybeOutcome && (MANUAL_TOUCH_OUTCOMES as readonly string[]).includes(maybeOutcome)
        ? (maybeOutcome as ManualTouchOutcome)
        : undefined;

    // `in:` prefix marks something THEY said rather than something you sent.
    const inbound = /^in:/i.test(body);
    const text = inbound ? body.replace(/^in:\s*/i, '') : body;

    const result = await logManualTouch(
      {
        brand,
        lead_id: lead.id,
        channel: channel as ManualTouchChannel,
        direction: inbound ? 'inbound' : 'outbound',
        body: text,
        ...(outcome && { outcome }),
      },
      actorFor(ctx),
    );

    if (!result.ok) {
      await ctx.reply(`❌ ${result.reason}`, { parse_mode: 'Markdown' });
      return;
    }

    const next = await nextActionForLead(brand, lead.id);
    const lines = [
      `📝 Logged ${inbound ? 'inbound' : 'outbound'} ${escapeMarkdownLegacy(channel)} — *${escapeMarkdownLegacy(lead.name)}*`,
      ...(outcome ? [`Outcome: \`${outcome}\``] : []),
      next
        ? `Next: ${escapeMarkdownLegacy(next.title)} (${istStamp(next.due_at)})`
        : `No next step set — \`/manual next ${shortId(lead.id)} tomorrow call them back\``,
    ];
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
    log.info({ lead_id: lead.id, brand, channel, outcome }, '/log manual touch');
  });
}

function logUsage(): string {
  return [
    '*/log* — record a call, DM or meeting that happened outside the agent',
    '',
    '`/log <lead> <channel> [outcome] | what happened`',
    '',
    'Examples:',
    '`/log hearthside call interested | spoke to Rakesh, wants a demo next week`',
    '`/log #a1b2c3 whatsapp | in: bhai rate kya hai?`  ← `in:` = they said it',
    '',
    `Channels: ${MANUAL_TOUCH_CHANNELS.join(', ')}`,
    `Outcomes: ${MANUAL_TOUCH_OUTCOMES.join(', ')}`,
  ].join('\n');
}

// ============================================================
// /manual — per-lead control
// ============================================================

export function registerManualCommand(tg: Telegraf): void {
  tg.command('manual', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'manual');
    const sub = tokens[0]?.toLowerCase();

    if (!sub || sub === 'help') {
      await ctx.reply(manualUsage(), { parse_mode: 'Markdown' });
      return;
    }

    if (!tokens[1]) {
      await ctx.reply(`Usage: \`/manual ${sub} <lead> …\``, { parse_mode: 'Markdown' });
      return;
    }
    const lead = await resolveLeadRef(brand, tokens[1]);
    if (!lead.ok) {
      await ctx.reply(`❌ ${lead.reason}`, { parse_mode: 'Markdown' });
      return;
    }

    const actor = actorFor(ctx);

    if (sub === 'own' || sub === 'take') {
      const reason = rest(ctx, 'manual', 2);
      await replyResult(
        ctx,
        await setLeadOwnership({ brand, lead_id: lead.id, mode: 'manual', ...(reason && { reason }) }, actor),
        (o) =>
          `🙋 You own *${escapeMarkdownLegacy(o.business_name)}*.\nThe agent will keep drafting but will not send.` +
          `${o.sequence_active ? '\nIts sequence is paused, not cancelled — hand back to resume it.' : ''}`,
      );
      return;
    }

    if (sub === 'pause') {
      const reason = rest(ctx, 'manual', 2);
      await replyResult(
        ctx,
        await setLeadOwnership({ brand, lead_id: lead.id, mode: 'paused', ...(reason && { reason }) }, actor),
        (o) => `⏸ Paused *${escapeMarkdownLegacy(o.business_name)}*. Nobody is chasing this one.`,
      );
      return;
    }

    if (sub === 'handback' || sub === 'give') {
      const brief = rest(ctx, 'manual', 2);
      await replyResult(
        ctx,
        await setLeadOwnership({ brand, lead_id: lead.id, mode: 'agent', ...(brief && { brief }) }, actor),
        (o) =>
          `🤖 The agent has *${escapeMarkdownLegacy(o.business_name)}* back` +
          `${o.outreach_resumed ? ' and outreach is re-armed' : ''}.` +
          `${brief ? '\nYour brief is in its context for the next reply.' : ''}`,
      );
      return;
    }

    if (sub === 'next') {
      // `/manual next <lead> <when> <title…>`
      const when = parseWhen(tokens[2] ?? '');
      const title = rest(ctx, 'manual', when ? 3 : 2);
      if (!title) {
        await ctx.reply('Usage: `/manual next <lead> <when> <what to do>`', { parse_mode: 'Markdown' });
        return;
      }
      const forAgent = /^agent\b/i.test(title);
      await replyResult(
        ctx,
        await createTask(
          {
            brand,
            lead_id: lead.id,
            title: forAgent ? title.replace(/^agent\s*/i, '') || 'follow up' : title,
            owner: forAgent ? 'agent' : 'operator',
            ...(when && { due_at: when.toISOString() }),
          },
          actor,
        ),
        (t) =>
          `${t.owner === 'agent' ? '🤖 Agent' : '🙋 You'} — ${escapeMarkdownLegacy(t.title)}\n` +
          `${t.due_at ? `Due ${istStamp(t.due_at)} IST` : 'No date set'} · \`#${shortId(t.id)}\``,
      );
      return;
    }

    if (sub === 'show') {
      const [ownership, next, tasks] = await Promise.all([
        getLeadOwnership(brand, lead.id),
        nextActionForLead(brand, lead.id),
        listTasks(brand, { lead_id: lead.id, status: 'open', limit: 10 }),
      ]);
      if (!ownership.ok) {
        await ctx.reply(`❌ ${ownership.reason}`, { parse_mode: 'Markdown' });
        return;
      }
      const o = ownership.data;
      const control = readOutreachControl({
        outreach_control: { mode: o.mode, owner: o.owner, since: o.since ? new Date(o.since) : null },
      });
      const lines = [
        `*${escapeMarkdownLegacy(o.business_name)}* \`#${shortId(o.lead_id)}\``,
        `Control: ${describeControl(control)}`,
        ...(o.reason ? [`Reason: ${escapeMarkdownLegacy(o.reason)}`] : []),
        ...(o.auto_resume_at ? [`Auto hand-back: ${istStamp(o.auto_resume_at)} IST`] : []),
        `Sequence: ${o.sequence_active ? 'active' : 'none'}`,
        '',
        next ? `Next: ${escapeMarkdownLegacy(next.title)} (${istStamp(next.due_at)})` : 'No next step set.',
        ...(tasks.ok && tasks.data.tasks.length > 1
          ? ['', ...tasks.data.tasks.map((t, i) => taskLine(t, i))]
          : []),
      ];
      await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
      return;
    }

    if (sub === 'drop' || sub === 'cancel') {
      // Cancel every open task on a lead — "stop chasing this one".
      const open = await listTasks(brand, { lead_id: lead.id, status: 'open', limit: 50 });
      if (!open.ok) {
        await ctx.reply(`❌ ${open.reason}`);
        return;
      }
      let cancelled = 0;
      for (const t of open.data.tasks) {
        const r = await cancelTask(brand, t.id, actor);
        if (r.ok) cancelled++;
      }
      await ctx.reply(`🗑️ Cancelled ${cancelled} open task${cancelled === 1 ? '' : 's'} on *${escapeMarkdownLegacy(lead.name)}*.`, {
        parse_mode: 'Markdown',
      });
      return;
    }

    if (sub === 'toagent') {
      // Hand the lead's NEXT step to the agent in one move.
      const next = await nextActionForLead(brand, lead.id);
      if (!next) {
        await ctx.reply(
          `No open task on *${escapeMarkdownLegacy(lead.name)}* — use \`/manual handback ${shortId(lead.id)}\` to give the agent the whole lead.`,
          { parse_mode: 'Markdown' },
        );
        return;
      }
      await replyResult(ctx, await reassignTask(brand, next.id, 'agent', actor), (r) =>
        `🤖 The agent now owns "${escapeMarkdownLegacy(r.task.title)}"${r.outreach_resumed ? ' — outreach re-armed' : ''}.`,
      );
      return;
    }

    await ctx.reply(manualUsage(), { parse_mode: 'Markdown' });
  });
}

function manualUsage(): string {
  return [
    '*/manual* — who drives a lead, and what happens next',
    '',
    '`/manual show <lead>` — control state + next step',
    '`/manual own <lead> [reason]` — you take it (the agent drafts, never sends)',
    '`/manual handback <lead> [brief]` — give it back to the agent, with context',
    '`/manual pause <lead> [reason]` — nobody chases it',
    '`/manual next <lead> <when> <what>` — set the next step',
    '   prefix the text with `agent` to make it the agent\'s step',
    '`/manual toagent <lead>` — hand the next step to the agent',
    '`/manual drop <lead>` — cancel all open tasks on it',
    '',
    '`<lead>` = business name, `#id6`, or full id.',
    '`<when>` = `2h`, `tomorrow 10:00`, `monday`, `2026-09-01 15:00`.',
  ].join('\n');
}


// ============================================================
// /sendnow · /hold · /never — the escalation warning's three buttons
// ============================================================
//
// These exist because the warning card ("The agent will send this at 18:00 unless you
// act") is only honest if acting is genuinely one line from the same screen. A
// warning whose only remedy is "open the console" is a warning that gets
// swiped away, and then the send happens by default rather than by decision.
//
// All three are the same `src/manual/escalation.ts` functions the console
// calls, so the two surfaces cannot drift on the one behaviour where drift
// would mean a message going out that someone thought they had stopped.

export function registerSendNowCommand(tg: Telegraf): void {
  tg.command('sendnow', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'sendnow');
    if (tokens.length === 0) {
      await ctx.reply('Usage: `/sendnow <N|#id>` — send the message prepared on that task', {
        parse_mode: 'Markdown',
      });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    await replyResult(
      ctx,
      await sendTaskNow(brand, ref.id, actorFor(ctx)),
      (t) => `📤 Sent — ${escapeMarkdownLegacy(t.title)}`,
    );
  });
}

export function registerHoldCommand(tg: Telegraf): void {
  tg.command('hold', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'hold');
    if (tokens.length === 0) {
      await ctx.reply('Usage: `/hold <N|#id> [2h|tomorrow|3d]` — not yet; push the deadline back', {
        parse_mode: 'Markdown',
      });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    // A bare `/hold` uses the configured hold window; a `<when>` is converted to
    // hours-from-now, reusing the same parser `/snooze` uses so "tomorrow" means
    // the same thing in both commands.
    const whenText = rest(ctx, 'hold', 1);
    let hours: number | undefined;
    if (whenText) {
      const when = parseWhen(whenText);
      if (!when) {
        await ctx.reply("❌ I couldn't read that time. Try `2h`, `tomorrow`, or `3d`.", { parse_mode: 'Markdown' });
        return;
      }
      hours = Math.max(1, Math.round((when.getTime() - Date.now()) / 3_600_000));
    }
    await replyResult(
      ctx,
      await holdTask(brand, ref.id, actorFor(ctx), hours),
      (t) =>
        `✋ Held — ${escapeMarkdownLegacy(t.title)}\n` +
        `Now due ${istStamp(t.due_at)} IST. You'll be warned again before the agent sends it.`,
    );
  });
}

export function registerNeverCommand(tg: Telegraf): void {
  tg.command('never', async (ctx) => {
    const brand = brandFor(ctx);
    const tokens = args(ctx, 'never');
    if (tokens.length === 0) {
      await ctx.reply('Usage: `/never <N|#id>` — the agent must never send this one. `/never <N|#id> undo` to allow it again.', {
        parse_mode: 'Markdown',
      });
      return;
    }
    const ref = await resolveTaskRef(brand, tokens[0]!);
    if (!ref.ok) {
      await ctx.reply(`❌ ${ref.reason}`, { parse_mode: 'Markdown' });
      return;
    }
    // `never` is deliberately terminal — nothing re-enables it implicitly — so
    // the way back has to be explicit and adjacent, not buried in the console.
    const undo = (tokens[1] ?? '').toLowerCase() === 'undo';
    await replyResult(
      ctx,
      undo ? await allowAutoSend(brand, ref.id, actorFor(ctx)) : await neverAutoSend(brand, ref.id, actorFor(ctx)),
      (t) =>
        undo
          ? `🤖 The agent may send this again if it goes stale — ${escapeMarkdownLegacy(t.title)}`
          : `🔒 Yours — ${escapeMarkdownLegacy(t.title)}. The agent will remind you, never send it.`,
    );
  });
}
