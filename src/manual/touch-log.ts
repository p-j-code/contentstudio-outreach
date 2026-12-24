/**
 * Manual touch logging — "I reached out; here is what happened."
 *
 * THE POINT OF THIS FILE. Everything the agent knows about a lead, it did itself. The
 * moment the operator calls someone, replies from their own phone, or meets them
 * at an expo, the system's picture of that relationship goes stale and stays
 * stale. This is the write path that closes that gap.
 *
 * A logged touch is stored as a REAL `Message` document, in the lead's real
 * conversation, on the same timeline as everything the agent sent. That is a
 * deliberate design choice with a large payoff: thread view, reply detection
 * (`detectReplyOrAdvance`), conversation scoring, deal-weight recalculation and
 * the funnel all read `Message` — so a manual touch participates in every one of
 * them for free, with no reader changes. The alternative (a private
 * ManualTouch collection) would have kept the operator's work invisible to the
 * very machinery that decides what happens next.
 *
 * WHAT MAKES IT DISTINGUISHABLE. Three markers, all additive:
 *   - `source: 'manual'` (already in the Message enum),
 *   - `sent_manually: true` on outbound (the `/shadow sent` precedent),
 *   - `outreach_metadata.manual_touch` — the structured record: who logged it,
 *     when it actually happened (as opposed to when it was typed up), the
 *     outcome, and any pasted transcript.
 * Nothing infers "The agent sent this" from a manual row, because `variant_label` is
 * deliberately left unset — which also keeps operator copy out of the bandit,
 * exactly as `ops/compose.ts` does.
 *
 * IT NEVER SENDS. This module records something that ALREADY happened out of
 * band. There is no adapter call and no dispatch here. The one exception is
 * explicit and opt-in: `let_agent_reply` on an inbound hands the message to
 * `handleInbound()` — the same entry point a real webhook uses — so the agent
 * drafts a reply through the normal approval spine.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { Conversation } from '../db/models/conversation.js';
import { Account } from '../db/models/account.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { ensurePrimaryContactId } from '../conversation/contact-resolver.js';
import { selectAccount } from '../engagement/account-selector.js';
import { enqueue } from '../jobs/queue.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';
import { applyFindings, isEmptyFindings, type FindingsApplication, type TouchFindings } from './findings.js';
import { suggestNextStep, type NextStepSuggestion } from './next-step.js';
import { leadReach } from './channel-reach.js';
import { createTask } from './tasks.js';
import type { LeadTaskKind, LeadTaskOwner } from '../db/models/lead-task.js';

const log = createLogger('manual:touch-log');

/**
 * Channels a human can actually reach someone on. A superset of the agent's
 * dispatch channels: `call` (a human phone call — distinct from `voice`, which
 * is the AI voice agent), `meeting` and `walk_in` have no adapter and never
 * will, but they are real touches and belong on the timeline.
 */
export const MANUAL_TOUCH_CHANNELS = [
  'whatsapp',
  'instagram',
  'email',
  'call',
  'sms',
  'meeting',
  'walk_in',
  'linkedin',
  'other',
] as const;
export type ManualTouchChannel = (typeof MANUAL_TOUCH_CHANNELS)[number];

/**
 * What came of the touch. Deliberately coarse — this is a dropdown the operator
 * taps on their phone between calls, not a taxonomy. `outcome_note` carries the
 * nuance.
 */
export const MANUAL_TOUCH_OUTCOMES = [
  'no_answer',
  'reached',
  'interested',
  'not_interested',
  'callback_requested',
  'meeting_set',
  'asked_for_info',
  'price_objection',
  'wrong_contact',
  'do_not_contact',
  'other',
] as const;
export type ManualTouchOutcome = (typeof MANUAL_TOUCH_OUTCOMES)[number];

