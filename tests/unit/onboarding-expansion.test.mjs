/**
 * expansion-ready detection: `healthy ->
 * expansion_ready`.
 *
 * Proves:
 *   Section 1 — pure helpers: hasNewModuleSignal / isBusinessGrowthSignal.
 *   Section 2 — runNewModuleSignalDetectionForLead: a healthy lead's inbound
 *     message that KB-intent-matches the `asks_about_new_module` proxy
 *     (feature_question) CASes to expansion_ready, expansion_ready_at
 *     stamped; a non-matching message is a no-op.
 *   Section 3 — runBusinessGrowthSignalDetectionForLead: a healthy lead's
 *     turn whose planner `detected_signals_positive` carries a
 *     business-growth-mentioned signal also CASes to expansion_ready; an
 *     unrelated signal array is a no-op.
 *   Section 4 — a grep confirms `same_module_heavy_use_3_months` /
 *     `additional_staff_added_to_product`'s workflow.yaml `detection:` sources
 *     (product_module_usage_metrics / product_api_user_count_increase) are not
 *     referenced anywhere in src/ — no caller wires a real usage-metrics feed
 *     for either signal this phase.
 *   Section 5 — idempotency: duplicate CAS calls and a duplicate detector
 *     re-run against a freshly refetched, now-terminal lead are strict
 *     no-ops.
 *
 * Run: tsc && node tests/unit/onboarding-expansion.test.mjs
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
import { execSync } from 'node:child_process';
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
  NEW_MODULE_SIGNAL_KB_INTENT_KEY,
  UNIMPLEMENTED_EXPANSION_SIGNALS,
  hasNewModuleSignal,
  isBusinessGrowthSignal,
  advanceLeadToExpansionReady,
  runNewModuleSignalDetectionForLead,
  runBusinessGrowthSignalDetectionForLead,
} = await import('../../dist/onboarding/expansion-nudge.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-19T10:00:00.000Z');

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Expansion Bakes ${leadCounter}`,
    owner_name: 'Rakesh Doshi',
    pipeline_stage: 'healthy',
    won_at: new Date(NOW.getTime() - 120 * MS_PER_DAY),
    activated_at: new Date(NOW.getTime() - 110 * MS_PER_DAY),
    healthy_since: new Date(NOW.getTime() - 60 * MS_PER_DAY),
    ...overrides,
  });
}

await startTestMongo();
await clearTestDb();

console.log('\n=== Section 1: pure helpers ===');

await test('NEW_MODULE_SIGNAL_KB_INTENT_KEY is the documented feature_question proxy', () => {
  assert.equal(NEW_MODULE_SIGNAL_KB_INTENT_KEY, 'feature_question');
});

await test('hasNewModuleSignal: true for a feature_question-matching phrase, false otherwise', () => {
  assert.equal(hasNewModuleSignal('inventory kaise kaam karta hai', BRAND), true);
  assert.equal(hasNewModuleSignal('what modules do you have', BRAND), true);
  assert.equal(hasNewModuleSignal('namaste', BRAND), false);
});

await test('isBusinessGrowthSignal: separator/case-insensitive match on business+growth', () => {
  assert.equal(isBusinessGrowthSignal('business_growth'), true);
  assert.equal(isBusinessGrowthSignal('Business Growth Mentioned'), true);
  assert.equal(isBusinessGrowthSignal('business-growth-signal'), true);
  assert.equal(isBusinessGrowthSignal('high_intent'), false);
  assert.equal(isBusinessGrowthSignal('price_concern'), false);
});

console.log('\n=== Section 2: asks_about_new_module -> expansion_ready ===');

await test('a healthy lead whose inbound message matches feature_question CASes to expansion_ready', async () => {
  const lead = await makeLead();

  const result = await runNewModuleSignalDetectionForLead(
    lead,
    { body: 'inventory kaise kaam karta hai' },
    NOW,
  );
  assert.equal(result.transition, 'expansion_ready');
  assert.equal(result.trigger, 'asks_about_new_module');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready');
  assert.equal(fresh.expansion_ready_at.getTime(), NOW.getTime());
});

await test('a healthy lead whose inbound message does NOT match feature_question stays healthy', async () => {
  const lead = await makeLead();

  const result = await runNewModuleSignalDetectionForLead(lead, { body: 'thank you' }, NOW);
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
  assert.equal(fresh.expansion_ready_at, undefined);
});

await test('a non-healthy lead never fires the new-module signal', async () => {
  const lead = await makeLead({ pipeline_stage: 'at_risk', at_risk_since: NOW });

  const result = await runNewModuleSignalDetectionForLead(
    lead,
    { body: 'inventory kaise kaam karta hai' },
    NOW,
  );
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'at_risk');
});

console.log('\n=== Section 3: business_growth_mentioned -> expansion_ready ===');

await test('a healthy lead whose planner turn detects business_growth CASes to expansion_ready', async () => {
  const lead = await makeLead();

  const result = await runBusinessGrowthSignalDetectionForLead(
    lead,
    ['engaged_in_discussion', 'business_growth'],
    NOW,
  );
  assert.equal(result.transition, 'expansion_ready');
  assert.equal(result.trigger, 'business_growth_mentioned');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready');
  assert.equal(fresh.expansion_ready_at.getTime(), NOW.getTime());
});

await test('a healthy lead with unrelated detected_signals_positive stays healthy', async () => {
  const lead = await makeLead();

  const result = await runBusinessGrowthSignalDetectionForLead(lead, ['high_intent'], NOW);
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
  assert.equal(fresh.expansion_ready_at, undefined);
});

console.log('\n=== Section 4: the other two expansion_signals are NOT wired ===');

await test('UNIMPLEMENTED_EXPANSION_SIGNALS names the two unimplemented signals', () => {
  assert.deepEqual(
    [...UNIMPLEMENTED_EXPANSION_SIGNALS].sort(),
    ['additional_staff_added_to_product', 'same_module_heavy_use_3_months'].sort(),
  );
});

await test('no caller in src/ references a usage-metrics feed for either unimplemented signal', () => {
  // workflow.yaml's own `detection:` sources for the two signals this phase
  // deliberately does not implement — grep src/ (never config/ or,
  // which are the config/docs, not callers; and excluding
  // expansion-nudge.ts's own file-header documentation of the gap, which
  // names the strings but calls neither) for both and assert zero hits.
  for (const needle of ['product_module_usage_metrics', 'product_api_user_count_increase']) {
    let output = '';
    try {
      output = execSync(`grep -rn "${needle}" src/ --exclude=expansion-nudge.ts`, { encoding: 'utf-8' });
    } catch (err) {
      // grep exits 1 when it finds nothing — that's the expected/passing case.
      if (err.status !== 1) throw err;
    }
    assert.equal(output.trim(), '', `expected no src/ reference to "${needle}", found:\n${output}`);
  }
});

console.log('\n=== Section 5: idempotency under a duplicate detector run ===');

await test('advanceLeadToExpansionReady called twice for the same lead only writes once', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToExpansionReady(lead._id, NOW);
  assert.ok(first, 'first call CASes healthy -> expansion_ready');
  const second = await advanceLeadToExpansionReady(lead._id, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second, null, 'second call is a no-op — filter no longer matches');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready');
  assert.equal(fresh.expansion_ready_at.getTime(), NOW.getTime(), 'expansion_ready_at from the FIRST call, not clobbered');
});

await test('a duplicate runNewModuleSignalDetectionForLead re-run against a freshly refetched lead is a strict no-op', async () => {
  const lead = await makeLead();

  const first = await runNewModuleSignalDetectionForLead(lead, { body: 'what modules do you have' }, NOW);
  assert.equal(first.transition, 'expansion_ready');

  const refetched = await Lead.findById(lead._id);
  const second = await runNewModuleSignalDetectionForLead(
    refetched,
    { body: 'what modules do you have' },
    new Date(NOW.getTime() + MS_PER_DAY),
  );
  assert.equal(second.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready', 'still expansion_ready — not double-advanced or clobbered');
  assert.equal(fresh.expansion_ready_at.getTime(), NOW.getTime());
});

await test('a duplicate runBusinessGrowthSignalDetectionForLead re-run against a freshly refetched lead is a strict no-op', async () => {
  const lead = await makeLead();

  const first = await runBusinessGrowthSignalDetectionForLead(lead, ['business_growth'], NOW);
  assert.equal(first.transition, 'expansion_ready');

  const refetched = await Lead.findById(lead._id);
  const second = await runBusinessGrowthSignalDetectionForLead(
    refetched,
    ['business_growth'],
    new Date(NOW.getTime() + MS_PER_DAY),
  );
  assert.equal(second.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready', 'still expansion_ready — not double-advanced or clobbered');
  assert.equal(fresh.expansion_ready_at.getTime(), NOW.getTime());
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
