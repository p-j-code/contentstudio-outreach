/**
 * per-brand bandit isolation (no cross-brand leak, provable).
 *
 * Proves the Thompson-sampling bandit keys its Beta(α,β) arms per
 * (brand, intent_key, variant_letter): a brand-A outcome only ever moves a
 * brand-A arm, and sampling under a brand reads/creates only that brand's arm.
 *
 * NON-VACUOUS by construction: we credit the SAME (intent, variant) under a
 * NON-DEFAULT brand ('globex') AND under defaultBrand() ('acme'). If brand
 * were not threaded into getOrCreateArm / recordOutcome (filter), both credits
 * would collapse onto the single default arm → ONE VariantStats row carrying
 * BOTH scores (alpha = 2 + 0.8 + 0.4 = 3.2) and the count===2 / alpha≈2.8
 * asserts below would FAIL. (Mutation check: drop `brand` from getOrCreateArm's
 * filter and re-run — Section 1 goes red.)
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-bandit-isolation.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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
  if (typeof value === 'number' && Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value.toFixed(4)} ≈ ${expected.toFixed(4)})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected.toFixed(4)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { BanditCredit } = await import('../../dist/db/models/bandit-credit.js');
const { recordOutcomesForConversation, sampleVariant, recordVariantUse } = await import(
  '../../dist/learning/bandit.js'
);
const { defaultBrand } = await import('../../dist/config/brand.js');

// brand A = default ('acme'); brand B = NON-default ('globex'). The asserts
// below name 'globex' explicitly so a forgotten brand thread (→ default arm) fails.
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

async function seedConversation({ brand, variant_label, quality_score }) {
  const convId = new Types.ObjectId();
  const leadId = new Types.ObjectId();
  await ConversationScore.create({ brand, conversation_id: convId, lead_id: leadId, quality_score });
  await Message.create({
    conversation_id: convId,
    lead_id: leadId,
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Test outbound body',
    variant_label,
    brand,
    approval: { status: 'sent' },
  });
  return convId;
}

// ============================================================
// Section 1 — credit loop end-to-end: per-brand arm independence
// ============================================================
console.log('\nSection 1 — credit loop: same (intent,variant) under two brands → two independent arms');

const INTENT = 'pricing';
// brand-B (globex) scored 80 → p=0.8 → alpha 2.8 / beta 2.2
const convB = await seedConversation({ brand: BRAND_B, variant_label: `KB:${INTENT}/A`, quality_score: 80 });
// brand-A (default) scored 40 → p=0.4 → alpha 2.4 / beta 2.6
const convA = await seedConversation({ brand: BRAND_A, variant_label: `KB:${INTENT}/A`, quality_score: 40 });

await recordOutcomesForConversation(convB.toString(), BRAND_B);
await recordOutcomesForConversation(convA.toString(), BRAND_A);

// THE non-vacuous check: two distinct rows for the same (intent, variant).
const rowCount = await VariantStats.countDocuments({ intent_key: INTENT, variant_letter: 'A' });
ok('exactly TWO VariantStats rows for (pricing,A) — one per brand', rowCount, 2);

const armB = await VariantStats.findOne({ brand: BRAND_B, intent_key: INTENT, variant_letter: 'A' }).lean();
const armA = await VariantStats.findOne({ brand: BRAND_A, intent_key: INTENT, variant_letter: 'A' }).lean();

ok('globex arm exists', armB !== null, true);
ok('acme arm exists', armA !== null, true);
// If the acme credit had leaked into the globex arm, alpha would be 3.2, not 2.8.
okApprox('globex arm alpha ≈ 2.8 (2 + 0.8) — ONLY its own score', armB?.alpha, 2.8);
okApprox('globex arm beta  ≈ 2.2 (2 + 0.2)', armB?.beta, 2.2);
okApprox('acme arm alpha ≈ 2.4 (2 + 0.4) — ONLY its own score', armA?.alpha, 2.4);
okApprox('acme arm beta  ≈ 2.6 (2 + 0.6)', armA?.beta, 2.6);
ok('globex arm total_scored = 1 (not 2 — no cross-brand double credit)', armB?.total_scored, 1);
ok('acme arm total_scored = 1', armA?.total_scored, 1);

// Audit: BanditCredit is stamped with the message brand (but keyed brand-LESS).
const creditB = await BanditCredit.findOne({ conversation_id: convB, intent_key: INTENT, variant_letter: 'A' }).lean();
ok('BanditCredit audit-stamped with brand=globex', creditB?.brand, BRAND_B);

// ============================================================
// Section 2 — a brand-B outcome (re-score delta) never moves the brand-A arm
// ============================================================
console.log('\nSection 2 — re-credit brand-B (delta path); brand-A arm stays frozen');

const aAlphaBefore = armA.alpha;
const aBetaBefore = armA.beta;

// Bump globex conv 80 → 95 (delta +15 ≥ threshold) and re-run the credit loop.
await ConversationScore.updateOne({ brand: BRAND_B, conversation_id: convB }, { $set: { quality_score: 95 } });
await recordOutcomesForConversation(convB.toString(), BRAND_B);

const armBAfter = await VariantStats.findOne({ brand: BRAND_B, intent_key: INTENT, variant_letter: 'A' }).lean();
const armAAfter = await VariantStats.findOne({ brand: BRAND_A, intent_key: INTENT, variant_letter: 'A' }).lean();

// delta = 15 → deltaP = 0.15: globex alpha 2.8 → 2.95, beta 2.2 → 2.05
okApprox('globex arm alpha moved to ≈ 2.95 (2.8 + 0.15)', armBAfter?.alpha, 2.95);
ok('acme arm alpha UNCHANGED by globex re-credit', armAAfter?.alpha, aAlphaBefore);
ok('acme arm beta  UNCHANGED by globex re-credit', armAAfter?.beta, aBetaBefore);

// ============================================================
// Section 3 — sampleVariant reads/creates the right brand's arm only
// ============================================================
console.log('\nSection 3 — sampleVariant(candidates, brand) is brand-scoped');

const DEMO = 'demo_request';
const sampled = await sampleVariant([{ intent_key: DEMO, variant_letter: 'A' }], BRAND_B);
ok('sampleVariant returns the lone candidate', sampled?.variant_letter, 'A');

const demoGlobex = await VariantStats.findOne({ brand: BRAND_B, intent_key: DEMO, variant_letter: 'A' }).lean();
const demoAcme = await VariantStats.findOne({ brand: BRAND_A, intent_key: DEMO, variant_letter: 'A' }).lean();
ok('sampling under globex created the globex demo arm', demoGlobex !== null, true);
ok('sampling under globex did NOT create an acme demo arm', demoAcme, null);

// Sampling under the default brand creates the second, independent arm.
await sampleVariant([{ intent_key: DEMO, variant_letter: 'A' }], BRAND_A);
const demoCount = await VariantStats.countDocuments({ intent_key: DEMO, variant_letter: 'A' });
ok('after sampling under both brands → two independent demo arms', demoCount, 2);

// ============================================================
// Section 4 — recordVariantUse is brand-scoped (use counters per brand)
// ============================================================
console.log('\nSection 4 — recordVariantUse increments the per-brand arm');

const OPENER = 'opener_intro';
await recordVariantUse(OPENER, 'A', BRAND_B);
await recordVariantUse(OPENER, 'A', BRAND_A);

const useGlobex = await VariantStats.findOne({ brand: BRAND_B, intent_key: OPENER, variant_letter: 'A' }).lean();
const useAcme = await VariantStats.findOne({ brand: BRAND_A, intent_key: OPENER, variant_letter: 'A' }).lean();
ok('globex opener arm total_uses = 1', useGlobex?.total_uses, 1);
ok('acme opener arm total_uses = 1', useAcme?.total_uses, 1);
ok('recordVariantUse made two distinct rows', await VariantStats.countDocuments({ intent_key: OPENER, variant_letter: 'A' }), 2);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ bandit arms are per-(brand,intent,variant); brand-A outcomes never move brand-B arms.');
}
