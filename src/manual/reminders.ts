/**
 * Due-task reminders — the sweep that chases the operator.
 *
 * "If there is a reachout I have to do, notify me" is the whole requirement, and
 * the failure mode to design against is not missing a reminder: it is sending so
 * many that they stop being read. So:
 *
 *   - ONE message per sweep, not one per task. A digest of six follow-ups is
 *     glanceable; six separate pings at 09:00 are noise you learn to swipe away.
 *   - Each task is reminded ONCE for a given due time (`reminders.notified_for`
 *     holds the due_at it fired for). Rescheduling or snoozing changes due_at,
 *     which re-arms it automatically — no separate reset.
 *   - Overdue items nag at most once per IST day, tracked by a day key, so a task
 *     you're deliberately sitting on doesn't re-alert every sweep.
 *   - AGENT-owned tasks are never reminded. They aren't the operator's to do; the
 *     runner picks them up (see runDueAgentTasks).
 *
 * Delivery goes through `notifyOperatorRespectingFounderState`, so a reminder
 * raised inside a deep-work window is deferred rather than dropped.
 */

import { LeadTask } from '../db/models/lead-task.js';
import { Lead } from '../db/models/lead.js';
import { Types } from 'mongoose';
import { withBrand } from '../db/brand-scope.js';
import { notifyOperatorRespectingFounderState } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { createLogger } from '../utils/logger.js';
import { istDayKey } from './tasks.js';
import { setLeadOwnership } from './ownership.js';

const log = createLogger('manual:reminders');

/** How far ahead of a due time to remind. A follow-up due at 15:00 is worth
 *  knowing about at the 14:00 sweep — not at 15:00, when you're already late. */
const LOOKAHEAD_MS = 60 * 60_000;
/** Cap the digest so one neglected week can't produce a wall of text. */
const MAX_LISTED = 12;

export interface ReminderSweepResult {
  due: number;
  overdue: number;
  notified: boolean;
  stamped: number;
}

interface DueRow {
  _id: Types.ObjectId;
  lead_id: Types.ObjectId;
  title?: string;
  kind?: string;
  channel?: string;
  due_at?: Date;
  priority?: string;
  question?: { body?: string; blocking?: boolean; answer?: string };
  reminders?: { notified_for?: Date; overdue_notified_on?: string };
}

function line(row: DueRow, name: string, now: Date): string {
  const overdue = row.due_at ? new Date(row.due_at).getTime() < now.getTime() : false;
  const when = row.due_at
    ? new Date(new Date(row.due_at).getTime() + 5.5 * 3600_000).toISOString().slice(5, 16).replace('T', ' ')
    : '—';
  const icon =
    row.kind === 'question' ? '❓' : row.kind === 'call' ? '📞' : row.kind === 'meeting' ? '🤝' : row.kind === 'send' ? '✉️' : '🔁';
  const channel = row.channel ? ` · ${row.channel}` : '';
  return `${icon} *${escapeMarkdownLegacy(name)}* — ${escapeMarkdownLegacy(String(row.title ?? '').slice(0, 90))}\n   ${overdue ? '⚠️ overdue' : 'due'} ${when} IST${channel} · \`${String(row._id)}\``;
}

/**
 * Find everything the operator owes right now and send one digest.
 *
 * Idempotent per (task, due_at): a task already reminded for its current due
 * time is skipped, so running the sweep more often only makes reminders more
 * timely, never more frequent.
 */