/**
 * Pipeline stages a manual log is allowed to set directly.
 *
 * The excluded stages (`demo_booked`, `demo_done`, `no_show`, `won`, and the
 * whole post-won lifecycle) each have a single atomic CAS writer that also
 * stamps timestamps and fires side effects — `advanceLeadToWon` stamps
 * `won_at` + `revenue_inr` from the Razorpay payload, `bookSlotForLead` writes
 * the calendar. Letting a text field set those would produce a lead in a
 * terminal stage with none of the evidence that stage's readers expect. Booking
 * a demo or recording a win stays with the flows that own them.
 */
export const MANUAL_SETTABLE_STAGES = [
  'cold',
  'touched',
  'engaged',
  'negotiating',
  'verbal_yes',
  'lost',
  'parked',
  'do_not_contact',
] as const;
export type ManualSettableStage = (typeof MANUAL_SETTABLE_STAGES)[number];

/** Clock skew tolerated on `occurred_at` — a phone a few minutes fast is not an error. */
const FUTURE_SKEW_MS = 5 * 60_000;
const MAX_BODY_LENGTH = 20_000;

export interface LogManualTouchInput {
  brand: string;
  lead_id: string;
  channel: ManualTouchChannel;
  /** 'outbound' = I contacted them. 'inbound' = they contacted me (and I'm
   *  typing up what they said). */
  direction: 'outbound' | 'inbound';
  /** What was said. For a call this is the operator's summary or a pasted
   *  transcript; for a DM it is the pasted text. */
  body: string;
  /** When it ACTUALLY happened. Defaults to now — the common case is logging
   *  immediately, but a call remembered at the end of the day must not land on
   *  the timeline in the wrong order. */
  occurred_at?: string;
  outcome?: ManualTouchOutcome;
  outcome_note?: string;
  /** Advance the lead's stage in the same action. See MANUAL_SETTABLE_STAGES. */
  set_stage?: ManualSettableStage;
  /** Route an inbound through the agent so it drafts a reply. Opt-in: the usual
   *  case for a typed-up conversation is that the operator already answered. */
  let_agent_reply?: boolean;
  /** Append this touch to the lead's in-flight sequence so reply detection and
   *  the touch trail account for it. Default true. */
  credit_sequence?: boolean;
  /** Which thread this belongs to. Defaults to the lead's primary-contact
   *  conversation for the channel. */
  conversation_id?: string;

  /** What you LEARNED, as opposed to what was said. Applied to the lead record
   *  and summarised into an operator briefing the planner reads — see
   *  findings.ts, which owns every rule about what may overwrite what. */
  findings?: TouchFindings;

  /**
   * The next step, created atomically with the touch.
   *
   * Optional, but the console always sends one, because a touch with no
   * successor is how a lead dies quietly. `suggestNextStep()` pre-fills this
   * from the outcome; the operator confirms or edits it. Passing nothing keeps
   * the old behaviour exactly — log and stop.
   */
  next_step?: {
    title?: string;
    kind?: LeadTaskKind;
    owner?: LeadTaskOwner;
    channel?: string;
    due_at?: string;
    detail?: string;
    priority?: 'low' | 'normal' | 'high';
    /** Let the agent send this for you if it goes stale. Re-validated at send time by
     *  escalation.ts — this is a request, not a grant. */
    auto_send?: 'allow' | 'never';
  };

  /** Close this task with the touch (the reachout you were reminded about is
   *  the reachout you just did). Inherits the touch's outcome verbatim. */
  completes_task_id?: string;
}

export interface ManualTouchView {
  message_id: string;
  conversation_id: string;
  lead_id: string;
  channel: string;
  direction: 'outbound' | 'inbound';
  occurred_at: string;
  outcome: string | null;
  stage_set: string | null;
  /** Set when `let_agent_reply` produced a draft awaiting approval. */
  draft_id?: string;
  sequence_credited: boolean;
  /** What the findings block changed on the lead, and what it refused to
   *  overwrite. Absent when no findings were supplied. */
  findings?: FindingsApplication;
  /** The task created as the next step, when one was asked for. */
  next_task_id?: string;
  /** What the system WOULD have suggested — returned even when a next step was
   *  created, so Telegram (which cannot pre-fill a form) can offer it as a
   *  one-tap follow-up card after the fact. */
  suggested_next?: NextStepSuggestion;
}

