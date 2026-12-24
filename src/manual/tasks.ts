/**
 * The next-action queue — create, list, close and reassign LeadTasks.
 *
 * This is the operator's side of the loop. The agent has always had a plan for
 * every lead (a sequence step, a delayed job); the operator had a memory. A task
 * makes the operator's plan a first-class object the system can chase them
 * about, show next to the agent's plan, and hand back and forth.
 *
 * REASSIGNMENT IS THE INTERESTING OPERATION. Moving a task to `owner: 'agent'`
 * is not just a label change — it is the operator saying "you take this one",
 * and it hands the LEAD back to the agent too (see `reassignTask`). Moving one
 * to `owner: 'operator'` does the reverse. That is what makes "I'll do the next
 * step, then the agent carries on" expressible without touching two screens.
 *
 * Nothing here sends. `runDueAgentTask` re-arms outreach through the normal
 * queue; every actual send still goes through guardSend().
 */

import { Types } from 'mongoose';
import {
  LeadTask,
  LEAD_TASK_KINDS,
  LEAD_TASK_OWNERS,
  type LeadTaskKind,
  type LeadTaskOwner,
} from '../db/models/lead-task.js';
import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';
import { setLeadOwnership } from './ownership.js';

const log = createLogger('manual:tasks');

const MAX_TITLE = 200;
const MAX_DETAIL = 4000;

/** IST calendar day key (YYYY-MM-DD) — the once-per-day guard for overdue nags.
 *  Mirrors src/utils/ist-time.ts's UTC+5:30 shift; kept local because we want the
 *  DATE STRING, not the boundary instant those helpers return. */
