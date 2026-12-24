/**
 * The stale-reachout ladder — "if I don't get to it, send it anyway."
 *
 * ── The problem, stated honestly ───────────────────────────────────────────
 * `reminders.ts` chases the operator for what they owe. It is idempotent, it is
 * polite, and against a busy operator it loses. A follow-up due
 * Tuesday gets reminded Tuesday, nagged once a day while it is overdue, and
 * sits there. The lead does not know you were busy; it just never hears from
 * you again. Every part of the pipeline downstream of that moment — the
 * sequence, the scoring, the ranker — is reasoning about a lead that went cold
 * for an operational reason nobody intended.
 *
 * So an overdue task with a prepared draft escalates on a fixed, visible ladder:
 *
 *     due            reminder digest (reminders.ts)
 *     +warn_after    ⚠️  "not sent yet — the agent will send this at <exact time>"
 *                        [Send now] [Edit] [Hold 24h] [Never]
 *     +auto_send_after   the agent dispatches it, task closes as `auto_sent`
 *
 * ── The invariants, and why each one exists ────────────────────────────────
 * 1. NOTHING IS EVER SENT UNWARNED. If the warning could not be delivered (bot
 *    down, deep-work window), the send is DEFERRED, not skipped-past — the
 *    ladder re-warns and moves the deadline. A message that leaves without the
 *    operator having had a chance to stop it is the one outcome that would make
 *    this feature not worth having.
 * 2. THE DEADLINE YOU WERE SHOWN IS THE DEADLINE THAT FIRES. `auto_send_at` is
 *    persisted when the warning goes out and honoured verbatim afterwards, so
 *    re-reading the config, restarting the process, or changing the YAML cannot
 *    quietly bring a send forward.
 * 3. IT SENDS A SPECIFIC, PRE-WRITTEN MESSAGE. There is no path where this
 *    module composes copy at send time. If there is no draft, there is no
 *    auto-send — only an escalating nag. "It will improvise if you're late" is
 *    not a promise this system should make.
 * 4. IT USES THE ORDINARY SEND PATH. `approveAndDispatch` → guardSend, the
 *    whitelist, daily caps, suppression, shadow mode. This is an unattended
 *    approval, not a bypass, and it is subject to every gate an operator tap is.
 * 5. GUARDED STAGES AND OPERATOR-ONLY CHANNELS NEVER SEND. Price talk, a
 *    no-show, a strained relationship, a human phone call: these escalate to a
 *    louder alert and stop. The blocked reason is stored so the console can
 *    always answer "why is this still sitting here".
 */

import { Types } from 'mongoose';
import { LeadTask } from '../db/models/lead-task.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { approveAndDispatch } from '../ops/drafts.js';
import { notifyOperatorRespectingFounderState } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { isChannelAgentSendable } from './ownership-state.js';
import { escalationPolicy, isGuardedStage, type EscalationPolicy } from './manual-config.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';
import { taskView, type TaskRow, type TaskView } from './tasks.js';

const log = createLogger('manual:escalation');

const HOUR_MS = 3_600_000;

export type EscalationAction =
  | 'warned'
  | 'auto_sent'
  | 'blocked'
  | 'final_alerted'
  | 'deferred'
  | 'noop';

export interface EscalationRow {
  task_id: string;
  lead_id: string;
  business_name: string;
  channel: string | null;
  hours_overdue: number;
  action: EscalationAction;
  reason: string | null;
}

export interface EscalationSweepResult {
  scanned: number;
  warned: number;
  auto_sent: number;
  blocked: number;
  final_alerted: number;
  rows: EscalationRow[];
  skipped?: 'disabled';
}

interface StaleTask {
  _id: Types.ObjectId;
  lead_id: Types.ObjectId;
  title?: string;
  kind?: string;
  channel?: string;
  due_at?: Date;
  auto_send?: string;
  draft_message_id?: Types.ObjectId;
  escalation?: {
    warned_at?: Date;
    warn_count?: number;
    auto_send_at?: Date;
    holds?: number;
    auto_sent_at?: Date;
    blocked_reason?: string;
    final_alerted_at?: Date;
  };
}

