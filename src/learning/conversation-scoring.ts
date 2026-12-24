/**
 * Conversation quality scoring — implements.2 composite formula.
 *
 * Computes 7 dimensional sub-scores and the weighted composite.
 * Weights are config-driven (agent.yaml > scoring.conversation_quality.weights).
 *
 * Bandit ranks variants by their contribution to this composite,
 * not by any single metric — this is the keystone of avoiding bad incentives
 * (e.g. variants that push for demos but cause churn).
 */

import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';

const log = createLogger('conversation-scoring');

export interface ConversationSignals {
  // Outcome signals
  demo_booked: boolean;
  demo_attended: boolean;
  deal_won: boolean;
  churned_within_60d: boolean;
  /** EXPECTED deal value — actual revenue if recorded, else a tier-derived
   *  estimate (A=200k, B=60k, C=12k). Reporting only: the post-mortem writer
   *  prints it and ConversationScore persists it. It is NOT an outcome signal,
   *  because it is non-zero for every tiered lead from the moment it is created.
   *  See `revenue_recorded_inr` below for the real-money signal. */
  deal_value_inr: number;
  /** ACTUAL money recorded against the lead (`Lead.revenue_inr`), 0 when none.
   *  Never falls back to a tier estimate — that conflation is exactly what broke
   *  outcomeScore's "partial win" branch (see the note there). */
  revenue_recorded_inr: number;

  // Engagement signals
  total_outbound: number;
  total_inbound: number;
  avg_reply_length: number;
  conversation_turn_count: number;
  time_to_first_reply_minutes: number; // 0 if no reply yet

  // Sentiment signals
  sentiment_first_msg: 'positive' | 'neutral' | 'negative' | 'confused' | null;
  sentiment_last_msg: 'positive' | 'neutral' | 'negative' | 'confused' | null;

  // Progress signals
  deal_weight_delta: number; // since first touch
  days_since_first_touch: number;
  pipeline_stage_movement: number; // count of forward stage transitions

  // Friction signals
  turn_count_to_next_stage: number; // avg turns to progress
  dead_silence_periods: number; // count of >48h gaps
  ghosting_after_n_followups: number;

  // Cost signals
  ai_cost_inr_total: number;
  founder_minutes_involved: number;
  approvals_required: number;

  // Quality signals
  approval_first_pass_rate: number; // 0-1
  drafts_rejected: number;
  drafts_edited: number;
  hallucination_flags: number;
}

export interface DimensionalScores {
  outcome_score: number;
  engagement_score: number;
  sentiment_arc: number;
  progress_velocity: number;
  friction_score: number;
  cost_efficiency: number;
  message_quality: number;
}

export interface ScoringResult extends DimensionalScores {
  quality_score: number; // composite 0-100
}

const QUALITY_DIMENSION_KEYS = new Set([
  'outcome_score',
  'engagement_score',
  'sentiment_arc',
  'progress_velocity',
  'cost_efficiency',
  'message_quality',
]);

let _weightsOverride: Record<string, number> | null = null;
/** Test seam — inject a weights override so tests don't need to manipulate YAML files. */
export function __setQualityWeightsOverride(w: Record<string, number> | null): void {
  _weightsOverride = w;
}

export function computeQualityScore(signals: ConversationSignals): ScoringResult {
  const dim: DimensionalScores = {
    outcome_score: outcomeScore(signals),
    engagement_score: engagementScore(signals),
    sentiment_arc: sentimentArcScore(signals),
    progress_velocity: progressVelocityScore(signals),
    friction_score: frictionScore(signals),
    cost_efficiency: costEfficiencyScore(signals),
    message_quality: messageQualityScore(signals),
  };

  const weights: Record<string, number> | undefined =
    _weightsOverride ??
    (config().agent.scoring.conversation_quality?.weights as Record<string, number> | undefined);

  if (weights) {
    const badKeys = Object.keys(weights).filter((k) => !QUALITY_DIMENSION_KEYS.has(k));
    if (badKeys.length > 0) {
      throw new Error(
        `scoring.conversation_quality.weights has unknown keys: [${badKeys.join(', ')}]. ` +
          `Valid keys: [${[...QUALITY_DIMENSION_KEYS].join(', ')}]`,
      );
    }
  }

  // Default weights.2 — overridable via agent.yaml scoring.conversation_quality.weights.
  // Merge first, then normalize so a partial override (e.g. { outcome_score: 0.5 }) keeps
  // the correct relative weighting between all six dimensions rather than inflating the total.
  const raw = {
    outcome_score:     0.30,
    engagement_score:  0.20,
    sentiment_arc:     0.15,
    progress_velocity: 0.15,
    cost_efficiency:   0.10,
    message_quality:   0.10,
    ...weights,
  };
  const wTotal =
    raw.outcome_score + raw.engagement_score + raw.sentiment_arc +
    raw.progress_velocity + raw.cost_efficiency + raw.message_quality;
  // wTotal === 1.0 when no override or when override already sums correctly (no-op division).
  // wTotal > 1.0 or < 1.0 for partial overrides — divide each weight to normalize.
  const w = wTotal > 0
    ? {
        outcome_score:     raw.outcome_score     / wTotal,
        engagement_score:  raw.engagement_score  / wTotal,
        sentiment_arc:     raw.sentiment_arc     / wTotal,
        progress_velocity: raw.progress_velocity / wTotal,
        cost_efficiency:   raw.cost_efficiency   / wTotal,
        message_quality:   raw.message_quality   / wTotal,
      }
    : raw; // defensive: all-zero override keeps raw (produces quality_score=0)

  const quality_score = clamp(
    dim.outcome_score * w.outcome_score +
      dim.engagement_score * w.engagement_score +
      dim.sentiment_arc * w.sentiment_arc +
      dim.progress_velocity * w.progress_velocity +
      dim.cost_efficiency * w.cost_efficiency +
      dim.message_quality * w.message_quality,
    0,
    100
  );

  log.debug({ dim, quality_score }, 'Computed conversation score');

  return { ...dim, quality_score };
}

