/**
 * Integration: opener bandit selection + variant retirement.
 *
 * (a) Opener selection samples over OpenerVariant arms — across many calls for an
 *     angle with two renderable variants, more than one variant_letter appears.
 * (b) sampleVariant retires a KB arm that trails the best by the loss margin after
 *     the sample threshold, but never the last surviving arm.
 */
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: opener bandit + retirement ===\n');
await startTestMongo();
await clearTestDb();

const { generateOpener, loadOpenerFamilies } = await import('../../dist/conversation/opener-generator.js');
const { sampleVariant } = await import('../../dist/learning/bandit.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');

// ---- (a) opener selection varies across calls ----
loadOpenerFamilies();
const ctx = {
  lead_id: 'opener-bandit',
  business_name: 'Vary Co',
  tier: 'C',
  channel: 'email',
  detected_pains: [],
  // product_focus present → both variant A (rich) and B (fallback) are renderable
  enrichment: { angle: 'soft_intro', product_focus: 'celebration cakes' },
};
const seen = new Set();
for (let i = 0; i < 40; i++) {
  const o = await generateOpener(ctx);
  assert.ok(o, 'opener should render');
  seen.add(o.variant_letter);
}
assert.ok(seen.size >= 2, `expected opener selection to vary across calls, saw letters: ${[...seen].join(',')}`);
console.log(`  ✓ opener selection varied across calls (letters: ${[...seen].join(', ')})`);

// ---- (b) retirement: trailing arm excluded after threshold, never the last ----
// Best arm: many high scores → high mean. Loser: many low scores, >= retireAfter samples.
async function seedArm(intent, letter, alpha, beta, totalScored) {
  await VariantStats.create({ intent_key: intent, variant_letter: letter, alpha, beta, total_scored: totalScored, status: 'active' });
}
// best mean ~0.85 (alpha 60, beta ~11); loser mean ~0.5 (alpha 30, beta 30), 60 scored → trails by 0.35 >= 0.15
await seedArm('retire_test', 'A', 60, 11, 60);
await seedArm('retire_test', 'B', 30, 30, 60);

// Run sampling several times — B should get retired and never be returned.
const winners = new Set();
for (let i = 0; i < 20; i++) {
  const w = await sampleVariant([
    { intent_key: 'retire_test', variant_letter: 'A' },
    { intent_key: 'retire_test', variant_letter: 'B' },
  ]);
  winners.add(w.variant_letter);
}
assert.ok(!winners.has('B'), `trailing arm B should be excluded, winners: ${[...winners].join(',')}`);
assert.ok(winners.has('A'), 'best arm A should win');
const bDoc = await VariantStats.findOne({ intent_key: 'retire_test', variant_letter: 'B' });
assert.equal(bDoc.status, 'retired', 'arm B should be marked retired');
console.log('  ✓ trailing arm retired + excluded from selection');

// Never retire the last: a single-candidate sample always returns that arm even if "bad".
const solo = await sampleVariant([{ intent_key: 'retire_test', variant_letter: 'B' }]);
assert.equal(solo.variant_letter, 'B', 'single candidate must still be returned (never zero survivors)');
console.log('  ✓ last surviving arm is never retired away');

console.log('\n✅ opener bandit varies; trailing arm retired; last arm protected.');
