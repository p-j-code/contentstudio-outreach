/**
 * Smoke test: mechanical (zero-AI) turning-point tracking on deal-weight
 * swings.
 *
 * Section 1 — A single recalc with |delta| >= 20 persists a turning_point
 * Section 2 — A single recalc with |delta| < 20 persists nothing
 * Section 3 — Multiple >=20 crossings on the same lead append, not overwrite
 *
 * Run: node tests/unit/deal-weight-turning-points.test.mjs
 */

import assert from 'node:assert/strict';

// Env setup — must be before any project module imports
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { recalcDealWeight } = await import('../../dist/conversation/deal-weight.js');

// ============================================================
// Section 1 — |delta| >= 20 persists a turning_point in the same write
// ============================================================
console.log('\nSection 1 — |delta| >= 20 persists a turning_point');

const lead1 = await Lead.create({
  source: 'mock',
  business_name: 'Turning Point Bakers',
  tier: 'A', // base 60
  pipeline_stage: 'won', // stage_bonus 40 -> newWeight 100
  deal_weight: 5, // delta = 100 - 5 = 95
  'engagement.review_status': 'approved',
});

const res1 = await recalcDealWeight(String(lead1._id));
ok('recalc result is non-null', res1 !== null, true);
ok('delta computed is >= 20', Math.abs(res1.delta) >= 20, true);

const reloaded1 = await Lead.findById(lead1._id).lean();
ok('turning_points has exactly one entry', (reloaded1.turning_points ?? []).length, 1);
if ((reloaded1.turning_points ?? []).length === 1) {
  const tp = reloaded1.turning_points[0];
  ok('entry.turn is a number', typeof tp.turn, 'number');
  ok('entry.event is a non-empty string', typeof tp.event === 'string' && tp.event.length > 0, true);
  ok('entry.delta matches recalc result delta', tp.delta, res1.delta);
  ok('entry.at is a Date', tp.at instanceof Date, true);
  ok('entry.event labels the dominant stage contributor', tp.event, 'stage:won');
}

// ============================================================
// Section 2 — |delta| < 20 persists nothing (existing >=5 log-only behavior
// is preserved, but no turning_point write)
// ============================================================
console.log('\nSection 2 — |delta| < 20 persists nothing');

const lead2 = await Lead.create({
  source: 'mock',
  business_name: 'Small Swing Bakers',
  tier: 'B', // base 40
  pipeline_stage: 'touched', // stage_bonus 5 -> newWeight 45
  deal_weight: 40, // delta = 45 - 40 = 5
  'engagement.review_status': 'approved',
});

const res2 = await recalcDealWeight(String(lead2._id));
ok('recalc result is non-null', res2 !== null, true);
ok('delta computed is < 20', Math.abs(res2.delta) < 20, true);

const reloaded2 = await Lead.findById(lead2._id).lean();
ok('turning_points stays empty for a small swing', (reloaded2.turning_points ?? []).length, 0);

// ============================================================
// Section 3 — Multiple >=20 crossings on the same lead append, not overwrite
// ============================================================
console.log('\nSection 3 — multiple >=20 crossings append, not overwrite');

const lead3 = await Lead.create({
  source: 'mock',
  business_name: 'Repeat Swing Bakers',
  tier: 'A', // base 60
  pipeline_stage: 'negotiating', // stage_bonus 30 -> newWeight 90
  deal_weight: 0, // delta = 90 - 0 = 90 (first crossing)
  'engagement.review_status': 'approved',
});

const res3a = await recalcDealWeight(String(lead3._id));
ok('first recalc delta >= 20', Math.abs(res3a.delta) >= 20, true);

const afterFirst = await Lead.findById(lead3._id).lean();
ok('turning_points has 1 entry after first crossing', (afterFirst.turning_points ?? []).length, 1);

// Demote tier so the second recalc swings hard in the opposite direction:
// base drops from 60 -> 0 (rejected), stage_bonus stays 30 -> newWeight 30,
// delta = 30 - 90 = -60.
await Lead.updateOne({ _id: lead3._id }, { $set: { tier: 'rejected' } });

const res3b = await recalcDealWeight(String(lead3._id));
ok('second recalc delta >= 20', Math.abs(res3b.delta) >= 20, true);
ok('second recalc delta is negative (demotion)', res3b.delta < 0, true);

const afterSecond = await Lead.findById(lead3._id).lean();
ok('turning_points has 2 entries (appended, not overwritten)', (afterSecond.turning_points ?? []).length, 2);
if ((afterSecond.turning_points ?? []).length === 2) {
  ok('first entry survives unchanged', afterSecond.turning_points[0].delta, res3a.delta);
  ok('second entry is the new crossing', afterSecond.turning_points[1].delta, res3b.delta);
}

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
