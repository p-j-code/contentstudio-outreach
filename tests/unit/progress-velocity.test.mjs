/**
 * Smoke test for: progress_velocity scoring dimension.
 * Run with: AI_PROVIDER_MODE=mock AGENT_ENV=local DISABLE_QUEUE=1 node tests/unit/progress-velocity.test.mjs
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
const { _extractSignalsForTest } = await import('../../dist/learning/score-conversation.js');

// Use a weights override that isolates progress_velocity to make assertions on the
// composite stable regardless of other dimension values.
const ISOLATED_WEIGHTS = {
  outcome_score: 0.0,
  engagement_score: 0.0,
  sentiment_arc: 0.0,
  progress_velocity: 1.0,
  cost_efficiency: 0.0,
  message_quality: 0.0,
};

/** Minimal ConversationSignals with safe defaults for fields not under test. */
function makeSignals(overrides = {}) {
  return {
    demo_booked: false,
    demo_attended: false,
    deal_won: false,
    churned_within_60d: false,
    deal_value_inr: 0,
    total_outbound: 5,
    total_inbound: 3,
    avg_reply_length: 80,
    conversation_turn_count: 10,
    time_to_first_reply_minutes: 30,
    sentiment_first_msg: 'neutral',
    sentiment_last_msg: 'neutral',
    deal_weight_delta: 0,
    days_since_first_touch: 7,
    pipeline_stage_movement: 1,
    turn_count_to_next_stage: 5,
    dead_silence_periods: 0,
    ghosting_after_n_followups: 0,
    ai_cost_inr_total: 20,
    founder_minutes_involved: 0,
    approvals_required: 0,
    approval_first_pass_rate: 0.8,
    drafts_rejected: 0,
    drafts_edited: 0,
    hallucination_flags: 0,
    ...overrides,
  };
}

// --- Test 1: Imported high-stage lead gets velocity=0 ---
{
  __setQualityWeightsOverride(ISOLATED_WEIGHTS);
  // After the fix: a 1-turn lead at 'negotiating' (stageVal=5) → pipeline_stage_movement = 0
  const signals = makeSignals({ pipeline_stage_movement: 0, days_since_first_touch: 1 });
  const result = computeQualityScore(signals);
  assert.strictEqual(
    result.dimensions?.progress_velocity ?? result.progress_velocity,
    0,
    `Test 1 FAIL: expected progress_velocity=0 for imported high-stage lead, got ${result.progress_velocity}`,
  );
  __setQualityWeightsOverride(null);
  console.log('Test 1 PASS — imported high-stage lead (movement=0) produces velocity=0');
}

// --- Test 2: Two active conversations have different velocity scores ---
{
  __setQualityWeightsOverride(ISOLATED_WEIGHTS);
  // Conv A: 2 stages in 7 days → stagesPerWeek=2 → 2*50=100
  const signalsA = makeSignals({ pipeline_stage_movement: 2, days_since_first_touch: 7 });
  const resultA = computeQualityScore(signalsA);
  const velA = resultA.progress_velocity;

  // Conv B: 1 stage in 30 days → stagesPerWeek≈0.233 → 0.233*50≈11.7
  const signalsB = makeSignals({ pipeline_stage_movement: 1, days_since_first_touch: 30 });
  const resultB = computeQualityScore(signalsB);
  const velB = resultB.progress_velocity;

  assert(velA > velB, `Test 2 FAIL: expected velA(${velA}) > velB(${velB})`);
  assert(velB < 20, `Test 2 FAIL: expected velB(${velB}) < 20`);
  __setQualityWeightsOverride(null);
  console.log(`Test 2 PASS — A(2 stages/7d)=${velA}, B(1 stage/30d)=${velB}`);
}

