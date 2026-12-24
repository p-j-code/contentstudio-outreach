import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import { scoreMetrics } from '../../dist/discovery/ranker.js';

console.log('Discovery ranker sanity tests\n');

// ===== Test 1: cheap-and-good provider should beat expensive-and-mediocre =====
{
  const raws = [
    {
      source: 'referral',
      runs: 10,
      total_cost_inr: 80,
      candidates_found: 180,
      duplicates_skipped: 20,
      new_leads: 140,
      sum_icp_score: 7280,   // avg 52
      tier_a: 22,
      tier_b: 40,
      tier_c: 50,
      tier_rejected: 28,
      leads_touched: 56,     // 40% reply
      leads_engaged: 30,
      leads_demo_booked: 12,
      leads_won: 0,
    },
    {
      source: 'gmaps',
      runs: 5,
      total_cost_inr: 450,
      candidates_found: 100,
      duplicates_skipped: 10,
      new_leads: 90,
      sum_icp_score: 3960,   // avg 44
      tier_a: 7,
      tier_b: 20,
      tier_c: 35,
      tier_rejected: 28,
      leads_touched: 36,     // 40% reply
      leads_engaged: 15,
      leads_demo_booked: 5,
      leads_won: 0,
    },
  ];
  const ranked = scoreMetrics(raws);
  console.log('Test 1 — IG (cheap, slightly better ICP) vs gmaps (expensive, lower ICP):');
  for (const r of ranked) {
    console.log(`  ${r.source}: composite=${r.composite_score}, components=${JSON.stringify(r.components)}`);
    console.log(`           cost/tier-A=${r.cost_per_tier_a}, avg_icp=${r.avg_icp_score}, reply_rate=${r.reply_rate}`);
  }
  assert.equal(ranked[0].source, 'referral', 'referral should win — it has lower cost per tier-A AND higher ICP');
  assert.ok(ranked[0].composite_score > ranked[1].composite_score, 'composite must strictly order winners');
  // cost component: referral is best, should be 100; gmaps cost_per_tier_a (₹64.29) vs referral (₹3.64) → 3.64/64.29 ≈ 5.7
  assert.equal(ranked[0].components.cost, 100, 'best cost provider gets cost=100');
  console.log('  ✓ IG wins, components calibrated\n');
}

// ===== Test 2: zero tier-A across the board → falls back to cost_per_new_lead =====
{
  const raws = [
    {
      source: 'a',
      runs: 1, total_cost_inr: 100, candidates_found: 50, duplicates_skipped: 0,
      new_leads: 50, sum_icp_score: 1000,  // avg 20
      tier_a: 0, tier_b: 0, tier_c: 30, tier_rejected: 20,
      leads_touched: 5, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0,
    },
    {
      source: 'b',
      runs: 1, total_cost_inr: 100, candidates_found: 50, duplicates_skipped: 0,
      new_leads: 25, sum_icp_score: 500,  // avg 20, same quality but half the volume
      tier_a: 0, tier_b: 0, tier_c: 15, tier_rejected: 10,
      leads_touched: 2, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0,
    },
  ];
  const ranked = scoreMetrics(raws);
  console.log('Test 2 — zero tier-A → fallback to cost_per_new_lead:');
  for (const r of ranked) {
    console.log(`  ${r.source}: composite=${r.composite_score}, cost_per_new_lead=${r.cost_per_new_lead}, cost component=${r.components.cost}`);
  }
  // a has 50 new leads at ₹100 → ₹2/lead; b has 25 at ₹100 → ₹4/lead
  // a should win on cost component (₹2 is best → cost=100; b: 2/4*100 = 50)
  assert.equal(ranked[0].source, 'a', 'a wins (cheaper per new lead even though same quality)');
  assert.equal(ranked[0].components.cost, 100);
  assert.equal(ranked[1].components.cost, 50);
  console.log('  ✓ Cost fallback works when tier-A is universally zero\n');
}

