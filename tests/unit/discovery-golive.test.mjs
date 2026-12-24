/**
 * Smoke test: discovery go-live guardrails.
 *
 * Section A — costCapReached (pure, no env/DB)
 * Section B — gmaps: hard cost cap aborts mid-pagination (partial persisted, not thrown)
 * Section C — gmaps: Places 429/RESOURCE_EXHAUSTED on first page → graceful ok:false, no throw
 * Section D — /discover: real sources blocked from selection in AGENT_ENV=local
 * Section E — nightly cron: icp.geo_priority → discovery geo-string conversion
 * Section F — candidate-bank: drain scoped to geo_area (dedup doesn't leak across ICP sub-areas)
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/discovery-golive.test.mjs
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { randomMobile, spaced } from '../helpers/phone.mjs';

// gmaps reads GOOGLE_PLACES_API_KEY + AGENT_ENV at env()
// evaluation time (memoized on first call), which happens on the FIRST dist import
// that transitively imports utils/logger.js. Set it BEFORE any dynamic import below
// (mirrors tests/unit/nits.test.mjs) — it is not set in the shared tests/helpers/env-preamble.mjs.
process.env.GOOGLE_PLACES_API_KEY ||= 'test-key';

const { costCapReached } = await import('../../dist/jobs/workers/cost-rungs.js');
const { gmapsDiscoveryProvider, __setGmapsFetch } = await import('../../dist/discovery/gmaps-provider.js');
const { isRealSourceBlockedInLocal } = await import('../../dist/telegram/commands/discover.js');
const { geoPriorityToDiscoveryGeo } = await import('../../dist/jobs/scheduler.js');
const { config } = await import('../../dist/config/loader.js');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else { console.error(`  FAIL  ${label}`); failed++; }
}

// ══════════════════════════════════════════════════════════════
// Section A: costCapReached (pure)
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: costCapReached (pure) ===\n');
check(costCapReached(0, 50) === false, '0 < 50 → not reached');
check(costCapReached(49.99, 50) === false, 'just under cap → not reached');
check(costCapReached(50, 50) === true, 'exactly at cap → reached');
check(costCapReached(100, 50) === true, 'over cap → reached');
check(costCapReached(1000, 0) === false, 'cap<=0 disables the cap (unlimited)');
check(costCapReached(1000, -5) === false, 'negative cap disables the cap');

// ══════════════════════════════════════════════════════════════
// Section B: gmaps hard cost cap aborts mid-pagination
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: gmaps cost cap — partial stop, not thrown ===\n');
{
  // Cap set below the cost of a single page (2.5) so the loop stops BEFORE
  // ever fetching page 2, even though the provider returned a nextPageToken.
  config().__setAgentOverrideForTest({ discovery: { cost_cap_inr_per_run: 2 } });

  let fetchCount = 0;
  __setGmapsFetch(async () => {
    fetchCount++;
    return {
      json: async () => ({
        places: [{
          id: `place-${fetchCount}`,
          displayName: { text: `Cap Test Bakers ${fetchCount}` },
          internationalPhoneNumber: `+91 ${spaced(randomMobile())}`,
          addressComponents: [{ longText: 'Pune', shortText: 'Pune', types: ['locality'] }],
        }],
        nextPageToken: `token-${fetchCount}`, // always more pages available
      }),
    };
  });

  const result = await gmapsDiscoveryProvider.discover({
    geo: { city: 'Pune', area: 'Kothrud' },
    max_results: 20,
  });

  check(fetchCount === 1, `cap stopped after 1 fetch, not 3 (got ${fetchCount})`);
  check(result.ok === true, 'partial stop still returns ok=true (persisted, not a failure)');
  check(result.cost_inr === 2.5, `cost_inr reflects only the fetched page (got ${result.cost_inr})`);
  check(result.candidates.length === 1, `partial candidates preserved (got ${result.candidates.length})`);
  check(typeof result.error === 'string' && result.error.includes('cost_cap_reached'), `error tags the partial-stop reason (got ${result.error})`);

  // Reset the cap back to default (50) for the sections below.
  config().__setAgentOverrideForTest({ discovery: { cost_cap_inr_per_run: 50 } });
}

// ══════════════════════════════════════════════════════════════
// Section C: gmaps Places 429 / RESOURCE_EXHAUSTED — graceful, not thrown
// ══════════════════════════════════════════════════════════════
console.log('\n=== C: gmaps 429 quota exhausted (first page) ===\n');
{
  __setGmapsFetch(async () => ({
    json: async () => ({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }),
  }));

  const result = await gmapsDiscoveryProvider.discover({
    geo: { city: 'Pune' },
    max_results: 5,
  });

  check(result.ok === false, 'first-page 429 → ok=false (no candidates to persist)');
  check((result.cost_inr ?? 0) === 0, 'no cost incurred on a 429 first page');
  check(typeof result.error === 'string' && result.error.includes('places_quota_exhausted'), `error tags quota exhaustion (got ${result.error})`);
}

// ══════════════════════════════════════════════════════════════
// Section D: /discover — real sources blocked from selection in local
// ══════════════════════════════════════════════════════════════
console.log('\n=== D: real discovery sources blocked in AGENT_ENV=local ===\n');
check(isRealSourceBlockedInLocal('gmaps', 'local') === true, 'gmaps blocked in local');
check(isRealSourceBlockedInLocal('mock', 'local') === false, 'mock never blocked');
check(isRealSourceBlockedInLocal('gmaps', 'staging') === false, 'gmaps selectable in staging');
check(isRealSourceBlockedInLocal('gmaps', 'canary') === false, 'gmaps selectable in canary');

// ══════════════════════════════════════════════════════════════
// Section E: nightly cron — icp.geo_priority → discovery geo string
// ══════════════════════════════════════════════════════════════
console.log('\n=== E: geoPriorityToDiscoveryGeo ===\n');
check(geoPriorityToDiscoveryGeo('Pune-Kothrud') === 'Pune/Kothrud', 'City-Area → City/Area');
check(geoPriorityToDiscoveryGeo('Pune-Market-Road') === 'Pune/Market-Road', 'multi-dash area preserved after the first dash');
check(geoPriorityToDiscoveryGeo('Nashik') === 'Nashik', 'bare city passes through unchanged');
check(geoPriorityToDiscoveryGeo('Pune-others') === null, '"*-others" catch-all bucket skipped');
check(geoPriorityToDiscoveryGeo('Tier2-others') === null, '"Tier2-others" catch-all bucket skipped');

// ══════════════════════════════════════════════════════════════
// Section F: candidate-bank — drain scoped to geo_area, not just geo_city
// ══════════════════════════════════════════════════════════════
console.log('\n=== F: candidate-bank area-scoped drain ===\n');
{
  const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
  await startTestMongo();
  await clearTestDb();

  const { bankCandidates, drainBank } = await import('../../dist/discovery/candidate-bank.js');

  const kothrudCandidate = {
    source: 'gmaps',
    business_name: 'Kothrud Bakers',
    channels: { website: 'https://kothrudbakers.example.com' },
    geo: { city: 'Pune', area: 'Kothrud' },
    signals: {},
  };
  const banerCandidate = {
    source: 'gmaps',
    business_name: 'Baner Bakers',
    channels: { website: 'https://banerbakers.example.com' },
    geo: { city: 'Pune', area: 'Baner' },
    signals: {},
  };

  await bankCandidates([kothrudCandidate], { source: 'gmaps', geo: { city: 'Pune', area: 'Kothrud' } });
  await bankCandidates([banerCandidate], { source: 'gmaps', geo: { city: 'Pune', area: 'Baner' } });

  // A nightly "Pune/Kothrud" sweep must drain ONLY the Kothrud candidate, never
  // the Baner one banked under a different ICP sub-area — same city.
  const kothrudDrain = await drainBank('gmaps', { city: 'Pune', area: 'Kothrud' }, 5);
  check(kothrudDrain.length === 1, `area-scoped drain returns exactly 1 (got ${kothrudDrain.length})`);
  check(kothrudDrain[0]?.candidate.business_name === 'Kothrud Bakers', 'area-scoped drain returns the Kothrud candidate, not Baner');

  // City-only callers (area omitted) keep the pre-existing behavior — drains
  // whatever is banked for that city regardless of area.
  const cityOnlyDrain = await drainBank('gmaps', { city: 'Pune' }, 5);
  check(cityOnlyDrain.length === 1, `city-only drain still finds the remaining banked candidate (got ${cityOnlyDrain.length})`);
  check(cityOnlyDrain[0]?.candidate.business_name === 'Baner Bakers', 'city-only drain returns whatever remains (Baner)');

  await stopTestMongo();
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('\n✅ discovery go-live guardrails (cost cap, quota early-stop, local-env gate, geo scoping, area-scoped dedup) verified in mock mode.');
process.exit(0);
