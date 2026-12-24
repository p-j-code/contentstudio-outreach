/**
 * post-mortem clobber-bug fix + idempotent
 * enqueue wiring.
 *
 * Proves:
 *   Section 1 — shouldEnqueuePostMortem() decision matrix: won/lost/churned
 *     trigger (when no post-mortem exists yet); activated/healthy/
 *     expansion_ready never do, even though they're in the broader
 *     TERMINAL_STAGES set score-conversation.ts uses for the
 *     post_mortem.verdict stamp. Already-populated hypothesis_if_lost /
 *     winning_signals_if_won suppresses re-trigger.
 *   Section 2 — the clobber bug: seed a ConversationScore.post_mortem with a
 *     manually-set hypothesis_if_lost (simulating an earlier post-mortem
 *     generation), then call scoreConversation() again for the same
 *     conversation (simulating an unrelated later rescore, e.g. via
 *     scoreActiveConversations). Pre-fix this wiped hypothesis_if_lost back
 *     to just {generated_at, verdict}; post-fix it survives untouched.
 *   Section 3 — end-to-end real generation: scoreConversation() -> (in place
 *     of the fire-and-forget queue hop, since DISABLE_QUEUE=1 short-circuits
 *     it) generateAndPersistPostMortem() runs the real mock AI call and
 *     persists winning_signals_if_won + key_turning_points -> a SECOND
 *     scoreConversation() rescore must not wipe them (the same clobber bug,
 *     proven this time against genuinely AI-generated content, not a manual
 *     seed).
 *   Section 4 — idempotent job re-run: generateAndPersistPostMortem() on an
 *     already-post-mortemed conversation is a same-return no-op that never
 *     calls the AI (no new AiCallLog row for that conversation).
 *
 * Run: tsc && node tests/unit/post-mortem-wiring.test.mjs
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

const {
  shouldEnqueuePostMortem,
  scoreConversation,
  generateAndPersistPostMortem,
} = await import('../../dist/learning/score-conversation.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const mongoose = (await import('mongoose')).default;

const BRAND = defaultBrand();

await startTestMongo();
await clearTestDb();

let leadCounter = 0;
async function makeLeadAndConversation(stage) {
  leadCounter += 1;
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Post-Mortem Wiring Co ${leadCounter}`,
    pipeline_stage: stage,
    deal_weight: stage === 'won' ? 90 : 10,
    tier: 'B',
  });
  const accountId = new mongoose.Types.ObjectId();
  const conv = await Conversation.create({
    lead_id: lead._id,
    brand: BRAND,
    channel: 'whatsapp',
    started_at: new Date(Date.now() - 5 * 86400000),
    last_activity_at: new Date(),
    total_outbound: 2,
    total_inbound: 1,
  });
  await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: accountId,
    brand: BRAND,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi! Saw your store — interested in a quick demo?',
    sent_at: new Date(Date.now() - 4 * 86400000),
    variant_label: 'AI:cold_followup',
    approval: { status: 'sent', mode: 'auto' },
  });
  await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: accountId,
    brand: BRAND,
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Sure, sounds interesting.',
    createdAt: new Date(Date.now() - 3 * 86400000),
  });
  return { lead, conv };
}

async function waitForCount(filter, expected, timeoutMs = 3000) {
  const start = Date.now();
  let count = await AiCallLog.countDocuments(filter);
  while (count < expected && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 25));
    count = await AiCallLog.countDocuments(filter);
  }
  return count;
}

console.log('=== Section 1: shouldEnqueuePostMortem() decision matrix ===');

await test('won with no existing post-mortem -> true', () => {
  assert.equal(shouldEnqueuePostMortem('won', undefined), true);
});
await test('lost with no existing post-mortem -> true', () => {
  assert.equal(shouldEnqueuePostMortem('lost', null), true);
});
await test('churned with no existing post-mortem -> true', () => {
  assert.equal(shouldEnqueuePostMortem('churned', {}), true);
});
await test('activated -> false (not a deal-terminal outcome, even though it is in TERMINAL_STAGES)', () => {
  assert.equal(shouldEnqueuePostMortem('activated', undefined), false);
});
await test('healthy -> false', () => {
  assert.equal(shouldEnqueuePostMortem('healthy', undefined), false);
});
await test('expansion_ready -> false', () => {
  assert.equal(shouldEnqueuePostMortem('expansion_ready', undefined), false);
});
await test('non-terminal stage (engaged) -> false', () => {
  assert.equal(shouldEnqueuePostMortem('engaged', undefined), false);
});
await test('won already carrying winning_signals_if_won -> false (idempotency gate)', () => {
  assert.equal(
    shouldEnqueuePostMortem('won', { winning_signals_if_won: ['fast reply'] }),
    false,
  );
});
await test('lost already carrying hypothesis_if_lost -> false (idempotency gate)', () => {
  assert.equal(
    shouldEnqueuePostMortem('lost', { hypothesis_if_lost: 'price sensitivity' }),
    false,
  );
});
await test('lost with an empty winning_signals_if_won array still -> true (not actually generated)', () => {
  assert.equal(shouldEnqueuePostMortem('lost', { winning_signals_if_won: [] }), true);
});

console.log('\n=== Section 2: clobber-bug fix — manually-seeded post-mortem survives a rescore ===');

await test('a rescore of an already-post-mortemed conversation preserves hypothesis_if_lost/key_turning_points', async () => {
  const { lead, conv } = await makeLeadAndConversation('lost');

  // First scoring pass establishes the base ConversationScore row.
  await scoreConversation(conv._id);

  // Simulate "post-mortem already generated" by seeding the narrative fields
  // directly (mirrors what generateAndPersistPostMortem() would have written).
  await ConversationScore.findOneAndUpdate(
    { conversation_id: conv._id },
    {
      'post_mortem.hypothesis_if_lost': 'Lost on price — went quiet after pricing was shared.',
      'post_mortem.key_turning_points': [{ turn: 1, event: 'Pricing shared', deal_weight_delta: -10 }],
    },
    { upsert: true },
  );

  const seeded = await ConversationScore.findOne({ conversation_id: conv._id }).lean();
  assert.equal(seeded.post_mortem.hypothesis_if_lost, 'Lost on price — went quiet after pricing was shared.');

  // A LATER, UNRELATED rescore (e.g. a nightly scoreActiveConversations pass)
  // for the SAME still-lost conversation. Pre-fix, this fully replaced the
  // post_mortem subdocument with just {generated_at, verdict}, wiping
  // hypothesis_if_lost + key_turning_points.
  await scoreConversation(conv._id);

  const after = await ConversationScore.findOne({ conversation_id: conv._id }).lean();
  assert.equal(
    after.post_mortem.hypothesis_if_lost,
    'Lost on price — went quiet after pricing was shared.',
    'CLOBBER BUG: hypothesis_if_lost was wiped by a rescore',
  );
  assert.equal(after.post_mortem.key_turning_points.length, 1, 'CLOBBER BUG: key_turning_points was wiped by a rescore');
  assert.equal(after.post_mortem.verdict, 'lost', 'verdict should still be refreshed by the rescore');
  assert.ok(after.post_mortem.generated_at, 'generated_at should still be refreshed by the rescore');

  void lead;
});

console.log('\n=== Section 3: end-to-end real generation survives a later rescore ===');

let e2eConv;
await test('scoreConversation() on a won lead flags shouldEnqueuePostMortem() true (job would be enqueued)', async () => {
  const { conv } = await makeLeadAndConversation('won');
  e2eConv = conv;
  await scoreConversation(conv._id);
  const scoreDoc = await ConversationScore.findOne({ conversation_id: conv._id }).lean();
  assert.equal(scoreDoc.post_mortem.verdict, 'won');
  assert.equal(shouldEnqueuePostMortem('won', scoreDoc.post_mortem), true);
});

await test('generateAndPersistPostMortem() runs the real (mock) AI call and persists winning_signals_if_won', async () => {
  const res = await generateAndPersistPostMortem(e2eConv._id);
  assert.equal(res.ok, true);
  assert.ok(res.ai_cost_inr > 0, 'mock post-mortem generation should report a nonzero mock cost');

  const scoreDoc = await ConversationScore.findOne({ conversation_id: e2eConv._id }).lean();
  assert.ok(
    Array.isArray(scoreDoc.post_mortem.winning_signals_if_won) && scoreDoc.post_mortem.winning_signals_if_won.length > 0,
    'winning_signals_if_won should be populated after real generation',
  );
  assert.ok(scoreDoc.post_mortem.key_turning_points.length > 0, 'key_turning_points should be populated');

  // Wait for the fire-and-forget AiCallLog write (ai-client.ts persists it
  // via .catch(), not awaited) to land before Section 4 checks counts.
  const count = await waitForCount({ task: 'post_mortem_generation', conversation_id: e2eConv._id }, 1);
  assert.equal(count, 1, 'exactly one AiCallLog row for this conversation after the real generation call');
});

await test('a later rescore of the SAME conversation does not wipe the AI-generated post-mortem', async () => {
  await scoreConversation(e2eConv._id);
  const scoreDoc = await ConversationScore.findOne({ conversation_id: e2eConv._id }).lean();
  assert.ok(
    Array.isArray(scoreDoc.post_mortem.winning_signals_if_won) && scoreDoc.post_mortem.winning_signals_if_won.length > 0,
    'CLOBBER BUG: winning_signals_if_won wiped by a post-generation rescore',
  );
  assert.ok(scoreDoc.post_mortem.key_turning_points.length > 0, 'CLOBBER BUG: key_turning_points wiped by a post-generation rescore');
  assert.equal(shouldEnqueuePostMortem('won', scoreDoc.post_mortem), false, 'should no longer flag for re-enqueue');
});

console.log('\n=== Section 4: idempotent job re-run — no duplicate AI spend ===');

await test('generateAndPersistPostMortem() on an already-post-mortemed conversation is a no-op', async () => {
  const before = await AiCallLog.countDocuments({ task: 'post_mortem_generation', conversation_id: e2eConv._id });
  const res = await generateAndPersistPostMortem(e2eConv._id);
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'already_generated');
  const after = await AiCallLog.countDocuments({ task: 'post_mortem_generation', conversation_id: e2eConv._id });
  assert.equal(after, before, 'no new AiCallLog row should be written on the idempotent skip path');
});

await test('generateAndPersistPostMortem() on a non-deal-terminal stage (activated) is a no-op', async () => {
  const { conv } = await makeLeadAndConversation('activated');
  const before = await AiCallLog.countDocuments({ task: 'post_mortem_generation', conversation_id: conv._id });
  const res = await generateAndPersistPostMortem(conv._id);
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'not_terminal');
  const after = await AiCallLog.countDocuments({ task: 'post_mortem_generation', conversation_id: conv._id });
  assert.equal(after, before, 'no AI call for a non-deal-terminal stage');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
