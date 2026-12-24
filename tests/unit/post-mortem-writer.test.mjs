import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// Post-mortem AI generation core.
// Usage: tsc && node tests/unit/post-mortem-writer.test.mjs
//
// Section 1 — won conversation fixture: winning_signals_if_won populated
// Section 2 — lost conversation fixture: hypothesis_if_lost populated instead
// Section 3 — key_turning_points turn range validation (Zod/structured-output rejection)
// Section 4 — AiTaskKind + mock wiring sanity

import assert from 'node:assert/strict';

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

const { generatePostMortem, validatePostMortemOutput, PostMortemValidationError, PostMortemOutputSchema } =
  await import('../../dist/learning/post-mortem-writer.js');

await test('AI_PROVIDER_MODE is mock (precondition)', () => {
  assert.equal(process.env.AI_PROVIDER_MODE, 'mock');
});

// ============================================================
// Section 1 — won conversation fixture
// ============================================================
console.log('\nSection 1 — won conversation fixture: winning_signals_if_won populated');

const wonTranscript = [
  { direction: 'outbound', body: 'Hi! Saw your Diwali collection — beautiful work.', variant_label: 'AI:cold_followup' },
  { direction: 'inbound', body: 'Thanks! What is this about?', sentiment: { label: 'neutral' } },
  { direction: 'outbound', body: 'We help bakers manage billing + inventory. Interested in a 3-min demo?', variant_label: 'KB:demo_request/A' },
  { direction: 'inbound', body: 'Yes please, send pricing too.', sentiment: { label: 'positive' } },
  { direction: 'outbound', body: 'Starter is 1999, Growth 3999, Scale 7999/mo.', variant_label: 'KB:pricing_question/A' },
  { direction: 'inbound', body: 'Sat 11am works for the demo.', sentiment: { label: 'positive' } },
];

const wonInput = {
  lead_id: 'lead-won-1',
  conversation_id: 'conv-won-1',
  brand: 'acme',
  business_name: 'Rolling Pin Bakers',
  verdict: 'won',
  messages: wonTranscript,
  signals: { quality_score: 82, outcome_score: 90, engagement_score: 75, deal_weight_at_score: 95, deal_value_inr: 3999 },
};

let wonResult;
await test('generatePostMortem() succeeds for a won conversation fixture', async () => {
  wonResult = await generatePostMortem(wonInput);
  assert.equal(wonResult.ok, true);
});

await test('won post-mortem has a non-empty, schema-valid winning_signals_if_won array', () => {
  assert.ok(Array.isArray(wonResult.post_mortem.winning_signals_if_won));
  assert.ok(wonResult.post_mortem.winning_signals_if_won.length > 0);
  for (const s of wonResult.post_mortem.winning_signals_if_won) {
    assert.equal(typeof s, 'string');
    assert.ok(s.length > 0);
  }
});

await test('won post-mortem does NOT populate hypothesis_if_lost', () => {
  assert.equal(wonResult.post_mortem.hypothesis_if_lost, undefined);
});

await test('won post-mortem verdict + generated_at are stamped correctly', () => {
  assert.equal(wonResult.post_mortem.verdict, 'won');
  assert.ok(wonResult.post_mortem.generated_at instanceof Date);
});

await test('the whole post_mortem shape parses against PostMortemOutputSchema', () => {
  const { generated_at, verdict, ...structuredPart } = wonResult.post_mortem;
  const parsed = PostMortemOutputSchema.safeParse(structuredPart);
  assert.equal(parsed.success, true);
});

await test('same fixture generates an identical post-mortem on a second call (deterministic mock)', async () => {
  const second = await generatePostMortem(wonInput);
  assert.equal(second.ok, true);
  assert.deepEqual(second.post_mortem.winning_signals_if_won, wonResult.post_mortem.winning_signals_if_won);
  assert.deepEqual(second.post_mortem.key_turning_points, wonResult.post_mortem.key_turning_points);
});

// ============================================================
// Section 2 — lost conversation fixture
// ============================================================
console.log('\nSection 2 — lost conversation fixture: hypothesis_if_lost populated instead');

const lostTranscript = [
  { direction: 'outbound', body: 'Hi! Saw your store on Instagram — nice inventory.', variant_label: 'AI:cold_followup' },
  { direction: 'inbound', body: 'Ok what do you sell?', sentiment: { label: 'neutral' } },
  { direction: 'outbound', body: 'Acme — billing + inventory + supplier tracking for bakers.', variant_label: 'KB:pricing_question/B' },
  { direction: 'inbound', body: 'Too costly for us right now.', sentiment: { label: 'negative' } },
];

