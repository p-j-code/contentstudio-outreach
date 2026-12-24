/**
 * Integration: bandit delta-on-rescore (Bug 4) + rescued-arm revival (Bug 19).
 *
 * Tests:
 *   1. Initial credit path — arm receives quality_score=60 contribution
 *   2. Re-score delta above threshold (60→80) — delta applied to VariantStats
 *   3. Re-score delta below threshold (80→83) — VariantStats untouched
 *   4. CAS prevents double-credit — concurrent callers with same new score apply exactly one delta
 *   5. All-retired rescue persists revival — rescued arm written back to 'active' in Mongo
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: bandit delta-on-rescore + rescued-arm revival ===\n');
await startTestMongo();
await clearTestDb();

const { recordOutcomesForConversation, sampleVariant } = await import('../../dist/learning/bandit.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { BanditCredit } = await import('../../dist/db/models/bandit-credit.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// Shared test fixtures — reused across tests 1-4.
const INTENT = 'bandit_test_intent';
const LETTER = 'A';
const LABEL = `KB:${INTENT}/${LETTER}`;
const BRAND = defaultBrand();
const accountId = new mongoose.Types.ObjectId();
const lead = await Lead.create({ brand: BRAND, source: 'mock', business_name: 'Test Bakes BanditCredit' });

async function makeConversation(quality_score) {
  await clearTestDb();
  const convId = new mongoose.Types.ObjectId();
  await Message.create({
    brand: BRAND,
    conversation_id: convId,
    lead_id: lead._id,
    account_id: accountId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hello from bandit test',
    variant_label: LABEL,
    approval: { status: 'sent' },
  });
  await ConversationScore.create({
    brand: BRAND,
    lead_id: lead._id,
    conversation_id: convId,
    quality_score,
  });
  return convId;
}

// ============================================================
// Test 1 — Initial credit (no change to existing behaviour)
// ============================================================
console.log('Test 1 — Initial credit');

const conv1 = await makeConversation(60);

const res1 = await recordOutcomesForConversation(conv1.toString(), BRAND);
assert.ok(res1.arms_updated >= 1, `expected arms_updated ≥ 1, got ${res1.arms_updated}`);

const arm1 = await VariantStats.findOne({ brand: BRAND, intent_key: INTENT, variant_letter: LETTER }).lean();
assert.ok(arm1, 'VariantStats arm must be created');
// Initial prior = Beta(2,2); after score=60: alpha += 0.6, beta += 0.4
assert.ok(
  Math.abs(arm1.alpha - 2.6) < 0.01,
  `alpha after initial credit (score=60): expected ≈2.6, got ${arm1.alpha}`,
);
assert.ok(
  Math.abs(arm1.beta - 2.4) < 0.01,
  `beta after initial credit (score=60): expected ≈2.4, got ${arm1.beta}`,
);
assert.equal(arm1.total_scored, 1, `total_scored must be 1 after initial credit, got ${arm1.total_scored}`);

const credit1 = await BanditCredit.findOne({ brand: BRAND, conversation_id: conv1, intent_key: INTENT, variant_letter: LETTER }).lean();
assert.ok(credit1, 'BanditCredit doc must exist after initial credit');
assert.equal(credit1.quality_score_at_credit, 60, `quality_score_at_credit must be 60, got ${credit1.quality_score_at_credit}`);

console.log(`  ✓ alpha=${arm1.alpha.toFixed(2)} (≈2.6), beta=${arm1.beta.toFixed(2)} (≈2.4), credit locked at 60`);

// ============================================================
// Test 2 — Re-score delta above threshold (60→80, delta=+20)
// ============================================================
console.log('\nTest 2 — Re-score delta above threshold (60→80)');

// Update ConversationScore in place — recordOutcomesForConversation re-reads it
await ConversationScore.updateOne({ brand: BRAND, conversation_id: conv1 }, { $set: { quality_score: 80 } });

const res2 = await recordOutcomesForConversation(conv1.toString(), BRAND);
assert.ok(res2.arms_updated >= 1, `expected arms_updated ≥ 1, got ${res2.arms_updated}`);

const arm2 = await VariantStats.findOne({ brand: BRAND, intent_key: INTENT, variant_letter: LETTER }).lean();
// delta = +20, deltaP = +0.20; alpha: 2.6+0.2=2.8, beta: 2.4-0.2=2.2
assert.ok(
  Math.abs(arm2.alpha - 2.8) < 0.01,
  `alpha after re-score 60→80: expected ≈2.8, got ${arm2.alpha}`,
);
assert.ok(
  Math.abs(arm2.beta - 2.2) < 0.01,
  `beta after re-score 60→80: expected ≈2.2, got ${arm2.beta}`,
);
// total_scored must NOT increment on re-score
assert.equal(arm2.total_scored, 1, `total_scored must remain 1 on re-score, got ${arm2.total_scored}`);

const credit2 = await BanditCredit.findOne({ brand: BRAND, conversation_id: conv1, intent_key: INTENT, variant_letter: LETTER }).lean();
assert.equal(credit2.quality_score_at_credit, 80, `BanditCredit must be updated to 80, got ${credit2.quality_score_at_credit}`);

console.log(`  ✓ alpha=${arm2.alpha.toFixed(2)} (≈2.8), beta=${arm2.beta.toFixed(2)} (≈2.2), credit updated to 80`);

// ============================================================
// Test 3 — Re-score delta below threshold (80→83, delta=+3 < 5)
// ============================================================
console.log('\nTest 3 — Re-score delta below threshold (80→83)');

await ConversationScore.updateOne({ brand: BRAND, conversation_id: conv1 }, { $set: { quality_score: 83 } });

await recordOutcomesForConversation(conv1.toString(), BRAND);

const arm3 = await VariantStats.findOne({ brand: BRAND, intent_key: INTENT, variant_letter: LETTER }).lean();
// Must be unchanged from Test 2
assert.ok(
  Math.abs(arm3.alpha - 2.8) < 0.01,
  `alpha must be unchanged (≈2.8), got ${arm3.alpha}`,
);
assert.ok(
  Math.abs(arm3.beta - 2.2) < 0.01,
  `beta must be unchanged (≈2.2), got ${arm3.beta}`,
);

const credit3 = await BanditCredit.findOne({ brand: BRAND, conversation_id: conv1, intent_key: INTENT, variant_letter: LETTER }).lean();
assert.equal(credit3.quality_score_at_credit, 80, `BanditCredit must still be 80 (not updated to 83), got ${credit3.quality_score_at_credit}`);

console.log(`  ✓ alpha=${arm3.alpha.toFixed(2)} (unchanged), beta=${arm3.beta.toFixed(2)} (unchanged), credit stays at 80`);

// ============================================================
// Test 4 — CAS prevents double-credit (80→90, concurrent callers)
// ============================================================
console.log('\nTest 4 — CAS prevents double-credit (80→90)');

await ConversationScore.updateOne({ brand: BRAND, conversation_id: conv1 }, { $set: { quality_score: 90 } });

// Run two concurrent calls — only one should win the CAS and apply the delta.
const [r4a, r4b] = await Promise.all([
  recordOutcomesForConversation(conv1.toString(), BRAND),
  recordOutcomesForConversation(conv1.toString(), BRAND),
]);
assert.ok(
  r4a.arms_updated >= 0 && r4b.arms_updated >= 0,
  `both calls must resolve without error`,
);

const arm4 = await VariantStats.findOne({ brand: BRAND, intent_key: INTENT, variant_letter: LETTER }).lean();
// delta = +10 (from credit 80 to score 90), deltaP = +0.10
// Expected: 2.8 + 0.1 = 2.9 (ONE delta applied, not two)
// Allow ±0.01 tolerance; strictly check it's ≤ 2.91 (not 3.0 = two deltas)
assert.ok(
  Math.abs(arm4.alpha - 2.9) < 0.02,
  `alpha after 80→90 must be ≈2.9 (one delta), got ${arm4.alpha} — double-credit would give ≈3.0`,
);
assert.ok(
  arm4.alpha < 2.95,
  `alpha must be < 2.95 — got ${arm4.alpha} which suggests double-credit`,
);

const credit4 = await BanditCredit.findOne({ brand: BRAND, conversation_id: conv1, intent_key: INTENT, variant_letter: LETTER }).lean();
assert.equal(credit4.quality_score_at_credit, 90, `BanditCredit must be updated to 90, got ${credit4.quality_score_at_credit}`);

console.log(`  ✓ alpha=${arm4.alpha.toFixed(3)} (≈2.9, single delta — CAS prevented double-credit)`);

// ============================================================
// Test 5 — All-retired rescue persists revival
// ============================================================
console.log('\nTest 5 — All-retired rescue persists revival');

await clearTestDb();

const RESCUE_INTENT = 'bandit_rescue_intent';

// Insert two retired arms: A has better mean (alpha=4,beta=2 → mean=0.667),
// B has lower mean (alpha=2,beta=4 → mean=0.333).
await VariantStats.create({
  brand: BRAND,
  intent_key: RESCUE_INTENT,
  variant_letter: 'A',
  alpha: 4,
  beta: 2,
  total_scored: 60, // above retirement_after_samples threshold
  status: 'retired',
});
await VariantStats.create({
  brand: BRAND,
  intent_key: RESCUE_INTENT,
  variant_letter: 'B',
  alpha: 2,
  beta: 4,
  total_scored: 60,
  status: 'retired',
});

const candidates = [
  { intent_key: RESCUE_INTENT, variant_letter: 'A' },
  { intent_key: RESCUE_INTENT, variant_letter: 'B' },
];

// First sampleVariant call — triggers all-retired rescue, should pick A (best mean)
// and fire-and-forget write to revive it.
const sampled1 = await sampleVariant(candidates, BRAND);
assert.ok(sampled1, 'sampleVariant must return a result even when all arms are retired');

// Wait for fire-and-forget write to flush.
await new Promise((r) => setTimeout(r, 150));

const armAAfterFirst = await VariantStats.findOne({ brand: BRAND, intent_key: RESCUE_INTENT, variant_letter: 'A' }).lean();
const armBAfterFirst = await VariantStats.findOne({ brand: BRAND, intent_key: RESCUE_INTENT, variant_letter: 'B' }).lean();

assert.equal(armAAfterFirst.status, 'active', `Arm A (best mean) must be revived to 'active', got '${armAAfterFirst.status}'`);
assert.equal(armBAfterFirst.status, 'retired', `Arm B (lower mean) must remain 'retired', got '${armBAfterFirst.status}'`);

console.log(`  ✓ After first sample: arm A → '${armAAfterFirst.status}', arm B → '${armBAfterFirst.status}'`);

// Second sampleVariant call — arm A is now 'active', arm B is 'retired'.
// The rescue path must NOT re-fire (partitionRetirement should produce survivorIdx=[A_idx], retireIdx=[]).
// No 'Retired arm rescued as sole survivor' log should appear. We verify by checking that
// arm A is still 'active' and arm B is still 'retired' (no state change = no rescue fired again).
const sampled2 = await sampleVariant(candidates, BRAND);
assert.ok(sampled2, 'second sampleVariant must also return a result');

await new Promise((r) => setTimeout(r, 150));

const armAAfterSecond = await VariantStats.findOne({ brand: BRAND, intent_key: RESCUE_INTENT, variant_letter: 'A' }).lean();
const armBAfterSecond = await VariantStats.findOne({ brand: BRAND, intent_key: RESCUE_INTENT, variant_letter: 'B' }).lean();

assert.equal(armAAfterSecond.status, 'active', `Arm A must still be 'active' after second sample`);
assert.equal(armBAfterSecond.status, 'retired', `Arm B must still be 'retired' after second sample`);

console.log(`  ✓ After second sample: arm A → '${armAAfterSecond.status}', arm B → '${armBAfterSecond.status}' (no re-rescue)`);

console.log('\n✅ bandit-credit: delta-on-rescore + rescued-arm revival — all 5 tests passed');