function parseOccurredAt(raw: string | undefined): { ok: true; at: Date } | { ok: false; reason: string } {
  if (!raw) return { ok: true, at: new Date() };
  const at = new Date(raw);
  if (isNaN(at.getTime())) return { ok: false, reason: 'occurred_at is not a valid date' };
  if (at.getTime() > Date.now() + FUTURE_SKEW_MS) {
    return { ok: false, reason: 'occurred_at is in the future — log a touch after it happens, or set a task instead' };
  }
  return { ok: true, at };
}

/**
 * The account this touch is attributed to. `Message.account_id` is required, and
 * a manual touch may well be on a channel with no configured account at all (a
 * call from the operator's own phone, a meeting). Prefer the lead's real
 * selection, fall back to any account on the brand purely so the row can exist —
 * the attribution is cosmetic for a manual row, which never dispatches.
 */
async function resolveAccountId(
  brand: string,
  leadId: Types.ObjectId,
  channel: string,
): Promise<Types.ObjectId | null> {
  try {
    const selection = await selectAccount({ lead_id: leadId, channel, honor_sticky: true, brand });
    if (selection) return selection.account._id as Types.ObjectId;
  } catch (err) {
    log.debug({ err: (err as Error).message, channel }, 'selectAccount failed for manual touch — falling back');
  }
  const anyForChannel = await Account.findOne(withBrand(brand, { channel })).select('_id').lean();
  if (anyForChannel) return anyForChannel._id as Types.ObjectId;
  const anyAtAll = await Account.findOne(withBrand(brand, {})).select('_id').lean();
  return anyAtAll ? (anyAtAll._id as Types.ObjectId) : null;
}

/** Numeric Telegram user id, when the actor is a Telegram operator. */
function telegramUserId(actor: OpsActor): number | undefined {
  if (actor.kind !== 'telegram') return undefined;
  const n = Number(actor.id);
  return Number.isFinite(n) ? n : undefined;
}