// === Dimension computations ===

function outcomeScore(s: ConversationSignals): number {
  if (s.deal_won && !s.churned_within_60d) return 100;
  if (s.deal_won && s.churned_within_60d) return 40; // big penalty for churn
  // "Partial win" — real money is recorded but the stage hasn't caught up.
  //
  // This branch used to read `deal_value_inr > 0` and sit at the BOTTOM of the
  // chain, which inverted the entire scoring target. `deal_value_inr` falls back
  // to a tier-derived ESTIMATE (extractSignals: A=200k/B=60k/C=12k) and
  // `Lead.deal_value_inr` is not even a declared schema field, so the fallback
  // was ALWAYS taken — meaning every tiered lead scored 90 here at any stage
  // that wasn't won/attended/booked. A cold tier-A lead therefore out-scored one
  // that had booked a demo (50) or attended it (70), and since quality_score
  // feeds bandit.ts's Beta update, the bandit was rewarded most for the variants
  // that achieved least — worst of all on the highest-value leads, the only ones
  // that get a tier.
  //
  // Now keyed on ACTUAL recorded revenue and placed above demo_attended, which
  // is what "partial win" always meant. In practice it is unreachable today:
  // advanceLeadToWon (close/won-reconciliation.ts) writes `revenue_inr` and
  // `pipeline_stage:'won'` in ONE atomic CAS, so revenue-without-won cannot
  // exist — it is kept as a correct fallback if that invariant ever breaks.
  if ((s.revenue_recorded_inr ?? 0) > 0) return 90;
  if (s.demo_attended) return 70;
  if (s.demo_booked) return 50;
  return 0;
}

function engagementScore(s: ConversationSignals): number {
  if (s.total_outbound === 0) return 0;
  const replyRatio = s.total_inbound / s.total_outbound;
  const ratioScore = clamp(replyRatio * 100, 0, 60); // 60% reply ratio → max
  const replyLengthBonus = clamp(s.avg_reply_length / 100, 0, 1) * 20;
  const speedBonus = s.time_to_first_reply_minutes > 0
    ? clamp(20 - (s.time_to_first_reply_minutes / 60) * 20, 0, 20) // decays 20→0 over 1h
    : 0;
  return clamp(ratioScore + replyLengthBonus + speedBonus, 0, 100);
}

function sentimentArcScore(s: ConversationSignals): number {
  const sentimentValue = (sentiment: string | null): number => {
    if (sentiment === 'positive') return 80;
    if (sentiment === 'neutral') return 50;
    if (sentiment === 'confused') return 30;
    if (sentiment === 'negative') return 10;
    return 50;
  };
  const first = sentimentValue(s.sentiment_first_msg);
  const last = sentimentValue(s.sentiment_last_msg);
  // Reward improvement; penalize decline
  const arc = (last - first + 50);
  return clamp(arc, 0, 100);
}

function progressVelocityScore(s: ConversationSignals): number {
  if (s.pipeline_stage_movement === 0) return 0; // no detected progress in this conversation
  const stagesPerWeek = (s.pipeline_stage_movement / s.days_since_first_touch) * 7;
  return clamp(stagesPerWeek * 50, 0, 100); // 2 stages/week → max
}

function frictionScore(s: ConversationSignals): number {
  // Inverse — higher = less friction = better
  let score = 100;
  score -= s.dead_silence_periods * 15;
  score -= s.ghosting_after_n_followups * 10;
  if (s.turn_count_to_next_stage > 8) score -= 20;
  return clamp(score, 0, 100);
}

function costEfficiencyScore(s: ConversationSignals): number {
  // Penalize high cost when no win, reward high cost when win
  let score = 50;
  if (s.deal_won) {
    // Won — reward for low cost
    if (s.ai_cost_inr_total < 50) score = 95;
    else if (s.ai_cost_inr_total < 150) score = 85;
    else if (s.ai_cost_inr_total < 300) score = 70;
    else score = 50;
    // Time penalty
    if (s.founder_minutes_involved > 120) score -= 15;
  } else {
    // Not won (yet) — penalize for high cost
    if (s.ai_cost_inr_total > 100) score -= 20;
    if (s.ai_cost_inr_total > 300) score -= 30;
    if (s.founder_minutes_involved > 30) score -= 15;
  }
  return clamp(score, 0, 100);
}

function messageQualityScore(s: ConversationSignals): number {
  let score = s.approval_first_pass_rate * 100;
  score -= s.drafts_rejected * 5;
  score -= s.drafts_edited * 2;
  score -= s.hallucination_flags * 20;
  return clamp(score, 0, 100);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
