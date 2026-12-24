/**
 * Smoke test: bandit delta-on-rescore + rescued-arm revival
 *
 * Section 1 — Initial credit (unchanged behavior, score=60)
 * Section 2 — Re-score delta above threshold (60→80, delta=+20)
 * Section 3 — Re-score delta below threshold (80→83, delta=+3 < 5)
 * Section 4 — CAS prevents double-credit (concurrent re-score with same delta)
 * Section 5 — All-retired rescue persists revival to Mongo
 *
 * Run: node tests/unit/bandit-credit.test.mjs
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okApprox(label, value, expected, tolerance = 0.001) {
  if (Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value.toFixed(4)} ≈ ${expected.toFixed(4)})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected.toFixed(4)}, got ${value.toFixed(4)} (diff ${Math.abs(value - expected).toFixed(4)} > tolerance ${tolerance})`);
    fail++;
  }
}

function okGt(label, value, threshold) {
  if (value > threshold) {
    console.log(`  ✓ ${label} (${value} > ${threshold})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected > ${threshold}, got ${value}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { BanditCredit } = await import('../../dist/db/models/bandit-credit.js');
const { recordOutcomesForConversation, sampleVariant } = await import('../../dist/learning/bandit.js');

async function createMessage(overrides) {
  return Message.create({
    conversation_id: overrides.conversation_id,
    lead_id: overrides.lead_id ?? new Types.ObjectId(),
    account_id: overrides.account_id ?? new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Test message body',
    variant_label: overrides.variant_label,
    approval: { status: 'sent' },
  });
}

// ============================================================
// Section 1 — Initial credit (unchanged behavior)
// ============================================================
console.log('\nSection 1 — Initial credit (unchanged behavior, quality_score=60)');

const convId1 = new Types.ObjectId();
const leadId1 = new Types.ObjectId();

await ConversationScore.create({
  conversation_id: convId1,
  lead_id: leadId1,
  quality_score: 60,
});

await createMessage({ conversation_id: convId1, variant_label: 'KB:test_intent/A' });

await recordOutcomesForConversation(convId1.toString());

const armAfterCredit1 = await VariantStats.findOne({ intent_key: 'test_intent', variant_letter: 'A' }).lean();
const creditAfter1 = await BanditCredit.findOne({ conversation_id: convId1, intent_key: 'test_intent', variant_letter: 'A' }).lean();

ok('VariantStats arm exists after initial credit', armAfterCredit1 !== null, true);
ok('BanditCredit doc exists after initial credit', creditAfter1 !== null, true);
// Cold-start prior Beta(2,2), crediting score=60 → p=0.6, alpha += 0.6 → 2.6, beta += 0.4 → 2.4
okApprox('alpha ≈ 2.6 after initial credit (2 prior + 0.6)', armAfterCredit1.alpha, 2.6);
okApprox('beta ≈ 2.4 after initial credit (2 prior + 0.4)', armAfterCredit1.beta, 2.4);
ok('total_scored is 1 after initial credit', armAfterCredit1.total_scored, 1);
ok('BanditCredit.quality_score_at_credit = 60', creditAfter1.quality_score_at_credit, 60);

// ============================================================
// Section 2 — Re-score delta above threshold (60→80, delta=+20)
// ============================================================
console.log('\nSection 2 — Re-score delta above threshold (60→80, delta=+20 ≥ 5)');

// Update the ConversationScore to quality_score=80
await ConversationScore.updateOne({ conversation_id: convId1 }, { $set: { quality_score: 80 } });

await recordOutcomesForConversation(convId1.toString());

const armAfterRescore = await VariantStats.findOne({ intent_key: 'test_intent', variant_letter: 'A' }).lean();
const creditAfterRescore = await BanditCredit.findOne({ conversation_id: convId1, intent_key: 'test_intent', variant_letter: 'A' }).lean();

// delta = 20, deltaP = 0.2; alpha should go from 2.6 → 2.8, beta from 2.4 → 2.2
okApprox('alpha ≈ 2.8 after rescore (2.6 + 0.2)', armAfterRescore.alpha, 2.8);
okApprox('beta ≈ 2.2 after rescore (2.4 - 0.2)', armAfterRescore.beta, 2.2);
// total_scored should NOT increment on rescore
ok('total_scored still 1 after rescore (not incremented)', armAfterRescore.total_scored, 1);
ok('BanditCredit.quality_score_at_credit updated to 80', creditAfterRescore.quality_score_at_credit, 80);

// Verify alpha+beta > 0 bounds hold
okGt('alpha remains > 0 after delta (positive bound)', armAfterRescore.alpha, 0);
okGt('beta remains > 0 after delta (positive bound)', armAfterRescore.beta, 0);

// ============================================================
// Section 3 — Re-score delta below threshold (80→83, delta=+3 < 5)
// ============================================================
console.log('\nSection 3 — Re-score delta below threshold (80→83, delta=+3 < RESCORE_DELTA_THRESHOLD=5)');

// Save pre-state
const alphaBeforeSmallDelta = armAfterRescore.alpha;
const betaBeforeSmallDelta = armAfterRescore.beta;

await ConversationScore.updateOne({ conversation_id: convId1 }, { $set: { quality_score: 83 } });

await recordOutcomesForConversation(convId1.toString());

const armAfterSmallDelta = await VariantStats.findOne({ intent_key: 'test_intent', variant_letter: 'A' }).lean();
const creditAfterSmallDelta = await BanditCredit.findOne({ conversation_id: convId1, intent_key: 'test_intent', variant_letter: 'A' }).lean();

ok('alpha UNCHANGED when delta < threshold', armAfterSmallDelta.alpha, alphaBeforeSmallDelta);
ok('beta UNCHANGED when delta < threshold', armAfterSmallDelta.beta, betaBeforeSmallDelta);
ok('BanditCredit.quality_score_at_credit NOT updated (still 80)', creditAfterSmallDelta.quality_score_at_credit, 80);

// ============================================================
// Section 4 — CAS prevents double-credit (concurrent re-score)
// ============================================================
console.log('\nSection 4 — CAS prevents double-credit (concurrent calls for same delta)');

// Bump score to 90 (delta = +10 from current 80)
await ConversationScore.updateOne({ conversation_id: convId1 }, { $set: { quality_score: 90 } });

const alphaBeforeCAS = armAfterSmallDelta.alpha;
const betaBeforeCAS = armAfterSmallDelta.beta;

// Run two concurrent recordOutcomesForConversation calls
await Promise.all([
  recordOutcomesForConversation(convId1.toString()),
  recordOutcomesForConversation(convId1.toString()),
]);

const armAfterCAS = await VariantStats.findOne({ intent_key: 'test_intent', variant_letter: 'A' }).lean();

// Only ONE delta of 0.1 should be applied, not 0.2
// Expected: alpha = alphaBeforeCAS + 0.1, beta = betaBeforeCAS - 0.1
const expectedAlpha = alphaBeforeCAS + 0.1;
const expectedBeta = betaBeforeCAS - 0.1;
okApprox(`alpha ≈ ${expectedAlpha.toFixed(4)} after CAS (only one delta of +0.1 applied)`, armAfterCAS.alpha, expectedAlpha);
okApprox(`beta ≈ ${expectedBeta.toFixed(4)} after CAS (only one delta of -0.1 applied)`, armAfterCAS.beta, expectedBeta);

// ============================================================
// Section 5 — All-retired rescue persists revival to Mongo
// ============================================================
console.log('\nSection 5 — All-retired rescue persists revival to Mongo');

// Insert two fully-retired arms for a new intent
const rescueIntent = 'rescue_intent';
await VariantStats.create({
  intent_key: rescueIntent,
  variant_letter: 'A',
  alpha: 2.8,
  beta: 2.2,
  total_uses: 60,
  total_scored: 55,
  status: 'retired',
  retired_at: new Date(),
});
await VariantStats.create({
  intent_key: rescueIntent,
  variant_letter: 'B',
  alpha: 2.1,
  beta: 2.9,
  total_uses: 55,
  total_scored: 51,
  status: 'retired',
  retired_at: new Date(),
});

// sampleVariant should rescue the best-mean arm (A: mean=2.8/5=0.56 > B: mean=2.1/5=0.42)
const candidates = [
  { intent_key: rescueIntent, variant_letter: 'A' },
  { intent_key: rescueIntent, variant_letter: 'B' },
];
const winner = await sampleVariant(candidates);

ok('sampleVariant returns a winner for all-retired arms', winner !== null, true);
ok('winner is best-mean arm A', winner?.variant_letter, 'A');

// Allow fire-and-forget revival write to complete
await new Promise((resolve) => setTimeout(resolve, 100));

const rescueArmA = await VariantStats.findOne({ intent_key: rescueIntent, variant_letter: 'A' }).lean();
const rescueArmB = await VariantStats.findOne({ intent_key: rescueIntent, variant_letter: 'B' }).lean();

ok('rescued arm A is now status=active in Mongo', rescueArmA?.status, 'active');
ok('non-rescued arm B remains status=retired in Mongo', rescueArmB?.status, 'retired');

// Second call should NOT re-trigger rescue (A is now active, not all-retired)
const winner2 = await sampleVariant(candidates);
// winner2 may be A or B depending on sampling; just verify it succeeds
ok('second sampleVariant call succeeds (no infinite rescue loop)', winner2 !== null, true);

// ============================================================
// Section 6 — Floor guard: corrupted alpha/beta never reach sampleBeta() (M3)
// ============================================================
console.log('\nSection 6 — Floor guard: corrupted VariantStats rows never break sampling (M3)');

const floorIntent = 'floor_intent';
await VariantStats.create({
  intent_key: floorIntent,
  variant_letter: 'A',
  alpha: 2,
  beta: 0, // simulates a pathological rescore sequence driving beta to exactly 0
  total_uses: 10,
  total_scored: 10,
});
await VariantStats.create({
  intent_key: floorIntent,
  variant_letter: 'B',
  alpha: 2,
  beta: -0.5, // simulates a pathological rescore sequence driving beta negative
  total_uses: 10,
  total_scored: 10,
});

// Multi-candidate path exercises sampleBeta() directly (pool.length > 1)
const floorCandidates = [
  { intent_key: floorIntent, variant_letter: 'A' },
  { intent_key: floorIntent, variant_letter: 'B' },
];
let floorWinner = null;
let floorThrew = false;
try {
  floorWinner = await sampleVariant(floorCandidates);
} catch {
  floorThrew = true;
}
ok('sampleVariant does not throw with beta=0/beta<0 arms', floorThrew, false);
ok('sampleVariant returns a winner despite corrupted arms', floorWinner !== null, true);
ok('sampled_theta is finite (not NaN/Infinity) with beta=0/beta<0 arms', Number.isFinite(floorWinner?.sampled_theta), true);

// Single-candidate path exercises the direct alpha/(alpha+beta) mean calc (not sampleBeta,
// but the same read-time clamp must apply here too — see safeParam() call sites)
const singleFloorWinner = await sampleVariant([{ intent_key: floorIntent, variant_letter: 'A' }]);
ok('single-candidate sampleVariant returns non-null with beta=0 arm', singleFloorWinner !== null, true);
ok('single-candidate sampled_theta is finite with beta=0 arm', Number.isFinite(singleFloorWinner?.sampled_theta), true);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
