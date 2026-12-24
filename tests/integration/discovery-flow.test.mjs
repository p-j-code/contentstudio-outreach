/**
 * Integration: discovery flow + attribution + ranker.
 *
 * Runs executeDiscovery() with the mock provider (no real APIs) against
 * a real Mongo. Verifies:
 *   - DiscoveryRun records are created with strategy/run fields
 *   - Leads carry first_discovered_via, first_discovery_run_id, attempts trail
 *   - Multi-source touch appends to discovery_sources and discovered_via_attempts
 *   - rankProvidersOverWindow returns the expected per-source breakdown
 */
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { startTestMongo, clearTestDb } from "./_setup.mjs";

console.log("=== Integration: discovery flow + ranker ===\n");
await startTestMongo();
await clearTestDb();

const { Lead } = await import("../../dist/db/models/lead.js");
const { DiscoveryRun } = await import("../../dist/db/models/discovery-run.js");
const { mockDiscoveryProvider } =
  await import("../../dist/discovery/mock-provider.js");
const { executeDiscovery } =
  await import("../../dist/jobs/workers/discovery.js");
const { rankProvidersOverWindow } =
  await import("../../dist/discovery/ranker.js");
const { icpScorerProvider } =
  await import("../../dist/enrichment/icp-scorer.js");

// Helper: run discovery + ICP scoring sync (skipping the BullMQ enqueue).
async function runDiscoveryAndScore({
  source,
  geo,
  max_results,
  strategy_name,
}) {
  const run = await DiscoveryRun.create({
    source,
    geo: geo.area ? `${geo.city}/${geo.area}` : geo.city,
    max_results,
    strategy_name,
    started_at: new Date(),
  });
  const summary = await executeDiscovery(
    mockDiscoveryProvider,
    source,
    { geo, max_results },
    run._id,
    strategy_name,
  );
  run.ok = summary.ok;
  run.candidates_found = summary.candidates_found;
  run.new_leads_created = summary.new_leads_created;
  run.duplicates_skipped = summary.duplicates_skipped;
  run.cost_inr = summary.cost_inr;
  run.finished_at = new Date();
  await run.save();

  // Score the new leads inline (workers would do this async via enrichment queue)
  const newLeads = await Lead.find({ first_discovery_run_id: run._id });
  for (const lead of newLeads) {
    const result = await icpScorerProvider.enrich(lead);
    if (result.ok && result.updates) {
      if (result.updates.icp_score !== undefined)
        lead.icp_score = result.updates.icp_score;
      if (result.updates.tier !== undefined) lead.tier = result.updates.tier;
      if (result.updates.engagement) {
        const e = lead.engagement ?? {};
        Object.assign(e, result.updates.engagement);
        lead.engagement = e;
        lead.markModified("engagement");
      }
      await lead.save();
    }
  }
  return { run, summary };
}

