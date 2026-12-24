/**
 * tests/unit/cached-answer-grounding.test.mjs
 *
 * a followup-cache prepared_answer is CACHED AI OUTPUT,
 * not vetted KB copy — yet the Layer-2 cache path labelled it source:'kb'. That
 * laundered it into the auto-send KB lane two ways:
 *   1. intentToApprovalStage remapped objection_* -> objection_known_in_kb, an
 *      AUTO stage (so a cached objection/price answer could auto-dispatch), and
 *   2. grounding-check skipped the Haiku claim-extraction + corpus cross-check
 *      for non-'ai' sources, so a stale/wrong cached answer was never fact-checked
 *      before dispatch.
 *
 * The fix (orchestrator handleInbound Step 4): the followup-cache draft is now
 * created with source:'ai', so it runs the SAME grounding-check + price-guard as a
 * live planner reply (a flag forces auto->review) AND no longer hits the objection
 * auto-remap. variant_label stays `cache:<intent>` so the bandit still gives it NO
 * arm credit — only the safety/approval provenance changes.
 *
 * Sections:
 *   TC1 — intentToApprovalStage: a cached ('ai') objection no longer maps to the
 *         AUTO objection_known_in_kb stage; a genuine KB ('kb') objection still
 *         does (the real fast lane is untouched — no regression).
 *   TC2 — evaluateDraftSafety: source:'ai' runs the grounding cross-check and can
 *         flag a cached body; source:'kb' skips extraction (price-guard only).
 *   TC3 — End-to-end: an inbound that hits the followup cache with an objection
 *         prepared answer produces an outbound draft that is source:'ai',
 *         variant_label 'cache:<intent>', and REVIEW-gated (blocked from auto).
 *
 * Run: tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/cached-answer-grounding.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://localhost:27017/test-h6';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { handleInbound, intentToApprovalStage } = await import('../../dist/conversation/orchestrator.js');
const { evaluateDraftSafety } = await import('../../dist/conversation/grounding-check.js');
const { storeFollowups } = await import('../../dist/conversation/followup-cache.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = 'acme';

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — intentToApprovalStage no longer auto-routes a CACHED objection
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — cached (source:ai) objection does NOT hit the auto objection_known_in_kb lane');

await test("a genuine KB objection (source:'kb') STILL maps to objection_known_in_kb (auto) — fast lane untouched", () => {
  const stage = intentToApprovalStage('objection_cost', 'engaged', 'kb', BRAND);
  assert.equal(stage, 'objection_known_in_kb', `expected the vetted-KB objection to keep its auto stage, got ${stage}`);
});

await test("a cached objection (now source:'ai') maps to a REVIEW stage, not objection_known_in_kb", () => {
  const stage = intentToApprovalStage('objection_cost', 'engaged', 'ai', BRAND);
  assert.notEqual(stage, 'objection_known_in_kb', 'cached objection must NOT reach the auto KB objection stage');
  assert.equal(stage, 'objection_unknown', `expected objection_unknown (review), got ${stage}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — evaluateDraftSafety runs grounding for source:'ai', skips it for 'kb'
// ═══════════════════════════════════════════════════════════════════════════
console.log("\nTC2 — grounding-check runs on source:'ai' cached content, skips extraction for 'kb'");

// A checkable factual claim with an EMPTY grounding corpus → unsupported → flagged.
const CACHED_BODY = 'Our platform migrates your entire existing inventory automatically overnight.';

await test("source:'ai' cached body is grounding-checked (claim extracted + flagged unsupported)", async () => {
  const res = await evaluateDraftSafety({
    body: CACHED_BODY,
    brand: BRAND,
    source: 'ai',
    grounding_sources: [],
    include_kb_corpus: false, // hermetic empty corpus → the claim cannot be grounded
  });
  assert.ok(res.claims_checked >= 1, `expected >=1 claim to be grounding-checked, got ${res.claims_checked}`);
  assert.ok(res.flagged, 'an ungroundable factual claim must be flagged (forces auto->review)');
});

await test("source:'kb' on the SAME body skips claim extraction (price-guard only, not flagged)", async () => {
  const res = await evaluateDraftSafety({
    body: CACHED_BODY,
    brand: BRAND,
    source: 'kb',
    grounding_sources: [],
    include_kb_corpus: false,
  });
  assert.equal(res.claims_checked, 0, 'a kb-sourced draft must not run the grounding cross-check');
  assert.equal(res.flagged, false, 'no price + no grounding cross-check → clean');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — End-to-end: a followup-cache hit produces a source:'ai', review-gated draft
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — followup-cache hit → outbound draft is source:ai, cache-labelled, REVIEW-gated');

await clearTestDb();

const WA_PHONE_ID = 'phone-h6-001';
await Account.create({
  account_key: 'wa-h6',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: WA_PHONE_ID,
  display_name: 'Test WA',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const FROM = '+910000010926';
// Pre-create the lead so we know its _id (to seed the cache) and its stage
// (which must match the cached entry's stage). deal_weight low → not high-value.
const lead = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Test Bakers',
  pipeline_stage: 'engaged',
  deal_weight: 20,
  channels: { whatsapp: { number: FROM, opted_in: true } },
});
const leadId = String(lead._id);

// A nonsense question body: guaranteed NOT to KB-match, and (being identical to
// the inbound below) a guaranteed trigram-Jaccard cache hit. The intent is an
// objection — exactly the class that used to auto-launder via objection_known_in_kb.
const CACHED_Q = 'zzqx widget frobnicator alpha beta gamma';
storeFollowups(
  leadId,
  'whatsapp',
  'engaged',
  [
    {
      q: CACHED_Q,
      intent: 'objection_price',
      prepared_answer: 'Our pricing starts at just Rs 49,999 per year — totally worth it.',
      confidence: 0.9,
    },
  ],
  BRAND,
);

await handleInbound({
  from: FROM,
  body: CACHED_Q, // identical → trigram hit → Layer-2 followup cache serves it
  channel: 'whatsapp',
  account_id: '',
  receiving_id: WA_PHONE_ID,
  provider_message_id: 'wamid.H6_001',
  raw: {},
  received_at: new Date(),
});

await test('exactly one outbound draft was created from the cache hit', async () => {
  const c = await Message.countDocuments({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(c, 1, `expected one outbound draft, got ${c}`);
});

await test("the cached-answer draft is source:'ai' (no longer laundered as 'kb')", async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.ok(draft, 'draft must exist');
  assert.equal(draft.source, 'ai', `expected source 'ai', got '${draft.source}'`);
});

await test("variant_label stays 'cache:<intent>' — bandit gives NO arm credit", async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(draft.variant_label, 'cache:objection_price', `got '${draft.variant_label}'`);
});

await test('the cached objection/price answer is REVIEW-gated — blocked from the auto lane', async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(draft.approval?.mode, 'review', `expected review, got '${draft.approval?.mode}'`);
  assert.notEqual(draft.approval?.status, 'approved', 'a review-gated draft must not be auto-approved');
});

// ── Teardown ─────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
