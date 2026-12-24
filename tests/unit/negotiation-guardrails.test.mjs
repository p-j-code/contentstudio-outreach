/**
 * negotiation assist + discount guardrails.
 *
 * Proves:
 *   1. price-guard's new detectDiscountLanguage() catches %-off / discount /
 *      waived-fee / free-fee language, ignores defensive/negated mentions,
 *      and its findings ride runPriceGuard()'s existing mismatch channel.
 *   2. A detected discount forces auto->review via forcedReviewMode() EVEN
 *      when the resolved mode is already 'auto' (simulating an auto-flipped
 *      stage) — the NFR "never send a discount without operator approval"
 *      has no bypass via learning-promotion auto-flip.
 *   3. config/approval_matrix.yaml carries the 0% hard cap
 *      (global_overrides.max_auto_discount_pct) and a review-only
 *      discount_offer stage.
 *   4. runPriceGuard()'s pre-existing tier-price-mismatch checks are
 *      UNCHANGED (regression) — correct tiers pass, wrong tiers flag,
 *      value-framing ₹ amounts are ignored, no-tiers-configured still runs
 *      (now for the discount scan, which is tier-independent).
 *   5. advanceLeadToVerbalYes() is the single CAS write site: it stamps
 *      pipeline_stage:'verbal_yes' + expected_close_date atomically, is
 *      idempotent on replay (no clobber of an already-set date), and
 *      parseExpectedCloseDate() tolerates garbage input without throwing.
 *
 * Run: tsc && node tests/unit/negotiation-guardrails.test.mjs
 */

import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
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

const { detectDiscountLanguage, runPriceGuard } = await import('../../dist/conversation/price-guard.js');
const { forcedReviewMode } = await import('../../dist/conversation/grounding-check.js');
const { config } = await import('../../dist/config/loader.js');

const TIERS = { starter: 1999, growth: 3999, scale: 7999 };

// ══════════════════════════════════════════════════════════════
// Section 1 — detectDiscountLanguage
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: detectDiscountLanguage ===');

await test('percentage-off language flagged', () => {
  assert.ok(detectDiscountLanguage('Aapko 20% off mil sakta hai is month.').length >= 1);
  assert.ok(detectDiscountLanguage('We can do a 10% discount for you.').length >= 1);
});

await test('bare discount/concession words flagged', () => {
  assert.ok(detectDiscountLanguage('I can offer a special price for you.').length >= 1);
  assert.ok(detectDiscountLanguage('Humein concession de sakte hain.').length >= 1);
});

await test('waived-fee and free-fee language flagged', () => {
  assert.ok(detectDiscountLanguage('We can waive the setup fee for you.').length >= 1);
  assert.ok(detectDiscountLanguage('Free onboarding is included this month.').length >= 1);
});

await test('defensive/negated discount mentions are NOT flagged', () => {
  assert.equal(detectDiscountLanguage('No discount applied unless separately approved by the operator.').length, 0);
  assert.equal(detectDiscountLanguage('We will never discount this package below list price.').length, 0);
});

await test('clean sales copy with no discount language is not flagged', () => {
  assert.equal(detectDiscountLanguage('Starter tier ₹1,999/mo se start hota hai, billing aur inventory dono covered.').length, 0);
});

await test('empty body is a no-op', () => {
  assert.deepEqual(detectDiscountLanguage(''), []);
  assert.deepEqual(detectDiscountLanguage(undefined), []);
});

// ══════════════════════════════════════════════════════════════
// Section 2 — forced review even under an auto-flipped stage
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: discount always forces review, even when mode resolved to auto ===');

await test('a discounted draft forces review even though the resolved mode is already auto', () => {
  const body = 'Aapke liye 15% discount kar sakte hain is deal pe.';
  const mismatches = runPriceGuard(body, 'acme', TIERS);
  assert.ok(mismatches.length >= 1, 'discount language detected via runPriceGuard');
  // Simulate an auto-flipped stage: mode is already 'auto' from learning promotion.
  const resolved = forcedReviewMode('auto', { flagged: mismatches.length > 0 });
  assert.equal(resolved, 'review', 'discount forces review regardless of auto-flip');
});

