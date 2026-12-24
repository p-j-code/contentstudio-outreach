import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import { scoreMetrics } from '../../dist/discovery/ranker.js';
import {
  allocateBudgetShares,
  assignSourcesToGeos,
  DEFAULT_FLOOR_PCT,
} from '../../dist/discovery/budget-allocator.js';
import { planNightlyDiscoveryJobs } from '../../dist/jobs/scheduler.js';

console.log('Revenue-weighted discovery budget allocator tests\n');

const sum = (arr) => arr.reduce((a, b) => a + b, 0);

// Helper: build ProviderMetrics from raw counts via the real ranker.
function metrics(raws) {
  return scoreMetrics(raws);
}

// ===== Test 1: shares sum to ~1.0 and are weighted by composite =====
{
  const m = metrics([
    {
      source: 'gmaps',
      runs: 5, total_cost_inr: 50, candidates_found: 60, duplicates_skipped: 0,
      new_leads: 50, sum_icp_score: 3500, // avg 70
      tier_a: 20, tier_b: 15, tier_c: 10, tier_rejected: 5,
      leads_touched: 30, leads_engaged: 15, leads_demo_booked: 10, leads_won: 4,
    },
    {
      source: 'referral',
      runs: 5, total_cost_inr: 200, candidates_found: 40, duplicates_skipped: 0,
      new_leads: 40, sum_icp_score: 1600, // avg 40
      tier_a: 4, tier_b: 8, tier_c: 10, tier_rejected: 18,
      leads_touched: 8, leads_engaged: 2, leads_demo_booked: 1, leads_won: 0,
    },
  ]);
  const shares = allocateBudgetShares(m); // default floor 0.10
  const total = sum(shares.map((s) => s.share));
  assert.ok(Math.abs(total - 1) < 1e-6, `shares sum to 1.0, got ${total}`);
  const g = shares.find((s) => s.source === 'gmaps');
  const ig = shares.find((s) => s.source === 'referral');
  assert.ok(g.share > ig.share, 'better composite (gmaps) gets a bigger share');
  console.log(`  ✓ shares sum to 1.0 and track composite: gmaps=${g.share}, ig=${ig.share}`);
}

// ===== Test 2: FLOOR guarantee — zero-conversion source with history still >= floor =====
{
  const m = metrics([
    {
      source: 'winner',
      runs: 10, total_cost_inr: 20, candidates_found: 100, duplicates_skipped: 0,
      new_leads: 100, sum_icp_score: 8000, // avg 80
      tier_a: 50, tier_b: 20, tier_c: 20, tier_rejected: 10,
      leads_touched: 70, leads_engaged: 40, leads_demo_booked: 25, leads_won: 12,
    },
    {
      source: 'starved',
      runs: 3, total_cost_inr: 300, candidates_found: 30, duplicates_skipped: 0,
      new_leads: 30, sum_icp_score: 300, // avg 10 (poor)
      tier_a: 0, tier_b: 0, tier_c: 2, tier_rejected: 28,
      leads_touched: 0, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0, // ZERO conversions
    },
  ]);
  const floorPct = DEFAULT_FLOOR_PCT; // 0.10
  const shares = allocateBudgetShares(m, { floorPct });
  const starved = shares.find((s) => s.source === 'starved');
  assert.ok(starved, 'starved source is present, not dropped');
  assert.ok(
    starved.share >= floorPct - 1e-9,
    `zero-conversion source with runs>0 keeps >= floor (${floorPct}); got ${starved.share}`,
  );
  assert.ok(starved.share > 0, 'floor prevents starvation to zero');
  console.log(`  ✓ zero-conversion source floored at ${starved.share} (>= ${floorPct})`);
}

// ===== Test 3: sources with NO history (runs===0) are excluded =====
{
  const m = metrics([
    {
      source: 'has_history',
      runs: 2, total_cost_inr: 40, candidates_found: 20, duplicates_skipped: 0,
      new_leads: 20, sum_icp_score: 1000,
      tier_a: 6, tier_b: 4, tier_c: 4, tier_rejected: 6,
      leads_touched: 10, leads_engaged: 5, leads_demo_booked: 3, leads_won: 1,
    },
  ]);
  // Manually append a runs===0 available-but-never-run source into the metrics list.
  const noHistory = { ...m[0], source: 'never_ran', runs: 0 };
  const shares = allocateBudgetShares([...m, noHistory]);
  assert.ok(!shares.find((s) => s.source === 'never_ran'), 'runs===0 source excluded');
  assert.equal(shares.length, 1, 'only the source with history is allocated');
  console.log('  ✓ runs===0 (no history) sources excluded from allocation');
}

// ===== Test 4: empty / all-cold input → [] (caller falls back to fixed source) =====
{
  assert.deepEqual(allocateBudgetShares([]), [], 'empty metrics → []');
  const allCold = metrics([
    {
      source: 'gmaps',
      runs: 0, total_cost_inr: 0, candidates_found: 0, duplicates_skipped: 0,
      new_leads: 0, sum_icp_score: 0, tier_a: 0, tier_b: 0, tier_c: 0, tier_rejected: 0,
      leads_touched: 0, leads_engaged: 0, leads_demo_booked: 0, leads_won: 0,
    },
  ]);
  assert.deepEqual(allocateBudgetShares(allCold), [], 'all runs===0 → [] (cold start)');
  console.log('  ✓ empty / cold-start history → [] (fixed-source fallback signal)');
}

