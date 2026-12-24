/**
 * tests/unit/real-confidence-propagation.test.mjs
 *
 * orchestrator.ts previously persisted
 * `intent_classification.confidence` as `r.plan?.confidence ?? 1.0`, which is
 * only ever populated on the AI-planner path (`r.plan` is set there). Every
 * OTHER layer — KB exact match, the followup cache (Layer 2), and semantic KB
 * match (Layer 3) — silently persisted a hardcoded 1.0 regardless of how
 * confident the actual match was. Worse, `resolveApprovalMode`'s low-confidence
 * review override was gated on `!!r.plan`, so it could NEVER fire for a
 * cache/semantic-sourced draft no matter how low the real match score was —
 * a low-scoring cache/semantic hit would auto-dispatch unreviewed.
 *
 * The fix: `DraftRouting.confidence` carries the REAL match confidence from
 * whichever layer produced the draft (kbMatch.confidence / followupHit.score /
 * semMatch.confidence), `Message.intent_classification.confidence` reads
 * `r.confidence ?? r.plan?.confidence ?? 1.0`, and `resolveApprovalMode`'s
 * `lowConfidence` check reads that same resolved value instead of gating on
 * `!!r.plan`.
 *
 * Section A — pure `resolveApprovalMode` unit tests (no Mongo): proves the
 *   override mechanism itself now reacts to `r.confidence` (simulating a
 *   cache/semantic layer's real score) exactly like it always has for
 *   `r.plan.confidence` (the AI-planner path) — non-vacuously, with a positive
 *   control (confidence above threshold stays auto) and a no-regression check
 *   (planner-path low confidence still overrides; no info at all → unchanged
 *   default behavior).
 * Section B — end-to-end (Mongo): an inbound that hits the followup cache via
 *   a genuine partial (not exact) match persists the ACTUAL match score — not
 *   1.0 — and, because that score is below the low-confidence threshold, a
 *   stage that is normally auto-sent is forced to review.
 *
 * Run: tsc && node tests/unit/real-confidence-propagation.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_confidence_propagation';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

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

const { config } = await import('../../dist/config/loader.js');
const { resolveApprovalMode } = await import('../../dist/conversation/orchestrator.js');

// ═══════════════════════════════════════════════════════════════════════════
// Section A — resolveApprovalMode reacts to r.confidence (no Mongo needed)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection A — resolveApprovalMode low-confidence override reads r.confidence, not just r.plan.confidence');

// Base config: global_overrides.low_confidence_threshold = 0.70 (config/approval_matrix.yaml).
// A dedicated test brand overrides it to 0.90 so a "trusted" KB/semantic match
// confidence (kb.ai_fallback_threshold = 0.78 in base config) can still be
// exercised as "low" for THIS override, without needing to fabricate an
// untrustworthy match (isKbMatchTrusted would have rejected it before it ever
// reached createDraftAndRoute).
const TEST_BRAND = 'p155-confidence-test';
config().__setBrandOverlayForTest(TEST_BRAND, {
  approval_matrix: {
    global_overrides: { low_confidence_threshold: 0.90 },
    approval_matrix: { reply_engagement: { mode: 'auto' } },
  },
});

// Every stage ships as 'review'; this test brand opts 'reply_engagement' in to 'auto', so any 'review'
// result below can ONLY come from the low-confidence override firing.
const STAGE = 'reply_engagement';

await test('r.confidence below the override threshold forces review (simulates a low-scoring cache/semantic match) — NO r.plan set', () => {
  const r = { lead: { deal_weight: 0 }, confidence: 0.8 };
  const mode = resolveApprovalMode(STAGE, r, TEST_BRAND);
  assert.equal(mode, 'review', `expected 'review' for confidence 0.8 < threshold 0.90, got '${mode}'`);
});

await test('r.confidence above the override threshold stays auto (positive control — not vacuously always review)', () => {
  const r = { lead: { deal_weight: 0 }, confidence: 0.95 };
  const mode = resolveApprovalMode(STAGE, r, TEST_BRAND);
  assert.equal(mode, 'auto', `expected 'auto' for confidence 0.95 >= threshold 0.90, got '${mode}'`);
});

await test('no confidence info at all (neither r.confidence nor r.plan) → unchanged default behavior (auto)', () => {
  const r = { lead: { deal_weight: 0 } };
  const mode = resolveApprovalMode(STAGE, r, TEST_BRAND);
  assert.equal(mode, 'auto', `expected 'auto' when no confidence is known at all, got '${mode}'`);
});

await test('no-regression: the AI-planner path (r.plan.confidence) still triggers the override exactly as before', () => {
  const r = { lead: { deal_weight: 0 }, plan: { confidence: 0.8 } };
  const mode = resolveApprovalMode(STAGE, r, TEST_BRAND);
  assert.equal(mode, 'review', `expected 'review' via r.plan.confidence fallback, got '${mode}'`);
});

await test('r.confidence takes precedence over r.plan.confidence when both are present', () => {
  const r = { lead: { deal_weight: 0 }, confidence: 0.95, plan: { confidence: 0.5 } };
  const mode = resolveApprovalMode(STAGE, r, TEST_BRAND);
  assert.equal(mode, 'auto', `expected the real r.confidence (0.95) to win over the stale r.plan.confidence (0.5), got '${mode}'`);
});

// ═══════════════════════════════════════════════════════════════════════════
// Section B — end-to-end: followup-cache (Layer 2) persists its REAL match
// score, and a low score routes a normally-auto stage to review
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection B — followup-cache hit persists its ACTUAL match confidence (not 1.0) and low score forces review');

const { startTestMongo, clearTestDb, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { handleInbound } = await import('../../dist/conversation/orchestrator.js');
const { storeFollowups } = await import('../../dist/conversation/followup-cache.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = 'acme';
const WA_PHONE_ID = 'phone-p155-001';
await Account.create({
  account_key: 'wa-p155',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: WA_PHONE_ID,
  display_name: 'P155 WA',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const FROM = '+910000010963';
const lead = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Confidence Bakers',
  pipeline_stage: 'engaged',
  deal_weight: 20, // low → not high-value, so the low-confidence override is the only thing that can force review
  channels: { whatsapp: { number: FROM, opted_in: true } },
});
const leadId = String(lead._id);

// Nonsense vocabulary — guaranteed not to collide with any real KB trigger, so
// Step 3 (KB exact/word-boundary/multi-overlap match) never fires and this
// inbound reaches Step 4 (followup cache). CACHED_Q and INBOUND share exactly
// 4 of CACHED_Q's 7 tokens → token-overlap strategy, overlapRatio = 4/7 ≈ 0.571
// (clears the 0.55 hit threshold but is well below the 0.70 low-confidence
// threshold in config/approval_matrix.yaml). Verified empirically against
// findFollowupMatch before writing this test.
const CACHED_Q = 'zqexbrit calibortan unicornaxa zephyrium octaneusk primeforga sectumval';
const INBOUND = 'zqexbrit calibortan unicornaxa zephyrium kuch aur baaten yahan';
const EXPECTED_SCORE = 4 / 7;

storeFollowups(
  leadId,
  'whatsapp',
  'engaged',
  [
    {
      q: CACHED_Q,
      intent: 'feature_question',
      // Deliberately short (fewer than 3 salient words) so grounding-check's
      // Haiku claim-extraction mock finds NO checkable claim — isolates this
      // test to the confidence override, not a hallucination-forced review.
      prepared_answer: 'Bilkul sir.',
      confidence: 0.9,
    },
  ],
  BRAND,
);

await handleInbound({
  from: FROM,
  body: INBOUND,
  channel: 'whatsapp',
  account_id: '',
  receiving_id: WA_PHONE_ID,
  provider_message_id: 'wamid.P155_001',
  raw: {},
  received_at: new Date(),
});

await test('exactly one outbound draft was created from the followup-cache hit', async () => {
  const c = await Message.countDocuments({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(c, 1, `expected one outbound draft, got ${c}`);
});

await test("the draft's variant_label is 'cache:feature_question' (confirms Layer-2 cache path, not KB/planner)", async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(draft.variant_label, 'cache:feature_question', `got '${draft?.variant_label}'`);
});

await test('the persisted intent_classification.confidence is the ACTUAL match score (~0.571), not the hardcoded 1.0', async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  const persisted = draft.intent_classification?.confidence;
  assert.ok(persisted !== undefined, 'intent_classification.confidence must be set');
  assert.notEqual(persisted, 1.0, 'must NOT be the old hardcoded default of 1.0');
  assert.ok(
    Math.abs(persisted - EXPECTED_SCORE) < 0.001,
    `expected ~${EXPECTED_SCORE.toFixed(4)}, got ${persisted}`,
  );
});

await test("'reply_engagement' is auto in the base matrix, yet this low-scoring cache match is forced to REVIEW", async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(draft.approval?.mode, 'review', `expected 'review' (low-confidence override), got '${draft?.approval?.mode}'`);
  assert.notEqual(draft.approval?.status, 'approved', 'a review-gated draft must not be auto-approved');
});

await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