await test('a clean auto draft (no discount) stays auto', () => {
  const body = 'Starter tier ₹1,999/mo, billing aur inventory dono covered.';
  const mismatches = runPriceGuard(body, 'acme', TIERS);
  assert.equal(mismatches.length, 0);
  assert.equal(forcedReviewMode('auto', { flagged: mismatches.length > 0 }), 'auto');
});

// ══════════════════════════════════════════════════════════════
// Section 3 — config: 0% cap + review-only discount_offer stage
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: approval_matrix.yaml discount guardrail config ===');

await test('global_overrides.max_auto_discount_pct is 0', () => {
  assert.equal(config().approvalMatrix.global_overrides.max_auto_discount_pct, 0);
});

await test('discount_offer stage is review-only', () => {
  const matrix = config().approvalMatrix.approval_matrix;
  assert.ok(matrix.discount_offer, 'discount_offer stage exists');
  assert.equal(matrix.discount_offer.mode, 'review');
});

// ══════════════════════════════════════════════════════════════
// Section 4 — regression: pre-existing tier-price-mismatch checks unaffected
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: runPriceGuard tier-mismatch regression (unchanged behaviour) ===');

await test('all-correct tier list passes clean', () => {
  assert.equal(
    runPriceGuard('Starter ₹1,999, Growth ₹3,999, Scale ₹7,999, Enterprise custom', 'acme', TIERS).length,
    0,
  );
});

await test('wrong Starter monthly price is flagged', () => {
  assert.ok(runPriceGuard('Starter tier is ₹7,777/mo', 'acme', TIERS).length >= 1);
});

await test('value-framing ₹ amounts are not mistaken for pricing claims', () => {
  assert.equal(
    runPriceGuard('₹500 per order ka time bachta hai. 14 din free trial.', 'acme', TIERS).length,
    0,
  );
});

await test('no tiers configured → tier checks no-op, but discount scan still runs', () => {
  assert.equal(runPriceGuard('anything', 'acme', {}).length, 0, 'no tiers, no discount language → clean');
  assert.ok(
    runPriceGuard('Hum 20% off de sakte hain', 'acme', {}).length >= 1,
    'discount scan runs independent of pricing_tiers being configured',
  );
});

// ══════════════════════════════════════════════════════════════
// Section 5 — advanceLeadToVerbalYes CAS + parseExpectedCloseDate
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: advanceLeadToVerbalYes CAS ===');

await startTestMongo();

const { Lead } = await import('../../dist/db/models/lead.js');
const { advanceLeadToVerbalYes, parseExpectedCloseDate } = await import('../../dist/close/negotiation-tracker.js');

const BRAND = 'acme';

async function makeLead(overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Bakes',
    pipeline_stage: 'negotiating',
    ...overrides,
  });
}

await test('advances a negotiating lead to verbal_yes and stamps expected_close_date', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const closeDate = new Date('2026-07-25T00:00:00.000Z');
  const updated = await advanceLeadToVerbalYes(lead, closeDate);
  assert.ok(updated, 'CAS returned the updated lead');
  assert.equal(updated.pipeline_stage, 'verbal_yes');
  assert.equal(updated.expected_close_date.toISOString(), closeDate.toISOString());
});

await test('a second call on an already verbal_yes lead is a no-op (idempotent replay guard)', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const firstDate = new Date('2026-07-25T00:00:00.000Z');
  const first = await advanceLeadToVerbalYes(lead, firstDate);
  assert.ok(first, 'first CAS wins');

  const second = await advanceLeadToVerbalYes(lead, new Date('2030-01-01T00:00:00.000Z'));
  assert.equal(second, null, 'replayed call is a no-op');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'verbal_yes');
  assert.equal(fresh.expected_close_date.toISOString(), firstDate.toISOString(), 'date not clobbered by replay');
});

await test('advanceLeadToVerbalYes without a date still advances the stage', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const updated = await advanceLeadToVerbalYes(lead);
  assert.ok(updated);
  assert.equal(updated.pipeline_stage, 'verbal_yes');
  assert.equal(updated.expected_close_date, undefined);
});

await test('parseExpectedCloseDate: valid ISO date parses, garbage/missing returns undefined (never throws)', () => {
  const d = parseExpectedCloseDate('2026-07-25');
  assert.ok(d instanceof Date);
  assert.equal(d.toISOString().slice(0, 10), '2026-07-25');
  assert.equal(parseExpectedCloseDate(undefined), undefined);
  assert.equal(parseExpectedCloseDate('not a date'), undefined);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
