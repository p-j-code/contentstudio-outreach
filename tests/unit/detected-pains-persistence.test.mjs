/**
 * regression test for the detected_pains silent-drop bug.
 *
 * orchestrator.ts's applyLeadStateUpdate has always merged
 * update.detected_pains onto lead.signals.detected_pains and called
 * lead.save(), but Lead.signals (src/db/models/lead.ts) is a strict,
 * fully-typed nested schema — NOT Mixed, NOT strict:false — so writing to an
 * undeclared subdocument path is silently stripped by Mongoose on `.save()`.
 * detected_pains was never declared, so every write was a silent no-op: the
 * in-memory hydrated document LOOKED correct (the plain-object assignment
 * still exists on the JS object in memory), but nothing reached Mongo, and
 * the very next re-fetch (RAG query augmentation, planner's
 * detected_pains_so_far context — orchestrator.ts lines ~422/459) saw an
 * empty array. This is why an in-memory-only assertion would NOT have caught
 * the bug: the test must re-fetch from a fresh query.
 *
 * The fix declares `detected_pains: [String]` on Lead.signals, mirroring the
 * `detected_signals_positive`/`_negative` fields already declared
 * for the exact same merge pattern (see tests/unit/onboarding-expansion-sweep.test.mjs
 * Section 1, which is this test's structural template).
 *
 * Run: npx tsc && node tests/unit/detected-pains-persistence.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

const { _applyLeadStateUpdateForTest } = await import('../../dist/conversation/orchestrator.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = defaultBrand();

await startTestMongo();
await clearTestDb();

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Detected Pains Bakes ${leadCounter}`,
    owner_name: 'Rakesh Doshi',
    pipeline_stage: 'engaged',
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

function minimalPlannerOutput(overrides = {}) {
  return {
    reply: 'ok',
    intent: 'generic',
    confidence: 0.5,
    lead_state_update: {
      deal_weight_delta: 0,
      detected_pains: [],
      detected_signals_positive: [],
      detected_signals_negative: [],
      ...overrides,
    },
    predicted_next_questions: [],
    risk_flags: [],
    approval_load_inputs: { legal_risk: 0, financial_risk: 0, brand_risk: 0, hallucination_risk: 0 },
    claims: [],
  };
}

console.log('\n=== detected_pains actually round-trips through Mongo ===');

await test('merges + PERSISTS detected_pains onto lead.signals (fresh re-fetch, not in-memory)', async () => {
  const lead = await makeLead();

  await _applyLeadStateUpdateForTest(
    lead,
    minimalPlannerOutput({ detected_pains: ['manual_stock_tracking'] }),
  );

  // Re-fetch via a NEW query — this is the part an in-memory assertion on
  // `lead.signals.detected_pains` would NOT catch, since the strict-schema
  // drop only manifests on the round-trip through Mongo's document casting.
  const fresh = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh.signals.detected_pains, ['manual_stock_tracking']);
});

await test('second turn merges as an idempotent set union, not a duplicate/replace', async () => {
  const lead = await makeLead();

  await _applyLeadStateUpdateForTest(
    lead,
    minimalPlannerOutput({ detected_pains: ['manual_stock_tracking', 'slow_billing'] }),
  );
  const fresh1 = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh1.signals.detected_pains, ['manual_stock_tracking', 'slow_billing']);

  // Overlapping + one new value on a re-fetched, freshly-hydrated document —
  // exercises the exact turn-over-turn conversation loop, not a reused
  // in-memory object.
  const leadTurn2 = await Lead.findById(lead._id);
  await _applyLeadStateUpdateForTest(
    leadTurn2,
    minimalPlannerOutput({ detected_pains: ['slow_billing', 'no_online_catalog'] }),
  );

  const fresh2 = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh2.signals.detected_pains, ['manual_stock_tracking', 'slow_billing', 'no_online_catalog']);
});

await test('an empty/absent detected_pains array is a no-op (does not clobber existing persisted pains)', async () => {
  const lead = await makeLead();
  await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ detected_pains: ['seed_pain'] }));
  await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ detected_pains: [] }));

  const fresh = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh.signals.detected_pains, ['seed_pain']);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