export async function logManualTouch(
  input: LogManualTouchInput,
  actor: OpsActor,
): Promise<OpsResult<ManualTouchView>> {
  const brand = input.brand || defaultBrand();

  const body = input.body?.trim() ?? '';
  if (!body) return opsFail('invalid', 'body cannot be empty — record what was said');
  if (body.length > MAX_BODY_LENGTH) return opsFail('invalid', `body exceeds ${MAX_BODY_LENGTH} characters`);
  if (!Types.ObjectId.isValid(input.lead_id)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  if (!(MANUAL_TOUCH_CHANNELS as readonly string[]).includes(input.channel)) {
    return opsFail('invalid', `channel must be one of ${MANUAL_TOUCH_CHANNELS.join(', ')}`);
  }
  if (input.direction !== 'inbound' && input.direction !== 'outbound') {
    return opsFail('invalid', "direction must be 'inbound' or 'outbound'");
  }
  if (input.outcome && !(MANUAL_TOUCH_OUTCOMES as readonly string[]).includes(input.outcome)) {
    return opsFail('invalid', `outcome must be one of ${MANUAL_TOUCH_OUTCOMES.join(', ')}`);
  }
  if (input.set_stage && !(MANUAL_SETTABLE_STAGES as readonly string[]).includes(input.set_stage)) {
    return opsFail(
      'invalid',
      `stage must be one of ${MANUAL_SETTABLE_STAGES.join(', ')} — booked demos and wins are set by the flows that own them`,
    );
  }

  const occurred = parseOccurredAt(input.occurred_at);
  if (!occurred.ok) return opsFail('invalid', occurred.reason);
  const occurredAt = occurred.at;

  // A next step is by definition in the future — the mirror image of
  // `occurred_at`, which must be in the past. Validated here, before anything is
  // written, so a typo can't leave a touch recorded with a task that never
  // materialised.
  if (input.next_step?.due_at) {
    const due = new Date(input.next_step.due_at);
    if (isNaN(due.getTime())) return opsFail('invalid', 'next_step.due_at is not a valid date');
  }

  const lead = (await Lead.findOne(
    withBrand(brand, { _id: new Types.ObjectId(input.lead_id), deleted_at: null }),
  )) as HydratedDocument<LeadDoc> | null;
  if (!lead) return opsFail('not_found', 'lead not found');

  const manualRecord = {
    logged_by: actor.label,
    logged_at: new Date(),
    occurred_at: occurredAt,
    medium: input.channel,
    ...(input.outcome && { outcome: input.outcome }),
    ...(input.outcome_note?.trim() && { outcome_note: input.outcome_note.trim().slice(0, 2000) }),
  };

  // --- Path A: hand an inbound to the agent so it drafts a reply -------------
  // Delegating to handleInbound (rather than creating the row here and then
  // asking the agent to look at it) keeps exactly ONE Message per inbound: that
  // function persists the message itself as its idempotency claim. We stamp the
  // manual provenance onto the row it created.
  if (input.direction === 'inbound' && input.let_agent_reply) {
    const delegated = await delegateToAgent(brand, lead, input.channel, body, occurredAt, manualRecord);
    if (!delegated.ok) return delegated;
    await applySideEffects(brand, lead, input, occurredAt, delegated.data.message_id);
    const enrichedA = await applyLearnings(brand, lead, input, occurredAt, actor, delegated.data.message_id);
    return opsOk({ ...delegated.data, ...enrichedA });
  }

  // --- Path B: record it, full stop -----------------------------------------
  const conversationId = await resolveConversationId(brand, lead, input);
  if (!conversationId.ok) return conversationId;

  const accountId = await resolveAccountId(brand, lead._id as Types.ObjectId, input.channel);
  if (!accountId) {
    return opsFail(
      'conflict',
      'no account exists on this brand to attribute the touch to — add one in accounts.yaml',
    );
  }

  const tgUser = telegramUserId(actor);
  const message = await Message.create({
    conversation_id: conversationId.data,
    lead_id: lead._id,
    account_id: accountId,
    brand,
    channel: input.channel,
    direction: input.direction,
    body,
    source: 'manual',
    // Outbound manual touches are, by definition, already delivered — the human
    // did it. Recording them as 'sent' with the real send time is what makes
    // them count as touches everywhere `approval.status === 'sent'` is the test
    // for "this actually reached someone".
    ...(input.direction === 'outbound' && {
      approval: { mode: 'review', status: 'sent', approver_action_at: manualRecord.logged_at },
      sent_at: occurredAt,
      sent_manually: true,
      sent_manually_at: manualRecord.logged_at,
      ...(tgUser !== undefined && { sent_manually_by: tgUser }),
    }),
    outreach_metadata: {
      manual_touch: manualRecord,
      // NOT cold_outbound: the channel caps pace AUTONOMOUS prospecting. A human
      // reaching out on their own initiative is not something the agent's daily
      // budget should be debited for, and inflating that counter would silently
      // throttle the agent's own sends.
      ops_actor: actor.label,
    },
  });

  log.info(
    {
      message_id: String(message._id),
      lead_id: String(lead._id),
      brand,
      channel: input.channel,
      direction: input.direction,
      outcome: input.outcome,
      actor: actor.label,
    },
    'Manual touch logged',
  );

  const credited = await applySideEffects(brand, lead, input, occurredAt, String(message._id));
  const enriched = await applyLearnings(brand, lead, input, occurredAt, actor, String(message._id));

  return opsOk({
    message_id: String(message._id),
    conversation_id: String(conversationId.data),
    lead_id: String(lead._id),
    channel: input.channel,
    direction: input.direction,
    occurred_at: occurredAt.toISOString(),
    outcome: input.outcome ?? null,
    stage_set: input.set_stage ?? null,
    sequence_credited: credited,
    ...enriched,
  });
}

/**
 * The half of a touch that is about the FUTURE: what we now know, what happens
 * next, and which reminder this touch just answered.
 *
 * Runs after the Message row exists and is deliberately NON-FATAL throughout. The
 * touch is the thing of value and it is already persisted; a findings write that
 * trips a validator, or a task creation that loses a dedupe race, must not turn
 * a successful "I called them and here is what they said" into an error the
 * operator has to retype. Every failure is logged and reported back in the view
 * rather than thrown.
 *
 * Order matters: findings are applied FIRST so the next-step suggestion can see
 * the channel we just discovered and the preference they just stated. Suggesting
 * "email them" and only then recording "they said never email" would be the
 * wrong way round, and would be visible to the operator as an obviously stale
 * suggestion.
 */
async function applyLearnings(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  input: LogManualTouchInput,
  occurredAt: Date,
  actor: OpsActor,
  messageId: string,
): Promise<Partial<ManualTouchView>> {
  const out: Partial<ManualTouchView> = {};

  if (input.findings && !isEmptyFindings(input.findings)) {
    try {
      const applied = await applyFindings(brand, lead, input.findings, actor, occurredAt);
      if (applied.ok) {
        out.findings = applied.data;
      } else {
        // A rejected findings block is reported, not thrown: the touch is
        // already on the timeline and re-typing it because a phone number
        // failed a regex would be the worst possible trade.
        out.findings = { applied: [], skipped: [], briefing: null };
        log.warn({ lead_id: String(lead._id), reason: applied.reason }, 'Findings rejected — touch kept');
      }
    } catch (err) {
      log.warn({ err: (err as Error).message, lead_id: String(lead._id) }, 'Findings apply failed (non-fatal)');
    }
  }

  // Close the reminder this touch answers. Best-effort and idempotent: an
  // already-closed task is a conflict, not a problem — it means you logged the
  // same call twice or closed it from Telegram first.
  if (input.completes_task_id) {
    try {
      const { completeTask } = await import('./tasks.js');
      await completeTask(
        brand,
        input.completes_task_id,
        {
          ...(input.outcome && { outcome: input.outcome }),
          ...(input.outcome_note?.trim() && { outcome_note: input.outcome_note.trim() }),
          touch_message_id: messageId,
        },
        actor,
      );
    } catch (err) {
      log.warn({ err: (err as Error).message, task_id: input.completes_task_id }, 'Task completion failed (non-fatal)');
    }
  }

  // Re-read reachability AFTER findings so a number discovered on this very call
  // is a candidate for the next step.
  const reach = await leadReach(brand, String(lead._id), occurredAt).catch(() => null);

  const suggestion = suggestNextStep({
    business_name: (lead as { business_name?: string }).business_name ?? null,
    outcome: input.outcome ?? null,
    channel: input.channel,
    pipeline_stage: input.set_stage ?? ((lead as { pipeline_stage?: string }).pipeline_stage ?? null),
    reach,
    direction: input.direction,
  });
  out.suggested_next = suggestion;

  if (input.next_step) {
    const ns = input.next_step;
    const dueAt =
      ns.due_at ?? new Date(occurredAt.getTime() + suggestion.due_in_hours * 3_600_000).toISOString();
    try {
      const created = await createTask(
        {
          brand,
          lead_id: String(lead._id),
          title: ns.title?.trim() || suggestion.title,
          kind: ns.kind ?? suggestion.kind,
          owner: ns.owner ?? suggestion.owner,
          due_at: dueAt,
          ...(((ns.channel ?? suggestion.channel) ?? undefined) && {
            channel: (ns.channel ?? suggestion.channel) as string,
          }),
          ...(ns.detail?.trim() && { detail: ns.detail.trim() }),
          priority: ns.priority ?? 'normal',
          auto_send: ns.auto_send ?? suggestion.auto_send,
          source: 'manual',
        },
        actor,
      );
      if (created.ok) out.next_task_id = created.data.id;
      else log.warn({ lead_id: String(lead._id), reason: created.reason }, 'Next-step task rejected — touch kept');
    } catch (err) {
      log.warn({ err: (err as Error).message, lead_id: String(lead._id) }, 'Next-step task failed (non-fatal)');
    }
  }

  return out;
}

async function resolveConversationId(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  input: LogManualTouchInput,
): Promise<OpsResult<Types.ObjectId>> {
  if (input.conversation_id) {
    if (!Types.ObjectId.isValid(input.conversation_id)) {
      return opsFail('invalid', 'conversation id is not a valid ObjectId');
    }
    const conv = await Conversation.findOne(
      withBrand(brand, { _id: new Types.ObjectId(input.conversation_id) }),
    )
      .select('_id lead_id')
      .lean();
    if (!conv) return opsFail('not_found', 'conversation not found');
    if (String((conv as { lead_id: Types.ObjectId }).lead_id) !== String(lead._id)) {
      return opsFail('invalid', 'conversation belongs to a different lead');
    }
    return opsOk(conv._id as Types.ObjectId);
  }

  // Same upsert shape the touch-runner and the composer use, so a manual touch
  // lands in the thread the operator already sees rather than a parallel one.
  const primaryContactId = await ensurePrimaryContactId(lead);
  const conv = await Conversation.findOneAndUpdate(
    withBrand(brand, { contact_id: primaryContactId, channel: input.channel }),
    {
      $setOnInsert: {
        lead_id: lead._id,
        contact_id: primaryContactId,
        channel: input.channel,
        brand,
        started_at: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  return opsOk(conv._id as Types.ObjectId);
}

/**
 * Route a typed-up inbound through the real inbound entry point, then stamp the
 * manual provenance on the Message it persisted.
 */
async function delegateToAgent(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  channel: string,
  body: string,
  occurredAt: Date,
  manualRecord: Record<string, unknown>,
): Promise<OpsResult<ManualTouchView>> {
  const from = identifierFor(lead, channel);
  if (!from) {
    return opsFail(
      'invalid',
      `this lead has no ${channel} identifier, so the agent cannot resolve the sender — log it without "let the agent reply", or add the contact detail first`,
    );
  }

  // Dynamic import: orchestrator.ts is a large module with its own import graph;
  // loading it lazily keeps this module usable from Telegram command contexts
  // without dragging the planner in at startup.
  const { handleInbound } = await import('../conversation/orchestrator.js');
  const result = await handleInbound({
    from,
    body,
    channel,
    account_id: '',
    raw: { manual_log: true, logged_for_brand: brand },
    received_at: occurredAt,
  });

  if (result.status === 'blocked') {
    return opsFail('conflict', 'no account available to reply from — the inbound was not recorded');
  }

  const messageId = result.inbound_message_id;
  await Message.updateOne(
    { _id: new Types.ObjectId(messageId) },
    { $set: { source: 'manual', 'outreach_metadata.manual_touch': manualRecord, sent_at: occurredAt } },
  );

  const message = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(messageId) }))
    .select('conversation_id')
    .lean();

  log.info(
    { message_id: messageId, lead_id: String(lead._id), status: result.status, channel },
    'Manual inbound logged and handed to the agent',
  );

  return opsOk({
    message_id: messageId,
    conversation_id: String((message as { conversation_id?: Types.ObjectId } | null)?.conversation_id ?? ''),
    lead_id: String(lead._id),
    channel,
    direction: 'inbound',
    occurred_at: occurredAt.toISOString(),
    outcome: (manualRecord['outcome'] as string) ?? null,
    stage_set: null,
    ...(result.status === 'completed' && result.draft_id ? { draft_id: result.draft_id } : {}),
    sequence_credited: false,
  });
}

/** The address/handle the agent would recognise this lead by on a channel. */
function identifierFor(lead: HydratedDocument<LeadDoc>, channel: string): string | null {
  const channels = (lead as { channels?: Record<string, unknown> }).channels ?? {};
  if (channel === 'whatsapp' || channel === 'sms' || channel === 'call') {
    return ((channels['whatsapp'] as { number?: string } | undefined)?.number ?? null) || null;
  }
  if (channel === 'instagram') {
    const ig = channels['instagram'] as { igsid?: string; handle?: string } | undefined;
    return ig?.igsid || ig?.handle || null;
  }
  if (channel === 'email') {
    return ((channels['email'] as { address?: string } | undefined)?.address ?? null) || null;
  }
  return null;
}

/**
 * Everything a logged touch implies beyond the row itself: stage, cold-touch
 * bookkeeping, sequence credit and a deal-weight recalc.
 *
 * All of it is best-effort. A failure here must never lose the operator's typed
 * record of a real conversation — that record is the thing of value.
 */
async function applySideEffects(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  input: LogManualTouchInput,
  occurredAt: Date,
  messageId: string,
): Promise<boolean> {
  const set: Record<string, unknown> = {};
  const inc: Record<string, number> = {};

  if (input.set_stage) set['pipeline_stage'] = input.set_stage;

  if (input.direction === 'outbound') {
    // "We have contacted this business" — the flag discovery dedup and outreach
    // seeding read. A human touch counts; not stamping it would let the agent
    // cold-open a business the operator spoke to yesterday.
    if (!(lead as { cold_touched_at?: Date }).cold_touched_at) set['cold_touched_at'] = occurredAt;
    inc['cold_touch_count'] = 1;
  }

  if (Object.keys(set).length > 0 || Object.keys(inc).length > 0) {
    await Lead.updateOne(withBrand(brand, { _id: lead._id }), {
      ...(Object.keys(set).length > 0 && { $set: set }),
      ...(Object.keys(inc).length > 0 && { $inc: inc }),
    }).catch((err: Error) => log.warn({ err: err.message }, 'Manual-touch lead update failed (non-fatal)'));
  }

  let credited = false;
  if (input.credit_sequence !== false) {
    credited = await creditSequence(brand, lead._id as Types.ObjectId, input, occurredAt, messageId);
  }

  // An "interested" call or a price objection genuinely changes how hot a lead
  // is; let the normal recalc decide by how much.
  enqueue('analytics', { kind: 'deal_weight_recalc', target_id: String(lead._id), brand }).catch((err: Error) =>
    log.debug({ err: err.message }, 'deal_weight_recalc enqueue skipped'),
  );

  return credited;
}

/**
 * Append the touch to the lead's in-flight sequence.
 *
 * `current_step` is deliberately NOT incremented: the strategy's own step
 * counter must keep meaning "how many of MY steps have I sent", or the sequence
 * would skip a planned touch because a human happened to call. What this does
 * change is `last_touch_at`, which is exactly right — `detectReplyOrAdvance`
 * measures replies since the last time anyone contacted them, and a human call
 * resets that clock as surely as an automated one.
 *
 * `variant_label` is unset on a manual message, which makes
 * `creditReplyToLastTouch` return early — a reply earned by a human call must
 * never be credited to a bandit arm nobody played.
 */
async function creditSequence(
  brand: string,
  leadId: Types.ObjectId,
  input: LogManualTouchInput,
  occurredAt: Date,
  messageId: string,
): Promise<boolean> {
  if (input.direction !== 'outbound') return false;
  try {
    const seq = await OutreachSequence.findOne(withBrand(brand, { lead_id: leadId, status: 'active' }))
      .select('_id current_step')
      .lean();
    if (!seq) return false;
    await OutreachSequence.updateOne(
      { _id: seq._id },
      {
        $push: {
          touches: {
            step: (seq as { current_step?: number }).current_step ?? 0,
            channel: input.channel,
            message_id: new Types.ObjectId(messageId),
            sent_at: occurredAt,
            approval_status: 'sent',
            body_preview: input.body.slice(0, 200),
            angle: 'manual',
          },
        },
        $set: { last_touch_at: occurredAt },
      },
    );
    return true;
  } catch (err) {
    log.warn({ err: (err as Error).message, lead_id: String(leadId) }, 'Sequence credit failed (non-fatal)');
    return false;
  }
}
