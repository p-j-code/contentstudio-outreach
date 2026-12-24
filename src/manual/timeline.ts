/**
 * One lead, one timeline — everything that has happened, in order.
 *
 * The console already had a thread view, but a thread is one conversation on one
 * channel. A relationship is wider than that: an email exchange, a WhatsApp
 * reply, a phone call the operator logged, the moment someone took the lead over,
 * a question the agent asked and the answer it got, the follow-up that is still
 * outstanding. Reconstructing that from four screens is exactly the work this
 * feature exists to remove.
 *
 * READ-ONLY and best-effort. It merges what already exists rather than
 * maintaining a fifth copy of the truth: messages come from `Message`, work items
 * from `LeadTask`, briefings and control changes from the `Lead` itself. Nothing
 * here is a source of record, so a gap in one source degrades that one row rather
 * than failing the view.
 */

import { Types } from 'mongoose';
import { Message } from '../db/models/message.js';
import { LeadTask } from '../db/models/lead-task.js';
import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { opsFail, opsOk, type OpsResult } from '../ops/types.js';
import { readOutreachControl } from './ownership.js';

export type TimelineKind = 'message' | 'task' | 'question' | 'briefing' | 'control' | 'turning_point';

export interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  at: string;
  /** One-line label for a collapsed row. */
  title: string;
  /** The full text — a message body, a question and its answer, a note. */
  body: string | null;
  /** 'agent' | 'operator' | 'lead' | 'system' — who caused this. */
  actor: string;
  channel: string | null;
  direction: 'inbound' | 'outbound' | null;
  /** True for anything a human did by hand, so the UI can mark it. */
  manual: boolean;
  status: string | null;
  /** Ids the UI can act on: open the thread, complete the task. */
  refs: { conversation_id?: string; task_id?: string; message_id?: string };
}

interface MessageRow {
  _id: Types.ObjectId;
  conversation_id?: Types.ObjectId;
  channel?: string;
  direction?: string;
  body?: string;
  source?: string;
  sent_at?: Date;
  createdAt?: Date;
  sent_manually?: boolean;
  approval?: { status?: string };
  variant_label?: string;
  outreach_metadata?: { manual_touch?: { outcome?: string; logged_by?: string; occurred_at?: Date } };
}

interface TaskRowLite {
  _id: Types.ObjectId;
  kind?: string;
  title?: string;
  detail?: string;
  owner?: string;
  status?: string;
  due_at?: Date;
  outcome?: string;
  outcome_note?: string;
  created_by?: string;
  createdAt?: Date;
  completed_at?: Date;
  completed_by?: string;
  question?: { body?: string; answer?: string; answered_by?: string; answered_at?: Date; blocking?: boolean };
}

/** Due dates render in IST, like every other operator-facing time in this repo.
 *  A bare toISOString() here showed a UTC wall-clock next to relative times that
 *  were already IST-anchored — the same instant, quoted two different ways. */
function istStamp(d: Date): string {
  return new Date(new Date(d).getTime() + 5.5 * 3600_000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ') + ' IST';
}

function messageEntry(row: MessageRow): TimelineEntry {
  const manualTouch = row.outreach_metadata?.manual_touch;
  const manual = Boolean(manualTouch) || row.source === 'manual' || Boolean(row.sent_manually);
  const at = manualTouch?.occurred_at ?? row.sent_at ?? row.createdAt ?? new Date(0);
  const inbound = row.direction === 'inbound';
  const actor = inbound ? 'lead' : manual ? 'operator' : 'agent';
  const outcome = manualTouch?.outcome;
  const verb = inbound ? 'Received' : manual ? 'Sent by hand' : 'Sent';
  return {
    id: `msg:${String(row._id)}`,
    kind: 'message',
    at: new Date(at).toISOString(),
    title: `${verb} · ${row.channel ?? 'unknown'}${outcome ? ` · ${outcome}` : ''}`,
    body: row.body ?? null,
    actor,
    channel: row.channel ?? null,
    direction: inbound ? 'inbound' : 'outbound',
    manual,
    // Approval status is a property of a DRAFT, and `Message.approval.status`
    // defaults to 'pending' on every row — including inbound ones, which are
    // never approved by anyone. Surfacing it there rendered a message the lead
    // sent us as "pending", which reads as "awaiting your approval".
    status: inbound ? null : (row.approval?.status ?? null),
    refs: {
      message_id: String(row._id),
      ...(row.conversation_id && { conversation_id: String(row.conversation_id) }),
    },
  };
}

function taskEntries(row: TaskRowLite): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const isQuestion = row.kind === 'question';
  const createdAt = row.createdAt ?? new Date(0);

  entries.push({
    id: `task:${String(row._id)}`,
    kind: isQuestion ? 'question' : 'task',
    at: new Date(createdAt).toISOString(),
    title: isQuestion
      ? `The agent asked${row.question?.blocking ? ' (blocking)' : ''}`
      : `${row.owner === 'agent' ? 'Agent' : 'You'} to ${row.kind ?? 'follow up'}${row.due_at ? ` by ${istStamp(row.due_at)}` : ''}`,
    body: isQuestion ? (row.question?.body ?? row.title ?? null) : (row.detail ?? row.title ?? null),
    actor: row.created_by === 'agent' || row.created_by === 'system' ? 'agent' : 'operator',
    channel: null,
    direction: null,
    manual: row.created_by !== 'agent' && row.created_by !== 'system',
    status: row.status ?? null,
    refs: { task_id: String(row._id) },
  });

  // A closed item is a second, separately-timed event: "asked on Monday,
  // answered on Wednesday" is two facts, and collapsing them loses the gap.
  if (row.question?.answer && row.question.answered_at) {
    entries.push({
      id: `task:${String(row._id)}:answer`,
      kind: 'question',
      at: new Date(row.question.answered_at).toISOString(),
      title: 'You answered',
      body: row.question.answer,
      actor: 'operator',
      channel: null,
      direction: null,
      manual: true,
      status: 'answered',
      refs: { task_id: String(row._id) },
    });
  } else if (row.completed_at && (row.status === 'done' || row.status === 'cancelled')) {
    entries.push({
      id: `task:${String(row._id)}:closed`,
      kind: 'task',
      at: new Date(row.completed_at).toISOString(),
      title: row.status === 'cancelled' ? 'Task cancelled' : `Done${row.outcome ? ` · ${row.outcome}` : ''}`,
      body: row.outcome_note ?? null,
      actor: row.completed_by === 'system' ? 'system' : 'operator',
      channel: null,
      direction: null,
      manual: row.completed_by !== 'system',
      status: row.status ?? null,
      refs: { task_id: String(row._id) },
    });
  }

  return entries;
}

