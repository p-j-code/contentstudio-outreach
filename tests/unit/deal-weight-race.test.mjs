/**
 * Smoke test: deal-weight lost-update race fix
 *
 * Section 1 — Field-scoped write does not clobber concurrent field updates
 * Section 2 — Two concurrent recalcs produce a consistent final value
 * Section 3 — enqueue() accepts jobId option without throwing
 *
 * Run: node tests/unit/deal-weight-race.test.mjs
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

function inRange(label, value, lo, hi) {
  if (typeof value === 'number' && !isNaN(value) && value >= lo && value <= hi) {
    console.log(`  ✓ ${label} (${value})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected number in [${lo}, ${hi}], got ${JSON.stringify(value)}`);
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
const { enqueue } = await import('../../dist/jobs/queue.js');

// ============================================================
// Section 1 — Field-scoped write does not clobber concurrent field updates
// ============================================================
console.log('\nSection 1 — Field-scoped write does not clobber concurrent field updates');

const lead1 = await Lead.create({
  source: 'mock',
  business_name: 'Race Test Bakers',
  tier: 'B',
  pipeline_stage: 'touched',
  deal_weight: 50,
  'engagement.review_status': 'approved',
});

// Run recalc and a concurrent stage update in parallel
await Promise.all([
  recalcDealWeight(String(lead1._id)),
  Lead.updateOne({ _id: lead1._id }, { $set: { pipeline_stage: 'engaged' } }),
]);

const reloaded1 = await Lead.findById(lead1._id).lean();
ok('pipeline_stage not clobbered by recalc write', reloaded1.pipeline_stage, 'engaged');
inRange('deal_weight is a valid number', reloaded1.deal_weight, 0, 100);

// ============================================================
// Section 2 — Two concurrent recalcs produce a consistent final value
// ============================================================
console.log('\nSection 2 — Two concurrent recalcs produce a consistent final value');

const lead2 = await Lead.create({
  source: 'mock',
  business_name: 'Concurrent Recalc Bakers',
  tier: 'B',
  pipeline_stage: 'engaged',
  deal_weight: 30,
  'engagement.review_status': 'approved',
});

const [res2a, res2b] = await Promise.all([
  recalcDealWeight(String(lead2._id)),
  recalcDealWeight(String(lead2._id)),
]);

const reloaded2 = await Lead.findById(lead2._id).lean();
inRange('deal_weight after concurrent recalcs is valid', reloaded2.deal_weight, 0, 100);
ok('result A is non-null', res2a !== null, true);
ok('result B is non-null', res2b !== null, true);
if (res2a && res2b) {
  // Both should report the same new_weight since they compute from the same signal set
  inRange('result A new_weight in range', res2a.new_weight, 0, 100);
  inRange('result B new_weight in range', res2b.new_weight, 0, 100);
  ok('both results agree on new_weight', res2a.new_weight, res2b.new_weight);
}

// ============================================================
// Section 3 — enqueue() accepts jobId option without throwing
// ============================================================
console.log('\nSection 3 — enqueue() accepts jobId option without throwing');

let enqueueResult;
let enqueueError;
try {
  enqueueResult = await enqueue(
    'analytics',
    { kind: 'deal_weight_recalc', target_id: 'fake123' },
    { jobId: 'dw:fake123' },
  );
} catch (err) {
  enqueueError = err;
}

ok('enqueue with jobId does not throw', enqueueError, undefined);
ok('enqueue returns a string', typeof enqueueResult, 'string');

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