interface LeadBits {
  _id: Types.ObjectId;
  business_name?: string;
  pipeline_stage?: string;
  outreach_control?: Record<string, unknown> | null;
}

/**
 * Why this task cannot be sent unattended, or null when it can.
 *
 * Ordered from most-decisive to least so the reason the operator is shown is the
 * one that actually settles it. `auto_send !== 'allow'` comes first because it
 * is the operator's own instruction and outranks every policy default.
 */
export function blockReason(
  task: Pick<StaleTask, 'auto_send' | 'draft_message_id' | 'channel'>,
  lead: LeadBits,
  policy: EscalationPolicy,
): string | null {
  // 'hold' is PERMISSION INTACT, DEADLINE MOVED — it is what "not yet, remind me
  // tomorrow" means. Only 'never' (and an absent value, which fails closed)
  // withdraws consent. Treating a hold as a refusal would make one tap on Hold
  // silently equivalent to Keep-it-mine, which is the opposite of what the
  // button says and would strand the task forever.
  if (task.auto_send !== 'allow' && task.auto_send !== 'hold') return 'not_permitted';
  if (!task.draft_message_id) return 'no_draft';
  const channel = task.channel ?? null;
  if (!channel) return 'no_channel';
  // `call` is here by construction: it is never in auto_channels because it has
  // no adapter. Stating it as a policy check rather than an adapter lookup keeps
  // the reason legible in the console ("operator_only_channel", not "crashed").
  if (!policy.auto_channels.includes(channel)) return 'operator_only_channel';
  if (!isChannelAgentSendable(lead as never, channel)) return 'channel_is_yours';
  if (isGuardedStage(lead.pipeline_stage, policy)) return 'guarded_stage';
  return null;
}

/** Operator-facing rendering of a block reason. The console and Telegram both
 *  show this, so it is written as a sentence, not a code. */
export function explainBlock(reason: string): string {
  switch (reason) {
    case 'not_permitted':
      return 'you kept this one — the agent will not send it';
    case 'no_draft':
      return 'no message is prepared, so there is nothing to send';
    case 'no_channel':
      return 'no channel is set on this task';
    case 'operator_only_channel':
      return 'this channel is yours to send on (a phone call has no adapter)';
    case 'channel_is_yours':
      return 'you reserved this channel on this lead';
    case 'guarded_stage':
      return 'this stage is never sent unattended — money or a strained relationship is on the table';
    case 'draft_gone':
      return 'the prepared message was sent, edited away or rejected';
    case 'holds_exhausted':
      return 'you have held this the maximum number of times — it is yours now';
    default:
      return reason;
  }
}

function istStamp(d: Date): string {
  return new Date(d.getTime() + 5.5 * HOUR_MS).toISOString().slice(5, 16).replace('T', ' ');
}

/**
 * One brand's stale-task sweep.
 *
 * Scans OPERATOR-owned open tasks that are past due. Agent-owned tasks are not
 * this module's business — `runDueAgentTasks` already hands those back to the
 * outreach engine, and escalating something the agent already owns would be
 * escalating to itself.
 */
