/**
 * The channel ladder — "they've gone quiet on WhatsApp; try Instagram."
 *
 * ── What was missing ───────────────────────────────────────────────────────
 * `outreach/channel-selector.ts` picks a channel for the AGENT's own sequence,
 * inside one strategy, from a step's `channel_priority`. Nothing anywhere asked
 * the question an operator asks constantly: this lead has now been silent on the
 * channel we're using for a week — is there another door?
 *
 * Without it, silence on one channel reads as silence, full stop. A baker who
 * never opens email but answers Instagram within the hour looks identical to one
 * who is simply not interested, and both get filed the same way.
 *
 * ── The design, and the one decision that shapes it ────────────────────────
 * The ladder is CONFIG, not a model. `manual_outreach.channel_ladder.rungs` is
 * an ordered list with a silence threshold per rung, so "why did we DM them" has
 * a deterministic answer you can read in a YAML file and change in one line. A
 * planner-chosen channel would adapt better and be impossible to debug at the
 * moment you most need to — when a customer asks why they got a phone call.
 *
 * The FIRST switch on each lead is a question the operator answers. After that
 * lead's ladder is confirmed, it hops on its own. That split is the whole
 * safety argument: the failure mode of automated channel escalation is not
 * being wrong on average, it is cold-calling the one person who explicitly
 * asked to be emailed — and that person is exactly who the operator recognises
 * on sight in a confirmation prompt.
 *
 * ── What it never does ─────────────────────────────────────────────────────
 * It does not send. A switch produces a TASK on the new channel (owned per
 * `stage-policy`), which then flows through the ordinary reminder and
 * escalation ladders like any other. Every rule about who may send what stays
 * in one place, in escalation.ts, rather than being partly re-implemented here.
 */

import { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { LeadTask } from '../db/models/lead-task.js';
import { withBrand } from '../db/brand-scope.js';
import { leadReach, type ChannelReach, type LeadReach } from './channel-reach.js';
import { channelLadderPolicy, type ChannelLadderPolicy } from './manual-config.js';
import { suggestOwnerForStage } from './stage-policy.js';
import { createTask } from './tasks.js';
import { askOperator } from './questions.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';

const log = createLogger('manual:channel-ladder');

const DAY_MS = 86_400_000;
/** How long a declined switch suppresses re-asking on that lead. A question you
 *  answered "no" to on Monday and are asked again on Tuesday is not a question,
 *  it is nagging, and it teaches the operator to ignore the card. */
const DECLINE_COOLDOWN_DAYS = 10;

export interface LadderDecision {
  /** Channel to move to, or null when nothing should change. */
  to: string | null;
  from: string | null;
  /** Plain-language justification, shown verbatim to the operator. */
  reason: string;
  /** Set when the ladder is finished with this lead — no rung is left. */
  exhausted: boolean;
}

interface LadderState {
  confirmed_at?: Date;
  confirmed_by?: string;
  current_channel?: string;
  stopped_at?: Date;
  stopped_reason?: string;
  pending_task_id?: Types.ObjectId;
  history?: { at?: Date; from?: string; to?: string; reason?: string; by?: string; confirmed?: boolean }[];
}

interface LeadBits {
  _id: Types.ObjectId;
  business_name?: string;
  pipeline_stage?: string;
  outreach_control?: { ladder?: LadderState } | null;
}

function ladderOf(lead: LeadBits): LadderState {
  return (lead.outreach_control?.ladder ?? {}) as LadderState;
}

/**
 * Decide the next rung for one lead.
 *
 * Pure given a reach snapshot — no I/O — so the console can show the operator
 * exactly what the sweep would do without waiting for the sweep, and a test can
 * exercise every branch with a hand-built reach object.
 *
 * The ordering of the guards below is the policy, and each one is a distinct
 * "no" with a distinct reason:
 *   they replied recently        → the conversation is live; changing channel
 *                                  mid-conversation is disorienting, not helpful
 *   current channel not silent   → too early
 *   nothing usable left          → exhausted, say so rather than looping
 */
export function decideNextChannel(
  reach: LeadReach,
  ladder: LadderState,
  policy: ChannelLadderPolicy = channelLadderPolicy(),
  now = new Date(),
): LadderDecision {
  const from = ladder.current_channel ?? reach.active_channel ?? null;

  // 1. If their last message is newer than our last outbound, we owe THEM a
  //    reply. The problem is not the channel.
  if (reach.days_since_reply !== null && reach.silent_days !== null && reach.days_since_reply <= reach.silent_days) {
    return { to: null, from, reason: 'they replied more recently than we wrote — answer them, do not switch', exhausted: false };
  }

  // 2. Are we actually past the threshold on the channel we're on?
  const rungIndex = from ? policy.rungs.findIndex((r) => r.channel === from) : -1;
  const currentRung = rungIndex >= 0 ? policy.rungs[rungIndex] : null;
  const currentReach = from ? reach.channels.find((c) => c.channel === from) ?? null : null;
  const silentDays = currentReach?.silent_days ?? reach.silent_days;
  const threshold = currentRung?.after_silent_days ?? policy.rungs[0]?.after_silent_days ?? 4;

  if (silentDays === null) {
    return { to: null, from, reason: 'nothing has been sent yet — there is no channel to switch away from', exhausted: false };
  }
  if (silentDays < threshold) {
    return {
      to: null,
      from,
      reason: `only ${silentDays}d of silence on ${from ?? 'the current channel'} — the rung opens at ${threshold}d`,
      exhausted: false,
    };
  }

  // 3. Now that the current channel HAS gone quiet: is there a channel they have
  //    demonstrably answered on before? Going back to what worked beats opening
  //    a new front, and it beats walking further down a ladder of colder rungs.
  //
  //    This deliberately runs AFTER the threshold check, not before. Ordered the
  //    other way it would fire on a lead we contacted yesterday, on the strength
  //    of a reply from six months ago — a "switch" nobody asked for, triggered by
  //    ancient history rather than by any actual silence.
  const proven = reach.channels.find((c) => c.replies > 0 && c.available && !c.blocked_reason);
  if (proven && from && proven.channel !== from) {
    return {
      to: proven.channel,
      from,
      reason: `${silentDays}d silent on ${from}, and they have replied on ${proven.channel} before — go back to what worked`,
      exhausted: false,
    };
  }

  // 4. Walk the rungs AFTER the current one for something usable.
  //
  //    A rung is skipped when it has no identifier, is blocked, or has already
  //    been tried and gone quiet itself — trying a dead channel a second time
  //    burns a rung and teaches the operator the ladder is noise. Note this
  //    walks forward only: the ladder is deliberately one-way, so a lead cannot
  //    oscillate between two channels forever.
  const tried = new Set((ladder.history ?? []).map((h) => h.to).filter(Boolean) as string[]);
  const byChannel = new Map<string, ChannelReach>(reach.channels.map((c) => [c.channel, c]));

  const start = rungIndex >= 0 ? rungIndex + 1 : 0;
  for (let i = start; i < policy.rungs.length; i++) {
    const rung = policy.rungs[i];
    if (!rung) continue;
    if (rung.channel === from) continue;
    const r = byChannel.get(rung.channel);
    if (!r || !r.available) continue;
    if (r.blocked_reason) continue;
    // Already tried and it too went quiet.
    if (tried.has(rung.channel) && (r.silent_days ?? 0) >= rung.after_silent_days) continue;

    const untouched = r.touches === 0;
    return {
      to: rung.channel,
      from,
      reason: untouched
        ? `${silentDays}d silent on ${from ?? 'the current channel'}, and ${rung.channel} has never been tried`
        : `${silentDays}d silent on ${from ?? 'the current channel'} — ${rung.channel} is the next rung`,
      exhausted: false,
    };
  }

  return {
    to: null,
    from,
    reason: `silent on every channel we can reach them on — ${silentDays}d and no rung left`,
    exhausted: true,
  };
}

export interface LadderSweepResult {
  scanned: number;
  proposed: number;
  switched: number;
  exhausted: number;
  rows: { lead_id: string; business_name: string; from: string | null; to: string | null; action: string; reason: string }[];
  skipped?: 'disabled';
}

/**
 * Has the operator recently said no to a switch on this lead?
 *
 * Read from the task trail rather than a field on the lead, because a decline is
 * exactly a question that was answered — storing it twice would create two
 * sources of truth for the same event, and the one that drifts is always the
 * denormalised one.
 */
async function recentlyDeclined(brand: string, leadId: Types.ObjectId, now: Date): Promise<boolean> {
  const cutoff = new Date(now.getTime() - DECLINE_COOLDOWN_DAYS * DAY_MS);
  const last = await LeadTask.findOne(
    withBrand(brand, {
      lead_id: leadId,
      kind: 'question',
      dedupe_key: { $regex: '^ladder:' },
      'question.answered_at': { $gte: cutoff },
    }),
  )
    .sort({ 'question.answered_at': -1 })
    .select('question.answer question.on_answer')
    .lean();
  if (!last) return false;
  const q = (last as { question?: { answer?: string; on_answer?: { affirmative?: string } } }).question;
  const answer = (q?.answer ?? '').trim().toLowerCase();
  const affirmative = (q?.on_answer?.affirmative ?? '').trim().toLowerCase();
  // Answered with anything other than the affirmative = declined.
  return Boolean(answer) && answer !== affirmative;
}

/**
 * Evaluate the ladder across a brand's chaseable leads.
 *
 * Candidates are narrowed in Mongo (stage, actually-touched, not stopped, no
 * question already open) before any reach is computed, because `leadReach` is an
 * aggregation per lead and running it over the whole book every half hour would
 * be the expensive mistake in this file.
 */
export async function sweepChannelLadder(brand: string, now = new Date()): Promise<LadderSweepResult> {
  const policy = channelLadderPolicy();
  const empty: LadderSweepResult = { scanned: 0, proposed: 0, switched: 0, exhausted: 0, rows: [] };
  if (!policy.enabled) return { ...empty, skipped: 'disabled' };

  const candidates = (await Lead.find(
    withBrand(brand, {
      deleted_at: null,
      pipeline_stage: { $in: policy.stages },
      cold_touched_at: { $ne: null },
      'outreach_control.ladder.stopped_at': null,
      'outreach_control.ladder.pending_task_id': null,
    }),
  )
    .sort({ cold_touched_at: 1 })
    .limit(Math.max(policy.max_per_sweep * 4, 40))
    .select('business_name pipeline_stage outreach_control')
    .lean()) as unknown as LeadBits[];

  const rows: LadderSweepResult['rows'] = [];
  let acted = 0;

  for (const lead of candidates) {
    if (acted >= policy.max_per_sweep) break;

    const ladder = ladderOf(lead);
    const name = lead.business_name ?? 'unknown';
    const switches = (ladder.history ?? []).length;

    if (switches >= policy.max_switches) {
      await stopLadderInternal(brand, lead._id, 'every rung has been tried', now);
      rows.push({ lead_id: String(lead._id), business_name: name, from: ladder.current_channel ?? null, to: null, action: 'exhausted', reason: 'max switches reached' });
      acted++;
      continue;
    }

    const reach = await leadReach(brand, String(lead._id), now).catch(() => null);
    if (!reach) continue;

    const decision = decideNextChannel(reach, ladder, policy, now);
    if (!decision.to) {
      if (decision.exhausted) {
        await stopLadderInternal(brand, lead._id, decision.reason, now);
        rows.push({ lead_id: String(lead._id), business_name: name, from: decision.from, to: null, action: 'exhausted', reason: decision.reason });
        acted++;
      }
      continue;
    }

    if (await recentlyDeclined(brand, lead._id, now)) {
      rows.push({ lead_id: String(lead._id), business_name: name, from: decision.from, to: decision.to, action: 'cooling_off', reason: 'you declined a switch on this lead recently' });
      continue;
    }

    const needsConfirmation = policy.confirm_first_switch && !ladder.confirmed_at;
    if (needsConfirmation) {
      const asked = await proposeSwitch(brand, lead, decision);
      rows.push({ lead_id: String(lead._id), business_name: name, from: decision.from, to: decision.to, action: asked ? 'proposed' : 'propose_failed', reason: decision.reason });
      if (asked) acted++;
      continue;
    }

    const applied = await applySwitch(brand, lead, decision, { kind: 'system', id: 'system', label: 'system:ladder' }, false, now);
    rows.push({ lead_id: String(lead._id), business_name: name, from: decision.from, to: decision.to, action: applied.ok ? 'switched' : 'switch_failed', reason: decision.reason });
    if (applied.ok) acted++;
  }

  const summary: LadderSweepResult = {
    scanned: candidates.length,
    proposed: rows.filter((r) => r.action === 'proposed').length,
    switched: rows.filter((r) => r.action === 'switched').length,
    exhausted: rows.filter((r) => r.action === 'exhausted').length,
    rows,
  };
  log.info({ brand, ...summary, rows: undefined }, 'Channel ladder sweep complete');
  return summary;
}

/**
 * Ask the operator to bless the first switch on this lead.
 *
 * Two options, not three. The affirmative triggers `channel_switch` in
 * question-actions.ts; anything else is a decline, which the cooldown above
 * honours. Stopping the ladder for good is a separate, explicit control
 * (`stopLadder`) rather than a third button, because "stop chasing" and "not
 * this channel" are decisions of very different weight and a mis-tap between
 * them is expensive.
 */
async function proposeSwitch(brand: string, lead: LeadBits, decision: LadderDecision): Promise<boolean> {
  const to = decision.to as string;
  const affirmative = `Yes — try ${to}`;

  const result = await askOperator({
    brand,
    lead_id: String(lead._id),
    question: `${lead.business_name ?? 'This lead'} has gone quiet on ${decision.from ?? 'the current channel'}. Try ${to}?`, // allowlist: stored as plain text; askOperator escapes it at the Telegram render site (questions.ts:193)
    detail: `${decision.reason}. Saying yes also lets the agent switch channels on this lead by itself from now on.`,
    options: [affirmative, `No — stay on ${decision.from ?? 'the current channel'}`],
    // Never blocking: a lead must not stop being worked because a question about
    // WHICH channel to use is sitting unanswered.
    blocking: false,
    dedupe_key: `ladder:${String(lead._id)}:${to}`,
    on_answer: {
      kind: 'channel_switch',
      affirmative,
      payload: { to, from: decision.from, reason: decision.reason },
    },
  });

  if (!result.ok) {
    log.warn({ lead_id: String(lead._id), reason: result.reason }, 'Channel-switch question failed');
    return false;
  }

  // Guard against a second proposal while this one is open. Stored on the lead
  // (not inferred from an open-task query) so the sweep's candidate filter can
  // exclude it in Mongo rather than after computing reach.
  await Lead.updateOne(
    withBrand(brand, { _id: lead._id }),
    { $set: { 'outreach_control.ladder.pending_task_id': new Types.ObjectId(result.data.task.id) } },
  ).catch((err: Error) => log.warn({ err: err.message }, 'pending_task_id stamp failed'));

  return true;
}

/**
 * Move the lead onto a new channel and create the task that does it.
 *
 * `confirmed` records whether a human blessed this specific hop, which is what
 * makes the history readable after the fact: an unconfirmed run of three
 * switches on a lead whose first hop WAS confirmed is the system doing what it
 * was told, and the field is how you can tell.
 */
export async function applySwitch(
  brand: string,
  lead: LeadBits,
  decision: LadderDecision,
  actor: OpsActor,
  confirmed: boolean,
  now = new Date(),
): Promise<OpsResult<{ task_id: string | null; to: string }>> {
  const to = decision.to;
  if (!to) return opsFail('invalid', 'no channel to switch to');

  await Lead.updateOne(withBrand(brand, { _id: lead._id }), {
    $set: {
      'outreach_control.ladder.current_channel': to,
      ...(confirmed && {
        'outreach_control.ladder.confirmed_at': now,
        'outreach_control.ladder.confirmed_by': actor.label,
      }),
    },
    $unset: { 'outreach_control.ladder.pending_task_id': 1 },
    $push: {
      'outreach_control.ladder.history': {
        $each: [{ at: now, from: decision.from ?? null, to, reason: decision.reason.slice(0, 300), by: actor.label, confirmed }],
        $slice: -20,
      },
    },
  });

  // The switch is only real once there is something to DO on the new channel.
  // Owner comes from stage-policy, so a switch on a negotiating lead lands on
  // the operator's list rather than being handed to the agent by the back door.
  const owner = suggestOwnerForStage(lead.pipeline_stage).owner;
  const created = await createTask(
    {
      brand,
      lead_id: String(lead._id),
      title: `Reach ${lead.business_name ?? 'this lead'} on ${to}`, // allowlist: a task title, escaped where it is rendered (reminders.ts line(), manual.ts replyResult)
      kind: to === 'call' || to === 'voice' ? 'call' : 'send',
      owner,
      channel: to,
      // Tomorrow, not now: a channel switch triggered by a sweep at 04:00 should
      // not produce a task that is already overdue when the operator wakes up.
      due_at: new Date(now.getTime() + DAY_MS).toISOString(),
      detail: decision.reason,
      priority: 'normal',
      // A switched-to channel is a fresh attempt, and the whole point is that it
      // actually happens — so it is escalation-eligible where the channel allows
      // it. escalation.ts re-checks stage, policy and suppression before sending.
      auto_send: to === 'call' ? 'never' : 'allow',
      source: 'rule',
      dedupe_key: `ladder-touch:${String(lead._id)}:${to}`,
    },
    actor,
  );

  log.info(
    { lead_id: String(lead._id), brand, from: decision.from, to, confirmed, actor: actor.label },
    'Channel ladder switched',
  );

  return opsOk({ task_id: created.ok ? created.data.id : null, to });
}

async function stopLadderInternal(brand: string, leadId: Types.ObjectId, reason: string, now: Date): Promise<void> {
  await Lead.updateOne(withBrand(brand, { _id: leadId }), {
    $set: { 'outreach_control.ladder.stopped_at': now, 'outreach_control.ladder.stopped_reason': reason.slice(0, 300) },
    $unset: { 'outreach_control.ladder.pending_task_id': 1 },
  }).catch((err: Error) => log.warn({ err: err.message, lead_id: String(leadId) }, 'Ladder stop failed'));
}

/** Operator control: stop proposing channel switches on this lead, for good. */
export async function stopLadder(
  brand: string,
  leadId: string,
  actor: OpsActor,
  reason = 'stopped by operator',
): Promise<OpsResult<{ lead_id: string }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  await stopLadderInternal(brand, new Types.ObjectId(leadId), reason, new Date());
  log.info({ lead_id: leadId, brand, actor: actor.label }, 'Channel ladder stopped for lead');
  return opsOk({ lead_id: leadId });
}