// --- Test 3: extractSignals produces correct pipeline_stage_movement ---
{
  const now = new Date();
  const makeConv = (total_turns) => ({
    _id: { toString: () => 'abc123' },
    started_at: new Date(Date.now() - 86400000 * 7),
    last_activity_at: now,
    total_outbound: 5,
    total_inbound: 5,
    total_turns: total_turns,
    lead_id: { toString: () => 'lead1' },
  });
  const makeMessages = () => [];
  const makeLead = (pipeline_stage) => ({
    _id: { toString: () => 'lead1' },
    deal_weight: 10,
    tier: 'B',
    pipeline_stage,
    toString: () => 'lead1',
  });

  // 3a: 1 turn, 'negotiating' (stageVal=5) → min(5, floor(1/5)=0) = 0
  const signals3a = _extractSignalsForTest(makeConv(1), makeLead('negotiating'), makeMessages());
  assert.strictEqual(
    signals3a.pipeline_stage_movement,
    0,
    `Test 3a FAIL: expected 0, got ${signals3a.pipeline_stage_movement}`,
  );
  console.log('Test 3a PASS — 1-turn negotiating lead: pipeline_stage_movement=0');

  // 3b: 10 turns, 'demo_booked' (stageVal=3) → min(3, floor(10/5)=2) = 2
  const signals3b = _extractSignalsForTest(makeConv(10), makeLead('demo_booked'), makeMessages());
  assert.strictEqual(
    signals3b.pipeline_stage_movement,
    2,
    `Test 3b FAIL: expected 2, got ${signals3b.pipeline_stage_movement}`,
  );
  console.log('Test 3b PASS — 10-turn demo_booked lead: pipeline_stage_movement=2');
}

// --- Test 4: daysSinceStart floor is 1 day ---
{
  const justStartedConv = {
    _id: { toString: () => 'abc' },
    started_at: new Date(), // right now
    last_activity_at: new Date(),
    total_outbound: 1,
    total_inbound: 0,
    total_turns: 1,
    lead_id: { toString: () => 'lead1' },
  };
  const lead4 = { _id: { toString: () => 'l1' }, deal_weight: 10, tier: 'B', pipeline_stage: 'touched' };
  const signals4 = _extractSignalsForTest(justStartedConv, lead4, []);
  assert(
    signals4.days_since_first_touch >= 1,
    `Test 4 FAIL: expected days_since_first_touch >= 1, got ${signals4.days_since_first_touch}`,
  );
  console.log(`Test 4 PASS — just-started conv: days_since_first_touch=${signals4.days_since_first_touch}`);
}

// --- Test 5: progressVelocityScore zero-movement guard returns 0 ---
{
  __setQualityWeightsOverride(ISOLATED_WEIGHTS);
  const signals5 = makeSignals({ pipeline_stage_movement: 0, days_since_first_touch: 1 });
  const result5 = computeQualityScore(signals5);
  assert.strictEqual(result5.progress_velocity, 0, `Test 5 FAIL: expected 0, got ${result5.progress_velocity}`);
  __setQualityWeightsOverride(null);
  console.log('Test 5 PASS — zero movement guard: progress_velocity=0');
}

// --- Test 6: Fast progression still maxes out ---
{
  __setQualityWeightsOverride(ISOLATED_WEIGHTS);
  // 2 stages in 7 days: stagesPerWeek = (2/7)*7 = 2 → 2*50 = 100
  const signals6 = makeSignals({ pipeline_stage_movement: 2, days_since_first_touch: 7 });
  const result6 = computeQualityScore(signals6);
  assert.strictEqual(result6.progress_velocity, 100, `Test 6 FAIL: expected 100, got ${result6.progress_velocity}`);
  __setQualityWeightsOverride(null);
  console.log('Test 6 PASS — 2 stages in 7 days: progress_velocity=100');
}

// --- Test 7: turn_count_to_next_stage falls back correctly when movement=0 ---
{
  const conv7 = {
    _id: { toString: () => 'abc' },
    started_at: new Date(Date.now() - 86400000 * 3),
    last_activity_at: new Date(),
    total_outbound: 1,
    total_inbound: 0,
    total_turns: 1,
    lead_id: { toString: () => 'lead1' },
  };
  const lead7 = { _id: { toString: () => 'l1' }, deal_weight: 10, tier: 'B', pipeline_stage: 'negotiating' };
  const signals7 = _extractSignalsForTest(conv7, lead7, []);
  // pipeline_stage_movement = 0 → turn_count_to_next_stage should equal conversation_turn_count
  assert.strictEqual(
    signals7.pipeline_stage_movement,
    0,
    `Test 7 setup FAIL: expected movement=0, got ${signals7.pipeline_stage_movement}`,
  );
  assert.strictEqual(
    signals7.turn_count_to_next_stage,
    signals7.conversation_turn_count,
    `Test 7 FAIL: expected turn_count_to_next_stage=${signals7.conversation_turn_count}, got ${signals7.turn_count_to_next_stage}`,
  );
  console.log(`Test 7 PASS — movement=0, turn_count_to_next_stage=${signals7.turn_count_to_next_stage} (=conversation_turn_count=${signals7.conversation_turn_count})`);
}

console.log('\nAll progress-velocity tests passed.');
