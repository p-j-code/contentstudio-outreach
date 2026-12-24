/**
 * tests/unit/brand-scope-signal-performance-softmatch.test.mjs 
 *
 * Two independent brand-scope leaks closed this phase:
 *
 *   TC1 — signalPerformance({brand}): src/enrichment/signal-performance.ts's
 *         Lead.find previously had no brand filter, so a `/discovery_rank
 *         signals` call for one brand silently pooled every brand's leads
 *         into the lift computation. Proves total_leads/advanced_leads with
 *         `brand` supplied reflect ONLY that brand's Leads.
 *
 *   TC2 — proposeBusinessMatch(name, leadId, brand): src/conversation/
 *         soft-match.ts's candidate query previously had no brand filter, so
 *         two UNRELATED businesses in different brands sharing a similar name
 *         could be soft-matched and proposed for a cross-brand link. Proves a
 *         claimed name that WOULD match a same-named lead in another brand
 *         does NOT match when scoped to the correct brand, and DOES match the
 *         correctly-scoped brand's own same-named lead.
 *
 * Run: tsc && node tests/unit/brand-scope-signal-performance-softmatch.test.mjs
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

const { signalPerformance } = await import('../../dist/enrichment/signal-performance.js');
const { proposeBusinessMatch } = await import('../../dist/conversation/soft-match.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const ACME = defaultBrand();
const GLOBEX = 'globex-p153b';
assert.notEqual(ACME, GLOBEX, 'test requires a non-default scoped brand');

await startTestMongo();
await clearTestDb();

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: signalPerformance({brand}) — no cross-brand lead pooling ===');

// 2 acme leads, 5 globex leads — deliberately unequal so a leak is provable
// from the total_leads count alone.
for (let i = 0; i < 2; i++) {
  await Lead.create({
    source: 'manual',
    brand: ACME,
    business_name: `Acme Signal Co ${i}`,
    pipeline_stage: 'engaged',
    signals: { has_website: true },
  });
}
for (let i = 0; i < 5; i++) {
  await Lead.create({
    source: 'manual',
    brand: GLOBEX,
    business_name: `Globex Signal Co ${i}`,
    pipeline_stage: 'cold',
  });
}

await test('acme-scoped signalPerformance sees ONLY its 2 leads, not globex\'s 5', async () => {
  const report = await signalPerformance({ brand: ACME });
  assert.equal(report.total_leads, 2, 'total_leads reflects ONLY acme leads');
});

await test('globex-scoped signalPerformance sees ONLY its 5 leads, not acme\'s 2', async () => {
  const report = await signalPerformance({ brand: GLOBEX });
  assert.equal(report.total_leads, 5, 'total_leads reflects ONLY globex leads');
});

await test('omitting brand preserves pre-existing cross-brand-pooled behavior', async () => {
  const report = await signalPerformance({});
  assert.equal(report.total_leads, 7, 'both brands pooled when brand omitted (2 + 5)');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: proposeBusinessMatch(name, leadId, brand) — no cross-brand soft-match ===');

const acmeTarget = await Lead.create({
  source: 'manual',
  brand: ACME,
  business_name: 'Corner Traders Bakers',
});
const globexTarget = await Lead.create({
  source: 'manual',
  brand: GLOBEX,
  business_name: 'Corner Traders Bakers', // SAME name, different brand — the collision
});
const acmeProvisional = await Lead.create({
  source: 'manual',
  brand: ACME,
  business_name: 'Unknown (provisional)',
});

await test('claimed name matches the SAME-brand lead when scoped to acme', async () => {
  const match = await proposeBusinessMatch('Corner Traders Bakers', acmeProvisional._id, ACME);
  assert.ok(match, 'a match was found');
  assert.equal(String(match.lead_id), String(acmeTarget._id), 'matched the acme-brand lead');
});

await test('claimed name does NOT match the same-named lead in a DIFFERENT brand when scoped', async () => {
  // Scoping to GLOBEX must find globexTarget, not leak into acme — and
  // scoping to ACME (above) must never resolve to globexTarget's id.
  const matchAcme = await proposeBusinessMatch('Corner Traders Bakers', acmeProvisional._id, ACME);
  assert.notEqual(
    String(matchAcme.lead_id),
    String(globexTarget._id),
    'acme-scoped match must never resolve to the globex-brand lead',
  );

  const globexProvisional = await Lead.create({
    source: 'manual',
    brand: GLOBEX,
    business_name: 'Unknown (provisional globex)',
  });
  const matchGlobex = await proposeBusinessMatch('Corner Traders Bakers', globexProvisional._id, GLOBEX);
  assert.ok(matchGlobex, 'globex-scoped match found');
  assert.equal(String(matchGlobex.lead_id), String(globexTarget._id), 'matched the globex-brand lead');
  assert.notEqual(
    String(matchGlobex.lead_id),
    String(acmeTarget._id),
    'globex-scoped match must never resolve to the acme-brand lead',
  );
});

await test('default brand param (no explicit brand passed) scopes to defaultBrand(), not cross-brand', async () => {
  // Calling with only 2 args exercises the `brand = defaultBrand()` default —
  // must still find the acme lead (defaultBrand() === ACME here), never
  // silently fall back to an unscoped, cross-brand search.
  const match = await proposeBusinessMatch('Corner Traders Bakers', acmeProvisional._id);
  assert.ok(match, 'default-brand match found');
  assert.equal(String(match.lead_id), String(acmeTarget._id), 'default param resolves to defaultBrand()\'s lead');
});

console.log(
  `\n${failed === 0 ? '✅' : '❌'} signal-performance + soft-match brand scope: ${passed} passed, ${failed} failed`,
);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
