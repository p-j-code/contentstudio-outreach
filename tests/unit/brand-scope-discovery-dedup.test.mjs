/**
 * tests/unit/brand-scope-discovery-dedup.test.mjs 
 *
 * DiscoveryCandidate gains a `brand` field this phase, and dedup.ts /
 * identity.ts / candidate-bank.ts's drainBank all thread an optional `brand`
 * through their lookups. Without it, two candidates from DIFFERENT brands
 * that happen to share a contact identifier (phone/handle) or a near-identical
 * business name in the same city could dedupe/merge/drain against each other
 * across brands.
 *
 *   TC1 — DiscoveryCandidate.brand: field exists, defaults via defaultBrand(),
 *         and persists an explicit non-default brand.
 *   TC2 — findDuplicateLeadId(candidate, brand): a candidate whose WhatsApp
 *         number matches an EXISTING Lead in a DIFFERENT brand is NOT treated
 *         as a duplicate when brand-scoped; IS treated as a duplicate when
 *         scoped to the matching brand (and omitting brand preserves the old
 *         cross-brand-matching behavior).
 *   TC3 — findIdentityMatch(candidate, brand): a same-city, same-name
 *         candidate does not fuzzy-match a DIFFERENT brand's lead when scoped,
 *         but does match its own brand's lead.
 *   TC4 — drainBank(source, geo, n, brand): a brand-scoped drain never claims
 *         another brand's banked candidate.
 *
 * Run: tsc && node tests/unit/brand-scope-discovery-dedup.test.mjs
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

const { findDuplicateLeadId } = await import('../../dist/discovery/dedup.js');
const { findIdentityMatch } = await import('../../dist/discovery/identity.js');
const { drainBank } = await import('../../dist/discovery/candidate-bank.js');
const { DiscoveryCandidate } = await import('../../dist/db/models/discovery-candidate.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const ACME = defaultBrand();
const GLOBEX = 'globex-p153c';
assert.notEqual(ACME, GLOBEX, 'test requires a non-default scoped brand');

await startTestMongo();
await clearTestDb();

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: DiscoveryCandidate.brand field ===');

await test('brand defaults to defaultBrand() when not specified', async () => {
  const doc = await DiscoveryCandidate.create({
    source: 'gmaps',
    candidate: { source: 'gmaps', business_name: 'Default Brand Co', channels: {} },
  });
  assert.equal(doc.brand, ACME, 'brand defaulted via defaultBrand() thunk');
});

await test('brand persists an explicit non-default value', async () => {
  const doc = await DiscoveryCandidate.create({
    brand: GLOBEX,
    source: 'gmaps',
    candidate: { source: 'gmaps', business_name: 'Globex Explicit Co', channels: {} },
  });
  assert.equal(doc.brand, GLOBEX, 'explicit brand persisted');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: findDuplicateLeadId(candidate, brand) — Lead-level dedup ===');

const SHARED_NUMBER = '+910000010112';
const acmeLead = await Lead.create({
  source: 'manual',
  brand: ACME,
  business_name: 'Acme Phone Co',
  channels: { whatsapp: { number: SHARED_NUMBER } },
});
const globexLead = await Lead.create({
  source: 'manual',
  brand: GLOBEX,
  business_name: 'Globex Phone Co', // different business, same number re-used
  channels: { whatsapp: { number: SHARED_NUMBER } },
});

const candidateSameNumber = {
  source: 'gmaps',
  business_name: 'Some New Scrape Co',
  channels: { whatsapp: { number: SHARED_NUMBER } },
};

await test('acme-scoped dedup resolves to the acme lead, never the globex one', async () => {
  const dupId = await findDuplicateLeadId(candidateSameNumber, ACME);
  assert.ok(dupId, 'a duplicate was found');
  assert.equal(String(dupId), String(acmeLead._id), 'resolved to acme lead');
  assert.notEqual(String(dupId), String(globexLead._id), 'must never resolve to the globex lead');
});

await test('globex-scoped dedup resolves to the globex lead, never the acme one', async () => {
  const dupId = await findDuplicateLeadId(candidateSameNumber, GLOBEX);
  assert.ok(dupId, 'a duplicate was found');
  assert.equal(String(dupId), String(globexLead._id), 'resolved to globex lead');
  assert.notEqual(String(dupId), String(acmeLead._id), 'must never resolve to the acme lead');
});

await test('omitting brand preserves pre-existing cross-brand-matching behavior', async () => {
  const dupId = await findDuplicateLeadId(candidateSameNumber);
  assert.ok(dupId, 'a duplicate was found without brand scoping (matches whichever comes first)');
  const matched = [String(acmeLead._id), String(globexLead._id)].includes(String(dupId));
  assert.ok(matched, 'unscoped call still matches one of the two brands (pre-existing behavior)');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: findIdentityMatch(candidate, brand) — fuzzy same-city dedup ===');

const acmeFuzzy = await Lead.create({
  source: 'manual',
  brand: ACME,
  business_name: 'Lakeside Bakers',
  geo: { city: 'Pune' },
});
const globexFuzzy = await Lead.create({
  source: 'manual',
  brand: GLOBEX,
  business_name: 'Lakeside Bakers', // same name, same city, different brand
  geo: { city: 'Pune' },
});

const fuzzyCandidate = {
  source: 'referral',
  business_name: 'Lakeside Bakers Pvt Ltd',
  channels: {},
  geo: { city: 'Pune' },
};

await test('acme-scoped identity match resolves to the acme lead, never globex\'s', async () => {
  const match = await findIdentityMatch(fuzzyCandidate, ACME);
  assert.ok(match, 'a fuzzy match was found');
  assert.equal(String(match.lead_id), String(acmeFuzzy._id), 'matched acme lead');
  assert.notEqual(String(match.lead_id), String(globexFuzzy._id), 'must never match the globex lead');
});

await test('globex-scoped identity match resolves to the globex lead, never acme\'s', async () => {
  const match = await findIdentityMatch(fuzzyCandidate, GLOBEX);
  assert.ok(match, 'a fuzzy match was found');
  assert.equal(String(match.lead_id), String(globexFuzzy._id), 'matched globex lead');
  assert.notEqual(String(match.lead_id), String(acmeFuzzy._id), 'must never match the acme lead');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC4: drainBank(source, geo, n, brand) — bank-level dedup ===');

const GEO = { city: 'Nashik' };
await DiscoveryCandidate.create({
  brand: ACME,
  source: 'gmaps',
  geo_city: GEO.city,
  status: 'banked',
  candidate: { source: 'gmaps', business_name: 'Acme Bank Co', channels: {} },
});
await DiscoveryCandidate.create({
  brand: GLOBEX,
  source: 'gmaps',
  geo_city: GEO.city,
  status: 'banked',
  candidate: { source: 'gmaps', business_name: 'Globex Bank Co', channels: {} },
});

await test('acme-scoped drainBank claims ONLY the acme candidate', async () => {
  const claimed = await drainBank('gmaps', GEO, 5, ACME);
  assert.equal(claimed.length, 1, 'exactly one candidate claimed');
  assert.equal(claimed[0].candidate.business_name, 'Acme Bank Co', 'claimed the acme row');
});

await test('globex-scoped drainBank claims ONLY the (remaining) globex candidate', async () => {
  const claimed = await drainBank('gmaps', GEO, 5, GLOBEX);
  assert.equal(claimed.length, 1, 'exactly one candidate claimed');
  assert.equal(claimed[0].candidate.business_name, 'Globex Bank Co', 'claimed the globex row');
});

console.log(`\n${failed === 0 ? '✅' : '❌'} discovery dedup brand scope: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