export async function sweepStaleTasks(brand: string, now = new Date()): Promise<EscalationSweepResult> {
  const policy = escalationPolicy();
  const empty: EscalationSweepResult = { scanned: 0, warned: 0, auto_sent: 0, blocked: 0, final_alerted: 0, rows: [] };
  if (!policy.enabled) return { ...empty, skipped: 'disabled' };

  const warnCutoff = new Date(now.getTime() - policy.warn_after_hours * HOUR_MS);

  const rows = (await LeadTask.find(
    withBrand(brand, {
      status: 'open',
      owner: 'operator',
      due_at: { $ne: null, $lte: warnCutoff },
      // Only tasks that have ever been marked sendable. A task the operator
      // never opted in for is chased by reminders.ts and left alone here.
      auto_send: { $in: ['allow', 'hold'] },
    }),
  )
    .sort({ due_at: 1 })
    .limit(200)
    .lean()) as unknown as StaleTask[];

  if (rows.length === 0) return empty;

  const leadIds = [...new Set(rows.map((r) => String(r.lead_id)))].map((id) => new Types.ObjectId(id));
  const leads = (await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
    .select('business_name pipeline_stage outreach_control')
    .lean()) as unknown as LeadBits[];
  const leadById = new Map(leads.map((l) => [String(l._id), l]));

  const out: EscalationRow[] = [];
  let sentThisSweep = 0;

  for (const task of rows) {
    const lead = leadById.get(String(task.lead_id));
    const name = lead?.business_name ?? 'unknown';
    const hoursOverdue = task.due_at ? Math.round((now.getTime() - new Date(task.due_at).getTime()) / HOUR_MS) : 0;
    const base = {
      task_id: String(task._id),
      lead_id: String(task.lead_id),
      business_name: name,
      channel: task.channel ?? null,
      hours_overdue: hoursOverdue,
    };

    if (!lead) {
      out.push({ ...base, action: 'noop', reason: 'lead_missing' });
      continue;
    }
    if (task.escalation?.auto_sent_at) {
      out.push({ ...base, action: 'noop', reason: 'already_sent' });
      continue;
    }

    const holdsExhausted = (task.escalation?.holds ?? 0) >= policy.max_holds;
    const reason = holdsExhausted ? 'holds_exhausted' : blockReason(task, lead, policy);

    // ── Blocked: nag once, loudly, then go quiet ───────────────────────────
    if (reason) {
      const alreadyFinal = Boolean(task.escalation?.final_alerted_at);
      // Only escalate a blocked task once it is properly late, not the moment
      // it crosses the warn line — a task blocked because it is a phone call is
      // not a problem at +24h, it is just a phone call you haven't made.
      const properlyLate = hoursOverdue >= policy.auto_send_after_hours;
      if (alreadyFinal || !properlyLate) {
        await LeadTask.updateOne(
          { _id: task._id },
          { $set: { 'escalation.blocked_reason': reason } },
        ).catch(() => undefined);
        out.push({ ...base, action: 'blocked', reason });
        continue;
      }

      const body = [
        `🔴 *${escapeMarkdownLegacy(name)}* — still not done, and the agent will not do it for you`,
        '',
        escapeMarkdownLegacy(String(task.title ?? '').slice(0, 140)),
        `${hoursOverdue}h overdue · ${escapeMarkdownLegacy(explainBlock(reason))}`,
        '',
        `\`/done ${String(task._id)}\` · \`/snooze ${String(task._id)} 2d\``,
      ].join('\n');
      const delivered = await notifyOperatorRespectingFounderState(brand, body);
      if (delivered.delivered || delivered.deferred) {
        await LeadTask.updateOne(
          { _id: task._id },
          { $set: { 'escalation.final_alerted_at': now, 'escalation.blocked_reason': reason } },
        ).catch(() => undefined);
        out.push({ ...base, action: 'final_alerted', reason });
      } else {
        out.push({ ...base, action: 'blocked', reason });
      }
      continue;
    }

    // ── Sendable. Which rung? ─────────────────────────────────────────────
    const warnedAt = task.escalation?.warned_at ?? null;
    const plannedSendAt = task.escalation?.auto_send_at ?? null;

    // INVARIANT 1: never send unwarned. A task that has crossed the send line
    // without a delivered warning gets the warning now, and its deadline moves
    // to a full grace window from this moment — not from its original due date.
    if (!warnedAt) {
      const sendAt = new Date(now.getTime() + (policy.auto_send_after_hours - policy.warn_after_hours) * HOUR_MS);
      const warned = await sendWarning(brand, task, lead, sendAt, hoursOverdue, policy);
      if (warned) {
        await LeadTask.updateOne(
          { _id: task._id },
          {
            $set: { 'escalation.warned_at': now, 'escalation.auto_send_at': sendAt },
            $inc: { 'escalation.warn_count': 1 },
            $unset: { 'escalation.blocked_reason': 1 },
          },
        );
        out.push({ ...base, action: 'warned', reason: null });
      } else {
        // Telegram failed. Do NOT stamp — the next sweep must try again, and
        // must not treat the un-delivered warning as spent.
        out.push({ ...base, action: 'deferred', reason: 'warning_undelivered' });
      }
      continue;
    }

    // INVARIANT 2: honour the deadline that was shown, not a recomputed one.
    if (!plannedSendAt || now.getTime() < new Date(plannedSendAt).getTime()) {
      out.push({ ...base, action: 'noop', reason: 'within_grace' });
      continue;
    }

    if (sentThisSweep >= policy.max_per_sweep) {
      // INVARIANT: a backlog is not a burst. Everything past the cap waits for
      // the next sweep with its deadline intact.
      out.push({ ...base, action: 'deferred', reason: 'sweep_cap' });
      continue;
    }

    const result = await autoSend(brand, task, lead, now);
    sentThisSweep += result.sent ? 1 : 0;
    out.push({ ...base, action: result.sent ? 'auto_sent' : 'blocked', reason: result.reason });
  }

  const summary: EscalationSweepResult = {
    scanned: rows.length,
    warned: out.filter((r) => r.action === 'warned').length,
    auto_sent: out.filter((r) => r.action === 'auto_sent').length,
    blocked: out.filter((r) => r.action === 'blocked').length,
    final_alerted: out.filter((r) => r.action === 'final_alerted').length,
    rows: out,
  };
  log.info({ brand, ...summary, rows: undefined }, 'Stale-task escalation sweep complete');
  return summary;
}

