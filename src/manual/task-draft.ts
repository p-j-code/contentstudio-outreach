/**
 * Putting the message INSIDE the reminder.
 *
 * ── The gap ────────────────────────────────────────────────────────────────
 * A reminder that says "WhatsApp Rakesh — due 15:00" hands you the easy half of
 * the job and keeps the hard half. At 15:00 you still have to open the lead,
 * re-read a three-week-old thread, remember what you promised, and write
 * something. That is a five-minute task dressed as a notification, and it is
 * precisely the friction that turns a follow-up into a lead that went cold for
 * no reason anyone can point at.
 *
 * So a task can carry a real draft. The reminder arrives with the copy, and the
 * only remaining actions are Send, Edit, Hold — all of them one tap. It is also
 * the precondition for the escalation ladder: the agent can only send something for
 * you if there is a specific something to send, which is a far safer contract
 * than "it will improvise if you're late".
 *
 * ── How the draft is made ──────────────────────────────────────────────────
 * Through `composeDraft` (ops/compose.ts) — the SAME path the console's
 * composer uses, which in turn mirrors touch-runner's Message.create. That
 * matters more than it looks: it means a task draft is an ordinary pending
 * outbound Message, so editing it, approving it, dispatching it, suppression,
 * whitelist, caps and shadow mode all work already, with zero new code and zero
 * new ways to put text on the wire.
 *
 * The BODY comes from a single narrow AI call with the recent thread and the
 * task's own brief as context. It is a follow-up writer, not a planner: it gets
 * no tools, cannot change a stage, cannot quote a price it wasn't given, and its
 * output goes to a pending draft that a human reads. If the call fails, the task
 * simply keeps no draft — a reminder without copy is the old behaviour, which is
 * worse but not wrong.
 */

import { Types } from 'mongoose';
import { LeadTask } from '../db/models/lead-task.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { aiClient } from '../conversation/ai-client.js';
import { composeDraft } from '../ops/compose.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';

const log = createLogger('manual:task-draft');

/** Channels a prepared draft can exist on — ones where the deliverable is text.
 *  A `call` task's "draft" would be talking points, which is a different thing
 *  and deliberately out of scope: nothing should ever be able to auto-send it. */
export const DRAFTABLE_CHANNELS = new Set(['whatsapp', 'instagram', 'email', 'sms']);

const MAX_THREAD_CHARS = 3_000;

export interface TaskDraftView {
  task_id: string;
  draft_message_id: string;
  channel: string;
  body: string;
  subject: string | null;
  generated: boolean;
}

/** Last few messages on the lead, oldest-first, as plain text for the prompt. */
async function recentThread(brand: string, leadId: Types.ObjectId): Promise<string> {
  const rows = await Message.find(
    withBrand(brand, {
      lead_id: leadId,
      $or: [{ direction: 'inbound' }, { direction: 'outbound', 'approval.status': 'sent' }],
    }),
  )
    .sort({ createdAt: -1 })
    .limit(8)
    .select('direction body channel sent_at createdAt')
    .lean();

  return rows
    .reverse()
    .map((m) => {
      const who = m.direction === 'inbound' ? 'THEM' : 'US';
      return `${who} (${m.channel}): ${String(m.body ?? '').slice(0, 600)}`;
    })
    .join('\n')
    .slice(-MAX_THREAD_CHARS);
}

/**
 * Write the follow-up body.
 *
 * The prompt is tight on purpose. Every instruction here exists because the
 * alternative produces a message the operator has to rewrite, at which point the
 * draft has cost them time instead of saving it: no invented facts (this model
 * has no price list and no product truth), no re-introduction (they know who we
 * are — a follow-up that opens like a cold email reads as automated), no
 * fabricated promises about what was agreed.
 */