export function istDayKey(now: Date = new Date()): string {
  return new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

export interface TaskView {
  id: string;
  lead_id: string;
  business_name: string | null;
  kind: LeadTaskKind;
  title: string;
  detail: string | null;
  owner: LeadTaskOwner;
  status: string;
  due_at: string | null;
  overdue: boolean;
  channel: string | null;
  priority: string;
  created_by: string;
  source: string;
  question: {
    body: string;
    options: string[];
    answer: string | null;
    answered_at: string | null;
    answered_by: string | null;
    blocking: boolean;
  } | null;
  completed_at: string | null;
  completed_by: string | null;
  outcome: string | null;
  outcome_note: string | null;
  snoozed_until: string | null;
  created_at: string;
  /** 'allow' | 'hold' | 'never' — whether the agent may send this for you when it
   *  goes stale. Rendered as the difference between "I'll do this" and "do it
   *  for me if I don't", which is the whole point of the escalation ladder. */
  auto_send: string | null;
  /** The prepared draft attached to this task, if any. */
  draft_message_id: string | null;
  /** Escalation state, flattened for the console. `null` when the task has
   *  never gone stale — the overwhelmingly common case. */
  escalation: {
    warned_at: string | null;
    warn_count: number;
    /** When the agent intends to send. The deadline the operator was shown. */
    auto_send_at: string | null;
    holds: number;
    auto_sent_at: string | null;
    /** Why it will NOT be sent automatically, when that is the case. */
    blocked_reason: string | null;
  } | null;
}

/** The lean/`toObject()` shape `taskView` renders. Exported so sibling modules
 *  (questions.ts) can hand rows straight to it without a structural cast. */
export interface TaskRow {
  _id: Types.ObjectId;
  lead_id: Types.ObjectId;
  kind?: string;
  title?: string;
  detail?: string;
  owner?: string;
  status?: string;
  due_at?: Date;
  channel?: string;
  priority?: string;
  created_by?: string;
  source?: string;
  question?: {
    body?: string;
    options?: string[];
    answer?: string;
    answered_at?: Date;
    answered_by?: string;
    blocking?: boolean;
  };
  completed_at?: Date;
  completed_by?: string;
  outcome?: string;
  outcome_note?: string;
  snoozed_until?: Date;
  createdAt?: Date;
  auto_send?: string;
  draft_message_id?: Types.ObjectId;
  escalation?: {
    warned_at?: Date;
    warn_count?: number;
    auto_send_at?: Date;
    holds?: number;
    last_hold_at?: Date;
    auto_sent_at?: Date;
    blocked_reason?: string;
    final_alerted_at?: Date;
  };
}

export function taskView(row: TaskRow, businessName?: string | null, now = new Date()): TaskView {
  const dueAt = row.due_at ?? null;
  return {
    id: String(row._id),
    lead_id: String(row.lead_id),
    business_name: businessName ?? null,
    kind: (row.kind as LeadTaskKind) ?? 'followup',
    title: row.title ?? '',
    detail: row.detail ?? null,
    owner: (row.owner as LeadTaskOwner) ?? 'operator',
    status: row.status ?? 'open',
    due_at: dueAt ? new Date(dueAt).toISOString() : null,
    overdue: Boolean(dueAt && row.status === 'open' && new Date(dueAt).getTime() < now.getTime()),
    channel: row.channel ?? null,
    priority: row.priority ?? 'normal',
    created_by: row.created_by ?? 'agent',
    source: row.source ?? 'manual',
    question: row.question?.body
      ? {
          body: row.question.body,
          options: row.question.options ?? [],
          answer: row.question.answer ?? null,
          answered_at: row.question.answered_at ? new Date(row.question.answered_at).toISOString() : null,
          answered_by: row.question.answered_by ?? null,
          blocking: Boolean(row.question.blocking),
        }
      : null,
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    completed_by: row.completed_by ?? null,
    outcome: row.outcome ?? null,
    outcome_note: row.outcome_note ?? null,
    snoozed_until: row.snoozed_until ? new Date(row.snoozed_until).toISOString() : null,
    created_at: row.createdAt ? new Date(row.createdAt).toISOString() : new Date(0).toISOString(),
    auto_send: row.auto_send ?? null,
    draft_message_id: row.draft_message_id ? String(row.draft_message_id) : null,
    // Collapsed to null when nothing has ever happened, so the console can test
    // one field instead of five to decide whether to render the escalation strip.
    escalation:
      row.escalation && (row.escalation.warned_at || row.escalation.auto_sent_at || row.escalation.blocked_reason)
        ? {
            warned_at: row.escalation.warned_at ? new Date(row.escalation.warned_at).toISOString() : null,
            warn_count: row.escalation.warn_count ?? 0,
            auto_send_at: row.escalation.auto_send_at ? new Date(row.escalation.auto_send_at).toISOString() : null,
            holds: row.escalation.holds ?? 0,
            auto_sent_at: row.escalation.auto_sent_at ? new Date(row.escalation.auto_sent_at).toISOString() : null,
            blocked_reason: row.escalation.blocked_reason ?? null,
          }
        : null,
  };
}

/** Attach business names to a page of tasks in one query rather than N. */
async function withBusinessNames(brand: string, rows: TaskRow[], now = new Date()): Promise<TaskView[]> {
  const ids = [...new Set(rows.map((r) => String(r.lead_id)))].map((id) => new Types.ObjectId(id));
  const leads = ids.length
    ? await Lead.find(withBrand(brand, { _id: { $in: ids } }))
        .select('business_name')
        .lean()
    : [];
  const nameById = new Map(leads.map((l) => [String(l._id), (l as { business_name?: string }).business_name ?? null]));
  return rows.map((r) => taskView(r, nameById.get(String(r.lead_id)) ?? null, now));
}

export interface CreateTaskInput {
  brand: string;
  lead_id: string;
  title: string;
  kind?: LeadTaskKind;
  detail?: string;
  owner?: LeadTaskOwner;
  /** ISO datetime. Absent = "sometime" — visible in the queue, never chased. */
  due_at?: string;
  channel?: string;
  priority?: 'low' | 'normal' | 'high';
  conversation_id?: string;
  dedupe_key?: string;
  /** Set by the agent-side producers (questions, rules). Operators create 'manual'. */
  source?: 'manual' | 'agent' | 'rule';
  /** May the agent send this for you if it goes stale? See LeadTask.auto_send —
   *  absent means no, and escalation.ts re-checks stage, channel and
   *  suppression at send time regardless of what is stored here. */
  auto_send?: 'allow' | 'never';
  /** A prepared draft this task will send. Attached later in the usual flow
   *  (the draft is composed after the task exists), but accepted here so a
   *  producer that already has one doesn't need a second round trip. */
  draft_message_id?: string;
}

export async function createTask(input: CreateTaskInput, actor: OpsActor): Promise<OpsResult<TaskView>> {
  const brand = input.brand || defaultBrand();
  const title = input.title?.trim() ?? '';
  if (!title) return opsFail('invalid', 'title cannot be empty');
  if (!Types.ObjectId.isValid(input.lead_id)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  if (input.kind && !(LEAD_TASK_KINDS as readonly string[]).includes(input.kind)) {
    return opsFail('invalid', `kind must be one of ${LEAD_TASK_KINDS.join(', ')}`);
  }
  if (input.owner && !(LEAD_TASK_OWNERS as readonly string[]).includes(input.owner)) {
    return opsFail('invalid', `owner must be one of ${LEAD_TASK_OWNERS.join(', ')}`);
  }

  let dueAt: Date | undefined;
  if (input.due_at) {
    const parsed = new Date(input.due_at);
    if (isNaN(parsed.getTime())) return opsFail('invalid', 'due_at is not a valid date');
    dueAt = parsed;
  }

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(input.lead_id), deleted_at: null }))
    .select('business_name')
    .lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  try {
    const created = await LeadTask.create({
      brand,
      lead_id: new Types.ObjectId(input.lead_id),
      ...(input.conversation_id &&
        Types.ObjectId.isValid(input.conversation_id) && {
          conversation_id: new Types.ObjectId(input.conversation_id),
        }),
      kind: input.kind ?? 'followup',
      title: title.slice(0, MAX_TITLE),
      ...(input.detail?.trim() && { detail: input.detail.trim().slice(0, MAX_DETAIL) }),
      owner: input.owner ?? 'operator',
      ...(dueAt && { due_at: dueAt }),
      ...(input.channel && { channel: input.channel }),
      priority: input.priority ?? 'normal',
      created_by: actor.label,
      source: input.source ?? 'manual',
      ...(input.auto_send && { auto_send: input.auto_send }),
      ...(input.draft_message_id &&
        Types.ObjectId.isValid(input.draft_message_id) && {
          draft_message_id: new Types.ObjectId(input.draft_message_id),
        }),
      ...(input.dedupe_key && { dedupe_key: input.dedupe_key }),
    });

    log.info(
      { task_id: String(created._id), lead_id: input.lead_id, brand, owner: created.owner, actor: actor.label },
      'Lead task created',
    );
    return opsOk(taskView(created.toObject() as TaskRow, (lead as { business_name?: string }).business_name ?? null));
  } catch (err) {
    // The partial-unique dedupe index is the only expected failure here: a
    // producer asked for the same open item twice. That is a success from the
    // caller's point of view, so return the row that already exists.
    if ((err as { code?: number }).code === 11000 && input.dedupe_key) {
      const existing = await LeadTask.findOne(
        withBrand(brand, { dedupe_key: input.dedupe_key, status: 'open' }),
      ).lean();
      if (existing) {
        return opsOk(
          taskView(existing as TaskRow, (lead as { business_name?: string }).business_name ?? null),
        );
      }
    }
    throw err;
  }
}

