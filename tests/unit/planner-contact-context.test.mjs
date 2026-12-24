// tests/unit/planner-contact-context.test.mjs
// Usage: tsc && node tests/unit/planner-contact-context.test.mjs
// No API keys, no MongoDB, no Redis required.
//
// Covers step 3a — planner contact-awareness:
//   - contact_name / contact_role / language_preference render in the USER prompt
//   - sibling_context renders ("Other people we're already talking to ...")
//   - NONE of it leaks into the cached SYSTEM prompt (cache safety, again)
//   - empty sibling_context → no sibling header

import assert from 'node:assert/strict';

process.env.MONGODB_URI        = process.env.MONGODB_URI        ?? 'mongodb://localhost:27017/test';
process.env.REDIS_URL          = process.env.REDIS_URL          ?? 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? 'test-token';
process.env.AI_PROVIDER_MODE   = process.env.AI_PROVIDER_MODE   ?? 'mock';
process.env.AGENT_ENV          = process.env.AGENT_ENV          ?? 'local';

const { _buildUserPromptForTest, _getPlannerSystemPromptForTrace } =
  await import('../../dist/conversation/planner.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \u2713 ${name}`);
    passed++;
  } catch (err) {
    console.log(`  \u2717 ${name}: ${err.message}`);
    failed++;
  }
}

function baseCtx(overrides = {}) {
  return {
    lead_id: '000000000000000000000001',
    business_name: 'Anu Bakery',
    current_stage: 'engaged',
    current_deal_weight: 30,
    detected_pains_so_far: [],
    channel: 'instagram',
    persona: 'brand_team',
    conversation_history: [{ direction: 'inbound', body: 'Hi, this is Ramesh' }],
    kb_context: [],
    product_doc_context: [],
    inbound_body: 'Aapka product kya karta hai?',
    conversation_id: '000000000000000000000002',
    ...overrides,
  };
}

const SIBLINGS = [
  {
    name: 'Rakesh',
    role: 'owner / buyer',
    channel: 'email',
    turns: 6,
    last_active_date: '2026-05-24',
    sentiment: 'positive',
    last_snippet: 'pricing ka detail bhejo',
  },
];

console.log('\n— contact identity in user prompt —');

await test('contact name/role/language render in USER prompt', () => {
  const user = _buildUserPromptForTest(
    baseCtx({ contact_name: 'Ramesh', contact_role: 'nephew', language_preference: 'Hindi' }),
  );
  assert.ok(user.includes('Ramesh'), 'contact name missing');
  assert.ok(user.includes('nephew'), 'role missing');
  assert.ok(user.includes('Hindi'), 'language missing');
});

await test('contact line absent when no contact fields', () => {
  const user = _buildUserPromptForTest(baseCtx());
  assert.ok(!user.includes('\nContact:'), 'contact line should not render');
});

console.log('\n— sibling context —');

await test('sibling context renders names, channel, snippet', () => {
  const user = _buildUserPromptForTest(baseCtx({ sibling_context: SIBLINGS }));
  assert.ok(user.includes("Other people we're already talking to"), 'sibling header missing');
  assert.ok(user.includes('Rakesh'), 'sibling name missing');
  assert.ok(user.includes('owner / buyer'), 'sibling role missing');
  assert.ok(user.includes('email'), 'sibling channel missing');
  assert.ok(user.includes('pricing ka detail bhejo'), 'sibling snippet missing');
  assert.ok(user.includes("Don't re-pitch"), 'sibling guidance missing');
});

await test('empty sibling_context → no sibling header', () => {
  const user = _buildUserPromptForTest(baseCtx({ sibling_context: [] }));
  assert.ok(!user.includes("Other people we're already talking to"), 'header should be absent');
});

await test('sibling with no name shows "Unknown contact"', () => {
  const user = _buildUserPromptForTest(
    baseCtx({ sibling_context: [{ channel: 'whatsapp', turns: 2 }] }),
  );
  assert.ok(user.includes('Unknown contact'), 'fallback label missing');
});

console.log('\n— cache safety (system prompt invariant) —');

await test('contact + sibling data NEVER appear in the SYSTEM prompt', () => {
  // Render a user prompt loaded with per-turn data, then confirm the system
  // prompt is clean — the cached prefix must not carry any of it.
  _buildUserPromptForTest(
    baseCtx({ contact_name: 'Ramesh', sibling_context: SIBLINGS, persona_notes: 'prefers Hindi' }),
  );
  const system = _getPlannerSystemPromptForTrace();
  for (const needle of ['Ramesh', 'Rakesh', "Other people we're already talking to", 'prefers Hindi']) {
    assert.ok(!system.includes(needle), `"${needle}" leaked into system prompt`);
  }
  assert.ok(system.length > 1000, 'system prompt unexpectedly short — caching threshold at risk');
});

await test('persona_notes still renders (regression)', () => {
  const user = _buildUserPromptForTest(baseCtx({ persona_notes: 'Ramesh answers the phone, not the buyer' }));
  assert.ok(user.includes('Operator note on this lead'), 'persona header missing');
  assert.ok(user.includes('Ramesh answers the phone'), 'persona text missing');
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