/**
 * The warning. Quotes the exact send time and the first line of the actual copy.
 *
 * Showing the draft matters: "The agent will send something" is alarming, "The agent will
 * send this, at 18:00, unless you stop it" is a decision the operator can make
 * in three seconds from their phone.
 */
async function sendWarning(
  brand: string,
  task: StaleTask,
  lead: LeadBits,
  sendAt: Date,
  hoursOverdue: number,
  policy: EscalationPolicy,
): Promise<boolean> {
  const draft = task.draft_message_id
    ? await Message.findOne(withBrand(brand, { _id: task.draft_message_id })).select('body').lean()
    : null;
  const preview = String((draft as { body?: string } | null)?.body ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, 220);

  const id = String(task._id);
  const holdsLeft = policy.max_holds - (task.escalation?.holds ?? 0);

  const body = [
    `⏰ *${escapeMarkdownLegacy(lead.business_name ?? 'unknown')}* — ${hoursOverdue}h overdue`,
    '',
    escapeMarkdownLegacy(String(task.title ?? '').slice(0, 140)),
    task.channel ? `via ${escapeMarkdownLegacy(task.channel)}` : '',
    '',
    preview ? `_"${escapeMarkdownLegacy(preview)}"_` : '',
    '',
    `*The agent will send this at ${istStamp(sendAt)} IST* unless you act.`,
    `\`/sendnow ${id}\` · \`/hold ${id}\` (${holdsLeft} left) · \`/never ${id}\` · \`/done ${id}\``,
  ]
    .filter((l) => l !== '')
    .join('\n');

  const delivery = await notifyOperatorRespectingFounderState(brand, body);
  return delivery.delivered || delivery.deferred;
}

/**
 * Dispatch the prepared draft and close the task.
 *
 * The draft is re-validated immediately before dispatch rather than trusted from
 * the scan: between the warning and now the operator may have sent it by hand,
 * rejected it, or edited it into something else. `approveAndDispatch` would
 * catch a sent/rejected draft itself, but catching it here means the task closes
 * with the truthful outcome instead of an error.
 */
