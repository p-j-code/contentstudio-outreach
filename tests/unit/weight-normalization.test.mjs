/**
 * Smoke test for: conversation-quality weights are renormalized after partial override.
 * Run with: AI_PROVIDER_MODE=mock DRY_RUN=true AGENT_ENV=local node tests/unit/weight-normalization.test.mjs
 */

import assert from 'node:assert/strict';

// Env setup — must come before any project module imports
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
process.env.AGENT_ENV ||= 'local';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.DISABLE_QUEUE ||= '1';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

const { computeQualityScore, __setQualityWeightsOverride } = await import(
  '../../dist/learning/conversation-scoring.js'
);

const baseSignals = {
  demo_booked: false, demo_attended: false, deal_won: false, churned_within_60d: false, deal_value_inr: 0,
  total_outbound: 5, total_inbound: 3, avg_reply_length: 80, conversation_turn_count: 8,
  time_to_first_reply_minutes: 30,
  sentiment_first_msg: 'neutral', sentiment_last_msg: 'positive',
  deal_weight_delta: 10, days_since_first_touch: 7, pipeline_stage_movement: 1,
  turn_count_to_next_stage: 4, dead_silence_periods: 0, ghosting_after_n_followups: 0,
  ai_cost_inr_total: 30, founder_minutes_involved: 5, approvals_required: 2,
  approval_first_pass_rate: 0.8, drafts_rejected: 0, drafts_edited: 1, hallucination_flags: 0,
};

// Section 1 — Default weights: no regression
{
  __setQualityWeightsOverride({
    outcome_score: 0.30, engagement_score: 0.20, sentiment_arc: 0.15,
    progress_velocity: 0.15, cost_efficiency: 0.10, message_quality: 0.10,
  });
  const explicitScore = computeQualityScore(baseSignals).quality_score;

  __setQualityWeightsOverride(null);
  const defaultScore = computeQualityScore(baseSignals).quality_score;

  assert(defaultScore >= 0 && defaultScore <= 100, 'quality_score in [0,100]');
  assert(defaultScore > 0, 'non-zero score for non-trivial signals');
  assert(
    Math.abs(defaultScore - explicitScore) < 0.01,
    `default (${defaultScore}) must equal explicit 1.0 override (${explicitScore})`,
  );
  console.log('Section 1 PASS — default equals explicit 1.0 override:', defaultScore);
}

// Section 2 — Partial override produces the same score as its proportional full equivalent
{
  // Partial override: outcome_score = 0.60, others at default.
  // Unnormalized sum = 0.60 + 0.20 + 0.15 + 0.15 + 0.10 + 0.10 = 1.30
  __setQualityWeightsOverride({ outcome_score: 0.60 });
  const partialScore = computeQualityScore(baseSignals).quality_score;

  const sum = 1.30;
  __setQualityWeightsOverride({
    outcome_score:     0.60 / sum,
    engagement_score:  0.20 / sum,
    sentiment_arc:     0.15 / sum,
    progress_velocity: 0.15 / sum,
    cost_efficiency:   0.10 / sum,
    message_quality:   0.10 / sum,
  });
  const proportionalScore = computeQualityScore(baseSignals).quality_score;

  console.log(`  wTotal for partial override case: ${sum} (0.60+0.20+0.15+0.15+0.10+0.10)`);

  assert(
    Math.abs(partialScore - proportionalScore) < 0.01,
    `Partial override (${partialScore}) must equal proportional full vector (${proportionalScore})`,
  );
  __setQualityWeightsOverride(null);
  console.log('Section 2 PASS — partial override equals proportional full vector:', partialScore, '~=', proportionalScore);
}

// Section 3 — Complete override that already sums to 1.0 is unchanged by normalization
{
  __setQualityWeightsOverride({
    outcome_score: 0.50, engagement_score: 0.10, sentiment_arc: 0.10,
    progress_velocity: 0.10, cost_efficiency: 0.10, message_quality: 0.10,
  });
  const fullScore = computeQualityScore({ ...baseSignals, deal_won: true }).quality_score;
  assert(fullScore > 0 && fullScore <= 100, `complete override score must be in (0,100], got ${fullScore}`);
  __setQualityWeightsOverride(null);
  console.log('Section 3 PASS — complete 1.0 override score in range:', fullScore);
}

// Section 4 — All-zero override does not crash
{
  __setQualityWeightsOverride({
    outcome_score: 0, engagement_score: 0, sentiment_arc: 0,
    progress_velocity: 0, cost_efficiency: 0, message_quality: 0,
  });
  let threw = false;
  let result;
  try { result = computeQualityScore(baseSignals); } catch { threw = true; }
  assert(!threw, 'all-zero weights must not throw or produce NaN');
  assert(result !== undefined && !Number.isNaN(result.quality_score), 'quality_score must not be NaN');
  __setQualityWeightsOverride(null);
  console.log('Section 4 PASS — all-zero weights do not throw, quality_score:', result.quality_score);
}

console.log('\nAll weight-normalization tests passed.');
