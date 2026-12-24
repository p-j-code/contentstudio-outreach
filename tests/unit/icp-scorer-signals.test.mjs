/**
 * Smoke tests — signals (google_rating/google_rating_count,
 * custom_cake_specialist, bread_focus_vs_cake, target_demographic) folded into
 * icp-scorer.ts's enrich().
 *
 * Coverage:
 *   1. Sufficient google_rating_count + high rating scores higher than an
 *      otherwise-identical lead with no rating at all.
 *   2. A rating below the review-count confidence floor gets NO bonus,
 *      regardless of how high the rating value is.
 *   3. custom_cake_specialist raises score, and does NOT stack a second
 *      celebration_focus-sized bonus when celebration_focus is also true.
 *   4. Score stays clamped to 100 even when many positive signals stack.
 *   5. bread_focus_vs_cake / target_demographic do NOT move icp_score.
 *
 * Run: npx tsc && node tests/unit/icp-scorer-signals.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { icpScorerProvider } = await import('../../dist/enrichment/icp-scorer.js');

let passed = 0,
  failed = 0;
function check(cond, label) {
  if (cond) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    failed++;
  }
}

function baseLead(overrides = {}) {
  return {
    _id: 'lead-id',
    business_name: 'Test Bakers',
    source: 'gmaps',
    discovery_sources: ['gmaps'],
    channels: {},
    enrichment_data: {},
    engagement: {},
    signals: {},
    ...overrides,
  };
}

async function scoreOf(signals) {
  const result = await icpScorerProvider.enrich(baseLead({ signals }));
  assert.equal(result.ok, true);
  return result.updates.icp_score;
}

// ============================================================
// 1 — sufficient rating count + high rating scores higher
// ============================================================
console.log('\n=== 1 — google_rating bonus (confident) ===');
{
  const withoutRating = await scoreOf({ has_website: true });
  const withRating = await scoreOf({ has_website: true, google_rating: 4.8, google_rating_count: 50 });
  check(withRating > withoutRating, `rated (${withRating}) > unrated (${withoutRating})`);
}

// ============================================================
// 2 — below the review-count confidence floor: no bonus regardless of rating
// ============================================================
console.log('\n=== 2 — google_rating bonus gated on review count ===');
{
  const thinEvidence = await scoreOf({ has_website: true, google_rating: 5.0, google_rating_count: 2 });
  const noRating = await scoreOf({ has_website: true });
  check(thinEvidence === noRating, `5.0★ with only 2 reviews (${thinEvidence}) === no rating at all (${noRating})`);
}

// ============================================================
// 3 — custom_cake_specialist anti-double-counting vs celebration_focus
// ============================================================
console.log('\n=== 3 — custom_cake_specialist calibration ===');
{
  const plain = await scoreOf({});
  const specialistAlone = await scoreOf({ custom_cake_specialist: true });
  check(specialistAlone > plain, `custom_cake_specialist alone (${specialistAlone}) > plain (${plain})`);

  const celebrationOnly = await scoreOf({ celebration_focus: true });
  const celebrationPlusSpecialist = await scoreOf({ celebration_focus: true, custom_cake_specialist: true });
  const specialistDelta = celebrationPlusSpecialist - celebrationOnly;
  check(
    specialistDelta > 0 && specialistDelta < specialistAlone - plain,
    `celebration_focus+custom_cake_specialist delta (${specialistDelta}) is a small top-up, not a second full custom_cake_specialist-sized bonus (${specialistAlone - plain})`,
  );
}

// ============================================================
// 4 — clamp to 100 even when many positive signals stack
// ============================================================
console.log('\n=== 4 — clamp to 100 ===');
{
  const maxed = await scoreOf({
    contactable: true,
    has_website: true,
    ig_active: true,
    celebration_focus: true,
    festival_campaigns: true,
    estimated_store_count: 10,
    custom_cake_specialist: true,
    google_rating: 4.9,
    google_rating_count: 500,
  });
  check(maxed === 100, `stacked positive signals clamp to 100 (got ${maxed})`);
}

// ============================================================
// 5 — bread_focus_vs_cake / target_demographic do NOT affect score
// ============================================================
console.log('\n=== 5 — non-ICP-fit signals are not scored ===');
{
  const a = await scoreOf({ has_website: true, ig_active: true });
  const b = await scoreOf({
    has_website: true,
    ig_active: true,
    bread_focus_vs_cake: 'cake_focus',
    target_demographic: 'gift_buyers',
  });
  check(a === b, `identical leads differing only in bread_focus_vs_cake/target_demographic score identically (${a} === ${b})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
