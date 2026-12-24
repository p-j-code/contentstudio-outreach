/**
 * Deal weight recalc.
 *
 * Recomputes `lead.deal_weight` (0-100) from current signals + recent
 * conversation behavior. Higher = more likely to close.
 *
 * Used by:
 *   - Approval matrix (drafts on leads with weight >= 80 force human review)
 *   - Calendar policy (only weight >= 70 leads can book weekday meetings)
 *   - Selector tier boost (high weight leads route to founder personas)
 *
 * Triggered by:
 *   - Orchestrator after each inbound (lightweight signal-based recalc)
 *   - Analytics worker on `deal_weight_recalc` jobs (full recalc with sentiment)
 *   - Stage transition events (TODO)
 *
 * Formula:
 *   base = ICP-derived (tier A=60, B=40, C=20, rejected=0)
 *   + stage_bonus (cold +0, touched +5, engaged +10, demo_booked +20, ...)
 *   + sentiment_bonus (positive +15, neutral 0, negative -20, confused -5)
 *   + reply_ratio_bonus (high engagement +10)
 *   - dead_silence_penalty (each >48h gap: -5)
 *   - ghosting_penalty (3+ followups no reply: -15)
 *   - churn_penalty (60-day churn: -30)
 * Clamped to 0-100.
 */

import { Types, type ClientSession, type PipelineStage } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('deal-weight');

const TIER_BASE: Record<string, number> = {
  A: 60,
  B: 40,
  C: 20,
  rejected: 0,
};

const STAGE_BONUS: Record<string, number> = {
  cold: 0,
  touched: 5,
  engaged: 10,
  demo_booked: 20,
  demo_done: 25,
  negotiating: 30,
  verbal_yes: 35,
  won: 40,
  onboarding_kickoff: 40,
  onboarding_in_progress: 38,
  activated: 40,
  healthy: 40,
  expansion_ready: 40,
  at_risk: 10, // demoted
  churned: 0,
  lost: 0,
  parked: 5,
  do_not_contact: 0,
};

const SENTIMENT_BONUS: Record<string, number> = {
  positive: 15,
  neutral: 0,
  negative: -20,
  confused: -5,
};

export interface RecalcResult {
  lead_id: string;
  old_weight: number;
  new_weight: number;
  delta: number;
  breakdown: {
    base: number;
    stage_bonus: number;
    sentiment_bonus: number;
    engagement_bonus: number;
    silence_penalty: number;
    ghosting_penalty: number;
    churn_penalty: number;
  };
}