// ===== Test 2b: zero-cost provider (free) ranks BEST on cost, not Infinity =====
// Regression test: before this fix, free providers (e.g. mock with no cost
// tracked) made (minCost / 0) * 100 = Infinity, polluting composite scoring.
// Three providers cover the gradient: free (cost=100 by special case), cheap
// (cost=100 as the minimum paid), expensive (cost<100 scaled down by ratio).
{
  const baseRow = {
    runs: 1,
    candidates_found: 10,
    duplicates_skipped: 0,
    new_leads: 10,
    sum_icp_score: 500,
    tier_a: 2,
    tier_b: 3,
    tier_c: 4,
    tier_rejected: 1,
    leads_touched: 4,
    leads_engaged: 2,
    leads_demo_booked: 1,
    leads_won: 0,
  };
  const raws = [
    { ...baseRow, source: 'free_mock', total_cost_inr: 0 }, // cost-per-tier-A = 0
    { ...baseRow, source: 'cheap_paid', total_cost_inr: 100 }, // cost-per-tier-A = 50
    { ...baseRow, source: 'expensive_paid', total_cost_inr: 400 }, // cost-per-tier-A = 200
  ];
  const ranked = scoreMetrics(raws);
  console.log('Test 2b — zero-cost (free) provider ranks max-cost, not Infinity:');
  for (const r of ranked) {
    console.log(
      `  ${r.source}: composite=${r.composite_score}, cost=${r.components.cost}, cost_per_tier_a=${r.cost_per_tier_a}`,
    );
  }
  const free = ranked.find((r) => r.source === 'free_mock');
  const cheap = ranked.find((r) => r.source === 'cheap_paid');
  const expensive = ranked.find((r) => r.source === 'expensive_paid');

  // 1) The Infinity bug — composites must be finite.
  for (const r of ranked) {
    assert.ok(
      Number.isFinite(r.composite_score),
      `${r.source} composite must be finite, got ${r.composite_score}`,
    );
  }
  // 2) Free gets the special-cased best cost component.
  assert.equal(free.components.cost, 100, 'free → cost=100 (special case)');
  // 3) Cheapest paid is the minCost (50/tier-A) → cost=100.
  assert.equal(cheap.components.cost, 100, 'cheapest paid → cost=100');
  // 4) Expensive is 4x cost of cheap → cost component = 25.
  assert.equal(expensive.components.cost, 25, '4× more expensive → cost=25');
  console.log('  ✓ Zero-cost regression fix + cost gradient verified\n');
}

// ===== Test 3: empty input → empty output =====
{
  const ranked = scoreMetrics([]);
  assert.deepEqual(ranked, []);
  console.log('Test 3 — empty input → empty output: ✓\n');
}

// ===== Test 4: weights respected =====
{
  const raws = [
    {
      source: 'cheap_but_bad',
      runs: 1, total_cost_inr: 10, candidates_found: 100, duplicates_skipped: 0,
      new_leads: 100, sum_icp_score: 1000, // avg 10
      tier_a: 5, tier_b: 10, tier_c: 20, tier_rejected: 65,
      leads_touched: 5, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0,
    },
    {
      source: 'expensive_but_good',
      runs: 1, total_cost_inr: 500, candidates_found: 50, duplicates_skipped: 0,
      new_leads: 50, sum_icp_score: 4000, // avg 80
      tier_a: 25, tier_b: 15, tier_c: 8, tier_rejected: 2,
      leads_touched: 25, leads_engaged: 10, leads_demo_booked: 5, leads_won: 0,
    },
  ];
  // Quality-heavy weights → expensive_but_good wins
  const qHeavy = scoreMetrics(raws, { cost: 0.1, quality: 0.7, volume: 0.05, engagement: 0.1, conversion: 0.05 });
  // Cost-heavy weights → cheap_but_bad wins
  const cHeavy = scoreMetrics(raws, { cost: 0.7, quality: 0.1, volume: 0.05, engagement: 0.1, conversion: 0.05 });
  console.log('Test 4 — weights flip the leader:');
  console.log(`  quality-heavy: ${qHeavy[0].source}`);
  console.log(`  cost-heavy:    ${cHeavy[0].source}`);
  assert.equal(qHeavy[0].source, 'expensive_but_good');
  assert.equal(cHeavy[0].source, 'cheap_but_bad');
  console.log('  ✓ Weights drive the ranking\n');
}

console.log('All ranker sanity tests passed ✓');