export interface LeadTimeline {
  lead_id: string;
  business_name: string | null;
  control: {
    mode: string;
    owner: string | null;
    since: string | null;
    reason: string | null;
    auto_resume_at: string | null;
  };
  entries: TimelineEntry[];
  truncated: boolean;
}

/**
 * Build the merged timeline for one lead, newest first.
 *
 * `limit` caps the MERGED output, not each source, so a lead with a hundred
 * messages and two tasks still shows the tasks.
 */
export async function getLeadTimeline(
  brand: string,
  leadId: string,
  opts: { limit?: number } = {},
): Promise<OpsResult<LeadTimeline>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  const _id = new Types.ObjectId(leadId);

  const lead = await Lead.findOne(withBrand(brand, { _id, deleted_at: null }))
    .select('business_name outreach_control operator_briefings turning_points')
    .lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 400);
  // Over-fetch each source so the merge has something to choose from; the cap is
  // applied after sorting.
  const perSource = limit;

  const [messages, tasks] = await Promise.all([
    Message.find(withBrand(brand, { lead_id: _id }))
      .select('conversation_id channel direction body source sent_at createdAt sent_manually approval variant_label outreach_metadata')
      .sort({ createdAt: -1 })
      .limit(perSource)
      .lean(),
    LeadTask.find(withBrand(brand, { lead_id: _id }))
      .sort({ createdAt: -1 })
      .limit(perSource)
      .lean(),
  ]);

  const entries: TimelineEntry[] = [
    ...(messages as MessageRow[]).map(messageEntry),
    ...(tasks as TaskRowLite[]).flatMap(taskEntries),
  ];

  const briefings =
    ((lead as { operator_briefings?: { at?: Date; by?: string; text?: string; source?: string }[] })
      .operator_briefings ?? []);
  for (const [i, b] of briefings.entries()) {
    // A briefing written by answerQuestion is already on the timeline as the
    // answer event; showing it twice would read as two separate answers.
    if (b.source === 'answer') continue;
    entries.push({
      id: `brief:${leadId}:${i}`,
      kind: 'briefing',
      at: new Date(b.at ?? 0).toISOString(),
      title: b.source === 'handback' ? 'Handed back to the agent with a brief' : 'Operator note for the agent',
      body: b.text ?? null,
      actor: 'operator',
      channel: null,
      direction: null,
      manual: true,
      status: null,
      refs: {},
    });
  }

  const turningPoints =
    ((lead as { turning_points?: { turn?: number; event?: string; delta?: number; at?: Date }[] })
      .turning_points ?? []);
  for (const [i, tp] of turningPoints.entries()) {
    entries.push({
      id: `tp:${leadId}:${i}`,
      kind: 'turning_point',
      at: new Date(tp.at ?? 0).toISOString(),
      title: `Deal weight ${(tp.delta ?? 0) >= 0 ? '+' : ''}${tp.delta ?? 0} · ${tp.event ?? ''}`,
      body: null,
      actor: 'system',
      channel: null,
      direction: null,
      manual: false,
      status: null,
      refs: {},
    });
  }

  entries.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  const truncated = entries.length > limit;
  const control = readOutreachControl(lead as Parameters<typeof readOutreachControl>[0]);

  return opsOk({
    lead_id: leadId,
    business_name: (lead as { business_name?: string }).business_name ?? null,
    control: {
      mode: control.mode,
      owner: control.owner,
      since: control.since ? new Date(control.since).toISOString() : null,
      reason: control.reason,
      auto_resume_at: control.auto_resume_at ? new Date(control.auto_resume_at).toISOString() : null,
    },
    entries: entries.slice(0, limit),
    truncated,
  });
}
