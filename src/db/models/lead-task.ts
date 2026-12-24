/**
 * LeadTask — "what happens next on this lead, and who does it".
 *
 * The outbound engine has always known what IT plans to do next: an
 * OutreachSequence holds a step counter and a delayed BullMQ job. What it has
 * never had is a place to record what the OPERATOR plans to do — "call Rakesh
 * Friday", "send the quote after the festival", "waiting on their accountant" —
 * or a way for the agent to ask the operator something and wait for the answer.
 * Both are the same shape (an open item, owned by someone, optionally due at a
 * time, eventually closed with an outcome), so both live here.
 *
 * WHY NOT OutreachSequence. A sequence is one automated strategy instance with a
 * fixed step list and a partial-unique "one active per lead" constraint. Manual
 * work is not strategy-shaped: it is ad-hoc, can be several items at once, and
 * must survive a sequence ending. Overloading the sequence model would have made
 * the ranker's per-strategy outcome aggregations meaningless.
 *
 * WHY NOT PendingDecision. That queue is global and approve/dismiss-only — it
 * has no lead, no due date, and crucially no way to carry a free-text ANSWER
 * back. `kind: 'question'` here is the lead-scoped, answerable version.
 *
 * OWNERSHIP is the field that matters most. `owner: 'operator'` means the agent
 * must not act — it is on the human's list, and the reminder sweep will chase
 * them for it. `owner: 'agent'` means the opposite: when it comes due, the
 * runner hands the lead back to the agent and re-arms outreach. That single
 * field is how "I'll manage this one" and "The agent takes it from here" are expressed
 * against the same timeline.
 */

import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/** Every task shape the console and Telegram can create. */
export const LEAD_TASK_KINDS = [
  'followup',
  'call',
  'meeting',
  'send',
  'question',
  'custom',
] as const;
export type LeadTaskKind = (typeof LEAD_TASK_KINDS)[number];

export const LEAD_TASK_STATUSES = ['open', 'done', 'snoozed', 'cancelled'] as const;
export type LeadTaskStatus = (typeof LEAD_TASK_STATUSES)[number];

/** Who is expected to do this. See the file header — this is the handoff switch. */
export const LEAD_TASK_OWNERS = ['operator', 'agent'] as const;
export type LeadTaskOwner = (typeof LEAD_TASK_OWNERS)[number];

const LeadTaskSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document at insert
     *  time via defaultBrand(), mirroring every other brand-scoped model. */
    brand: { type: String, default: () => defaultBrand(), index: true },
    lead_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    /** Set when the task came out of a specific thread (a question raised on one
     *  conversation, a follow-up promised in one channel). Optional — a task can
     *  be about the business rather than any one thread. */
    conversation_id: { type: Schema.Types.ObjectId, ref: 'Conversation' },

    kind: { type: String, enum: LEAD_TASK_KINDS, default: 'followup', index: true },
    title: { type: String, required: true },
    /** Longer body: the brief for a send, the agenda for a call. */
    detail: String,

    owner: { type: String, enum: LEAD_TASK_OWNERS, default: 'operator', index: true },
    status: { type: String, enum: LEAD_TASK_STATUSES, default: 'open', index: true },

    /** When this is expected to happen. Null = "sometime", which still shows in
     *  the queue but never fires a reminder. */
    due_at: { type: Date, index: true },
    /** Suggested channel for the reachout — bare String to match Message.channel's
     *  widened type (whatsapp | instagram | email | voice | call | meeting | …). */
    channel: String,
    priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },

    /** 'agent' when the agent raised it, otherwise the OpsActor label
     *  ('ops:alex', 'telegram:12345'). */
    created_by: { type: String, default: 'agent' },
    source: { type: String, enum: ['manual', 'agent', 'rule'], default: 'manual' },

    /** `kind: 'question'` only — the agent asking the operator something it
     *  cannot answer itself, and the answer coming back.
     *
     *  `blocking: true` means the agent has stopped on this lead until it is
     *  answered; answering it hands the lead back to the agent and re-arms
     *  outreach (see src/manual/questions.ts). A non-blocking question is
     *  informational — worth knowing, but the agent carries on. */
    question: {
      body: String,
      /** Optional quick-reply choices. Rendered as one-tap buttons in the
       *  console; Telegram lists them as text next to the `/answer <id>` hint
       *  (no inline keyboard yet — the answer arrives as a command, not a
       *  callback). */
      options: { type: [String], default: undefined },
      answer: String,
      answered_at: Date,
      answered_by: String,
      blocking: { type: Boolean, default: false },
      /** What answering this question should DO, beyond recording the answer.
       *
       *  Some questions are worth asking precisely because the system got
       *  something wrong and the answer can fix it — "did the meeting actually
       *  happen?" should be able to undo a wrong no-show, not just leave a note
       *  next to it. Without this, the operator answers and then has to go and
       *  correct the record by hand, which is the busywork this feature exists
       *  to remove.
       *
       *  `kind` names a handler in src/manual/question-actions.ts (a NAME, not a
       *  function — this has to survive a round trip through Mongo).
       *  `affirmative` is the exact option text that triggers it: the action
       *  fires only on an unambiguous tap, never on free text the operator
       *  typed, because guessing intent from prose is how an automated system
       *  does the wrong thing confidently. */
      on_answer: {
        kind: String,
        affirmative: String,
        payload: { type: Schema.Types.Mixed },
        ran_at: Date,
        result: String,
      },
    },

    /** The message this task will actually SEND, when there is one.
     *
     *  A follow-up task used to be a note to self: "WhatsApp Rakesh Tuesday".
     *  When Tuesday came you still had to open the lead, remember the context
     *  and write the thing — which is exactly the moment a follow-up dies. A
     *  task can now carry a real `Message` draft (created through the same
     *  compose/draft spine an agent touch uses, `approval.status: 'pending'`),
     *  so the reminder arrives with the copy attached and the only remaining
     *  action is Send, Edit or Hold.
     *
     *  It is a REFERENCE, not a copy: the draft stays a first-class Message, so
     *  editing it, approving it and dispatching it all go through the existing
     *  paths with the existing guards. Nothing here can put text on the wire. */
    draft_message_id: { type: Schema.Types.ObjectId, ref: 'Message' },

    /** Whether the agent may send `draft_message_id` for you if this task goes stale.
     *
     *  'allow'  — the escalation ladder may send it after the configured grace
     *             (warn first, then send). The default for agent-drafted
     *             follow-ups on channels the agent is allowed to send on.
     *  'hold'   — you tapped Hold: due_at moved out, ladder re-arms at the new
     *             time. Distinct from 'never' because a hold is temporary and
     *             is capped (`escalation.holds`).
     *  'never'  — this one is yours, permanently. Set explicitly by you, or by
     *             the system when the stage is guarded (price talk, a strained
     *             relationship) or the channel is operator-only. Never silently
     *             upgraded back to 'allow'.
     *
     *  Absent behaves as 'never'. Fail-closed HERE is right, and is the opposite
     *  of `outreach_control`'s fail-open: an unset ownership field means "carry
     *  on as before", but an unset send permission must never be read as
     *  consent to send. */
    auto_send: { type: String, enum: ['allow', 'hold', 'never'] },

    /** Escalation-ladder bookkeeping for a stale task. Additive/default-safe:
     *  a row with none of these has simply never gone stale.
     *
     *  Mirrors `reminders` above in shape and in discipline — every stamp is
     *  written only AFTER the corresponding message actually left, so a Telegram
     *  outage leaves the task un-warned and the next sweep retries rather than
     *  silently burning a rung of the ladder. */
    escalation: {
      /** Last "you haven't done this — the agent will send it at X" warning. */
      warned_at: Date,
      warn_count: { type: Number, default: 0 },
      /** When the ladder intends to send, quoted verbatim in the warning so the
       *  deadline you were shown is the deadline that fires. */
      auto_send_at: Date,
      /** Hold taps so far. Capped by config so "remind me tomorrow" forever
       *  can't quietly become "never sent". */
      holds: { type: Number, default: 0 },
      last_hold_at: Date,
      /** Set when the ladder actually dispatched. Terminal — the task closes. */
      auto_sent_at: Date,
      /** Why an eligible-looking task was NOT auto-sent ('guarded_stage',
       *  'operator_only_channel', 'no_draft', 'suppressed', …). Shown in the
       *  console so "why is this still sitting here" always has an answer. */
      blocked_reason: String,
      /** One final "still not actioned, and I will not send this myself" alert,
       *  so a permanently-blocked task nags once and then goes quiet. */
      final_alerted_at: Date,
    },

    completed_at: Date,
    completed_by: String,
    /** Free-form result label — mirrors the manual-touch outcome vocabulary so a
     *  task closed by logging a touch inherits that touch's outcome verbatim. */
    outcome: String,
    outcome_note: String,
    /** The manual-touch Message that closed this task, when one did. Lets the UI
     *  jump from "called them Friday ✓" straight to what was said. */
    touch_message_id: { type: Schema.Types.ObjectId, ref: 'Message' },

    snoozed_until: Date,

    /** Reminder bookkeeping for the due-task sweep. Additive/default-safe: a row
     *  with none of these behaves exactly as never-notified. `notified_for` holds
     *  the due_at the last reminder was sent FOR, so rescheduling a task (or a
     *  snooze) re-arms the reminder without a separate reset step. */
    reminders: {
      notified_at: Date,
      notified_for: Date,
      notify_count: { type: Number, default: 0 },
      overdue_notified_on: String, // YYYY-MM-DD in the business timezone
    },

    /** Optional idempotency key so a repeating producer (the agent asking the
     *  same question, a rule re-firing) doesn't stack duplicates. Enforced by the
     *  partial-unique index below, which applies only to OPEN rows — a closed
     *  task must never block the same question being asked again later. */
    dedupe_key: { type: String, index: true },
  },
  { timestamps: true },
);

// The "my outreach" queue: open items for one owner, soonest first. Fronted by
// brand like every other operational read.
LeadTaskSchema.index({ brand: 1, owner: 1, status: 1, due_at: 1 });
// Per-lead panel: everything open on this lead.
LeadTaskSchema.index({ brand: 1, lead_id: 1, status: 1, due_at: 1 });
// The reminder sweep scans due open rows across owners.
LeadTaskSchema.index({ brand: 1, status: 1, due_at: 1 });
// The escalation sweep scans only tasks that CAN be sent for you — an operator
// task with a draft attached and permission granted. Without `auto_send` in the
// key this degenerates into the reminder sweep's scan plus a full filter pass.
LeadTaskSchema.index({ brand: 1, status: 1, auto_send: 1, due_at: 1 });
// Idempotent producers — one OPEN row per key, closed rows exempt (see above).
LeadTaskSchema.index(
  { brand: 1, dedupe_key: 1 },
  { unique: true, partialFilterExpression: { status: 'open', dedupe_key: { $type: 'string' } } },
);

attachBrandGuard(LeadTaskSchema, 'LeadTask');

export type LeadTaskDoc = InferSchemaType<typeof LeadTaskSchema>;
export const LeadTask: Model<LeadTaskDoc> = model<LeadTaskDoc>('LeadTask', LeadTaskSchema);