async function autoSend(
  brand: string,
  task: StaleTask,
  lead: LeadBits,
  now: Date,
): Promise<{ sent: boolean; reason: string | null }> {
  const draftId = task.draft_message_id;
  if (!draftId) return { sent: false, reason: 'no_draft' };

  const draft = await Message.findOne(withBrand(brand, { _id: draftId })).select('approval.status').lean();
  const status = (draft as { approval?: { status?: string } } | null)?.approval?.status;
  if (!draft || status !== 'pending') {
    await LeadTask.updateOne(
      { _id: task._id },
      { $set: { 'escalation.blocked_reason': 'draft_gone' } },
    ).catch(() => undefined);
    return { sent: false, reason: 'draft_gone' };
  }

  // Claim the task BEFORE dispatching, CAS on status, so two overlapping sweeps
  // cannot both send the same draft. The claim is reverted if dispatch fails —
  // a task closed as sent when nothing left would be a silent lost follow-up.
  const claim = await LeadTask.updateOne(
    { _id: task._id, status: 'open', 'escalation.auto_sent_at': { $exists: false } },
    { $set: { 'escalation.auto_sent_at': now } },
  );
  if ((claim.modifiedCount ?? 0) === 0) return { sent: false, reason: 'claimed_elsewhere' };

  const actor: OpsActor = { kind: 'system', id: 'system', label: 'system:escalation' };
  const dispatched = await approveAndDispatch(String(draftId), brand, actor);

  if (!dispatched.ok) {
    await LeadTask.updateOne(
      { _id: task._id },
      { $set: { 'escalation.blocked_reason': `dispatch_failed:${dispatched.reason}`.slice(0, 200) }, $unset: { 'escalation.auto_sent_at': 1 } },
    ).catch(() => undefined);
    log.warn({ task_id: String(task._id), reason: dispatched.reason }, 'Escalation dispatch failed — task reopened');
    return { sent: false, reason: 'dispatch_failed' };
  }

  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: {
        status: 'done',
        completed_at: now,
        completed_by: 'system:escalation',
        outcome: 'auto_sent',
        outcome_note: 'you did not get to this in time — the agent sent the prepared message',
        touch_message_id: draftId,
      },
    },
  );

  await notifyOperatorRespectingFounderState(
    brand,
    [
      `📤 *Sent for you* — ${escapeMarkdownLegacy(lead.business_name ?? 'unknown')}`,
      escapeMarkdownLegacy(String(task.title ?? '').slice(0, 140)),
      task.channel ? `via ${escapeMarkdownLegacy(task.channel)}` : '',
      '',
      'It was overdue past the grace window and you were warned. Reply on the thread if you need to follow it up.',
    ]
      .filter((l) => l !== '')
      .join('\n'),
  ).catch(() => undefined);

  log.info(
    { task_id: String(task._id), lead_id: String(task.lead_id), brand, draft_id: String(draftId) },
    'Stale task auto-sent',
  );
  return { sent: true, reason: null };
}

// ── Operator controls ──────────────────────────────────────────────────────
// The three verbs the warning offers. Each is callable from the console, from
// Telegram and from a test, because they are the whole safety valve: a ladder
// you cannot stop is not a ladder, it is a policy.

async function loadOpen(brand: string, taskId: string): Promise<StaleTask | null> {
  if (!Types.ObjectId.isValid(taskId)) return null;
  return (await LeadTask.findOne(
    withBrand(brand, { _id: new Types.ObjectId(taskId) }),
  ).lean()) as unknown as StaleTask | null;
}

async function viewOf(brand: string, taskId: string): Promise<TaskView> {
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: new Types.ObjectId(taskId) })).lean();
  const lead = await Lead.findOne(withBrand(brand, { _id: (fresh as { lead_id?: Types.ObjectId })?.lead_id }))
    .select('business_name')
    .lean();
  return taskView(fresh as TaskRow, (lead as { business_name?: string } | null)?.business_name ?? null);
}

/**
 * "Not yet — remind me later." Pushes both the due date and the send deadline
 * out, and clears the warning stamp so the ladder starts again from the top.
 *
 * Capped: `max_holds` exists because an uncapped hold is indistinguishable from
 * never sending, except that it keeps costing you a notification every day.
 */