export interface ListTasksFilter {
  owner?: LeadTaskOwner;
  status?: string;
  kind?: LeadTaskKind;
  lead_id?: string;
  /** Only tasks due at or before this instant (plus every task already overdue). */
  due_before?: string;
  /** Open items with no due date at all — the "someday" bucket. */
  include_undated?: boolean;
  limit?: number;
  skip?: number;
}

export async function listTasks(
  brand: string,
  filter: ListTasksFilter = {},
): Promise<OpsResult<{ tasks: TaskView[]; total: number }>> {
  const q: Record<string, unknown> = {};
  if (filter.owner) q['owner'] = filter.owner;
  q['status'] = filter.status ?? 'open';
  if (filter.kind) q['kind'] = filter.kind;
  if (filter.lead_id) {
    if (!Types.ObjectId.isValid(filter.lead_id)) return opsFail('invalid', 'lead id is not a valid ObjectId');
    q['lead_id'] = new Types.ObjectId(filter.lead_id);
  }
  if (filter.due_before) {
    const before = new Date(filter.due_before);
    if (isNaN(before.getTime())) return opsFail('invalid', 'due_before is not a valid date');
    q['$or'] = [{ due_at: { $lte: before } }, ...(filter.include_undated ? [{ due_at: null }] : [])];
  }

  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const skip = Math.max(filter.skip ?? 0, 0);

  const [rows, total] = await Promise.all([
    LeadTask.find(withBrand(brand, q))
      // Undated items sort last within their priority band: a dated commitment
      // outranks a someday note.
      .sort({ due_at: 1, priority: -1, createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    LeadTask.countDocuments(withBrand(brand, q)),
  ]);

  return opsOk({ tasks: await withBusinessNames(brand, rows as TaskRow[]), total });
}

export interface TaskCounts {
  open: number;
  due_today: number;
  overdue: number;
  questions_open: number;
  agent_owned: number;
}

/** The header strip / Telegram `/mytasks` summary. One aggregation, not five reads. */
export async function getTaskCounts(brand: string, now = new Date()): Promise<TaskCounts> {
  // End of the IST business day, as a real instant: shift into IST-space, take
  // that day's last millisecond, shift back.
  const IST_OFFSET_MS = 5.5 * 3600_000;
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const endOfToday = new Date(istNow.setUTCHours(23, 59, 59, 999) - IST_OFFSET_MS);

  const rows = await LeadTask.find(withBrand(brand, { status: 'open' }))
    .select('due_at kind owner question')
    .lean();

  let dueToday = 0;
  let overdue = 0;
  let questions = 0;
  let agentOwned = 0;
  for (const r of rows as TaskRow[]) {
    if (r.owner === 'agent') agentOwned++;
    if (r.kind === 'question' && !r.question?.answer) questions++;
    if (!r.due_at) continue;
    const due = new Date(r.due_at).getTime();
    if (due < now.getTime()) overdue++;
    else if (due <= endOfToday.getTime()) dueToday++;
  }
  return { open: rows.length, due_today: dueToday, overdue, questions_open: questions, agent_owned: agentOwned };
}

/** The single most pressing open item on a lead — the "next action" line. */
export async function nextActionForLead(brand: string, leadId: string): Promise<TaskView | null> {
  if (!Types.ObjectId.isValid(leadId)) return null;
  const row = await LeadTask.findOne(withBrand(brand, { lead_id: new Types.ObjectId(leadId), status: 'open' }))
    .sort({ due_at: 1, priority: -1, createdAt: 1 })
    .lean();
  return row ? taskView(row as TaskRow) : null;
}

async function loadOpenTask(brand: string, taskId: string) {
  if (!Types.ObjectId.isValid(taskId)) return null;
  return LeadTask.findOne(withBrand(brand, { _id: new Types.ObjectId(taskId) }));
}

export interface CompleteTaskInput {
  outcome?: string;
  outcome_note?: string;
  /** The manual touch that closed it — lets the UI link "called them ✓" to what was said. */
  touch_message_id?: string;
}

export async function completeTask(
  brand: string,
  taskId: string,
  input: CompleteTaskInput,
  actor: OpsActor,
): Promise<OpsResult<TaskView>> {
  const task = await loadOpenTask(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status === 'done') return opsFail('conflict', 'task is already done');
  if (task.status === 'cancelled') return opsFail('conflict', 'task was cancelled');

  const now = new Date();
  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: {
        status: 'done',
        completed_at: now,
        completed_by: actor.label,
        ...(input.outcome && { outcome: input.outcome.slice(0, 100) }),
        ...(input.outcome_note?.trim() && { outcome_note: input.outcome_note.trim().slice(0, MAX_DETAIL) }),
        ...(input.touch_message_id &&
          Types.ObjectId.isValid(input.touch_message_id) && {
            touch_message_id: new Types.ObjectId(input.touch_message_id),
          }),
      },
    },
  );

  log.info({ task_id: taskId, brand, actor: actor.label, outcome: input.outcome }, 'Lead task completed');
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk(taskView(fresh as TaskRow));
}

