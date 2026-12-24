/**
 * Smoke test for: conversation-quality weights read the correct config node.
 * Run with: AI_PROVIDER_MODE=mock DRY_RUN=true AGENT_ENV=local node tests/unit/conversation-quality-weights.test.mjs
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

// Section 1 — Default weights: no override, composite is valid
{
  __setQualityWeightsOverride(null);
  const result = computeQualityScore(baseSignals);
  assert(result.quality_score >= 0 && result.quality_score <= 100, 'quality_score in [0,100]');
  assert(typeof result.sentiment_arc === 'number', 'sentiment_arc present in dimensional scores');
  assert(result.quality_score > 0, 'non-zero score for non-trivial signals');
  console.log('Section 1 PASS — default weights produce valid score:', result.quality_score);
}

// Section 2 — Override actually changes the composite
{
  const winSignals = { ...baseSignals, deal_won: true };

  __setQualityWeightsOverride(null);
  const defaultResult = computeQualityScore(winSignals);

  __setQualityWeightsOverride({
    outcome_score: 0.94,
    engagement_score: 0.01,
    sentiment_arc: 0.01,
    progress_velocity: 0.01,
    cost_efficiency: 0.02,
    message_quality: 0.01,
  });
  const overriddenResult = computeQualityScore(winSignals);

  assert(
    Math.abs(defaultResult.quality_score - overriddenResult.quality_score) > 1,
    `Override should change quality_score: default=${defaultResult.quality_score}, overridden=${overriddenResult.quality_score}`,
  );
  __setQualityWeightsOverride(null);
  console.log('Section 2 PASS — override changes composite:', defaultResult.quality_score, '->', overriddenResult.quality_score);
}

// Section 3 — Bad key throws (typo guard)
{
  __setQualityWeightsOverride({
    open_rate: 0.5,
    reply_rate: 0.5,
  });
  let threw = false;
  let throwMsg = '';
  try { computeQualityScore(baseSignals); } catch (err) { threw = true; throwMsg = err.message; }
  assert(threw, 'Should throw on unknown weight keys');
  assert(throwMsg.includes('open_rate'), `Error message should name the bad key; got: ${throwMsg}`);
  __setQualityWeightsOverride(null);
  console.log('Section 3 PASS — bad key throws:', throwMsg.slice(0, 80));
}

// Section 4 — Valid partial override does not throw
{
  __setQualityWeightsOverride({
    outcome_score: 0.50, engagement_score: 0.10,
    sentiment_arc: 0.10, progress_velocity: 0.10, cost_efficiency: 0.10, message_quality: 0.10,
  });
  let partialResult;
  let partialThrew = false;
  try { partialResult = computeQualityScore(baseSignals); } catch { partialThrew = true; }
  assert(!partialThrew, 'Valid keys should not throw');
  assert(partialResult && partialResult.quality_score >= 0, 'Partial override returns valid score');
  __setQualityWeightsOverride(null);
  console.log('Section 4 PASS — valid partial override score:', partialResult.quality_score);
}

console.log('\nAll conversation-quality weights tests passed.');