// ===== Test 5: floor infeasible (N*floor > 1) → equal split =====
{
  const raws = ['a', 'b', 'c'].map((source) => ({
    source,
    runs: 1, total_cost_inr: 10, candidates_found: 10, duplicates_skipped: 0,
    new_leads: 10, sum_icp_score: source === 'a' ? 800 : 100,
    tier_a: source === 'a' ? 8 : 1, tier_b: 1, tier_c: 1, tier_rejected: 0,
    leads_touched: 5, leads_engaged: 2, leads_demo_booked: 1, leads_won: 0,
  }));
  const shares = allocateBudgetShares(metrics(raws), { floorPct: 0.5 }); // 3*0.5 = 1.5 > 1
  for (const s of shares) {
    assert.ok(Math.abs(s.share - 1 / 3) < 1e-3, `infeasible floor → equal split, got ${s.share}`);
  }
  console.log('  ✓ infeasible floor degrades to equal split');
}

// ===== Test 6: revenue_weighted tilts toward cheaper cost_per_won =====
{
  // Two sources with identical composite drivers but different cost_per_won.
  const base = {
    runs: 5, candidates_found: 50, duplicates_skipped: 0,
    new_leads: 50, sum_icp_score: 2500, // avg 50
    tier_a: 10, tier_b: 10, tier_c: 10, tier_rejected: 20,
    leads_touched: 25, leads_engaged: 12, leads_demo_booked: 10,
  };
  const m = metrics([
    { ...base, source: 'cheap_wins', total_cost_inr: 100, leads_won: 10 }, // cost_per_won = 10
    { ...base, source: 'dear_wins', total_cost_inr: 100, leads_won: 2 },   // cost_per_won = 50
  ]);
  const plain = allocateBudgetShares(m, { floorPct: 0 });
  const tilted = allocateBudgetShares(m, { floorPct: 0, revenueWeighted: true });
  const cheapPlain = plain.find((s) => s.source === 'cheap_wins').share;
  const cheapTilted = tilted.find((s) => s.source === 'cheap_wins').share;
  assert.ok(
    cheapTilted > cheapPlain,
    `revenue tilt raises the cheaper-per-won source's share (${cheapTilted} > ${cheapPlain})`,
  );
  console.log(`  ✓ revenue_weighted favors cheaper cost_per_won: ${cheapPlain} → ${cheapTilted}`);
}

// ===== Test 7: assignSourcesToGeos apportions exactly geoCount seats =====
{
  const shares = [
    { source: 'gmaps', share: 0.6, weight: 60 },
    { source: 'referral', share: 0.4, weight: 40 },
  ];
  const five = assignSourcesToGeos(shares, 5);
  assert.equal(five.length, 5, 'one source per geo');
  assert.equal(five.filter((s) => s === 'gmaps').length, 3, '0.6*5 = 3 gmaps');
  assert.equal(five.filter((s) => s === 'referral').length, 2, '0.4*5 = 2 ig');

  // Largest-remainder: 3 equal shares over 10 geos → 4,3,3.
  const equal = [
    { source: 'a', share: 1 / 3, weight: 1 },
    { source: 'b', share: 1 / 3, weight: 1 },
    { source: 'c', share: 1 / 3, weight: 1 },
  ];
  const ten = assignSourcesToGeos(equal, 10);
  assert.equal(ten.length, 10, 'seats sum to geoCount');
  const counts = { a: 0, b: 0, c: 0 };
  ten.forEach((s) => counts[s]++);
  assert.equal(counts.a + counts.b + counts.c, 10);
  assert.ok(Math.max(counts.a, counts.b, counts.c) === 4 && Math.min(counts.a, counts.b, counts.c) === 3);
  assert.deepEqual(assignSourcesToGeos([], 5), [], 'empty shares → []');
  assert.deepEqual(assignSourcesToGeos(shares, 0), [], 'zero geos → []');
  console.log('  ✓ assignSourcesToGeos apportions exactly geoCount seats (largest-remainder)');
}

// ===== Test 8: scheduler planner — one job per real geo, fallback + allocated =====
{
  const geoPriority = ['Pune-Kothrud', 'Nashik', 'India-others']; // "*-others" is skipped

  // (a) No shares → every geo uses the fixed fallback source (current behavior).
  const fixed = planNightlyDiscoveryJobs({ geoPriority, fallbackSource: 'gmaps' });
  assert.equal(fixed.length, 2, 'one job per real geo (Pune/Kothrud + Nashik; India-others skipped)');
  assert.ok(fixed.every((j) => j.source === 'gmaps'), 'no shares → all fallback source');
  assert.deepEqual(
    fixed.map((j) => j.jobName),
    ['nightly_discovery_pune_kothrud', 'nightly_discovery_nashik'],
    'job names + geo enumeration unchanged',
  );
  assert.deepEqual(fixed.map((j) => j.geo), ['Pune/Kothrud', 'Nashik']);

  // (b) With shares → still one job per geo, sources drawn from the distribution.
  const shares = [
    { source: 'gmaps', share: 0.5, weight: 50 },
    { source: 'referral', share: 0.5, weight: 50 },
  ];
  const allocated = planNightlyDiscoveryJobs({ geoPriority, fallbackSource: 'gmaps', shares });
  assert.equal(allocated.length, 2, 'still one job per real geo');
  const used = new Set(allocated.map((j) => j.source));
  assert.ok([...used].every((s) => s === 'gmaps' || s === 'referral'), 'sources from the share set');
  assert.equal(used.size, 2, '2 geos split across the 2 sources');
  console.log('  ✓ scheduler planner: one job per geo, degrades to fixed source, honors allocation');
}

console.log('\nAll budget allocator tests passed ✓');
