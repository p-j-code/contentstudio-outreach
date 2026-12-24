/**
 * few-shot retrieval goes real: embedding population +
 * cosine-similarity retrieval + planner injection.
 *
 * Section 1 — planner injection (no Mongo needed, mirrors
 *   tests/unit/planner-contact-context.test.mjs's _buildUserPromptForTest seam):
 *   - flag off (fewShotTraces=[]) -> byte-identical to the no-few-shot prompt
 *   - flag on with examples -> '## Few-shot examples' appears in the USER
 *     prompt, never the cached system prompt
 *   - token budget (1200) drops whole trailing examples, never truncates
 *     mid-example
 *
 * Section 2 — embedding population (embedQualifyingTraces):
 *   - embeds the triggering-inbound-message text of a won conversation's sent
 *     trace, brand-scoped
 *   - idempotent: a second pass re-embeds nothing
 *
 * Section 3 — real semantic retrieval (retrieveFewShotTraces):
 *   - ranks by embedding cosine similarity to queryText, NOT quality_score
 *     (proven by making the LOWEST-quality trace the exact text match)
 *   - brand-scoped: a 2-brand fixture proves no cross-brand leakage
 *
 * Run: tsc && node tests/unit/few-shot-retrieval-live.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

// ============================================================
// Section 1 — planner injection (pure, no Mongo)
// ============================================================
console.log('\n=== Section 1 — planner few-shot injection ===');
{
  const { _buildUserPromptForTest, _getPlannerSystemPromptForTrace } = await import(
    '../../dist/conversation/planner.js'
  );

  const baseCtx = () => ({
    lead_id: '000000000000000000000001',
    business_name: 'Anu Bakery',
    current_stage: 'engaged',
    current_deal_weight: 30,
    detected_pains_so_far: [],
    channel: 'whatsapp',
    persona: 'brand_team',
    conversation_history: [],
    kb_context: [],
    product_doc_context: [],
    inbound_body: 'Pricing kya hai aapka?',
  });

  const fewShotTrace = (i, overrides = {}) => ({
    conversation_id: `00000000000000000000000${i}`,
    quality_score: 90,
    similarity: 0.9,
    situation: `Lead ${i} asked about pricing`,
    example_reply: `Starter tier ₹1,999/mo se start hota hai — example ${i}`,
    winning_signals_if_won: ['Fast reply times'],
    key_turning_points: [],
    ...overrides,
  });

  await test('with no examples, output is identical to omitting the second arg entirely', async () => {
    const withDefault = _buildUserPromptForTest(baseCtx());
    const withExplicitEmpty = _buildUserPromptForTest(baseCtx(), []);
    assert.equal(withDefault, withExplicitEmpty);
  });

  await test('with no examples, prompt contains no Few-shot examples header', async () => {
    const user = _buildUserPromptForTest(baseCtx(), []);
    assert.ok(!user.includes('Few-shot examples'));
  });

  await test('with examples, USER prompt contains the Few-shot examples header', async () => {
    const user = _buildUserPromptForTest(baseCtx(), [fewShotTrace(1)]);
    assert.ok(user.includes('## Few-shot examples'));
    assert.ok(user.includes('Lead 1 asked about pricing'));
    assert.ok(user.includes('Starter tier ₹1,999/mo se start hota hai — example 1'));
  });

  await test('SYSTEM prompt never contains few-shot content (cache-safety)', async () => {
    const system = _getPlannerSystemPromptForTrace();
    assert.ok(!system.includes('Few-shot examples'));
    assert.ok(!system.includes('asked about pricing'));
  });

  await test('multiple examples all render, in order', async () => {
    const user = _buildUserPromptForTest(baseCtx(), [fewShotTrace(1), fewShotTrace(2), fewShotTrace(3)]);
    const i1 = user.indexOf('example 1');
    const i2 = user.indexOf('example 2');
    const i3 = user.indexOf('example 3');
    assert.ok(i1 > 0 && i2 > i1 && i3 > i2);
  });

  await test('token budget (1200) drops whole trailing examples over budget, never truncates mid-example', async () => {
    // Each block (situation + reply + header/labels) is ~1940 chars -> ~485
    // tokens. Two of them (~970 tokens) fit the 1200 budget; a third
    // (~1455 tokens cumulative) exceeds it and must be dropped WHOLESALE —
    // never appear partially.
    const big = (label) => label.repeat(300); // ~900 chars
    const traces = [1, 2, 3].map((i) =>
      fewShotTrace(i, { situation: big(`S${i}-`), example_reply: big(`R${i}-`) }),
    );
    const user = _buildUserPromptForTest(baseCtx(), traces);
    assert.ok(user.includes('Example 1'), 'first example should fit');
    assert.ok(user.includes('Example 2'), 'second example should fit');
    assert.ok(!user.includes('Example 3'), 'third example should be dropped wholesale, not truncated');
    // No partial/truncated fragment of example 3 leaked in either.
    assert.ok(!user.includes('S3-'), 'no partial fragment of the dropped example');
  });
}

// ============================================================
// Mongo-backed sections
// ============================================================
const { embedQualifyingTraces, retrieveFewShotTraces } = await import(
  '../../dist/learning/few-shot-retrieval.js'
);
const { config } = await import('../../dist/config/loader.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { Message } = await import('../../dist/db/models/message.js');
const mongoose = (await import('mongoose')).default;

await startTestMongo();
await clearTestDb();

async function seedWonTraceConversation({ brand, quality_score, situation, reply }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand}-won-${new mongoose.Types.ObjectId().toString().slice(-6)}`,
    pipeline_stage: 'won',
    tier: 'B',
    deal_weight: 0,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: new Date(),
    last_activity_at: new Date(),
    total_turns: 2,
    total_outbound: 1,
    total_inbound: 1,
  });
  await ConversationScore.create({
    brand,
    lead_id: lead._id,
    conversation_id: conv._id,
    quality_score,
    post_mortem: {
      generated_at: new Date(),
      verdict: 'won',
      winning_signals_if_won: ['Fast reply times'],
      key_turning_points: [],
    },
  });

  const accountId = new mongoose.Types.ObjectId();
  const inboundMsg = await Message.create({
    brand,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: accountId,
    channel: 'whatsapp',
    direction: 'inbound',
    body: situation,
  });
  const outboundMsg = await Message.create({
    brand,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: accountId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: reply,
  });
  const trace = await ConversationTrace.create({
    brand,
    lead_id: lead._id,
    conversation_id: conv._id,
    message_id: outboundMsg._id,
    triggering_inbound_id: inboundMsg._id,
    task: 'planner',
    channel: 'whatsapp',
    system_prompt: 'sys',
    user_prompt: 'user',
    model_response: reply,
    final_sent: reply,
    operator_decision: 'auto_sent',
  });

  return { lead, conv, trace };
}

// ============================================================
// Section 2 — embedding population
// ============================================================
console.log('\n=== Section 2 — embedding population ===');
await clearTestDb();
{
  const { trace } = await seedWonTraceConversation({
    brand: 'acme',
    quality_score: 70,
    situation: 'Pricing kya hai Starter tier ka?',
    reply: 'Starter tier ₹1,999/mo se start hota hai.',
  });

  await test('embedQualifyingTraces embeds the one qualifying trace', async () => {
    const res = await embedQualifyingTraces({ brand: 'acme' });
    assert.equal(res.embedded, 1);
    assert.equal(res.skipped, 0);
  });

  await test('embedding + embedding_model + embedding_source_text persisted', async () => {
    const reloaded = await ConversationTrace.findById(trace._id).lean();
    assert.ok(Array.isArray(reloaded.embedding) && reloaded.embedding.length > 0);
    assert.ok(reloaded.embedding_model);
    assert.equal(reloaded.embedding_source_text, 'Pricing kya hai Starter tier ka?');
  });

  await test('second population pass is idempotent — re-embeds nothing', async () => {
    const res = await embedQualifyingTraces({ brand: 'acme' });
    assert.equal(res.embedded, 0);
    assert.equal(res.considered, 0);
  });
}

// ============================================================
// Section 3 — real semantic retrieval, ranked by similarity not quality
// ============================================================
console.log('\n=== Section 3 — semantic retrieval (not just quality-sorted) ===');
await clearTestDb();
{
  const QUERY_TEXT = 'Supplier payments track kaise karte ho system mein?';

  // Highest quality_score, but UNRELATED text -> should NOT win on similarity.
  const highQualityUnrelated = await seedWonTraceConversation({
    brand: 'acme',
    quality_score: 95,
    situation: 'Aapke paas Instagram integration hai kya?',
    reply: 'Haan, Instagram DM se leads directly aate hain.',
  });
  // Mid quality_score, unrelated text.
  await seedWonTraceConversation({
    brand: 'acme',
    quality_score: 60,
    situation: 'Setup mein kitna time lagta hai?',
    reply: 'Setup free hai, 1-2 hours mein ho jaata hai.',
  });
  // LOWEST quality_score, but EXACT text match to the query -> must win on
  // similarity if retrieval is genuinely semantic (mock embeddings are
  // deterministic per exact text, so identical text -> cosine similarity 1.0).
  const lowQualityExactMatch = await seedWonTraceConversation({
    brand: 'acme',
    quality_score: 40,
    situation: QUERY_TEXT,
    reply: 'Supplier-wise payment ledger the product mein built-in hai.',
  });

  await embedQualifyingTraces({ brand: 'acme' });

  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 3 } } });

  await test('top result is the exact-text match, NOT the highest quality_score', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: QUERY_TEXT, limit: 3 });
    assert.ok(traces.length > 0, 'expected at least one trace back');
    assert.equal(traces[0].conversation_id, String(lowQualityExactMatch.conv._id));
    assert.notEqual(traces[0].conversation_id, String(highQualityUnrelated.conv._id));
  });

  await test('the exact-text match reports similarity ~1.0', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: QUERY_TEXT, limit: 3 });
    assert.ok(traces[0].similarity > 0.99, `expected similarity ~1.0, got ${traces[0].similarity}`);
  });

  await test('returned trace carries the actual reply + winning signals', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: QUERY_TEXT, limit: 1 });
    assert.equal(traces[0].example_reply, 'Supplier-wise payment ledger the product mein built-in hai.');
    assert.deepEqual(traces[0].winning_signals_if_won, ['Fast reply times']);
  });

  await test('disabled by default gate still returns [] regardless of embeddings', async () => {
    config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 3 } } });
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: QUERY_TEXT });
    assert.deepEqual(traces, []);
    config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 3 } } });
  });

  await test('empty queryText is a safe no-op', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: '' });
    assert.deepEqual(traces, []);
  });

  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 50 } } });
}

// ============================================================
// Section 4 — brand isolation (2-brand fixture)
// ============================================================
console.log('\n=== Section 4 — brand isolation ===');
await clearTestDb();
{
  const SHARED_TEXT = 'Billing automation ke baare mein bataiye';

  const acmeTrace = await seedWonTraceConversation({
    brand: 'acme',
    quality_score: 80,
    situation: SHARED_TEXT,
    reply: 'Acme billing automation reply.',
  });
  const globexTrace = await seedWonTraceConversation({
    brand: 'globex',
    quality_score: 80,
    situation: SHARED_TEXT,
    reply: 'Globex billing automation reply.',
  });
  // Pad each brand up to min_traces=3 with unrelated won conversations so the
  // gate opens independently for both brands.
  for (let i = 0; i < 2; i++) {
    await seedWonTraceConversation({
      brand: 'acme',
      quality_score: 50,
      situation: `Acme filler ${i}`,
      reply: `Acme filler reply ${i}`,
    });
    await seedWonTraceConversation({
      brand: 'globex',
      quality_score: 50,
      situation: `Globex filler ${i}`,
      reply: `Globex filler reply ${i}`,
    });
  }

  await embedQualifyingTraces({ brand: 'acme' });
  await embedQualifyingTraces({ brand: 'globex' });

  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 3 } } });

  await test('acme query with identical text to a globex trace only returns acme results', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: SHARED_TEXT, limit: 3 });
    assert.ok(traces.length > 0);
    for (const t of traces) {
      assert.notEqual(t.conversation_id, String(globexTrace.conv._id));
    }
    assert.ok(traces.some((t) => t.conversation_id === String(acmeTrace.conv._id)));
  });

  await test('globex query with identical text to an acme trace only returns globex results', async () => {
    const traces = await retrieveFewShotTraces({ brand: 'globex', queryText: SHARED_TEXT, limit: 3 });
    assert.ok(traces.length > 0);
    for (const t of traces) {
      assert.notEqual(t.conversation_id, String(acmeTrace.conv._id));
    }
    assert.ok(traces.some((t) => t.conversation_id === String(globexTrace.conv._id)));
  });

  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 50 } } });
}

// ============================================================
console.log(`\nPassed: ${passed}  Failed: ${failed}`);
await stopTestMongo();
if (failed > 0) process.exit(1);
process.exit(0);
