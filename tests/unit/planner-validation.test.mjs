/**
 * Smoke test: validatePlannerOutput structural validation.
 * No MongoDB or AI client needed — pure logic tests.
 * Run: node tests/unit/planner-validation.test.mjs
 */

// Set env before any app module loads (dynamic imports below respect this order)
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.REDIS_KEY_PREFIX ||= 'acme:test:';
process.env.TELEGRAM_BOT_TOKEN ||= 'placeholder:token';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '123456789';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let passed = 0;
let failed = 0;

function ok(label, condition) {
  if (condition) {
    console.log(`  PASS: ${label}`);
    passed++;
  } else {
    console.error(`  FAIL: ${label}`);
    failed++;
  }
}

function assertThrows(fn, expectedField, label) {
  try {
    fn();
    console.error(`  FAIL: ${label} — expected PlannerValidationError, got no error`);
    failed++;
    return null;
  } catch (err) {
    return err;
  }
}

const { validatePlannerOutput, PlannerValidationError } = await import('../../dist/conversation/planner.js');

const VALID_INPUT = {
  reply: 'Aapko Acme kaafi kaam aayega.',
  intent: 'pricing_question',
  confidence: 0.85,
  lead_state_update: {
    deal_weight_delta: 0,
    detected_pains: ['billing_manual'],
    detected_signals_positive: ['asked_pricing'],
    detected_signals_negative: [],
  },
  predicted_next_questions: [
    { q: 'Demo kab hoga?', intent: 'demo_request', prepared_answer: 'Kal 11am free ho?', confidence: 0.8 },
    { q: 'Koi setup charge?', intent: 'pricing_question', prepared_answer: 'Setup free hai.', confidence: 0.7 },
    { q: 'EMI milta hai?', intent: 'pricing_question', prepared_answer: 'Monthly billing hai.', confidence: 0.6 },
  ],
  risk_flags: [],
  approval_load_inputs: {
    legal_risk: 0,
    financial_risk: 1,
    brand_risk: 0,
    hallucination_risk: 0,
  },
};

console.log('\nTest 1 — Valid output passes through');
try {
  const result = validatePlannerOutput(VALID_INPUT);
  ok('result.reply is string', typeof result.reply === 'string');
  ok('result.intent is string', typeof result.intent === 'string');
  ok('deal_weight_delta is number', typeof result.lead_state_update.deal_weight_delta === 'number');
  ok('deal_weight_delta=0 passes (zero is valid number)', result.lead_state_update.deal_weight_delta === 0);
} catch (err) {
  console.error(`  FAIL: threw unexpectedly — ${err.message}`);
  failed++;
}

console.log('\nTest 2 — Missing reply throws with field="reply"');
{
  const input = { ...VALID_INPUT };
  delete input.reply;
  const err = assertThrows(() => validatePlannerOutput(input), 'reply', 'missing reply');
  if (err) {
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('field === "reply"', err instanceof PlannerValidationError && err.field === 'reply');
  }
}

console.log('\nTest 3 — Missing lead_state_update throws with field="lead_state_update"');
{
  const { lead_state_update: _lsu, ...input } = VALID_INPUT;
  const err = assertThrows(() => validatePlannerOutput(input), 'lead_state_update', 'missing lead_state_update');
  if (err) {
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('field === "lead_state_update"', err instanceof PlannerValidationError && err.field === 'lead_state_update');
  }
}

console.log('\nTest 4 — Missing deal_weight_delta throws with correct nested field');
{
  const input = {
    ...VALID_INPUT,
    lead_state_update: {
      detected_pains: [],
      detected_signals_positive: [],
      detected_signals_negative: [],
      // deal_weight_delta missing
    },
  };
  const err = assertThrows(() => validatePlannerOutput(input), 'lead_state_update.deal_weight_delta', 'missing deal_weight_delta');
  if (err) {
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('field === "lead_state_update.deal_weight_delta"', err instanceof PlannerValidationError && err.field === 'lead_state_update.deal_weight_delta');
  }
}

console.log('\nTest 5 — Missing approval_load_inputs.hallucination_risk throws');
{
  const input = {
    ...VALID_INPUT,
    approval_load_inputs: {
      legal_risk: 0,
      financial_risk: 0,
      brand_risk: 0,
      // hallucination_risk missing
    },
  };
  const err = assertThrows(() => validatePlannerOutput(input), 'approval_load_inputs.hallucination_risk', 'missing hallucination_risk');
  if (err) {
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('field === "approval_load_inputs.hallucination_risk"', err instanceof PlannerValidationError && err.field === 'approval_load_inputs.hallucination_risk');
  }
}

console.log('\nTest 6 — null root throws with field="(root)"');
{
  const err = assertThrows(() => validatePlannerOutput(null), '(root)', 'null root');
  if (err) {
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('field === "(root)"', err instanceof PlannerValidationError && err.field === '(root)');
  }
}

console.log('\nTest 7 — Error is instanceof Error and PlannerValidationError');
{
  try {
    validatePlannerOutput(null);
    console.error('  FAIL: expected throw');
    failed++;
  } catch (err) {
    ok('instanceof Error', err instanceof Error);
    ok('instanceof PlannerValidationError', err instanceof PlannerValidationError);
    ok('err.name === "PlannerValidationError"', err.name === 'PlannerValidationError');
  }
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) process.exit(1);
