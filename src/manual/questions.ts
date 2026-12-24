/**
 * Agent → operator Q&A, and the takeover that follows an answer.
 *
 * THE GAP THIS FILLS. When the agent hits something it genuinely cannot know —
 * "did the meeting on Tuesday actually happen?", "they're asking for a discount
 * beyond the matrix, what do I say?", "is this the same Rakesh you met at the
 * expo?" — its only previous options were to guess, to hand the whole
 * conversation to a human forever (`escalateToManual`), or to park on a failure.
 * None of those is "ask, wait, then carry on".
 *
 * A question is a `LeadTask` of kind `question`, which means it is already in the
 * operator's queue, already chased by the reminder sweep, and already visible in
 * the console next to everything else outstanding on that lead. No parallel
 * inbox.
 *
 * BLOCKING IS THE INTERESTING FLAG. A blocking question PAUSES the lead
 * (`outreach_control.mode = 'paused'`) so the agent doesn't keep sending into a
 * situation it has admitted it doesn't understand. Answering it hands the lead
 * straight back to the agent and re-arms outreach — the answer is written into
 * `operator_briefings`, which the planner reads, so the agent resumes KNOWING
 * what it asked about. That round trip is the takeover.
 *
 * A non-blocking question is just a note the operator should see; the agent
 * carries on regardless.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { LeadTask, type LeadTaskDoc } from '../db/models/lead-task.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { notifyOperatorRespectingFounderState, sendOperatorCard } from '../telegram/bot.js';
import { Markup } from 'telegraf';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';
import { setLeadOwnership } from './ownership.js';
import { runQuestionAction, type QuestionAction } from './question-actions.js';
import { taskView, type TaskRow, type TaskView } from './tasks.js';

const log = createLogger('manual:questions');

const MAX_QUESTION = 1000;
const MAX_ANSWER = 4000;

export interface AskOperatorInput {
  brand: string;
  lead_id: string;
  /** The question, in plain language, as the operator will read it on a phone. */
  question: string;
  /** Optional quick replies rendered as buttons. Keep them short. */
  options?: string[];
  /** Pause the lead until answered. Default false — most questions are not worth
   *  stopping outreach for, and a stalled lead is worse than an imperfect reply. */
  blocking?: boolean;
  conversation_id?: string;
  /** Stops the same question stacking if the producer re-runs. Strongly
   *  recommended for anything raised from a sweep or a per-turn hook. */
  dedupe_key?: string;
  /** Context shown under the question — the message that prompted it. */
  detail?: string;
  /** What answering affirmatively should DO, beyond recording the answer.
   *  See src/manual/question-actions.ts. The `affirmative` string must be one of
   *  `options`, or the action can never fire. */
  on_answer?: QuestionAction;
}

export interface AskOperatorResult {
  task: TaskView;
  lead_paused: boolean;
  notified: boolean;
  /** True when an identical open question already existed and this was a no-op. */
  deduped: boolean;
}

/**
 * Raise a question with the operator.
 *
 * Callable from anywhere in the agent (planner hooks, sweeps, the voice runner).
 * Never throws for an expected condition: producers call this fire-and-forget
 * from paths that must not break when Telegram is down.
 */