async function generateBody(input: {
  brand: string;
  leadId: Types.ObjectId;
  businessName: string;
  ownerName: string | null;
  channel: string;
  taskTitle: string;
  taskDetail: string | null;
  thread: string;
  language: string | null;
}): Promise<string | null> {
  const identity = config().agent.identity ?? {};
  const senderName = (identity as { agent_name?: string }).agent_name ?? 'the team';
  const company = (identity as { company_name?: string }).company_name ?? 'Acme';

  const system = [
    `You write short follow-up messages on behalf of ${senderName} at ${company}, a software company selling to Indian bakeries.`,
    'You are writing ONE message in an ongoing conversation. Constraints, all of them hard:',
    '- Never invent facts, prices, features, dates or anything either side supposedly agreed. If the brief does not say it, it did not happen.',
    '- Do not re-introduce yourself or the company. They already know you.',
    '- Do not open with an apology for the delay.',
    '- Match the register of the thread. If they wrote in Hinglish, reply in Hinglish.',
    '- One clear ask. A follow-up with three questions gets none of them answered.',
    `- Channel is ${input.channel}. WhatsApp and Instagram: 2-4 short lines, no subject, no signature block. Email: 4-6 lines.`,
    'Output ONLY the message text. No preamble, no quotes around it, no explanation.',
  ].join('\n');

  const user = [
    `Business: ${input.businessName}`,
    input.ownerName ? `Contact: ${input.ownerName}` : null,
    input.language ? `They speak: ${input.language}` : null,
    '',
    'What this follow-up is for:',
    input.taskTitle,
    input.taskDetail ? `Brief: ${input.taskDetail}` : null,
    '',
    input.thread ? `Recent conversation (oldest first):\n${input.thread}` : 'No prior conversation on record.',
  ]
    .filter((l) => l !== null)
    .join('\n');

  try {
    const result = await aiClient().call({
      task: 'opener_generation',
      brand: input.brand,
      lead_id: String(input.leadId),
      system,
      user,
      max_tokens: 500,
      temperature: 0.7,
    });
    const text = (result.text ?? '').trim();
    if (!text) return null;
    // Models occasionally wrap output in quotes despite being told not to.
    return text.replace(/^["'`]+|["'`]+$/g, '').trim().slice(0, 4_000);
  } catch (err) {
    log.warn({ err: (err as Error).message, lead_id: String(input.leadId) }, 'Task draft generation failed');
    return null;
  }
}

export interface PrepareDraftInput {
  brand: string;
  task_id: string;
  /** Operator-supplied copy. When present no AI call happens at all — the
   *  operator writing it themselves is the fastest path and must not be
   *  second-guessed. */
  body?: string;
  subject?: string;
  /** Replace an already-attached draft rather than refusing. */
  replace?: boolean;
}

/**
 * Attach a ready-to-send draft to a task.
 *
 * Idempotent by default: a task that already has a live draft returns it
 * untouched, so the sweep that pre-drafts tomorrow's follow-ups can run as often
 * as it likes without stacking pending messages on one lead — which would show
 * up in the approval queue as four near-identical drafts and destroy trust in
 * the queue itself.
 */
export async function prepareTaskDraft(
  input: PrepareDraftInput,
  actor: OpsActor,
): Promise<OpsResult<TaskDraftView>> {
  const { brand } = input;
  if (!Types.ObjectId.isValid(input.task_id)) return opsFail('invalid', 'task id is not a valid ObjectId');

  const task = await LeadTask.findOne(withBrand(brand, { _id: new Types.ObjectId(input.task_id) })).lean();
  if (!task) return opsFail('not_found', 'task not found');
  if (task.status !== 'open') return opsFail('conflict', `task is ${task.status} — nothing to prepare`);

  const channel = task.channel ?? 'whatsapp';
  if (!DRAFTABLE_CHANNELS.has(channel)) {
    return opsFail(
      'invalid',
      `a ${channel} task has no message to prepare — drafts exist for ${[...DRAFTABLE_CHANNELS].join(', ')}`,
    );
  }

  // Return the existing draft unless asked to replace it.
  const existingId = (task as { draft_message_id?: Types.ObjectId }).draft_message_id;
  if (existingId && !input.replace) {
    const existing = await Message.findOne(withBrand(brand, { _id: existingId })).select('body channel approval').lean();
    if (existing && (existing as { approval?: { status?: string } }).approval?.status === 'pending') {
      return opsOk({
        task_id: input.task_id,
        draft_message_id: String(existingId),
        channel: (existing as { channel?: string }).channel ?? channel,
        body: (existing as { body?: string }).body ?? '',
        subject: null,
        generated: false,
      });
    }
    // A draft that is no longer pending (sent, rejected) is stale — fall
    // through and make a fresh one rather than pointing at history.
  }

  const lead = await Lead.findOne(withBrand(brand, { _id: task.lead_id, deleted_at: null }))
    .select('business_name owner_name outreach_control')
    .lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  let body = input.body?.trim() ?? '';
  let generated = false;
  if (!body) {
    const thread = await recentThread(brand, task.lead_id as Types.ObjectId).catch(() => '');
    const control = ((lead as { outreach_control?: { preferences?: { language?: string } } }).outreach_control ??
      {}) as { preferences?: { language?: string } };
    const written = await generateBody({
      brand,
      leadId: task.lead_id as Types.ObjectId,
      businessName: (lead as { business_name?: string }).business_name ?? 'this business',
      ownerName: (lead as { owner_name?: string }).owner_name ?? null,
      channel,
      taskTitle: task.title ?? 'Follow up',
      taskDetail: task.detail ?? null,
      thread,
      language: control.preferences?.language ?? null,
    });
    if (!written) {
      return opsFail('conflict', 'could not write a draft for this task — write one yourself or try again');
    }
    body = written;
    generated = true;
  }

  const composed = await composeDraft(
    {
      brand,
      lead_id: String(task.lead_id),
      channel,
      body,
      ...(input.subject?.trim() && { subject: input.subject.trim() }),
    },
    actor,
  );
  if (!composed.ok) return composed;

  await LeadTask.updateOne(
    { _id: task._id },
    { $set: { draft_message_id: new Types.ObjectId(composed.data.draft_id) } },
  );

  log.info(
    { task_id: input.task_id, draft_id: composed.data.draft_id, brand, channel, generated, actor: actor.label },
    'Task draft prepared',
  );

  return opsOk({
    task_id: input.task_id,
    draft_message_id: composed.data.draft_id,
    channel,
    body,
    subject: input.subject?.trim() ?? null,
    generated,
  });
}