/** Operator control: re-open a stopped ladder, and pre-bless it in one action. */
export async function confirmLadder(
  brand: string,
  leadId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  await Lead.updateOne(withBrand(brand, { _id: new Types.ObjectId(leadId) }), {
    $set: { 'outreach_control.ladder.confirmed_at': new Date(), 'outreach_control.ladder.confirmed_by': actor.label },
    $unset: { 'outreach_control.ladder.stopped_at': 1, 'outreach_control.ladder.stopped_reason': 1 },
  });
  log.info({ lead_id: leadId, brand, actor: actor.label }, 'Channel ladder confirmed for lead');
  return opsOk({ lead_id: leadId });
}

/**
 * What the ladder would do on this lead right now, for the console.
 *
 * Deliberately the same `decideNextChannel` the sweep uses — a preview computed
 * by a second code path is a preview that will eventually disagree with reality.
 */
export async function previewLadder(
  brand: string,
  leadId: string,
  now = new Date(),
): Promise<(LadderDecision & { state: { confirmed: boolean; stopped: boolean; switches: number; current_channel: string | null } }) | null> {
  if (!Types.ObjectId.isValid(leadId)) return null;
  const lead = (await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId), deleted_at: null }))
    .select('business_name pipeline_stage outreach_control')
    .lean()) as unknown as LeadBits | null;
  if (!lead) return null;

  const reach = await leadReach(brand, leadId, now);
  if (!reach) return null;

  const ladder = ladderOf(lead);
  const decision = decideNextChannel(reach, ladder, channelLadderPolicy(), now);
  return {
    ...decision,
    state: {
      confirmed: Boolean(ladder.confirmed_at),
      stopped: Boolean(ladder.stopped_at),
      switches: (ladder.history ?? []).length,
      current_channel: ladder.current_channel ?? reach.active_channel ?? null,
    },
  };
}