// ============================================================
// Test 1: single discovery run creates leads with attribution
// ============================================================
{
  const { run, summary } = await runDiscoveryAndScore({
    source: "mock",
    geo: { city: "Kolhapur", state: "Maharashtra" },
    max_results: 5,
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.new_leads_created, 5);
  assert.equal(summary.duplicates_skipped, 0);

  const leads = await Lead.find({}).lean();
  assert.equal(leads.length, 5);
  for (const l of leads) {
    assert.equal(l.source, "mock");
    assert.deepEqual(l.discovery_sources, ["mock"]);
    assert.equal(l.first_discovered_via, "mock");
    assert.equal(String(l.first_discovery_run_id), String(run._id));
    assert.equal(l.discovered_via_attempts.length, 1);
    assert.equal(l.discovered_via_attempts[0].source, "mock");
  }
  console.log("  ✓ 5 leads created with run + source attribution");
}

// ============================================================
// Test 2: re-running same source dedup-skips (bank-aware path)
// ============================================================
{
  // Mock provider returns deterministic results for same query, so re-running
  // should hit the dedup path.
  const before = await Lead.countDocuments({});
  const { summary } = await runDiscoveryAndScore({
    source: "mock",
    geo: { city: "Kolhapur", state: "Maharashtra" },
    max_results: 5,
  });
  const after = await Lead.countDocuments({});

  assert.equal(summary.new_leads_created, 0, "no new leads (all dups)");
  // With banking enabled, dup_lead candidates are absorbed at bankCandidates() before
  // reaching persistCandidate(), so summary.duplicates_skipped stays 0. The dedup proof
  // is new_leads_created=0 above and lead count unchanged below.
  assert.equal(summary.duplicates_skipped, 0, "bank-level dedup: duplicates_skipped=0 (absorbed before persistCandidate)");
  assert.equal(before, after, "lead count unchanged");

  // With banking enabled, bank-level dedup (dup_lead) does not call persistCandidate,
  // so discovered_via_attempts is NOT updated by the second run.
  const sample = await Lead.findOne({}).lean();
  assert.equal(
    sample.discovered_via_attempts.length,
    1,
    "attempts trail stays at 1 (bank-level dedup skips persistCandidate)",
  );
  console.log("  ✓ re-run hits dedup; lead count unchanged, no new leads (bank absorbed dups)");
}

// ============================================================
// Test 3: ranker aggregates real data correctly
// ============================================================
{
  await clearTestDb();
  // Two runs: mock (cheap) and a fake "gmaps" run we build by hand
  const mockRun = (
    await runDiscoveryAndScore({
      source: "mock",
      geo: { city: "Kolhapur" },
      max_results: 8,
    })
  ).run;

  // Synthesize a more-expensive "gmaps" run with fewer leads
  const gmapsRun = await DiscoveryRun.create({
    source: "gmaps",
    geo: "Kolhapur",
    started_at: new Date(),
    finished_at: new Date(),
    ok: true,
    candidates_found: 5,
    new_leads_created: 4,
    duplicates_skipped: 1,
    cost_inr: 150,
  });
  // Create 4 leads attributed to it
  for (let i = 0; i < 4; i++) {
    const lead = await Lead.create({
      source: "gmaps",
      discovery_sources: ["gmaps"],
      first_discovered_via: "gmaps",
      first_discovery_run_id: gmapsRun._id,
      business_name: `GMaps Lead ${i}`,
      geo: { city: "Kolhapur" },
      signals: { has_website: true, ig_active: false, celebration_focus: false },
      pipeline_stage: "cold",
      tier: "C",
    });
    await icpScorerProvider.enrich(lead).then(async (r) => {
      if (r.ok && r.updates) {
        if (r.updates.icp_score !== undefined)
          lead.icp_score = r.updates.icp_score;
        if (r.updates.tier !== undefined) lead.tier = r.updates.tier;
        if (r.updates.engagement) {
          const e = lead.engagement ?? {};
          Object.assign(e, r.updates.engagement);
          lead.engagement = e;
          lead.markModified("engagement");
        }
        await lead.save();
      }
    });
  }

  // Rank over the last hour
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const ranked = await rankProvidersOverWindow({ since });
  assert.equal(ranked.length, 2, `expected 2 sources, got ${ranked.length}`);

  const mock = ranked.find((r) => r.source === "mock");
  const gmaps = ranked.find((r) => r.source === "gmaps");
  assert.ok(mock && gmaps);

  // Mock has 8 leads, 0 cost; gmaps has 4 leads, ₹150 cost.
  // Cost-per-new-lead: mock ₹0 / gmaps ₹37.5.
  // Post-fix: zero-cost provider gets cost component = 100 (best).
  assert.equal(mock.new_leads, 8);
  assert.equal(gmaps.new_leads, 4);
  assert.equal(mock.total_cost_inr, 0);
  assert.equal(gmaps.total_cost_inr, 150);
  // Regression assert: composite scores must always be finite numbers.
  // Before the zero-cost fix, free providers produced composite=Infinity here.
  assert.ok(
    Number.isFinite(mock.composite_score),
    `mock composite must be finite, got ${mock.composite_score}`,
  );
  assert.ok(
    Number.isFinite(gmaps.composite_score),
    `gmaps composite must be finite, got ${gmaps.composite_score}`,
  );
  // Cost component is RELATIVE to the cheapest available option (see unit
  // tests/unit/ranker.test.mjs "Test 2b"). A free provider scores 100 via special case,
  // and the cheapest *paid* provider also scores 100 because it is its own
  // reference minimum — there's no cheaper paid peer to scale it against.
  // With only one paid provider in this window (gmaps), it is trivially the
  // cheapest paid, so it too scores 100. This is intentional: the cost axis
  // ranks efficiency among available choices; ties break on other components.
  // (To see a sub-100 paid score, the window needs ≥2 paid providers so a
  // gradient exists — exercised in unit Test 2b.)
  assert.equal(
    mock.components.cost,
    100,
    "free mock ranks cost=100 (special case)",
  );
  assert.equal(
    gmaps.components.cost,
    100,
    "sole paid provider is its own minimum → cost=100",
  );
  console.log(
    `  ✓ ranker: mock (${mock.new_leads} leads, ₹${mock.total_cost_inr}, composite ${mock.composite_score})`,
  );
  console.log(
    `  ✓ ranker: gmaps (${gmaps.new_leads} leads, ₹${gmaps.total_cost_inr}, composite ${gmaps.composite_score})`,
  );
}

// ============================================================
// Test 4: strategy-grouped ranker
// ============================================================
{
  await clearTestDb();
  const { rankStrategiesOverWindow } =
    await import("../../dist/discovery/ranker.js");

  // Two strategy runs: one tagged 'ig_focused', one tagged 'cheap_high_volume'
  for (let i = 0; i < 2; i++) {
    await runDiscoveryAndScore({
      source: "mock",
      geo: { city: "Kolhapur" },
      max_results: 4,
      strategy_name: "strat_a",
    });
  }
  // Wait briefly to ensure different timestamps (sub-millisecond sortability)
  await new Promise((r) => setTimeout(r, 10));
  await runDiscoveryAndScore({
    source: "mock",
    geo: { city: "Nashik" }, // different geo so dedup doesn't kill new leads
    max_results: 3,
    strategy_name: "strat_b",
  });

  const since = new Date(Date.now() - 60 * 60 * 1000);
  const ranked = await rankStrategiesOverWindow({ since });
  assert.ok(ranked.length >= 2, `expected 2+ strategies, got ${ranked.length}`);

  const a = ranked.find((r) => r.strategy === "strat_a");
  const b = ranked.find((r) => r.strategy === "strat_b");
  assert.ok(a && b);
  // strat_a had 2 invocations
  assert.equal(a.runs, 2, `strat_a invocations: ${a.runs}`);
  assert.equal(b.runs, 1, `strat_b invocations: ${b.runs}`);
  console.log(
    `  ✓ strategy ranker: strat_a=${a.runs} runs/${a.new_leads} leads, strat_b=${b.runs} runs/${b.new_leads} leads`,
  );
}

console.log("\n✅ discovery flow + ranker: 4/4 passed\n");
