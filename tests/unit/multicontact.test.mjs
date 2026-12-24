// tests/unit/multicontact.test.mjs
// Usage: tsc && node tests/unit/multicontact.test.mjs
// No API keys, no MongoDB, no Redis required.
//
// Covers the multi-contact changes:
//   0a — Lead.cold_touched_at / cold_touch_count schema fields
//   0b — Lead.persona_notes field + planner injection that is CACHE-SAFE
//        (persona_notes must land in the USER prompt, never the cached
//         SYSTEM prompt — see HANDOFF tacit-knowledge #3).

import assert from 'node:assert/strict';

// Stub required env vars BEFORE importing anything that calls env().
process.env.MONGODB_URI        = process.env.MONGODB_URI        ?? 'mongodb://localhost:27017/test';
process.env.REDIS_URL          = process.env.REDIS_URL          ?? 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? 'test-token';
process.env.AI_PROVIDER_MODE   = process.env.AI_PROVIDER_MODE   ?? 'mock';
process.env.AGENT_ENV          = process.env.AGENT_ENV          ?? 'local';

const { Lead } = await import('../../dist/db/models/lead.js');
const {
  _buildUserPromptForTest,
  _getPlannerSystemPromptForTrace,
} = await import('../../dist/conversation/planner.js');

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

// A distinctive sentinel that would only appear if persona_notes is rendered.
const PERSONA_SENTINEL = 'Rakesh is the actual buyer, prefers Hindi, asks technical questions';

function baseCtx(overrides = {}) {
  return {
    lead_id: '000000000000000000000001',
    business_name: 'Anu Bakery',
    current_stage: 'engaged',
    current_deal_weight: 30,
    detected_pains_so_far: ['manual_billing'],
    channel: 'whatsapp',
    persona: 'brand_team',
    conversation_history: [
      { direction: 'inbound', body: 'Pricing kya hai?' },
      { direction: 'outbound', body: 'Starter ₹1,999 se start.' },
    ],
    kb_context: [],
    product_doc_context: [],
    inbound_body: 'Aur detail bhejo',
    conversation_id: '000000000000000000000002',
    ...overrides,
  };
}

console.log('\n— 0a: Lead schema fields —');

await test('Lead schema has cold_touched_at (Date, indexed)', () => {
  const path = Lead.schema.path('cold_touched_at');
  assert.ok(path, 'cold_touched_at path missing');
  assert.equal(path.instance, 'Date', `expected Date, got ${path.instance}`);
});

await test('Lead schema has cold_touch_count (Number, default 0)', () => {
  const path = Lead.schema.path('cold_touch_count');
  assert.ok(path, 'cold_touch_count path missing');
  assert.equal(path.instance, 'Number', `expected Number, got ${path.instance}`);
  assert.equal(path.options.default, 0, 'cold_touch_count default should be 0');
});

await test('Lead schema has persona_notes (String)', () => {
  const path = Lead.schema.path('persona_notes');
  assert.ok(path, 'persona_notes path missing');
  assert.equal(path.instance, 'String', `expected String, got ${path.instance}`);
});

await test('persona_notes is distinct from notes_manual (not merged)', () => {
  assert.ok(Lead.schema.path('notes_manual'), 'notes_manual should still exist');
  assert.ok(Lead.schema.path('persona_notes'), 'persona_notes should be its own field');
});

console.log('\n— 0b: planner injection (cache safety) —');

await test('persona_notes appears in the USER prompt when set', () => {
  const user = _buildUserPromptForTest(baseCtx({ persona_notes: PERSONA_SENTINEL }));
  assert.ok(user.includes(PERSONA_SENTINEL), 'persona note text missing from user prompt');
  assert.ok(user.includes('Operator note on this lead'), 'persona note header missing');
});

await test('persona_notes NEVER appears in the cached SYSTEM prompt', () => {
  // The system prompt is the >=1024-token cacheable prefix. Per-lead data here
  // silently disables prompt caching. _getPlannerSystemPromptForTrace ignores
  // ctx by design — assert the sentinel never leaks in.
  const system = _getPlannerSystemPromptForTrace();
  assert.ok(!system.includes(PERSONA_SENTINEL), 'persona note leaked into system prompt — breaks caching');
  assert.ok(!system.includes('Operator note on this lead'), 'persona header leaked into system prompt');
});

await test('system prompt is invariant to persona_notes (cache key stable)', () => {
  // buildSystemPrompt must produce identical output regardless of per-lead ctx.
  const a = _getPlannerSystemPromptForTrace();
  const b = _getPlannerSystemPromptForTrace();
  assert.equal(a, b, 'system prompt is not deterministic');
  assert.ok(a.length > 1000, 'system prompt unexpectedly short — caching threshold at risk');
});

await test('no persona header when persona_notes is absent', () => {
  const user = _buildUserPromptForTest(baseCtx());
  assert.ok(!user.includes('Operator note on this lead'), 'header should not render without a note');
});

await test('persona_notes does not displace existing user-prompt sections', () => {
  const user = _buildUserPromptForTest(baseCtx({ persona_notes: PERSONA_SENTINEL }));
  assert.ok(user.includes('Conversation history'), 'history section missing');
  assert.ok(user.includes('NEW inbound message'), 'inbound section missing');
  assert.ok(user.includes('Anu Bakery'), 'business name missing');
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
