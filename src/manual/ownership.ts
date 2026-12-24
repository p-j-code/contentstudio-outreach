import { Types, type HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { enqueue } from '../jobs/queue.js';
import { notifyOperatorRespectingFounderState } from '../telegram/bot.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';
import {
  CHANNEL_POLICIES,
  OUTREACH_MODES,
  describeControl,
  readOutreachControl,
  type ChannelPolicy,
  type OutreachControl,
  type OutreachMode,
} from './ownership-state.js';

// The pure predicates live in ownership-state.ts so the three enforcement points
// (outreach-gate, touch-runner, resolveApprovalMode) can ask "is this lead held?"
// without importing the Telegram bot or the queue. Re-exported here so callers
// that legitimately need both halves have one import.
export {
  OUTREACH_MODES,
  agentControlledClause,
  describeControl,
  isAgentOutreachHeld,
  isAgentSendHeld,
  readOutreachControl,
  type OutreachControl,
  type OutreachMode,
} from './ownership-state.js';

const log = createLogger('manual:ownership');

async function loadLead(brand: string, leadId: string): Promise<HydratedDocument<LeadDoc> | null> {
  if (!Types.ObjectId.isValid(leadId)) return null;
  return (await Lead.findOne(
    withBrand(brand, { _id: new Types.ObjectId(leadId), deleted_at: null }),
  )) as HydratedDocument<LeadDoc> | null;
}

export interface SetOwnershipInput {
  brand: string;
  lead_id: string;
  mode: OutreachMode;
  reason?: string;
  /** ISO date — self-expiring takeover. Ignored when handing back to the agent. */
  auto_resume_at?: string;
  /** Context to leave for the planner when handing back. `mode: 'agent'` only. */
  brief?: string;
  /** Hand-back only: re-arm outreach immediately rather than waiting for the
   *  next seeding sweep. Default true — the point of handing back is that the
   *  agent picks the lead up. */
  resume_outreach?: boolean;
}

export interface OwnershipView {
  lead_id: string;
  business_name: string;
  mode: OutreachMode;
  owner: string | null;
  since: string | null;
  reason: string | null;
  auto_resume_at: string | null;
  /** Whether an OutreachSequence is currently mid-flight for this lead. */
  sequence_active: boolean;
  /** Set when the hand-back re-armed outreach. */
  outreach_resumed?: boolean;
}

function viewOf(
  lead: HydratedDocument<LeadDoc>,
  control: OutreachControl,
  sequenceActive: boolean,
  extra?: { outreach_resumed?: boolean },
): OwnershipView {
  return {
    lead_id: String(lead._id),
    business_name: (lead as { business_name?: string }).business_name ?? '',
    mode: control.mode,
    owner: control.owner,
    since: control.since ? new Date(control.since).toISOString() : null,
    reason: control.reason,
    auto_resume_at: control.auto_resume_at ? new Date(control.auto_resume_at).toISOString() : null,
    sequence_active: sequenceActive,
    ...(extra?.outreach_resumed !== undefined && { outreach_resumed: extra.outreach_resumed }),
  };
}

/** The in-flight sequence for a lead, if any. Returns its id so a hand-back can
 *  nudge THAT sequence forward (the `next_touch` payload is sequence-keyed, not
 *  lead-keyed) rather than starting a competing one. */
async function activeSequenceId(brand: string, leadId: Types.ObjectId): Promise<string | null> {
  const seq = await OutreachSequence.findOne(withBrand(brand, { lead_id: leadId, status: 'active' }))
    .select('_id')
    .lean();
  return seq ? String(seq._id) : null;
}

/**
 * Change who drives a lead.
 *
 * Handing BACK to the agent additionally: appends the operator's brief to
 * `operator_briefings` (so the planner sees what happened while it was away) and
 * re-arms outreach — either by nudging the existing sequence forward or, when
 * there is none, by asking the seeder to start one.
 */
export async function setLeadOwnership(
  input: SetOwnershipInput,
  actor: OpsActor,
): Promise<OpsResult<OwnershipView>> {
  const brand = input.brand || defaultBrand();
  if (!(OUTREACH_MODES as readonly string[]).includes(input.mode)) {
    return opsFail('invalid', `mode must be one of ${OUTREACH_MODES.join(', ')}`);
  }

  const lead = await loadLead(brand, input.lead_id);
  if (!lead) return opsFail('not_found', 'lead not found');

  const previous = readOutreachControl(lead);
  const now = new Date();

  let autoResumeAt: Date | undefined;
  if (input.mode !== 'agent' && input.auto_resume_at) {
    const parsed = new Date(input.auto_resume_at);
    if (isNaN(parsed.getTime())) return opsFail('invalid', 'auto_resume_at is not a valid date');
    if (parsed.getTime() <= now.getTime()) return opsFail('invalid', 'auto_resume_at must be in the future');
    autoResumeAt = parsed;
  }

  const set: Record<string, unknown> = {
    'outreach_control.mode': input.mode,
    'outreach_control.owner': actor.label,
    'outreach_control.since': now,
  };
  const unset: Record<string, unknown> = {};

  if (input.reason?.trim()) set['outreach_control.reason'] = input.reason.trim().slice(0, 500);
  else unset['outreach_control.reason'] = 1;

  if (autoResumeAt) set['outreach_control.auto_resume_at'] = autoResumeAt;
  else unset['outreach_control.auto_resume_at'] = 1;

  const push: Record<string, unknown> = {};
  const brief = input.brief?.trim();
  if (input.mode === 'agent' && brief) {
    push['operator_briefings'] = {
      at: now,
      by: actor.label,
      text: brief.slice(0, 2000),
      source: 'handback',
    };
  }

  await Lead.updateOne(withBrand(brand, { _id: lead._id }), {
    $set: set,
    ...(Object.keys(unset).length > 0 && { $unset: unset }),
    ...(Object.keys(push).length > 0 && { $push: push }),
  });

  const control: OutreachControl = {
    mode: input.mode,
    owner: actor.label,
    since: now,
    reason: input.reason?.trim() ?? null,
    auto_resume_at: autoResumeAt ?? null,
  };

  const sequenceId = await activeSequenceId(brand, lead._id as Types.ObjectId);

  let outreachResumed: boolean | undefined;
  if (input.mode === 'agent' && previous.mode !== 'agent' && (input.resume_outreach ?? true)) {
    outreachResumed = await reArmOutreach(brand, lead, sequenceId);
  }

  log.info(
    {
      lead_id: String(lead._id),
      brand,
      from: previous.mode,
      to: input.mode,
      actor: actor.label,
      auto_resume_at: autoResumeAt?.toISOString(),
      outreach_resumed: outreachResumed,
    },
    'Lead ownership changed',
  );

  // Best-effort operator notice. A second operator (or Telegram, when the change
  // came from the console) should learn that a lead changed hands.
  notifyOwnershipChange(brand, lead, previous, control).catch((err: Error) =>
    log.warn({ err: err.message }, 'Ownership-change notify failed (non-fatal)'),
  );

  return opsOk(
    viewOf(lead, control, Boolean(sequenceId), {
      ...(outreachResumed !== undefined && { outreach_resumed: outreachResumed }),
    }),
  );
}

/**
 * Put the agent back to work on a lead it was holding off.
 *
 * With an active sequence we nudge the next step; without one we ask the
 * outreach seeder to consider the lead now that `outreachReadiness()` will stop
 * refusing it. Both go through the normal queue — no direct dispatch.
 */
async function reArmOutreach(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  sequenceId: string | null,
): Promise<boolean> {
  try {
    if (sequenceId) {
      await enqueue('outreach', { kind: 'next_touch', sequence_id: sequenceId, brand });
    } else {
      await enqueue('outreach', { kind: 'first_touch', lead_id: String(lead._id) });
    }
    return true;
  } catch (err) {
    // A queue failure must not undo a completed hand-back — the lead is already
    // agent-owned, and the next seeding sweep will pick it up on its own.
    log.warn(
      { err: (err as Error).message, lead_id: String(lead._id) },
      'Hand-back re-arm enqueue failed — lead is agent-owned, seeder will catch it',
    );
    return false;
  }
}

async function notifyOwnershipChange(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  previous: OutreachControl,
  next: OutreachControl,
): Promise<void> {
  if (previous.mode === next.mode) return;
  const name = (lead as { business_name?: string }).business_name ?? String(lead._id);
  const icon = next.mode === 'agent' ? '🤖' : next.mode === 'manual' ? '🙋' : '⏸';
  const lines = [
    `${icon} *${name}* — ${describeControl(next)}`,
    `was: ${describeControl(previous)}`,
    ...(next.reason ? [`reason: ${next.reason}`] : []),
    ...(next.auto_resume_at
      ? [`auto hand-back: ${new Date(next.auto_resume_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`]
      : []),
  ];
  await notifyOperatorRespectingFounderState(brand, lines.join('\n'), { silent: true });
}

/** Current control state for one lead — the console's per-lead header. */
export async function getLeadOwnership(brand: string, leadId: string): Promise<OpsResult<OwnershipView>> {
  const lead = await loadLead(brand, leadId);
  if (!lead) return opsFail('not_found', 'lead not found');
  const control = readOutreachControl(lead);
  const sequenceId = await activeSequenceId(brand, lead._id as Types.ObjectId);
  return opsOk(viewOf(lead, control, Boolean(sequenceId)));
}

export interface AutoResumeResult {
  scanned: number;
  resumed: number;
  lead_ids: string[];
}

/**
 * Hand back every lead whose self-expiring takeover has elapsed.
 *
 * Run from the maintenance sweep. Idempotent by construction: the update clears
 * `auto_resume_at` in the same write that flips the mode, so a lead can only be
 * resumed once per takeover.
 */
export async function sweepAutoResume(brand: string, now = new Date()): Promise<AutoResumeResult> {
  const due = await Lead.find(
    withBrand(brand, {
      'outreach_control.mode': { $in: ['manual', 'paused'] },
      'outreach_control.auto_resume_at': { $lte: now },
      deleted_at: null,
    }),
  )
    .select('_id business_name outreach_control')
    .limit(200);

  const resumed: string[] = [];
  for (const lead of due) {
    const result = await setLeadOwnership(
      {
        brand,
        lead_id: String(lead._id),
        mode: 'agent',
        reason: 'auto hand-back — takeover window elapsed',
      },
      { kind: 'system', id: 'system', label: 'system' },
    );
    if (result.ok) resumed.push(String(lead._id));
  }

  if (resumed.length > 0) {
    log.info({ brand, count: resumed.length }, 'Auto-resumed leads back to the agent');
  }
  return { scanned: due.length, resumed: resumed.length, lead_ids: resumed };
}


/**
 * Reserve one channel on one lead, or hand it back.
 *
 * The granular sibling of `setLeadOwnership`. Taking a whole lead manual is the
 * blunt instrument and it costs you everything the agent was doing well on the
 * other channels; this expresses the rule people actually have — "The agent can keep
 * the WhatsApp follow-ups going, but nobody rings this shop except me".
 *
 * `'inherit'` REMOVES the override rather than storing a third value. Without an
 * explicit unset, a policy set once could only be changed to another policy and
 * never actually withdrawn, and the lead would carry a stale exception forever.
 */
export async function setChannelPolicy(
  brand: string,
  leadId: string,
  channel: string,
  policy: ChannelPolicy | 'inherit',
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; channel: string; policy: string }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  if (policy !== 'inherit' && !(CHANNEL_POLICIES as readonly string[]).includes(policy)) {
    return opsFail('invalid', `policy must be one of ${CHANNEL_POLICIES.join(', ')}, or 'inherit'`);
  }

  const path = `outreach_control.channel_policy.${channel}`;
  const result = await Lead.updateOne(
    withBrand(brand, { _id: new Types.ObjectId(leadId), deleted_at: null }),
    policy === 'inherit' ? { $unset: { [path]: 1 } } : { $set: { [path]: policy } },
  );
  if ((result.matchedCount ?? 0) === 0) return opsFail('not_found', 'lead not found');

  log.info({ lead_id: leadId, brand, channel, policy, actor: actor.label }, 'Channel policy set');
  return opsOk({ lead_id: leadId, channel, policy });
}
