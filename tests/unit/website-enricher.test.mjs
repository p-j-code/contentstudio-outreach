/**
 * Smoke tests — website profile enricher.
 *
 * Covers: applicable() website/staleness gating, a fixture-driven successful
 * extraction (business_name from OG tags, owner_name from an About page,
 * geo from contact/footer text, estimated_store_count from a store-locator
 * page, has_website:true), graceful degradation on 404/timeout/connection-
 * refused/non-HTML responses (never throws), SSRF-guard routing (a literal
 * private IP is rejected by normalizeUrl; a hostname that DNS-resolves to a
 * private IP is rejected by checkHostnameSafe — proving BOTH guard layers
 * are actually wired into this provider's fetch path, not just present in
 * url-guard.ts), and mergeIntoLead fill-if-missing semantics.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/website-enricher.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { websiteProfileEnricherProvider, __setWebFetch } = await import(
  '../../dist/enrichment/lead-profile-from-website.js'
);
const { mergeIntoLead } = await import('../../dist/jobs/workers/enrichment.js');
const { __setDnsLookup } = await import('../../dist/enrichment/url-guard.js');
const { config } = await import('../../dist/config/loader.js');
// The local overlay turns website requests off; these tests stub the network instead.
config().__setAgentOverrideForTest({
  enrichment: {
    ...config().agent.enrichment,
    website_profile: { ...config().agent.enrichment.website_profile, enabled: true },
    channel_validation: { enabled: true, check_website: true },
  },
});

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

function makeLead(overrides = {}) {
  return noopMarkModified({
    _id: 'website-test-lead',
    business_name: undefined,
    channels: { website: BASE },
    signals: {},
    enrichment_data: {},
    ...overrides,
  });
}

function htmlResponse(status, body, headers = {}) {
  const lowered = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    headers: { get: (k) => lowered[k.toLowerCase()] ?? (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
  };
}

const BASE = 'https://honeycrustbakers.example.com';

const HOMEPAGE_HTML = `
<html>
<head>
  <title>Honeycrust Bakers - Fresh Bread Since 1990</title>
  <meta property="og:site_name" content="Honeycrust Bakers">
</head>
<body>
  <nav><a href="/about-us">About Us</a><a href="/contact">Contact / Stores</a></nav>
  <p>Welcome to Honeycrust Bakers.</p>
</body>
</html>`;

const ABOUT_HTML = `
<html><body>
  <h1>About Honeycrust Bakers</h1>
  <p>Founded in 1990. Owner: Kavita Shah has been running the business for three decades.</p>
</body></html>`;

const CONTACT_HTML = `
<html><body>
  <h2>Our Stores</h2>
  <div class="store">Market Road, Pune, Maharashtra - 411002</div>
  <div class="store">Viman Nagar, Pune, Maharashtra - 411014</div>
  <div class="store">Hadapsar East, Pune, Maharashtra - 411028</div>
</body></html>`;

// DNS: resolve the fixture domain to a public IP by default so checkHostnameSafe
// passes and every test isn't forced to stub DNS individually.
__setDnsLookup(async (hostname) => {
  if (hostname === 'private-dns.example.com') return [{ address: '10.1.2.3', family: 4 }];
  return [{ address: '1.1.1.1', family: 4 }];
});

// ══════════════════════════════════════════════════════════════
// A: applicable() gating
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: applicable() gating ===\n');
{
  const noWebsiteLead = noopMarkModified({ _id: 'x', channels: {}, signals: {}, enrichment_data: {} });
  check(
    websiteProfileEnricherProvider.applicable(noWebsiteLead) === false,
    'applicable(): false when lead has no channels.website',
  );

  const lead = makeLead();
  check(websiteProfileEnricherProvider.applicable(lead) === true, 'applicable(): true when channels.website is populated');

  const freshLead = makeLead({
    enrichment_data: { website_profile: { researched_at: new Date().toISOString() } },
  });
  check(
    websiteProfileEnricherProvider.applicable(freshLead) === false,
    'applicable(): false when website_profile was researched within the staleness window',
  );

  const staleLead = makeLead({
    enrichment_data: {
      website_profile: { researched_at: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() },
    },
  });
  check(
    websiteProfileEnricherProvider.applicable(staleLead) === true,
    'applicable(): true when prior research is older than the staleness window',
  );
}

// ══════════════════════════════════════════════════════════════
// B: successful extraction against a fixture site
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: successful extraction (fixture HTML) ===\n');
{
  __setWebFetch(async (url) => {
    if (url === BASE) return htmlResponse(200, HOMEPAGE_HTML);
    if (url === `${BASE}/about-us`) return htmlResponse(200, ABOUT_HTML);
    if (url === `${BASE}/contact`) return htmlResponse(200, CONTACT_HTML);
    return htmlResponse(404, '');
  });

  const lead = makeLead();
  const result = await websiteProfileEnricherProvider.enrich(lead);

  check(result.ok === true, `enrich(): ok:true against a healthy fixture site (got error=${result.error})`);
  check(result.updates?.business_name === 'Honeycrust Bakers', `business_name from og:site_name (got ${result.updates?.business_name})`);
  check(result.updates?.owner_name === 'Kavita Shah', `owner_name parsed from About page (got ${result.updates?.owner_name})`);
  check(result.updates?.geo?.city === 'Pune', `geo.city extracted (got ${result.updates?.geo?.city})`);
  check(result.updates?.geo?.state === 'Maharashtra', `geo.state extracted (got ${result.updates?.geo?.state})`);
  check(result.updates?.geo?.area === 'Market Road', `geo.area extracted (got ${result.updates?.geo?.area})`);
  check(
    result.updates?.signals?.estimated_store_count === 3,
    `signals.estimated_store_count counts 3 distinct store PINs (got ${result.updates?.signals?.estimated_store_count})`,
  );
  check(result.updates?.signals?.has_website === true, 'signals.has_website is true');
  check(!!result.updates?.enrichment_data?.website_profile?.researched_at, 'enrichment_data.website_profile.researched_at is set');
  check(
    result.updates?.enrichment_data?.website_profile?.pages_fetched?.length === 3,
    `enrichment_data.website_profile.pages_fetched records all 3 fetched pages (got ${result.updates?.enrichment_data?.website_profile?.pages_fetched?.length})`,
  );
}

// ══════════════════════════════════════════════════════════════
// C: 404 handling
// ══════════════════════════════════════════════════════════════
console.log('\n=== C: 404 handling ===\n');
{
  __setWebFetch(async () => htmlResponse(404, 'not found'));
  let threw = false;
  let result;
  try {
    result = await websiteProfileEnricherProvider.enrich(makeLead());
  } catch {
    threw = true;
  }
  check(threw === false, 'enrich(): a 404 homepage never throws');
  check(result?.ok === false, 'enrich(): ok:false on a 404 homepage');
  check(result?.error === 'fetch_failed', `error is fetch_failed (got ${result?.error})`);
}

// ══════════════════════════════════════════════════════════════
// D: timeout / connection-refused handling
// ══════════════════════════════════════════════════════════════
console.log('\n=== D: timeout / connection-refused handling ===\n');
{
  __setWebFetch(async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  let threw = false;
  let result;
  try {
    result = await websiteProfileEnricherProvider.enrich(makeLead());
  } catch {
    threw = true;
  }
  check(threw === false, 'enrich(): a fetch timeout (AbortError) never throws');
  check(result?.ok === false, 'enrich(): ok:false on timeout');
  check(result?.error === 'fetch_failed', `error is fetch_failed (got ${result?.error})`);

  __setWebFetch(async () => {
    throw new Error('connect ECONNREFUSED 203.0.113.1:443');
  });
  let threw2 = false;
  let result2;
  try {
    result2 = await websiteProfileEnricherProvider.enrich(makeLead());
  } catch {
    threw2 = true;
  }
  check(threw2 === false, 'enrich(): connection-refused never throws');
  check(result2?.ok === false, 'enrich(): ok:false on connection-refused');
}

// ══════════════════════════════════════════════════════════════
// E: non-HTML response handling
// ══════════════════════════════════════════════════════════════
console.log('\n=== E: non-HTML response handling ===\n');
{
  __setWebFetch(async () => htmlResponse(200, '%PDF-1.4 binary garbage', { 'content-type': 'application/pdf' }));
  let threw = false;
  let result;
  try {
    result = await websiteProfileEnricherProvider.enrich(makeLead());
  } catch {
    threw = true;
  }
  check(threw === false, 'enrich(): a non-HTML (PDF) homepage response never throws');
  check(result?.ok === false, 'enrich(): ok:false when the homepage is not text/html');
  check(result?.error === 'fetch_failed', `error is fetch_failed (got ${result?.error})`);
}

// ══════════════════════════════════════════════════════════════
// F: SSRF-guard routing
// ══════════════════════════════════════════════════════════════
console.log('\n=== F: SSRF-guard routing ===\n');
{
  // Layer 1 — literal private IP: normalizeUrl blocks before any fetch happens.
  let fetchCalls = 0;
  __setWebFetch(async () => {
    fetchCalls++;
    return htmlResponse(200, HOMEPAGE_HTML);
  });
  const privateIpLead = makeLead({ channels: { website: 'http://192.168.1.50' } });
  const result = await websiteProfileEnricherProvider.enrich(privateIpLead);
  check(result.ok === false, 'enrich(): ok:false for a literal private-IP website');
  check(result.error === 'invalid_or_blocked_url', `error is invalid_or_blocked_url (got ${result.error})`);
  check(fetchCalls === 0, 'enrich(): fetch is never called for a literal private-IP website (blocked before fetch)');

  // Layer 2 — public-looking hostname that DNS-resolves to a private IP:
  // checkHostnameSafe (not just the literal-IP check) must reject it.
  __setWebFetch(async () => htmlResponse(200, HOMEPAGE_HTML));
  const dnsRebindLead = makeLead({ channels: { website: 'https://private-dns.example.com' } });
  const result2 = await websiteProfileEnricherProvider.enrich(dnsRebindLead);
  check(result2.ok === false, 'enrich(): ok:false for a hostname that DNS-resolves to a private IP');
  check(result2.error === 'fetch_failed', `error is fetch_failed (got ${result2.error}) — proves checkHostnameSafe is wired into the fetch path`);
}

// ══════════════════════════════════════════════════════════════
// G: mergeIntoLead fill-if-missing semantics
// ══════════════════════════════════════════════════════════════
console.log('\n=== G: mergeIntoLead fill-if-missing ===\n');
{
  const lead = noopMarkModified({
    business_name: 'Honeycrust Bakers (verified)',
    owner_name: 'Existing Owner',
    geo: { city: 'Nashik' },
    channels: {},
    signals: { has_website: false },
  });
  mergeIntoLead(lead, {
    business_name: 'Honeycrust Bakers (from website)',
    owner_name: 'Website-parsed Owner',
    geo: { city: 'Pune', state: 'Maharashtra' },
    signals: { has_website: true, estimated_store_count: 3 },
  });
  check(lead.business_name === 'Honeycrust Bakers (verified)', 'mergeIntoLead: does not overwrite an existing real business_name');
  check(lead.owner_name === 'Existing Owner', 'mergeIntoLead: does not overwrite an existing owner_name');
  check(lead.geo.city === 'Nashik', 'mergeIntoLead: does not overwrite an existing geo.city');
  check(lead.geo.state === 'Maharashtra', 'mergeIntoLead: fills geo.state when absent');
  check(lead.signals.has_website === false, 'mergeIntoLead: does not overwrite an existing false signal with true');
  check(lead.signals.estimated_store_count === 3, 'mergeIntoLead: fills a signal key that was previously absent');

  const emptyLead = noopMarkModified({ channels: {}, signals: {}, geo: {} });
  mergeIntoLead(emptyLead, {
    business_name: 'Honeycrust Bakers (from website)',
    owner_name: 'Kavita Shah',
    geo: { city: 'Pune', area: 'Market Road', state: 'Maharashtra' },
    signals: { has_website: true, estimated_store_count: 3 },
  });
  check(emptyLead.business_name === 'Honeycrust Bakers (from website)', 'mergeIntoLead: fills business_name when absent');
  check(emptyLead.owner_name === 'Kavita Shah', 'mergeIntoLead: fills owner_name when absent');
  check(emptyLead.geo.area === 'Market Road', 'mergeIntoLead: fills geo.area when absent');
  check(emptyLead.signals.estimated_store_count === 3, 'mergeIntoLead: fills signals.estimated_store_count when absent');
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ website enricher assertions passed.');
