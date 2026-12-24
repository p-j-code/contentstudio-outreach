import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import { scoreMetrics } from '../../dist/discovery/ranker.js';

console.log('Source-ROI metrics (cost_per_demo / cost_per_won) tests\n');

// Earlier ProviderMetrics key set (everything EXCEPT the two new ROI
// fields). Used to prove the output shape for existing fields is unchanged.
const PRE_125_KEYS = [
  'source', 'runs', 'total_cost_inr', 'candidates_found', 'duplicates_skipped',
  'new_leads', 'sum_icp_score', 'tier_a', 'tier_b', 'tier_c', 'tier_rejected',
  'leads_touched', 'leads_engaged', 'leads_demo_booked', 'leads_won',
  'avg_icp_score', 'icp_pass_rate', 'tier_a_rate',
  'cost_per_candidate', 'cost_per_new_lead', 'cost_per_tier_a',
  'reply_rate', 'demo_rate', 'close_rate',
  'components', 'composite_score',
].sort();

// ===== Test 1: cost_per_demo / cost_per_won computed correctly =====
{
  const raws = [
    {
      source: 'X',
      runs: 2, total_cost_inr: 100, candidates_found: 20, duplicates_skipped: 0,
      new_leads: 10, sum_icp_score: 600, // avg 60
      tier_a: 5, tier_b: 2, tier_c: 1, tier_rejected: 2,
      leads_touched: 5, leads_engaged: 3, leads_demo_booked: 4, leads_won: 2,
    },
    {
      source: 'Y',
      runs: 1, total_cost_inr: 200, candidates_found: 10, duplicates_skipped: 0,
      new_leads: 10, sum_icp_score: 400, // avg 40
      tier_a: 2, tier_b: 2, tier_c: 2, tier_rejected: 4,
      leads_touched: 4, leads_engaged: 2, leads_demo_booked: 2, leads_won: 1,
    },
  ];
  const ranked = scoreMetrics(raws);
  const x = ranked.find((r) => r.source === 'X');
  const y = ranked.find((r) => r.source === 'Y');

  // total_cost_inr / leads_demo_booked and / leads_won
  assert.equal(x.cost_per_demo, 25, 'X cost_per_demo = 100/4 = 25');
  assert.equal(x.cost_per_won, 50, 'X cost_per_won = 100/2 = 50');
  assert.equal(y.cost_per_demo, 100, 'Y cost_per_demo = 200/2 = 100');
  assert.equal(y.cost_per_won, 200, 'Y cost_per_won = 200/1 = 200');
  console.log('  ✓ cost_per_demo / cost_per_won computed as total_cost_inr / count');
}

// ===== Test 2: zero demos / zero closes → Infinity (same guard as cost_per_tier_a) =====
{
  const raws = [
    {
      source: 'zero',
      runs: 1, total_cost_inr: 300, candidates_found: 10, duplicates_skipped: 0,
      new_leads: 10, sum_icp_score: 500,
      tier_a: 0, tier_b: 3, tier_c: 3, tier_rejected: 4,
      leads_touched: 2, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0,
    },
  ];
  const [z] = scoreMetrics(raws);
  assert.equal(z.cost_per_demo, Number.POSITIVE_INFINITY, 'zero demos → Infinity');
  assert.equal(z.cost_per_won, Number.POSITIVE_INFINITY, 'zero closes → Infinity');
  // Mirror the existing cost_per_tier_a guard exactly.
  assert.equal(z.cost_per_tier_a, Number.POSITIVE_INFINITY, 'zero tier-A → Infinity (unchanged)');
  console.log('  ✓ zero-count guard yields Infinity, matching cost_per_tier_a');
}

// ===== Test 3: REGRESSION — existing fields + scoring unchanged, shape only grows by the 2 new keys =====
// Interpretation of "byte-identical output shape/scoring": every pre-existing
// field (and composite/components) is unchanged; the object's key set is exactly
// the old set PLUS cost_per_demo/cost_per_won. Hand-computed expected values for
// a fixed fixture below (see PR125_SUMMARY.md for the arithmetic).
{
  const raws = [
    {
      source: 'X',
      runs: 2, total_cost_inr: 100, candidates_found: 20, duplicates_skipped: 0,
      new_leads: 10, sum_icp_score: 600,
      tier_a: 5, tier_b: 2, tier_c: 1, tier_rejected: 2,
      leads_touched: 5, leads_engaged: 3, leads_demo_booked: 4, leads_won: 2,
    },
    {
      source: 'Y',
      runs: 1, total_cost_inr: 200, candidates_found: 10, duplicates_skipped: 0,
      new_leads: 10, sum_icp_score: 400,
      tier_a: 2, tier_b: 2, tier_c: 2, tier_rejected: 4,
      leads_touched: 4, leads_engaged: 2, leads_demo_booked: 2, leads_won: 1,
    },
  ];
  const ranked = scoreMetrics(raws);

  // Ordering + composite (scoring math must be untouched).
  assert.equal(ranked[0].source, 'X', 'X ranks first (unchanged ordering)');
  assert.equal(ranked[0].composite_score, 76.5, 'X composite = 76.5 (unchanged)');
  assert.equal(ranked[1].composite_score, 36.5, 'Y composite = 36.5 (unchanged)');
  assert.deepEqual(
    ranked[0].components,
    { cost: 100, quality: 60, volume: 100, engagement: 50, conversion: 20 },
    'X components unchanged',
  );

  // Existing per-field values unchanged.
  const x = ranked[0];
  assert.equal(x.avg_icp_score, 60);
  assert.equal(x.icp_pass_rate, 0.8);
  assert.equal(x.tier_a_rate, 0.5);
  assert.equal(x.cost_per_candidate, 5);
  assert.equal(x.cost_per_new_lead, 10);
  assert.equal(x.cost_per_tier_a, 20);
  assert.equal(x.reply_rate, 0.5);
  assert.equal(x.demo_rate, 0.4);
  assert.equal(x.close_rate, 0.2);

  // Shape: exactly the old key set + the 2 new ROI fields, nothing else.
  const keys = Object.keys(x).sort();
  const expected = [...PRE_125_KEYS, 'cost_per_demo', 'cost_per_won'].sort();
  assert.deepEqual(keys, expected, 'key set = pre-125 fields + cost_per_demo + cost_per_won');
  console.log('  ✓ existing fields, ordering, and composite scoring are byte-identical; shape grows by exactly 2 keys');
}

// ===== Test 4: empty input still returns [] (unchanged) =====
{
  assert.deepEqual(scoreMetrics([]), []);
  console.log('  ✓ empty input → empty output (unchanged)');
}

console.log('\nAll source-ROI metrics tests passed ✓');