export async function snoozeTask(
  brand: string,
  taskId: string,
  untilIso: string,
  actor: OpsActor,
): Promise<OpsResult<TaskView>> {
  const until = new Date(untilIso);
  if (isNaN(until.getTime())) return opsFail('invalid', 'snooze target is not a valid date');
  if (until.getTime() <= Date.now()) return opsFail('invalid', 'snooze target must be in the future');

  const task = await loadOpenTask(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status === 'done' || task.status === 'cancelled') {
    return opsFail('conflict', `task is ${task.status}`);
  }

  // Snoozing MOVES the due date rather than adding a parallel one, and clears the
  // reminder stamp so the sweep will chase the new time. A task with two
  // competing "when" fields is how a follow-up gets forgotten.
  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: { status: 'open', due_at: until, snoozed_until: until },
      $unset: { 'reminders.notified_at': 1, 'reminders.notified_for': 1, 'reminders.overdue_notified_on': 1 },
    },
  );

  log.info({ task_id: taskId, brand, until: until.toISOString(), actor: actor.label }, 'Lead task snoozed');
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk(taskView(fresh as TaskRow));
}

export async function cancelTask(brand: string, taskId: string, actor: OpsActor): Promise<OpsResult<TaskView>> {
  const task = await loadOpenTask(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status === 'done') return opsFail('conflict', 'task is already done');

  await LeadTask.updateOne(
    { _id: task._id },
    { $set: { status: 'cancelled', completed_at: new Date(), completed_by: actor.label } },
  );
  // Same lock release as the answer path (questions.ts): a cancelled
  // channel-switch question must not leave the ladder permanently blocked on
  // this lead. Scoped to this task id, so it is a no-op for every other task.
  await Lead.updateOne(
    withBrand(brand, { _id: task.lead_id, 'outreach_control.ladder.pending_task_id': task._id }),
    { $unset: { 'outreach_control.ladder.pending_task_id': 1 } },
  ).catch((err: Error) => log.warn({ err: err.message }, 'Ladder lock release failed (non-fatal)'));
  log.info({ task_id: taskId, brand, actor: actor.label }, 'Lead task cancelled');
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk(taskView(fresh as TaskRow));
}

