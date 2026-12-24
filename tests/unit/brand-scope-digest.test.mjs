/**
 * tests/unit/brand-scope-digest.test.mjs 
 *
 * renderWeeklyDigest() previously built EVERY metric from unscoped queries
 * (Message.countDocuments with no brand, AiCallLog.aggregate with no
 * $match:{brand}, etc.) — a multi-brand deployment's weekly digest silently
 * pooled sends/spend/strategies/KB-hit-rate/trace-edits/auto-flips/decisions
 * across every brand. threads an explicit `brand` param through
 * every section. This proves, with BRANDED + BRAND-BLIND fixture rows in the
 * SAME IST week, that a brand-scoped digest render contains zero rows/counts
 * derived from the OTHER brand — across every metric renderWeeklyDigest
 * reports:
 *
 *   - sends / replies
 *   - AI spend
 *   - KB-hit-rate / planner-share
 *   - demos booked (sequence-ranker) + top/bottom strategy
 *   - trace edit-kind histogram
 *   - auto-flips
 *   - open decisions
 *
 * NON-VACUOUS by construction: every fixture uses DISTINCT numbers/labels per
 * brand, so a leaked cross-brand row would change the OTHER brand's rendered
 * count/label, not just add a duplicate.
 *
 * Run: tsc && node tests/unit/brand-scope-digest.test.mjs
 */

import '../helpers/env-preamble.mjs';

import assert from 'node:assert/strict';
import mongoose from 'mongoose';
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