export async function sweepDueTasks(brand: string, now = new Date()): Promise<ReminderSweepResult> {
  const horizon = new Date(now.getTime() + LOOKAHEAD_MS);
  const dayKey = istDayKey(now);

  const rows = (await LeadTask.find(
    withBrand(brand, {
      status: 'open',
      owner: 'operator',
      due_at: { $ne: null, $lte: horizon },
    }),
  )
    .sort({ due_at: 1 })
    .limit(200)
    .lean()) as DueRow[];

  const toNotify: DueRow[] = [];
  for (const row of rows) {
    if (!row.due_at) continue;
    const overdue = new Date(row.due_at).getTime() < now.getTime();
    if (overdue) {
      // Nag at most once per IST day for something already late.
      if (row.reminders?.overdue_notified_on === dayKey) continue;
      toNotify.push(row);
      continue;
    }
    // Upcoming: fire once for THIS due time.
    const notifiedFor = row.reminders?.notified_for;
    if (notifiedFor && new Date(notifiedFor).getTime() === new Date(row.due_at).getTime()) continue;
    toNotify.push(row);
  }

  const overdueCount = rows.filter((r) => r.due_at && new Date(r.due_at).getTime() < now.getTime()).length;

  if (toNotify.length === 0) {
    return { due: rows.length, overdue: overdueCount, notified: false, stamped: 0 };
  }

  const leadIds = [...new Set(toNotify.map((r) => String(r.lead_id)))].map((id) => new Types.ObjectId(id));
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
    .select('business_name')
    .lean();
  const nameById = new Map(
    leads.map((l) => [String(l._id), (l as { business_name?: string }).business_name ?? String(l._id)]),
  );

  const listed = toNotify.slice(0, MAX_LISTED);
  const body = [
    `📋 *Your outreach — ${listed.length} item${listed.length === 1 ? '' : 's'}*`,
    '',
    ...listed.map((r) => line(r, nameById.get(String(r.lead_id)) ?? 'unknown', now)),
    ...(toNotify.length > listed.length ? ['', `…and ${toNotify.length - listed.length} more — see /mytasks`] : []),
    '',
    '`/done <id>` · `/snooze <id> 2h` · `/mytasks`',
  ].join('\n');

  const delivery = await notifyOperatorRespectingFounderState(brand, body);
  const notified = delivery.delivered || delivery.deferred;

  // Only stamp what we actually got out the door. A Telegram failure must leave
  // the task un-reminded so the next sweep tries again — silently marking it
  // notified is how a reachout disappears.
  let stamped = 0;
  if (notified) {
    for (const row of toNotify) {
      const overdue = row.due_at ? new Date(row.due_at).getTime() < now.getTime() : false;
      await LeadTask.updateOne(
        { _id: row._id },
        {
          $set: {
            'reminders.notified_at': now,
            ...(row.due_at && { 'reminders.notified_for': row.due_at }),
            ...(overdue && { 'reminders.overdue_notified_on': dayKey }),
          },
          $inc: { 'reminders.notify_count': 1 },
        },
      ).catch((err: Error) => log.warn({ err: err.message, task_id: String(row._id) }, 'Reminder stamp failed'));
      stamped++;
    }
  }

  log.info(
    { brand, due: rows.length, overdue: overdueCount, notified, stamped },
    'Due-task reminder sweep complete',
  );
  return { due: rows.length, overdue: overdueCount, notified, stamped };
}

export interface AgentTaskRunResult {
  claimed: number;
  handed_back: number;
  lead_ids: string[];
}

/**
 * Execute agent-owned tasks that have come due.
 *
 * "The agent handles the next step on Tuesday" is expressed as an agent-owned task
 * with a Tuesday due date. When it fires, the honest implementation is not to
 * fabricate a message here — it is to give the lead back to the agent and let
 * the outreach engine do what it already knows how to do, through its own
 * queue, guards and approval matrix. The task closes as `handed_to_agent`.
 */
export async function runDueAgentTasks(brand: string, now = new Date()): Promise<AgentTaskRunResult> {
  const rows = (await LeadTask.find(
    withBrand(brand, { status: 'open', owner: 'agent', due_at: { $ne: null, $lte: now } }),
  )
    .sort({ due_at: 1 })
    .limit(100)
    .lean()) as DueRow[];

  const handedBack: string[] = [];
  for (const row of rows) {
    // Claim the task FIRST (CAS on status) so a concurrent sweep can't hand the
    // same lead back twice.
    const claim = await LeadTask.updateOne(
      { _id: row._id, status: 'open' },
      {
        $set: {
          status: 'done',
          completed_at: now,
          completed_by: 'system',
          outcome: 'handed_to_agent',
          outcome_note: 'due agent-owned task — lead handed back to the agent and outreach re-armed',
        },
      },
    );
    if ((claim.modifiedCount ?? 0) === 0) continue;

    const result = await setLeadOwnership(
      {
        brand,
        lead_id: String(row.lead_id),
        mode: 'agent',
        reason: `scheduled hand-back: ${String(row.title ?? '').slice(0, 120)}`,
      },
      { kind: 'system', id: 'system', label: 'system' },
    );
    if (result.ok) handedBack.push(String(row.lead_id));
  }

  if (handedBack.length > 0) {
    log.info({ brand, count: handedBack.length }, 'Agent-owned tasks fired — leads handed back to the agent');
  }
  return { claimed: rows.length, handed_back: handedBack.length, lead_ids: handedBack };
}