export async function askOperator(
  input: AskOperatorInput,
  askedBy: OpsActor = { kind: 'system', id: 'agent', label: 'agent' },
): Promise<OpsResult<AskOperatorResult>> {
  const brand = input.brand || defaultBrand();
  const question = input.question?.trim() ?? '';
  if (!question) return opsFail('invalid', 'question cannot be empty');
  if (!Types.ObjectId.isValid(input.lead_id)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(input.lead_id), deleted_at: null }))
    .select('business_name')
    .lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const options = (input.options ?? []).map((o) => String(o).trim().slice(0, 60)).filter(Boolean).slice(0, 6);

  let task: HydratedDocument<LeadTaskDoc>;
  try {
    task = await LeadTask.create({
      brand,
      lead_id: new Types.ObjectId(input.lead_id),
      ...(input.conversation_id &&
        Types.ObjectId.isValid(input.conversation_id) && {
          conversation_id: new Types.ObjectId(input.conversation_id),
        }),
      kind: 'question',
      // The title IS the question — it's what shows in the queue list, and a
      // separate summary would only ever be a worse version of it.
      title: question.slice(0, 200),
      ...(input.detail?.trim() && { detail: input.detail.trim().slice(0, 4000) }),
      owner: 'operator',
      priority: input.blocking ? 'high' : 'normal',
      created_by: askedBy.label,
      source: 'agent',
      ...(input.dedupe_key && { dedupe_key: input.dedupe_key }),
      question: {
        body: question.slice(0, MAX_QUESTION),
        ...(options.length > 0 && { options }),
        blocking: Boolean(input.blocking),
        ...(input.on_answer && {
          on_answer: {
            kind: input.on_answer.kind,
            affirmative: input.on_answer.affirmative,
            ...(input.on_answer.payload && { payload: input.on_answer.payload }),
          },
        }),
      },
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000 && input.dedupe_key) {
      const existing = await LeadTask.findOne(withBrand(brand, { dedupe_key: input.dedupe_key, status: 'open' }));
      if (existing) {
        // Already asked and still unanswered — do NOT re-notify. Re-pinging the
        // operator on every sweep is how an alert channel becomes noise.
        return opsOk({
          task: taskView(existing.toObject() as TaskRow),
          lead_paused: false,
          notified: false,
          deduped: true,
        });
      }
    }
    throw err;
  }

  let leadPaused = false;
  if (input.blocking) {
    const held = await setLeadOwnership(
      {
        brand,
        lead_id: input.lead_id,
        mode: 'paused',
        reason: `waiting on operator: ${question.slice(0, 120)}`,
      },
      askedBy,
    );
    leadPaused = held.ok;
  }

  const businessName = (lead as { business_name?: string }).business_name ?? String(lead._id);
  const notified = await notifyQuestion(brand, businessName, String(task._id), question, options, Boolean(input.blocking));

  log.info(
    { task_id: String(task._id), lead_id: input.lead_id, brand, blocking: Boolean(input.blocking), notified },
    'Operator question raised',
  );

  return opsOk({
    task: taskView(task.toObject() as TaskRow, businessName),
    lead_paused: leadPaused,
    notified,
    deduped: false,
  });
}

/** Callback prefix for a one-tap answer. `mq:<taskId>:<optionIndex>` is 29
 *  bytes — comfortably inside Telegram's 64-byte callback_data limit. */
export const QUESTION_CALLBACK_PREFIX = 'mq';

async function notifyQuestion(
  brand: string,
  businessName: string,
  taskId: string,
  question: string,
  options: string[],
  blocking: boolean,
): Promise<boolean> {
  const lines = [
    `❓ *The agent needs your call — ${escapeMarkdownLegacy(businessName)}*`,
    '',
    escapeMarkdownLegacy(question),
    '',
    blocking ? '⏸ Outreach is paused on this lead until you answer.' : 'Outreach continues meanwhile.',
    options.length > 0
      ? `Tap an answer below, or reply \`/answer ${taskId} <your own words>\``
      : `Reply: \`/answer ${taskId} <your answer>\``,
  ];
  const text = lines.join('\n');

  // With choices, send a card the operator can answer in one tap — the whole
  // point of asking is that the agent is stuck, and making them type a 24-char
  // id to unstick it is how a prompt gets ignored. Without choices there is
  // nothing to tap, so it takes the normal alert path (which respects
  // deep-work deferral).
  if (options.length > 0) {
    const keyboard = Markup.inlineKeyboard(
      options.map((o, i) => [Markup.button.callback(o.slice(0, 60), `${QUESTION_CALLBACK_PREFIX}:${taskId}:${i}`)]),
    ).reply_markup;
    const sent = await sendOperatorCard(brand, text, keyboard);
    if (sent) return true;
    // Fall through to the plain path rather than losing the question entirely.
  }

  const result = await notifyOperatorRespectingFounderState(brand, text);
  return result.delivered || result.deferred;
}

export interface AnswerResult {
  task: TaskView;
  /** True when answering handed the lead back to the agent. */
  agent_resumed: boolean;
  outreach_resumed?: boolean;
  /** Human-readable outcome of the question's follow-up action, when it had one
   *  ("no-show corrected — the lead is now demo_done"). Empty when the question
   *  was purely informational. */
  action_result?: string;
}

/**
 * Answer an open question — and give the lead back to the agent if it was
 * blocking.
 *
 * The answer is written to `operator_briefings` in the SAME action, because an
 * answer the planner never sees is worse than no answer: the agent would resume
 * and immediately ask again, or worse, guess.
 */