export async function holdTask(
  brand: string,
  taskId: string,
  actor: OpsActor,
  hours?: number,
): Promise<OpsResult<TaskView>> {
  const policy = escalationPolicy();
  const task = await loadOpen(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');

  const holds = task.escalation?.holds ?? 0;
  if (holds >= policy.max_holds) {
    return opsFail(
      'conflict',
      `held ${holds} times already — this one is yours now. Do it, reschedule it, or mark it done.`,
    );
  }

  const by = Math.max(1, hours ?? policy.hold_hours);
  const until = new Date(Date.now() + by * HOUR_MS);

  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: {
        due_at: until,
        auto_send: 'hold',
        'escalation.last_hold_at': new Date(),
      },
      $inc: { 'escalation.holds': 1 },
      // Re-arm every ladder: the reminder digest AND the escalation warning must
      // both fire again against the new date, or a hold would silently consume
      // the operator's last notice.
      $unset: {
        'escalation.warned_at': 1,
        'escalation.auto_send_at': 1,
        'escalation.blocked_reason': 1,
        'escalation.final_alerted_at': 1,
        'reminders.notified_for': 1,
        'reminders.overdue_notified_on': 1,
      },
    },
  );

  log.info({ task_id: taskId, brand, hours: by, holds: holds + 1, actor: actor.label }, 'Task held');
  return opsOk(await viewOf(brand, taskId));
}

/** "This one is mine." Terminal opt-out — never silently upgraded back. */
export async function neverAutoSend(brand: string, taskId: string, actor: OpsActor): Promise<OpsResult<TaskView>> {
  const task = await loadOpen(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: { auto_send: 'never', 'escalation.blocked_reason': 'not_permitted' },
      $unset: { 'escalation.auto_send_at': 1 },
    },
  );
  log.info({ task_id: taskId, brand, actor: actor.label }, 'Task marked never-auto-send');
  return opsOk(await viewOf(brand, taskId));
}

/**
 * "Send it now." The operator agreeing early rather than waiting out the grace.
 *
 * Goes through the same `approveAndDispatch` as everything else, and closes the
 * task the same way the ladder would — so a manually-triggered send and an
 * escalated one leave identical, comparable records.
 */
export async function sendTaskNow(brand: string, taskId: string, actor: OpsActor): Promise<OpsResult<TaskView>> {
  const task = await loadOpen(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (!task.draft_message_id) return opsFail('conflict', 'no message is prepared on this task');

  const lead = (await Lead.findOne(withBrand(brand, { _id: task.lead_id }))
    .select('business_name pipeline_stage outreach_control')
    .lean()) as unknown as LeadBits | null;
  if (!lead) return opsFail('not_found', 'lead not found');

  const dispatched = await approveAndDispatch(String(task.draft_message_id), brand, actor);
  if (!dispatched.ok) return dispatched;

  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: {
        status: 'done',
        completed_at: new Date(),
        completed_by: actor.label,
        outcome: 'sent',
        touch_message_id: task.draft_message_id,
      },
    },
  );
  log.info({ task_id: taskId, brand, actor: actor.label }, 'Task sent on operator request');
  return opsOk(await viewOf(brand, taskId));
}

/** Restore a held/never task to the ladder. The explicit inverse of `never`. */
export async function allowAutoSend(brand: string, taskId: string, actor: OpsActor): Promise<OpsResult<TaskView>> {
  const task = await loadOpen(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  await LeadTask.updateOne(
    { _id: task._id },
    { $set: { auto_send: 'allow' }, $unset: { 'escalation.blocked_reason': 1, 'escalation.final_alerted_at': 1 } },
  );
  log.info({ task_id: taskId, brand, actor: actor.label }, 'Task auto-send re-enabled');
  return opsOk(await viewOf(brand, taskId));
}

/** Convenience for callers that sweep every brand (the maintenance worker). */
export async function sweepStaleTasksForBrand(brand = defaultBrand()): Promise<EscalationSweepResult> {
  return sweepStaleTasks(brand);
}
