/**
 * tests/unit/ranker-brand-scope.test.mjs 
 *
 * Discovery ranking aggregations are NOT auto-scoped by query middleware
 * (attachBrandGuard's pre-find hook only covers `find`, not `aggregate`), so
 * every ranker pipeline needs a hand-written `$match:{brand}`. Proves, with
 * BRANDED + BRAND-BLIND fixture rows in the SAME window, that passing `brand`
 * excludes the other brand's data entirely:
 *
 *   TC1 — rankProvidersOverWindow({brand}): a Globex DiscoveryRun/Lead never
 *         leaks into an Acme-scoped ranking (and vice versa).
 *   TC2 — rankStrategiesOverWindow({brand}): same proof at the strategy level
 *         (covers ALL THREE of its pipelines — runStages, invocationStages,
 *         leadStages — since a leak in any one would inflate `runs` or
 *         `new_leads` for the wrong brand).
 *   TC3 — omitting `brand` preserves the pre-existing cross-brand behavior
 *         (both brands' data appear) — proves the opt-in didn't silently
 *         become mandatory and break existing callers.
 *
 * NON-VACUOUS by construction: every assertion compares a NON-DEFAULT scoped
 * brand ('globex-ranker') against defaultBrand() ('acme'). If `brand` were
 * dropped from any `$match`, the globex rows would appear in the acme-scoped
 * ranking (or vice versa) and these asserts would FAIL.
 *
 * Run: tsc && node tests/unit/ranker-brand-scope.test.mjs
 */

import '../helpers/env-preamble.mjs';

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

const { rankProvidersOverWindow, rankStrategiesOverWindow } = await import('../../dist/discovery/ranker.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const ACME = defaultBrand();
const GLOBEX = 'globex-ranker';
assert.notEqual(ACME, GLOBEX, 'test requires a non-default scoped brand');

await startTestMongo();
await clearTestDb();

const SINCE = new Date(Date.now() - 24 * 60 * 60 * 1000);

// Distinct `source` per brand so TC1 (provider ranking) is non-vacuous.
async function seedProviderFixture(brand, { source, strategy }) {
  await DiscoveryRun.create({
    brand,
    source,
    geo: 'Pune',
    strategy_run_id: `${brand}-run-1`,
    strategy_name: strategy,
    started_at: new Date(),
    finished_at: new Date(),
    ok: true,
    candidates_found: 20,
    duplicates_skipped: 2,
    cost_inr: 100,
  });
  await Lead.create({
    source,
    brand,
    business_name: `${brand} Bakes`,
    channels: { instagram: { handle: `${brand}handle`, followers: 500 } },
    pipeline_stage: 'engaged',
    deal_weight: 40,
    tier: 'B',
    icp_score: 70,
    first_discovered_via: source,
    first_discovered_strategy: strategy,
    engagement: { review_status: 'approved' },
  });
}

await seedProviderFixture(ACME, { source: 'gmaps', strategy: 'acme_strategy' });
await seedProviderFixture(GLOBEX, { source: 'referral', strategy: 'globex_strategy' });

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: rankProvidersOverWindow — no cross-brand leak ===');

await test('acme-scoped ranking sees ONLY the acme source (gmaps), not globex (referral)', async () => {
  const ranked = await rankProvidersOverWindow({ since: SINCE, brand: ACME });
  const sources = ranked.map((r) => r.source);
  assert.ok(sources.includes('gmaps'), 'acme source present');
  assert.ok(!sources.includes('referral'), 'globex source absent from acme-scoped ranking');
});

await test('globex-scoped ranking sees ONLY the globex source (referral), not acme (gmaps)', async () => {
  const ranked = await rankProvidersOverWindow({ since: SINCE, brand: GLOBEX });
  const sources = ranked.map((r) => r.source);
  assert.ok(sources.includes('referral'), 'globex source present');
  assert.ok(!sources.includes('gmaps'), 'acme source absent from globex-scoped ranking');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: rankStrategiesOverWindow — no cross-brand leak (all 3 pipelines) ===');

await test('acme-scoped strategy ranking sees ONLY acme_strategy', async () => {
  const ranked = await rankStrategiesOverWindow({ since: SINCE, brand: ACME });
  const names = ranked.map((r) => r.strategy);
  assert.ok(names.includes('acme_strategy'), 'acme strategy present');
  assert.ok(!names.includes('globex_strategy'), 'globex strategy absent from acme-scoped ranking');
  const row = ranked.find((r) => r.strategy === 'acme_strategy');
  assert.equal(row.runs, 1, 'invocation count reflects ONLY the acme DiscoveryRun (invocationStages scoped)');
  assert.equal(row.new_leads, 1, 'lead count reflects ONLY the acme Lead (leadStages scoped)');
});

await test('globex-scoped strategy ranking sees ONLY globex_strategy', async () => {
  const ranked = await rankStrategiesOverWindow({ since: SINCE, brand: GLOBEX });
  const names = ranked.map((r) => r.strategy);
  assert.ok(names.includes('globex_strategy'), 'globex strategy present');
  assert.ok(!names.includes('acme_strategy'), 'acme strategy absent from globex-scoped ranking');
  const row = ranked.find((r) => r.strategy === 'globex_strategy');
  assert.equal(row.runs, 1, 'invocation count reflects ONLY the globex DiscoveryRun');
  assert.equal(row.new_leads, 1, 'lead count reflects ONLY the globex Lead');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: omitting brand preserves pre-existing cross-brand behavior ===');

await test('rankProvidersOverWindow with no brand opt sees BOTH sources', async () => {
  const ranked = await rankProvidersOverWindow({ since: SINCE });
  const sources = ranked.map((r) => r.source);
  assert.ok(sources.includes('gmaps') && sources.includes('referral'), 'both brands present when brand omitted');
});

await test('rankStrategiesOverWindow with no brand opt sees BOTH strategies', async () => {
  const ranked = await rankStrategiesOverWindow({ since: SINCE });
  const names = ranked.map((r) => r.strategy);
  assert.ok(names.includes('acme_strategy') && names.includes('globex_strategy'), 'both brands present when brand omitted');
});

console.log(`\n${failed === 0 ? '✅' : '❌'} Ranker brand scope: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