export async function recalcDealWeight(
  lead_id: string | Types.ObjectId,
  brand: string = defaultBrand(),
): Promise<RecalcResult | null> {
  const leadObjId = typeof lead_id === 'string' ? new Types.ObjectId(lead_id) : lead_id;
  const lead = await Lead.findOne(withBrand(brand, { _id: leadObjId }));
  if (!lead) {
    log.warn({ lead_id: String(leadObjId) }, 'Lead not found for recalc');
    return null;
  }

  const oldWeight = lead.deal_weight ?? 10;
  const breakdown = {
    base: 0,
    stage_bonus: 0,
    sentiment_bonus: 0,
    engagement_bonus: 0,
    silence_penalty: 0,
    ghosting_penalty: 0,
    churn_penalty: 0,
  };

  // 1. Base from tier
  breakdown.base = TIER_BASE[lead.tier as string] ?? 20;

  // 2. Stage bonus
  breakdown.stage_bonus = STAGE_BONUS[lead.pipeline_stage as string] ?? 0;

  // 3. Sentiment bonus — average of last 3 inbound sentiments
  const recentConvs = await Conversation.find(withBrand(brand, { lead_id: leadObjId })).select('_id');
  const recentMsgs = await Message.find(withBrand(brand, {
    lead_id: leadObjId,
    direction: 'inbound',
  }))
    .sort({ createdAt: -1 })
    .limit(3);
  let sentimentSum = 0;
  let sentimentCount = 0;
  for (const m of recentMsgs) {
    const label = (m as { sentiment?: { label?: string } }).sentiment?.label;
    if (label && SENTIMENT_BONUS[label] !== undefined) {
      sentimentSum += SENTIMENT_BONUS[label]!;
      sentimentCount++;
    }
  }
  breakdown.sentiment_bonus = sentimentCount > 0 ? Math.round(sentimentSum / sentimentCount) : 0;

  // 4. Engagement bonus — reply ratio across all conversations
  let totalOutbound = 0;
  let totalInbound = 0;
  for (const c of recentConvs) {
    const conv = await Conversation.findOne(withBrand(brand, { _id: c._id }))
      .select('total_outbound total_inbound last_activity_at');
    if (conv) {
      totalOutbound += conv.total_outbound ?? 0;
      totalInbound += conv.total_inbound ?? 0;
    }
  }
  if (totalOutbound > 0) {
    const ratio = totalInbound / totalOutbound;
    if (ratio >= 1.0) breakdown.engagement_bonus = 10;
    else if (ratio >= 0.5) breakdown.engagement_bonus = 5;
    else if (ratio === 0 && totalOutbound >= 3) breakdown.ghosting_penalty = -15;
  }

  // 5. Silence penalty — last activity > 7 days ago
  const lastConv = await Conversation.findOne(withBrand(brand, { lead_id: leadObjId }))
    .sort({ last_activity_at: -1 })
    .select('last_activity_at');
  if (lastConv?.last_activity_at) {
    const daysSilent = (Date.now() - lastConv.last_activity_at.getTime()) / 86400000;
    if (daysSilent > 14) breakdown.silence_penalty = -15;
    else if (daysSilent > 7) breakdown.silence_penalty = -8;
    else if (daysSilent > 2) breakdown.silence_penalty = -3;
  }

  // 6. Churn penalty
  const activatedAt = (lead as { activated_at?: Date }).activated_at;
  if (lead.pipeline_stage === 'churned' && activatedAt) {
    const daysActivated = (Date.now() - activatedAt.getTime()) / 86400000;
    if (daysActivated < 60) breakdown.churn_penalty = -30;
    else breakdown.churn_penalty = -10;
  }

  // Composite
  const newWeight = clamp(
    breakdown.base +
      breakdown.stage_bonus +
      breakdown.sentiment_bonus +
      breakdown.engagement_bonus +
      breakdown.silence_penalty +
      breakdown.ghosting_penalty +
      breakdown.churn_penalty,
    0,
    100,
  );

  const delta = newWeight - oldWeight;

  // Field-scoped write: only deal_weight (+ turning_points, below) is touched
  // so concurrent writes to other lead fields (pipeline_stage, signals, etc.)
  // are not clobbered.
  const update: { $set: Record<string, unknown>; $push?: Record<string, unknown> } = {
    $set: { deal_weight: newWeight },
  };

  // Mechanical (zero-AI) turning-point tracking. A single
  // recalc swinging the weight by >=20 is logged AND persisted onto the lead
  // in the same write; the existing >=5 log-only branch below is unchanged.
  if (Math.abs(delta) >= 20) {
    update.$push = {
      turning_points: {
        turn: totalInbound,
        event: deriveTurningPointEvent(breakdown, lead.pipeline_stage as string),
        delta,
        at: new Date(),
      },
    };
  }

  await Lead.updateOne(withBrand(brand, { _id: leadObjId }), update);

  if (Math.abs(delta) >= 5) {
    log.info(
      { lead_id: String(leadObjId), business: lead.business_name, old_weight: oldWeight, new_weight: newWeight, delta },
      'Deal weight changed',
    );
  } else {
    log.debug(
      { lead_id: String(leadObjId), old_weight: oldWeight, new_weight: newWeight, delta },
      'Deal weight recalc (small change)',
    );
  }

  return {
    lead_id: String(leadObjId),
    old_weight: oldWeight,
    new_weight: newWeight,
    delta,
    breakdown,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export interface DealWeightSignalResult {
  lead_id: string;
  old_weight: number;
  new_weight: number;
  delta: number;
  event: string;
}

export interface ApplyDealWeightSignalOptions {
  session?: ClientSession;
  /** Transactional callers log only after commit to avoid a false "applied"
   * line when a later write aborts the transaction. */
  logResult?: boolean;
}

/**
 * Apply a single external, additive signal (e.g. a docs-portal engagement
 * event — the `signals_to_deal_weight` table) directly to
 * `lead.deal_weight`, WITHOUT running a full recalcDealWeight() pass — the
 * signal is a point-in-time nudge on top of whatever the last full recalc
 * produced, not a replacement for it. Same field-scoped `$set` (+ `$push` on
 * a >=20 swing) convention as recalcDealWeight() above, so concurrent writes
 * to other lead fields are never clobbered. Returns null if the lead doesn't
 * exist (caller 200-drops — never a crash on a stale/forged lead_id).
 */
export async function applyDealWeightSignal(
  lead_id: string | Types.ObjectId,
  event: string,
  delta: number,
  brand: string = defaultBrand(),
  options: ApplyDealWeightSignalOptions = {},
): Promise<DealWeightSignalResult | null> {
  const leadObjId = typeof lead_id === 'string' ? new Types.ObjectId(lead_id) : lead_id;
  const oldWeightExpr = { $ifNull: ['$deal_weight', 10] };
  const newWeightExpr = {
    $min: [100, { $max: [0, { $add: [oldWeightExpr, delta] }] }],
  };
  const actualDeltaExpr = { $subtract: [newWeightExpr, oldWeightExpr] };
  const updatePipeline: PipelineStage[] = [
    {
      $set: {
        deal_weight: newWeightExpr,
        turning_points: {
          $cond: [
            { $gte: [{ $abs: actualDeltaExpr }, 20] },
            {
              $concatArrays: [
                { $ifNull: ['$turning_points', []] },
                [{ turn: 0, event: `docs_portal:${event}`, delta: actualDeltaExpr, at: '$$NOW' }],
              ],
            },
            { $ifNull: ['$turning_points', []] },
          ],
        },
      },
    },
  ];

  // Return the pre-update value while applying the clamp and optional turning
  // point in one Mongo operation. Concurrent docs events now serialize at the
  // document update instead of overwriting one another's read/modify/write.
  const lead = await Lead.findOneAndUpdate(
    withBrand(brand, { _id: leadObjId }),
    updatePipeline,
    { returnDocument: 'before', session: options.session, updatePipeline: true },
  ).select('deal_weight');
  if (!lead) {
    log.warn({ lead_id: String(leadObjId), event }, 'Lead not found for deal-weight signal');
    return null;
  }

  const oldWeight = lead.deal_weight ?? 10;
  const newWeight = clamp(oldWeight + delta, 0, 100);
  const actualDelta = newWeight - oldWeight;

  if (options.logResult !== false) {
    log.info(
      { lead_id: String(leadObjId), event, old_weight: oldWeight, new_weight: newWeight, delta: actualDelta },
      'Deal weight changed via docs-portal signal',
    );
  }

  return { lead_id: String(leadObjId), old_weight: oldWeight, new_weight: newWeight, delta: actualDelta, event };
}

// Deterministic label for a mechanical turning_point entry — picks the
// breakdown component with the largest magnitude at THIS recalc (no history
// of the prior breakdown is kept, so this is "what's dominating the current
// score" rather than "what changed since last time", but in practice a >=20
// single-turn swing is almost always driven by one component crossing a
// threshold: a stage transition, a churn/ghosting penalty, or a sentiment run).
function deriveTurningPointEvent(breakdown: RecalcResult['breakdown'], stage: string): string {
  const contributors: Array<[string, number]> = [
    ['stage_bonus', breakdown.stage_bonus],
    ['sentiment_bonus', breakdown.sentiment_bonus],
    ['engagement_bonus', breakdown.engagement_bonus],
    ['silence_penalty', breakdown.silence_penalty],
    ['ghosting_penalty', breakdown.ghosting_penalty],
    ['churn_penalty', breakdown.churn_penalty],
  ];
  contributors.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const [key] = contributors[0]!;
  return key === 'stage_bonus' ? `stage:${stage}` : key;
}
