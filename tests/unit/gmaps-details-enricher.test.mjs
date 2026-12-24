/**
 * Smoke tests — Google Places details enricher.
 *
 * Covers: available()/applicable() credential + place_id gating, deterministic
 * mock-mode output with zero network calls, a fixture-driven "live" Places
 * Details fetch (key provisioned, AI_PROVIDER_MODE stays mock so it never
 * touches real network either — mirrors tests/unit/ig-profile-enricher.test.mjs's
 * Section D), graceful degradation on error/non-2xx responses, staleness
 * re-research gating, and mergeIntoLead fill-if-missing semantics (incl.
 * geo.lat/geo.lng).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/gmaps-details-enricher.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { gmapsDetailsEnricherProvider, __setGmapsDetailsFetch } = await import(
  '../../dist/enrichment/lead-profile-from-gmaps-details.js'
);
const { mergeIntoLead } = await import('../../dist/jobs/workers/enrichment.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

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

function noopMarkModified(lead) {
  lead.markModified = () => {};
  return lead;
}

// Deliberately NOT a valid 24-hex ObjectId (contains "gm") — Types.ObjectId.isValid()
// short-circuits withinLeadBudget()'s leadSpendInr() to 0 without an AiCallLog.aggregate()
// call, keeping this suite Mongo-free (mirrors tests/unit/ig-profile-enricher.test.mjs's
// "fake lead objects, no Mongo" convention).
const FAKE_LEAD_ID = '6648d200000000000000gm01';

function makeLead(overrides = {}) {
  return noopMarkModified({
    _id: FAKE_LEAD_ID,
    business_name: undefined,
    channels: {},
    geo: {},
    signals: {},
    enrichment_data: {},
    source_metadata: { place_id: 'ChIJplaceid12345' },
    ...overrides,
  });
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// Ensure a clean slate: no GOOGLE_PLACES_API_KEY unless a section provisions one.
delete process.env.GOOGLE_PLACES_API_KEY;
clearEnvCache();

// ══════════════════════════════════════════════════════════════
// A: available()/applicable() gating
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: available()/applicable() gating ===\n');
{
  check(gmapsDetailsEnricherProvider.available() === false, 'available() is false with no GOOGLE_PLACES_API_KEY');

  // No place_id at all → not applicable regardless of mode/credential.
  const noPlaceIdLead = noopMarkModified({ _id: 'x', channels: {}, geo: {}, signals: {}, enrichment_data: {}, source_metadata: {} });
  check(gmapsDetailsEnricherProvider.applicable(noPlaceIdLead) === false, 'applicable(): false when lead has no place_id');

  // Mock mode (current env default) bypasses the credential requirement —
  // never require a real API key for unit tests.
  const lead = makeLead();
  check(gmapsDetailsEnricherProvider.applicable(lead) === true, 'applicable(): true in mock mode even without GOOGLE_PLACES_API_KEY');
}

// ══════════════════════════════════════════════════════════════
// B: missing-credential graceful skip in LIVE mode
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: missing-credential graceful skip (live mode) ===\n');
{
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();
  const lead = makeLead();
  check(
    gmapsDetailsEnricherProvider.applicable(lead) === false,
    'applicable(): false in live mode with no GOOGLE_PLACES_API_KEY — provider skipped, not fabricated',
  );
  process.env.AI_PROVIDER_MODE = 'mock';
  clearEnvCache();
}

// ══════════════════════════════════════════════════════════════
// C: mock-mode deterministic output, zero network calls
// ══════════════════════════════════════════════════════════════
console.log('\n=== C: mock-mode deterministic output (no network) ===\n');
{
  let fetchCalls = 0;
  __setGmapsDetailsFetch(async () => {
    fetchCalls++;
    throw new Error('fetch must not be called in the no-key mock branch');
  });

  const lead1 = makeLead();
  const result1 = await gmapsDetailsEnricherProvider.enrich(lead1);
  const lead2 = makeLead();
  const result2 = await gmapsDetailsEnricherProvider.enrich(lead2);

  check(result1.ok === true, 'enrich(): ok:true in mock-mode synthetic branch');
  check(fetchCalls === 0, 'enrich(): the injected fetch was never called (no network in the mock branch)');
  check(
    result1.updates?.geo?.lat === result2.updates?.geo?.lat && result1.updates?.geo?.lng === result2.updates?.geo?.lng,
    'enrich(): same place_id produces identical geo output across calls (deterministic)',
  );
  check(typeof result1.updates?.geo?.lat === 'number', 'enrich(): geo.lat is populated');
  check(typeof result1.updates?.geo?.lng === 'number', 'enrich(): geo.lng is populated');
  check(typeof result1.updates?.signals?.google_rating === 'number', 'enrich(): signals.google_rating is populated');
  check(typeof result1.updates?.signals?.google_rating_count === 'number', 'enrich(): signals.google_rating_count is populated');
  check(!!result1.updates?.enrichment_data?.gmaps_details, 'enrich(): enrichment_data.gmaps_details blob is populated');

  // Different place_id → different (but still deterministic) output.
  const otherLead = makeLead({ source_metadata: { place_id: 'ChIJdifferentplace999' } });
  const result3 = await gmapsDetailsEnricherProvider.enrich(otherLead);
  check(
    result3.updates?.geo?.lat !== result1.updates?.geo?.lat,
    'enrich(): a different place_id produces different synthetic coords (hash-seeded, not constant)',
  );
}

// ══════════════════════════════════════════════════════════════
// D: fixture-driven "live" Places Details fetch (key present, AI_PROVIDER_MODE stays mock)
// ══════════════════════════════════════════════════════════════
console.log('\n=== D: fixture-driven Places Details fetch (real credential, no live network) ===\n');
{
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  clearEnvCache();
  check(gmapsDetailsEnricherProvider.available() === true, 'available(): true once GOOGLE_PLACES_API_KEY is set');

  let capturedUrl, capturedOpts;
  __setGmapsDetailsFetch(async (url, opts) => {
    capturedUrl = url;
    capturedOpts = opts;
    return jsonResponse(200, {
      id: 'ChIJplaceid12345',
      location: { latitude: 18.5590, longitude: 73.7868 },
      websiteUri: 'https://honeycrustbakers.example',
      rating: 4.6,
      userRatingCount: 234,
    });
  });

  const lead = makeLead();
  const result = await gmapsDetailsEnricherProvider.enrich(lead);

  check(result.ok === true, 'enrich(): ok:true on a real-shaped Places Details fixture');
  check(capturedUrl.includes('ChIJplaceid12345'), 'fetch called against the place_id-scoped Details endpoint');
  check(capturedOpts.headers['X-Goog-Api-Key'] === 'test-key', 'fetch called with the configured GOOGLE_PLACES_API_KEY');
  check(capturedOpts.method === 'GET', 'fetch called with GET');

  check(result.updates?.geo?.lat === 18.5590, `geo.lat mapped from Places location.latitude (got ${result.updates?.geo?.lat})`);
  check(result.updates?.geo?.lng === 73.7868, `geo.lng mapped from Places location.longitude (got ${result.updates?.geo?.lng})`);
  check(result.updates?.channels?.website === 'https://honeycrustbakers.example', 'channels.website mapped from Places websiteUri');
  check(result.updates?.signals?.google_rating === 4.6, 'signals.google_rating mapped from Places rating');
  check(result.updates?.signals?.google_rating_count === 234, 'signals.google_rating_count mapped from Places userRatingCount');
  check(
    result.updates?.enrichment_data?.gmaps_details?.cost_inr > 0,
    'enrichment_data.gmaps_details.cost_inr reflects the Places Details call cost',
  );
}

// ══════════════════════════════════════════════════════════════
// E: graceful degradation — error / non-2xx responses
// ══════════════════════════════════════════════════════════════
console.log('\n=== E: error/non-2xx responses degrade gracefully ===\n');
{
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  clearEnvCache();

  __setGmapsDetailsFetch(async () => jsonResponse(404, { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }));
  {
    let threw = false;
    let result;
    try {
      result = await gmapsDetailsEnricherProvider.enrich(makeLead());
    } catch {
      threw = true;
    }
    check(threw === false, 'enrich(): a NOT_FOUND Places response never throws');
    check(result?.ok === false, 'enrich(): ok:false on a NOT_FOUND response');
    check(/^places_fetch_failed/.test(result?.error ?? ''), `error starts with places_fetch_failed (got ${result?.error})`);
  }

  __setGmapsDetailsFetch(async () => jsonResponse(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }));
  {
    let threw = false;
    let result;
    try {
      result = await gmapsDetailsEnricherProvider.enrich(makeLead());
    } catch {
      threw = true;
    }
    check(threw === false, 'enrich(): a rate-limited (429) Places response never throws');
    check(result?.ok === false, 'enrich(): ok:false on a 429 response');
  }

  delete process.env.GOOGLE_PLACES_API_KEY;
  clearEnvCache();
}

// ══════════════════════════════════════════════════════════════
// F: staleness gate — no re-research within the window
// ══════════════════════════════════════════════════════════════
console.log('\n=== F: staleness gate ===\n');
{
  const freshLead = makeLead({
    enrichment_data: { gmaps_details: { researched_at: new Date().toISOString() } },
  });
  check(
    gmapsDetailsEnricherProvider.applicable(freshLead) === false,
    'applicable(): false when gmaps_details was researched within the staleness window',
  );

  const staleLead = makeLead({
    enrichment_data: { gmaps_details: { researched_at: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() } },
  });
  check(
    gmapsDetailsEnricherProvider.applicable(staleLead) === true,
    'applicable(): true when the prior research is older than the staleness window',
  );
}

// ══════════════════════════════════════════════════════════════
// G: mergeIntoLead fill-if-missing semantics (incl. geo.lat/geo.lng)
// ══════════════════════════════════════════════════════════════
console.log('\n=== G: mergeIntoLead fill-if-missing ===\n');
{
  // A field another provider already populated must NOT be clobbered.
  const lead = noopMarkModified({
    channels: { website: 'https://existing-site.example.com' },
    geo: { city: 'Pune', lat: 19.1, lng: 72.9 },
    signals: { google_rating: 3.0 },
  });
  mergeIntoLead(lead, {
    channels: { website: 'https://honeycrustbakers.example' },
    geo: { lat: 18.5590, lng: 73.7868 },
    signals: { google_rating: 4.6, google_rating_count: 234 },
  });
  check(lead.channels.website === 'https://existing-site.example.com', 'mergeIntoLead: does not overwrite an existing channels.website');
  check(lead.geo.lat === 19.1, 'mergeIntoLead: does not overwrite an existing geo.lat');
  check(lead.geo.lng === 72.9, 'mergeIntoLead: does not overwrite an existing geo.lng');
  check(lead.signals.google_rating === 3.0, 'mergeIntoLead: does not overwrite an existing signal value');
  check(lead.signals.google_rating_count === 234, 'mergeIntoLead: fills a signal key that was previously absent');

  // An empty/unset lead gets filled.
  const emptyLead = noopMarkModified({ channels: {}, geo: {}, signals: {} });
  mergeIntoLead(emptyLead, {
    channels: { website: 'https://honeycrustbakers.example' },
    geo: { lat: 18.5590, lng: 73.7868 },
    signals: { google_rating: 4.6, google_rating_count: 234 },
  });
  check(emptyLead.channels.website === 'https://honeycrustbakers.example', 'mergeIntoLead: fills channels.website when absent');
  check(emptyLead.geo.lat === 18.5590, 'mergeIntoLead: fills geo.lat when absent');
  check(emptyLead.geo.lng === 73.7868, 'mergeIntoLead: fills geo.lng when absent');
  check(emptyLead.signals.google_rating === 4.6, 'mergeIntoLead: fills signals.google_rating when absent');
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ Google Places details enricher assertions passed.');