const lostInput = {
  lead_id: 'lead-lost-1',
  conversation_id: 'conv-lost-1',
  brand: 'acme',
  business_name: 'Small Town Bakers',
  verdict: 'lost',
  messages: lostTranscript,
  signals: { quality_score: 30, outcome_score: 10, engagement_score: 40 },
};

let lostResult;
await test('generatePostMortem() succeeds for a lost conversation fixture', async () => {
  lostResult = await generatePostMortem(lostInput);
  assert.equal(lostResult.ok, true);
});

await test('lost post-mortem has a non-empty hypothesis_if_lost string', () => {
  assert.equal(typeof lostResult.post_mortem.hypothesis_if_lost, 'string');
  assert.ok(lostResult.post_mortem.hypothesis_if_lost.length > 0);
});

await test('lost post-mortem does NOT populate winning_signals_if_won', () => {
  assert.equal(lostResult.post_mortem.winning_signals_if_won, undefined);
});

await test('lost post-mortem verdict is stamped correctly', () => {
  assert.equal(lostResult.post_mortem.verdict, 'lost');
});

// ============================================================
// Section 3 — key_turning_points turn-range validation
// ============================================================
console.log('\nSection 3 — key_turning_points turn range is validated against the real transcript length');

await test('a fixture seeded to reference an out-of-range turn is REJECTED (schema_invalid), not silently accepted', async () => {
  const badInput = {
    ...wonInput,
    conversation_id: 'conv-won-badturn-1',
    business_name: 'SEEDBADTURN Bakers',
  };
  const result = await generatePostMortem(badInput);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'schema_invalid');
});

await test('validatePostMortemOutput() throws PostMortemValidationError when turn >= transcriptLength', () => {
  assert.throws(
    () =>
      validatePostMortemOutput(
        {
          winning_signals_if_won: ['fast replies'],
          key_turning_points: [{ turn: 6, event: 'demo confirmed', deal_weight_delta: 10 }],
        },
        { verdict: 'won', transcriptLength: 6 }, // valid indices are 0..5 — turn 6 is out of range
      ),
    PostMortemValidationError,
  );
});

await test('validatePostMortemOutput() accepts a turn equal to the last valid index (boundary, not off-by-one)', () => {
  const parsed = validatePostMortemOutput(
    {
      winning_signals_if_won: ['fast replies'],
      key_turning_points: [{ turn: 5, event: 'demo confirmed', deal_weight_delta: 10 }],
    },
    { verdict: 'won', transcriptLength: 6 },
  );
  assert.equal(parsed.key_turning_points[0].turn, 5);
});

await test('validatePostMortemOutput() throws when verdict=won but winning_signals_if_won is missing', () => {
  assert.throws(
    () =>
      validatePostMortemOutput(
        { key_turning_points: [{ turn: 0, event: 'opener sent', deal_weight_delta: 2 }] },
        { verdict: 'won', transcriptLength: 6 },
      ),
    PostMortemValidationError,
  );
});

await test('validatePostMortemOutput() throws when verdict=lost but hypothesis_if_lost is missing', () => {
  assert.throws(
    () =>
      validatePostMortemOutput(
        { key_turning_points: [{ turn: 0, event: 'opener sent', deal_weight_delta: 2 }] },
        { verdict: 'lost', transcriptLength: 6 },
      ),
    PostMortemValidationError,
  );
});

await test('PostMortemOutputSchema.safeParse rejects a non-object payload without throwing', () => {
  const result = PostMortemOutputSchema.safeParse('not an object');
  assert.equal(result.success, false);
});

// ============================================================
// Section 4 — AiTaskKind + mock wiring sanity
// ============================================================
console.log('\nSection 4 — post_mortem_generation AiTaskKind + mock branch wiring');

await test('an empty transcript produces zero key_turning_points, no crash', async () => {
  const result = await generatePostMortem({
    lead_id: 'lead-empty-1',
    conversation_id: 'conv-empty-1',
    brand: 'acme',
    business_name: 'Empty Transcript Co',
    verdict: 'lost',
    messages: [],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.post_mortem.key_turning_points, []);
});

await test('ai_cost_inr and ai_model are surfaced on a successful generation', () => {
  assert.equal(typeof wonResult.ai_cost_inr, 'number');
  assert.ok(wonResult.ai_cost_inr > 0);
  assert.equal(typeof wonResult.ai_model, 'string');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