const { renderWeeklyDigest, startOfIstWeek } = await import('../../dist/telegram/digest.js');
const { Message } = await import('../../dist/db/models/message.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { ApprovalOverride } = await import('../../dist/db/models/approval-override.js');
const { PendingDecision } = await import('../../dist/db/models/pending-decision.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const ACME = defaultBrand();
const GLOBEX = 'globex-p153';
assert.notEqual(ACME, GLOBEX, 'test requires a non-default scoped brand');

await startTestMongo();
await clearTestDb();

const NOW = new Date();
const SINCE = startOfIstWeek(NOW);
const IN_WINDOW = new Date(SINCE.getTime() + 3600_000); // 1h into the window

async function seedBrandFixture(brand, n) {
  const leadId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const accountId = new mongoose.Types.ObjectId();

  // sends / replies / KB-hit-rate — n outbound (kb-sourced) + n inbound
  for (let i = 0; i < n; i++) {
    await Message.create({
      brand,
      conversation_id: conversationId,
      lead_id: leadId,
      account_id: accountId,
      channel: 'whatsapp',
      direction: 'outbound',
      body: `${brand} outbound ${i}`,
      source: 'kb',
      sent_at: IN_WINDOW,
    });
  }
  for (let i = 0; i < n + 1; i++) {
    await Message.create({
      brand,
      conversation_id: conversationId,
      lead_id: leadId,
      account_id: accountId,
      channel: 'whatsapp',
      direction: 'inbound',
      body: `${brand} inbound ${i}`,
      createdAt: IN_WINDOW,
    });
  }

  // AI spend — distinct cost_inr per brand
  await AiCallLog.create({
    brand,
    task: 'planner',
    provider: 'anthropic',
    model: 'claude-x',
    mode: 'mock',
    cost_inr: n * 111,
    createdAt: IN_WINDOW,
  });

  // Trace edit-kind histogram — distinct edit_kind per brand
  await ConversationTrace.create({
    brand,
    lead_id: leadId,
    message_id: new mongoose.Types.ObjectId(),
    task: 'planner',
    channel: 'whatsapp',
    system_prompt: 'sp',
    user_prompt: 'up',
    model_response: 'mr',
    final_sent: 'fs',
    operator_decision: 'auto_sent',
    edit_kind: brand === ACME ? 'verbatim' : 'rewrite',
    createdAt: IN_WINDOW,
  });

  // Auto-flips — distinct stage name per brand
  await ApprovalOverride.create({
    brand,
    stage: `${brand}_stage`,
    mode: 'auto',
    source: 'auto_flip',
    updatedAt: IN_WINDOW,
  });

  // Open decisions — distinct count per brand (n vs n+1)
  for (let i = 0; i < n; i++) {
    await PendingDecision.create({ brand, kind: 'test_kind', summary: `${brand} open decision ${i}` });
  }

  // Demos booked / strategy ranking — a demo-booked lead + its sequence
  await Lead.create({
    source: 'manual',
    brand,
    business_name: `${brand} Demo Co`,
    pipeline_stage: 'demo_booked',
    tier: 'B',
  });
  const seqLead = (await Lead.findOne({ brand, business_name: `${brand} Demo Co` }).select('_id').lean());
  await OutreachSequence.create({
    brand,
    lead_id: seqLead._id,
    strategy_name: `${brand}_strategy`,
    total_steps: 3,
    started_at: IN_WINDOW,
  });
}

await seedBrandFixture(ACME, 1); // acme: 1 send, 2 replies, spend 111, decisions:1
await seedBrandFixture(GLOBEX, 3); // globex: 3 sends, 4 replies, spend 333, decisions:3

const acmeDigest = await renderWeeklyDigest(NOW, ACME);
const globexDigest = await renderWeeklyDigest(NOW, GLOBEX);

console.log('\n=== acme digest ===\n' + acmeDigest);
console.log('\n=== globex digest ===\n' + globexDigest);

await test('sends/replies: acme digest shows ITS OWN counts (1 send / 2 replies), not globex (3/4)', async () => {
  assert.match(acmeDigest, /Sends: \*1\*\s+·\s+Replies: \*2\*/, 'acme counts present');
  assert.doesNotMatch(acmeDigest, /Sends: \*3\*/, 'globex send count absent from acme digest');
  assert.doesNotMatch(acmeDigest, /Replies: \*4\*/, 'globex reply count absent from acme digest');
});

await test('sends/replies: globex digest shows ITS OWN counts (3 sends / 4 replies), not acme (1/2)', async () => {
  assert.match(globexDigest, /Sends: \*3\*\s+·\s+Replies: \*4\*/, 'globex counts present');
  assert.doesNotMatch(globexDigest, /Sends: \*1\*\s+·\s+Replies: \*2\*/, 'acme counts absent from globex digest');
});

await test('AI spend: acme digest shows ₹111.00, not globex ₹333.00', async () => {
  assert.match(acmeDigest, /₹111\.00/, 'acme spend present');
  assert.doesNotMatch(acmeDigest, /₹333\.00/, 'globex spend absent from acme digest');
});

await test('AI spend: globex digest shows ₹333.00, not acme ₹111.00', async () => {
  assert.match(globexDigest, /₹333\.00/, 'globex spend present');
  assert.doesNotMatch(globexDigest, /₹111\.00/, 'acme spend absent from globex digest');
});

await test('KB hit-rate: acme digest reflects only its own 1 sourced reply', async () => {
  assert.match(acmeDigest, /\(1 sourced replies\)/, 'acme sourced-reply count present');
  assert.doesNotMatch(acmeDigest, /\(3 sourced replies\)/, 'globex sourced-reply count absent');
});

await test('trace edit-kind histogram: acme shows verbatim, never globex\'s rewrite', async () => {
  assert.match(acmeDigest, /Edit kinds:.*verbatim 1/, 'acme edit kind present');
  assert.doesNotMatch(acmeDigest, /Edit kinds:.*rewrite/, 'globex edit kind absent from acme digest');
});

await test('trace edit-kind histogram: globex shows rewrite, never acme\'s verbatim', async () => {
  assert.match(globexDigest, /Edit kinds:.*rewrite 1/, 'globex edit kind present');
  assert.doesNotMatch(globexDigest, /Edit kinds:.*verbatim/, 'acme edit kind absent from globex digest');
});

await test('auto-flips: acme shows its own stage, never globex\'s stage', async () => {
  assert.match(acmeDigest, new RegExp(`Auto-flips:.*\`${ACME}_stage\``), 'acme stage present');
  assert.doesNotMatch(acmeDigest, new RegExp(`\`${GLOBEX}_stage\``), 'globex stage absent from acme digest');
});

await test('auto-flips: globex shows its own stage, never acme\'s stage', async () => {
  assert.match(globexDigest, new RegExp(`Auto-flips:.*\`${GLOBEX}_stage\``), 'globex stage present');
  assert.doesNotMatch(globexDigest, new RegExp(`\`${ACME}_stage\``), 'acme stage absent from globex digest');
});

await test('open decisions: acme shows 1, not globex\'s 3', async () => {
  assert.match(acmeDigest, /Open decisions: \*1\*/, 'acme decision count present');
  assert.doesNotMatch(acmeDigest, /Open decisions: \*3\*/, 'globex decision count absent from acme digest');
});

await test('open decisions: globex shows 3, not acme\'s 1', async () => {
  assert.match(globexDigest, /Open decisions: \*3\*/, 'globex decision count present');
  assert.doesNotMatch(globexDigest, /Open decisions: \*1\*/, 'acme decision count absent from globex digest');
});

await test('demos + strategy: acme shows its own strategy, never globex\'s strategy', async () => {
  assert.match(acmeDigest, /Demos booked: \*1\*/, 'acme demo count present');
  assert.match(acmeDigest, new RegExp('`' + ACME + '_strategy`'), 'acme strategy present');
  assert.doesNotMatch(acmeDigest, new RegExp('`' + GLOBEX + '_strategy`'), 'globex strategy absent from acme digest');
});

await test('demos + strategy: globex shows its own strategy, never acme\'s strategy', async () => {
  assert.match(globexDigest, /Demos booked: \*1\*/, 'globex demo count present');
  assert.match(globexDigest, new RegExp('`' + GLOBEX + '_strategy`'), 'globex strategy present');
  assert.doesNotMatch(globexDigest, new RegExp('`' + ACME + '_strategy`'), 'acme strategy absent from globex digest');
});

console.log(`\n${failed === 0 ? '✅' : '❌'} digest brand scope: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
