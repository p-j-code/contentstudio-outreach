/**
 * tests/unit/mock-planner-canonical-intents-optout.test.mjs
 *
 * mockPlannerOutput previously emitted two
 * top-level `intent` values NOT in planner.ts's own "Intent taxonomy" system
 * prompt: 'cold_followup' (real value: 'follow_up') and 'objection_cost' (real
 * value: 'objection_price'). Worse, no mock variant could ever produce
 * 'opt_out', making orchestrator.ts's opt-out suppression path
 * (createDraftAndRoute's `if (r.intent === 'opt_out')` interception) entirely
 * untestable in mock mode.
 *
 * Proves:
 *   1. Sweeping every deterministic variant (opts.user.length % 5, for a full
 *      cycle of lengths) never produces an intent outside the canonical set
 *      planner.ts documents.
 *   2. At least one length DOES produce 'opt_out'.
 *   3. `PlannerOutputSchema` still validates every variant (no schema
 *      regression from the rename).
 *
 * Run: tsc && node tests/unit/mock-planner-canonical-intents-optout.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_mock_planner_intents';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const { mockCall, CANONICAL_PLANNER_INTENTS } = await import('../../dist/conversation/ai-client-mock.js');
const { PlannerOutputSchema } = await import('../../dist/conversation/planner-schema.js');

// Mirrors planner.ts's "Intent taxonomy" system-prompt section verbatim
// (planner.ts:392-408) — the source of truth the real model is instructed
// against. Duplicated here (not imported) because that list lives only
// inside a prompt string, not as a code value.
const EXPECTED_CANONICAL_INTENTS = [
  'greeting', 'pricing_question', 'demo_request', 'objection_price', 'objection_trust',
  'objection_timing', 'objection_feature', 'competitor_compare', 'feature_question',
  'support_request', 'referral', 'opt_out', 'follow_up', 'confused', 'positive_signal',
];

test('ai-client-mock.ts exports the canonical intent list and it matches planner.ts\'s taxonomy exactly', () => {
  assert.deepEqual([...CANONICAL_PLANNER_INTENTS].sort(), [...EXPECTED_CANONICAL_INTENTS].sort());
});

console.log('\n=== Sweeping all deterministic mock planner variants ===\n');

// The mock picks a variant via `opts.user.length % variants.length` (5
// variants) — sweep two full cycles (0..9) to exercise every variant twice.
const seenIntents = new Set();
for (let len = 0; len < 10; len++) {
  const user = 'x'.repeat(len);
  const result = mockCall({ task: 'planner', system: 'sys', user, lead_id: 'test-lead' });
  const toolUse = result.tool_uses?.find((t) => t.name === 'plan_conversation_turn');
  assert.ok(toolUse, `expected a tool_use for user.length=${len}`);
  const intent = toolUse.input.intent;
  seenIntents.add(intent);

  test(`user.length=${len} → intent '${intent}' is in the canonical set`, () => {
    assert.ok(
      EXPECTED_CANONICAL_INTENTS.includes(intent),
      `'${intent}' is NOT a canonical planner intent (planner.ts's taxonomy)`,
    );
  });

  test(`user.length=${len} → schema-valid PlannerOutput`, () => {
    const parsed = PlannerOutputSchema.safeParse(toolUse.input);
    assert.ok(parsed.success, `schema validation failed: ${JSON.stringify(parsed.error?.issues)}`);
  });
}

test("at least one deterministic variant produces intent 'opt_out' (previously unreachable in mock mode)", () => {
  assert.ok(seenIntents.has('opt_out'), `'opt_out' was never produced across lengths 0-9; saw: ${[...seenIntents].join(', ')}`);
});

test("no variant regresses to the old off-taxonomy values 'cold_followup' / 'objection_cost'", () => {
  assert.ok(!seenIntents.has('cold_followup'), 'cold_followup must no longer be emitted');
  assert.ok(!seenIntents.has('objection_cost'), 'objection_cost must no longer be emitted');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
