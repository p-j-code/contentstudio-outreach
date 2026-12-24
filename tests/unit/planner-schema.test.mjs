import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// structured planner output: Zod schema validation + mock branch.
// Usage: tsc && node tests/unit/planner-schema.test.mjs
// No MongoDB/Redis/API keys needed — pure logic + mock-mode AI client.

import assert from 'node:assert/strict';

const { PlannerOutputSchema, validatePlannerOutput, PlannerValidationError } =
  await import('../../dist/conversation/planner-schema.js');
const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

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
  claims: ['Starter tier costs ₹1,999/mo'],
  proposed_slots: [{ label: 'Sat 11am IST', slot_type: 'online' }],
};

console.log('\nTest 1 — Full valid output (with claims + proposed_slots) parses');
await test('schema-valid, claims/proposed_slots typed correctly', () => {
  const result = validatePlannerOutput(VALID_INPUT);
  assert.deepEqual(result.claims, ['Starter tier costs ₹1,999/mo']);
  assert.deepEqual(result.proposed_slots, [{ label: 'Sat 11am IST', slot_type: 'online' }]);
});

console.log('\nTest 2 — claims defaults to [] when the model omits it (back-compat)');
await test('missing claims + proposed_slots still validates, claims defaults to []', () => {
  const { claims: _c, proposed_slots: _p, ...withoutNewFields } = VALID_INPUT;
  const result = validatePlannerOutput(withoutNewFields);
  assert.deepEqual(result.claims, []);
  assert.equal(result.proposed_slots, undefined);
});

console.log('\nTest 3 — malformed sample: wrong-typed claims fails validation gracefully');
await test('claims as a string (not array) throws PlannerValidationError, not a crash', () => {
  const malformed = { ...VALID_INPUT, claims: 'not-an-array' };
  assert.throws(
    () => validatePlannerOutput(malformed),
    (err) => {
      assert.ok(err instanceof PlannerValidationError, 'error is a PlannerValidationError');
      assert.equal(err.field, 'claims');
      return true;
    },
  );
});

console.log('\nTest 4 — malformed sample: missing required top-level field fails gracefully');
await test('missing reply throws PlannerValidationError with field="reply"', () => {
  const { reply: _r, ...malformed } = VALID_INPUT;
  assert.throws(
    () => validatePlannerOutput(malformed),
    (err) => {
      assert.ok(err instanceof PlannerValidationError);
      assert.equal(err.field, 'reply');
      assert.ok(err.zodError, 'carries the underlying ZodError for forensic detail');
      return true;
    },
  );
});

console.log('\nTest 5 — malformed sample: garbage input (not an object) fails gracefully, never throws unhandled');
await test('null input throws PlannerValidationError with field="(root)"', () => {
  assert.throws(
    () => validatePlannerOutput(null),
    (err) => {
      assert.ok(err instanceof PlannerValidationError);
      assert.equal(err.field, '(root)');
      return true;
    },
  );
});

console.log('\nTest 6 — direct PlannerOutputSchema.safeParse mirrors validatePlannerOutput');
await test('safeParse succeeds on VALID_INPUT, fails on malformed', () => {
  assert.equal(PlannerOutputSchema.safeParse(VALID_INPUT).success, true);
  assert.equal(PlannerOutputSchema.safeParse({ reply: 123 }).success, false);
});

console.log('\nTest 7 — mock-mode planner branch returns schema-valid output for every deterministic variant');
await test('all 4 mock planner variants (interested_pricing/wants_demo/cold_followup/objection_cost) are schema-valid', () => {
  // mockPlannerOutput picks a variant via `opts.user.length % 4` — these four
  // lengths (0,1,2,3) walk through all four deterministic variants.
  const userStrings = ['', 'a', 'ab', 'abc'];
  for (const user of userStrings) {
    const result = mockCall({ task: 'planner', system: 'sys', user, lead_id: 'test-lead' });
    const toolUse = result.tool_uses?.find((t) => t.name === 'plan_conversation_turn');
    assert.ok(toolUse, `mock planner returned a tool_use for user.length=${user.length}`);
    const parsed = PlannerOutputSchema.safeParse(toolUse.input);
    assert.ok(
      parsed.success,
      `mock planner output for user.length=${user.length} is schema-valid: ${parsed.success ? '' : JSON.stringify(parsed.error?.issues)}`,
    );
    assert.ok(Array.isArray(parsed.data.claims), 'claims is always an array (default [] applied when absent)');
  }
});

console.log('\nTest 8 — wants_demo mock variant exercises proposed_slots');
await test('the variant whose reply proposes meeting times returns proposed_slots', () => {
  // user.length=1 → 'wants_demo' per the mock\'s variant-selection modulo.
  const result = mockCall({ task: 'planner', system: 'sys', user: 'a', lead_id: 'test-lead' });
  const toolUse = result.tool_uses.find((t) => t.name === 'plan_conversation_turn');
  const parsed = PlannerOutputSchema.parse(toolUse.input);
  assert.ok(parsed.proposed_slots && parsed.proposed_slots.length > 0, 'proposed_slots present');
  assert.equal(parsed.proposed_slots[0].slot_type, 'online');
});

console.log('\nTest 9 — slot times are accepted with or without seconds, and must be UTC');
await test('iso_datetime accepts both precisions and rejects anything else', () => {
  const parse = (iso_datetime) =>
    PlannerOutputSchema.safeParse({ ...VALID_INPUT, proposed_slots: [{ label: 'Sat 11am IST', slot_type: 'online', iso_datetime }] }).success;
  for (const good of ['2026-01-05T10:00:00Z', '2026-01-05T10:00:00.000Z', '2026-01-05T10:00Z']) assert.equal(parse(good), true, good);
  for (const bad of ['2026-01-05', '2026-02-30T10:00Z', '2026-01-05T10:00:00+05:30', 'Saturday']) assert.equal(parse(bad), false, bad);
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) process.exit(1);
