/**
 * What answering a question DOES, beyond recording the answer.
 *
 * A question is worth asking mostly when the system got something wrong and the
 * operator can put it right. "Did the meeting actually happen?" is only useful
 * if answering "yes" undoes the no-show the sweep guessed at — otherwise the
 * operator answers, and then still has to go and fix the record by hand.
 *
 * DESIGN CONSTRAINTS, and why it looks like this:
 *
 *  - Handlers are named by STRING, not held as functions. The action has to
 *    survive a round trip through Mongo and a process restart between asking and
 *    answering (which can be days).
 *  - An action fires only on an exact match against the question's declared
 *    `affirmative` option — i.e. only when the operator TAPPED that choice.
 *    Free text never triggers one. Inferring "yes" from prose is precisely how
 *    an automated system does the wrong thing with confidence, and the cost here
 *    is a stage change or a lead merge.
 *  - Every handler is idempotent, and each returns a human-readable result
 *    string that is stored on the task and shown back to the operator, so
 *    "I tapped yes and nothing happened" is never ambiguous.
 *  - A handler failure is recorded, never thrown: the ANSWER is the thing of
 *    value and must be preserved even if the follow-on action can't run.
 */

import { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('manual:question-actions');

/** Names a handler below. Stored on `LeadTask.question.on_answer.kind`. */
export type QuestionActionKind = 'meeting_attendance' | 'soft_match_link' | 'channel_switch';

export interface QuestionAction {
  kind: QuestionActionKind;
  /** The exact option text that triggers the handler. */
  affirmative: string;
  payload?: Record<string, unknown>;
}

export interface QuestionActionOutcome {
  ran: boolean;
  result: string;
}

/**
 * The meeting DID happen — undo the no-show the hourly sweep guessed at.
 *
 * CAS off `no_show` for the same reason the detector CASes off `demo_booked`:
 * the stage transition is itself the idempotency guard, so a double-tap or a
 * concurrent correction can't double-apply. A lead that has since moved on
 * (they booked again, they closed) is left exactly where it is.
 */
async function meetingAttendance(
  brand: string,
  leadId: Types.ObjectId,
  _payload: Record<string, unknown>,
): Promise<QuestionActionOutcome> {
  const now = new Date();
  const advanced = await Lead.findOneAndUpdate(
    withBrand(brand, { _id: leadId, pipeline_stage: 'no_show' }),
    { $set: { pipeline_stage: 'demo_done', 'meeting.attended_at': now }, $unset: { 'meeting.no_show_flagged_at': 1 } },
    { returnDocument: 'after' },
  );

  if (!advanced) {
    // Not an error: the lead simply isn't sitting at no_show any more.
    return { ran: false, result: 'lead is no longer flagged as a no-show — left as it is' };
  }
  log.info({ lead_id: String(leadId), brand }, 'Operator confirmed attendance — no_show reverted to demo_done');
  return { ran: true, result: 'no-show corrected — the lead is now demo_done' };
}

/**
 * Same shop — merge the provisional lead into the established one.
 *
 * Delegates to `relinkBusiness`, the same transactional re-parent `/contact link`
 * uses. Imported lazily because soft-match pulls in mongoose transactions and
 * the whole Lead/Contact/Conversation/Message graph, which has no business being
 * loaded to answer an unrelated question.
 */
async function softMatchLink(
  brand: string,
  leadId: Types.ObjectId,
  payload: Record<string, unknown>,
  operator: string,
): Promise<QuestionActionOutcome> {
  const target = payload['target_lead_id'];
  if (typeof target !== 'string' || !Types.ObjectId.isValid(target)) {
    return { ran: false, result: 'the matched business id is missing or malformed — link it by hand' };
  }

  const { relinkBusiness } = await import('../conversation/soft-match.js');
  const res = await relinkBusiness(leadId, new Types.ObjectId(target), operator, brand);

  if (!res.ok) {
    return { ran: false, result: `could not link: ${res.reason ?? 'unknown reason'}` };
  }
  log.info(
    { source: String(leadId), target, brand, moved: res.messages_moved },
    'Operator confirmed soft match — businesses linked',
  );
  return {
    ran: true,
    result: `linked — ${res.contacts_moved ?? 0} contact(s) and ${res.messages_moved ?? 0} message(s) moved`,
  };
}

/**
 * Run the action attached to an answered question, if the answer was an
 * unambiguous tap on its affirmative option.
 *
 * Never throws. Returns `ran: false` with a readable reason for every
 * non-firing path — declined, unknown handler, or handler failure — so the
 * caller can tell the operator what did and didn't happen.
 */
export async function runQuestionAction(
  brand: string,
  leadId: Types.ObjectId,
  action: QuestionAction | null | undefined,
  answer: string,
  operator: string,
): Promise<QuestionActionOutcome> {
  if (!action?.kind) return { ran: false, result: '' };

  const affirmative = (action.affirmative ?? '').trim().toLowerCase();
  if (!affirmative || answer.trim().toLowerCase() !== affirmative) {
    // The operator said something else — which is a real answer, just not the
    // one that authorises a change. Recorded, no action.
    return { ran: false, result: 'answer recorded; no change made' };
  }

  const payload = action.payload ?? {};
  try {
    switch (action.kind) {
      case 'meeting_attendance':
        return await meetingAttendance(brand, leadId, payload);
      case 'soft_match_link':
        return await softMatchLink(brand, leadId, payload, operator);
      case 'channel_switch':
        return await channelSwitch(brand, leadId, payload, operator);
      default:
        return { ran: false, result: `unknown follow-up action "${String(action.kind)}"` };
    }
  } catch (err) {
    // The answer is already persisted by the caller. Losing the follow-on action
    // is recoverable by hand; losing the answer is not.
    log.error(
      { err: (err as Error).message, kind: action.kind, lead_id: String(leadId) },
      'Question follow-up action failed — the answer IS recorded',
    );
    return { ran: false, result: `answer recorded, but the follow-up failed: ${(err as Error).message}` };
  }
}


/**
 * Yes, try the other channel — and let the agent do this by itself from now on.
 *
 * The answer carries TWO decisions, and conflating them would be wrong in both
 * directions, so the question text states both explicitly: it performs this
 * specific hop, and it marks the lead's ladder confirmed so later hops proceed
 * unattended. Asking once and then asking again for every subsequent switch
 * would make the feature a nuisance; never asking at all would make it a
 * liability. Asking once, for real consent, is the middle.
 *
 * Idempotent: `applySwitch` writes the current channel with `$set` and creates
 * the follow-up task under a `dedupe_key`, so a double-tap on the Telegram
 * button produces one switch and one task. The lead's ladder having moved on in
 * the meantime is not an error — it is reported back as "already on X".
 */
async function channelSwitch(
  brand: string,
  leadId: Types.ObjectId,
  payload: Record<string, unknown>,
  operator: string,
): Promise<QuestionActionOutcome> {
  const to = typeof payload.to === 'string' ? payload.to : null;
  if (!to) return { ran: false, result: 'no target channel was recorded on this question' };

  const lead = await Lead.findOne(withBrand(brand, { _id: leadId, deleted_at: null }))
    .select('business_name pipeline_stage outreach_control')
    .lean();
  if (!lead) return { ran: false, result: 'lead not found' };

  const current = (lead as { outreach_control?: { ladder?: { current_channel?: string } } }).outreach_control?.ladder
    ?.current_channel;
  if (current === to) {
    return { ran: false, result: `already on ${to} — nothing to change` };
  }

  // Imported lazily: channel-ladder.ts pulls in questions.ts (to ask), and
  // questions.ts reaches this file to act on an answer. A static import here
  // would close that cycle at module-init time.
  const { applySwitch } = await import('./channel-ladder.js');
  const applied = await applySwitch(
    brand,
    lead as never,
    {
      to,
      from: typeof payload.from === 'string' ? payload.from : (current ?? null),
      reason: typeof payload.reason === 'string' ? payload.reason : 'operator approved the switch',
      exhausted: false,
    },
    { kind: 'system', id: operator, label: operator },
    true,
  );

  if (!applied.ok) return { ran: false, result: `could not switch to ${to}: ${applied.reason}` };
  return {
    ran: true,
    result: applied.data.task_id
      ? `switched to ${to} and put a reachout on your list — the agent can switch channels on this lead itself from now on`
      : `switched to ${to} — the agent can switch channels on this lead itself from now on`,
  };
}