export interface ReassignResult {
  task: TaskView;
  /** Set when the reassignment also moved the LEAD between agent and operator. */
  lead_mode?: string;
  outreach_resumed?: boolean;
}

/**
 * Move a task between the operator and the agent — and move the lead with it.
 *
 * Handing a task to the agent while the lead is still held would produce a task
 * nobody can do: the agent is blocked from sending on a held lead by design. So
 * `owner: 'agent'` hands the lead back and re-arms outreach; `owner: 'operator'`
 * takes the lead over. That coupling is the whole point — the operator says who
 * does the next step, not who owns which database field.
 */
export async function reassignTask(
  brand: string,
  taskId: string,
  owner: LeadTaskOwner,
  actor: OpsActor,
  opts: { move_lead?: boolean; reason?: string } = {},
): Promise<OpsResult<ReassignResult>> {
  if (!(LEAD_TASK_OWNERS as readonly string[]).includes(owner)) {
    return opsFail('invalid', `owner must be one of ${LEAD_TASK_OWNERS.join(', ')}`);
  }
  const task = await loadOpenTask(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status === 'done' || task.status === 'cancelled') {
    return opsFail('conflict', `task is ${task.status} — reopen it by creating a new one`);
  }

  await LeadTask.updateOne({ _id: task._id }, { $set: { owner } });

  let leadMode: string | undefined;
  let outreachResumed: boolean | undefined;
  if (opts.move_lead !== false) {
    const ownership = await setLeadOwnership(
      {
        brand,
        lead_id: String(task.lead_id),
        mode: owner === 'agent' ? 'agent' : 'manual',
        ...(opts.reason ? { reason: opts.reason } : { reason: `task reassigned to ${owner}` }),
      },
      actor,
    );
    if (ownership.ok) {
      leadMode = ownership.data.mode;
      outreachResumed = ownership.data.outreach_resumed;
    }
  }

  log.info({ task_id: taskId, brand, owner, lead_mode: leadMode, actor: actor.label }, 'Lead task reassigned');
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk({
    task: taskView(fresh as TaskRow),
    ...(leadMode && { lead_mode: leadMode }),
    ...(outreachResumed !== undefined && { outreach_resumed: outreachResumed }),
  });
}

/** Reschedule an open task without closing it. */
export async function rescheduleTask(
  brand: string,
  taskId: string,
  dueIso: string | null,
  actor: OpsActor,
): Promise<OpsResult<TaskView>> {
  const task = await loadOpenTask(brand, taskId);
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status === 'done' || task.status === 'cancelled') return opsFail('conflict', `task is ${task.status}`);

  let due: Date | null = null;
  if (dueIso) {
    due = new Date(dueIso);
    if (isNaN(due.getTime())) return opsFail('invalid', 'due_at is not a valid date');
  }

  // One `$unset` document — a second spread key would silently replace the first
  // and leave either the due date or the reminder stamps behind.
  const unset: Record<string, 1> = {
    'reminders.notified_at': 1,
    'reminders.notified_for': 1,
    'reminders.overdue_notified_on': 1,
    ...(due ? {} : { due_at: 1 }),
  };
  await LeadTask.updateOne({ _id: task._id }, { ...(due && { $set: { due_at: due } }), $unset: unset });
  log.info({ task_id: taskId, brand, due_at: due?.toISOString() ?? null, actor: actor.label }, 'Lead task rescheduled');
  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk(taskView(fresh as TaskRow));
}