export async function answerQuestion(
  brand: string,
  taskId: string,
  answer: string,
  actor: OpsActor,
): Promise<OpsResult<AnswerResult>> {
  const text = answer?.trim() ?? '';
  if (!text) return opsFail('invalid', 'answer cannot be empty');
  if (!Types.ObjectId.isValid(taskId)) return opsFail('invalid', 'task id is not a valid ObjectId');

  const task = await LeadTask.findOne(withBrand(brand, { _id: new Types.ObjectId(taskId) }));
  if (!task) return opsFail('not_found', 'question not found');
  if (task.kind !== 'question') return opsFail('invalid', 'that task is not a question');
  if (task.question?.answer) return opsFail('conflict', 'question has already been answered');

  const now = new Date();
  const blocking = Boolean(task.question?.blocking);

  // Run the follow-up BEFORE closing the question, so a handler that inspects
  // lead state (the no-show CAS) sees the world as it was when the operator
  // decided. It never throws — see question-actions.ts.
  const action = await runQuestionAction(
    brand,
    task.lead_id as Types.ObjectId,
    task.question?.on_answer as QuestionAction | undefined,
    text,
    actor.label,
  );

  await LeadTask.updateOne(
    { _id: task._id },
    {
      $set: {
        'question.answer': text.slice(0, MAX_ANSWER),
        'question.answered_at': now,
        'question.answered_by': actor.label,
        status: 'done',
        completed_at: now,
        completed_by: actor.label,
        outcome: 'answered',
        ...(action.result && {
          'question.on_answer.ran_at': now,
          'question.on_answer.result': action.result,
        }),
      },
    },
  );

  // Release the channel-ladder proposal lock, however the question was answered.
  //
  // `outreach_control.ladder.pending_task_id` stops the ladder sweep proposing a
  // second switch while one is open. Only the affirmative path clears it (inside
  // applySwitch), so without this a DECLINED switch would leave the pointer set
  // and silently exclude the lead from every future sweep — the ladder would
  // stop working on exactly the leads the operator engaged with most carefully.
  // Matched on the task id so answering an unrelated question cannot clear
  // someone else's lock.
  await Lead.updateOne(
    withBrand(brand, { _id: task.lead_id, 'outreach_control.ladder.pending_task_id': task._id }),
    { $unset: { 'outreach_control.ladder.pending_task_id': 1 } },
  ).catch((err: Error) => log.warn({ err: err.message }, 'Ladder lock release failed (non-fatal)'));

  // The planner-visible record. Phrased as Q→A so the model reads it as a fact
  // about this lead rather than a floating instruction.
  await Lead.updateOne(
    withBrand(brand, { _id: task.lead_id }),
    {
      $push: {
        operator_briefings: {
          at: now,
          by: actor.label,
          text: `Q: ${task.question?.body ?? task.title}\nA: ${text}`.slice(0, 2000),
          source: 'answer',
        },
      },
    },
  ).catch((err: Error) =>
    // Losing the briefing would silently degrade the resumed agent's context, so
    // it is logged loudly — but the answer itself is already recorded, and
    // failing the whole call would leave the operator thinking it didn't take.
    log.error({ err: err.message, task_id: taskId }, 'Failed to write operator briefing — answer IS recorded'),
  );

  let agentResumed = false;
  let outreachResumed: boolean | undefined;
  if (blocking) {
    const handback = await setLeadOwnership(
      {
        brand,
        lead_id: String(task.lead_id),
        mode: 'agent',
        reason: 'operator answered the blocking question',
        brief: `Q: ${task.question?.body ?? task.title}\nA: ${text}`,
      },
      actor,
    );
    agentResumed = handback.ok;
    if (handback.ok) outreachResumed = handback.data.outreach_resumed;
  }

  log.info(
    {
      task_id: taskId,
      brand,
      blocking,
      agent_resumed: agentResumed,
      action_ran: action.ran,
      actor: actor.label,
    },
    'Operator question answered',
  );

  const fresh = await LeadTask.findOne(withBrand(brand, { _id: task._id })).lean();
  return opsOk({
    task: taskView(fresh as TaskRow),
    agent_resumed: agentResumed,
    ...(outreachResumed !== undefined && { outreach_resumed: outreachResumed }),
    ...(action.result && { action_result: action.result }),
  });
}

/** Open, unanswered questions — the console's badge and `/mytasks` header. */
export async function listOpenQuestions(brand: string, limit = 50): Promise<TaskView[]> {
  const rows = await LeadTask.find(withBrand(brand, { kind: 'question', status: 'open' }))
    .sort({ priority: -1, createdAt: 1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean();
  const leadIds = [...new Set(rows.map((r) => String(r.lead_id)))].map((id) => new Types.ObjectId(id));
  const leads = leadIds.length
    ? await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
        .select('business_name')
        .lean()
    : [];
  const nameById = new Map(leads.map((l) => [String(l._id), (l as { business_name?: string }).business_name ?? null]));
  return rows.map((r) => taskView(r as TaskRow, nameById.get(String(r.lead_id)) ?? null));
}
