/**
 * Smoke test: discovery dedup normalization
 *
 * Test 1  — IG handle case-insensitive dedup
 * Test 2  — Website canonical dedup
 * Test 3  — canonicalizeWebsite correctness
 * Test 4  — persistCandidate writes lowercase handle + canonical website
 * Test 5  — Discovery queue has attempts=1, other queues have attempts=3
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/discovery-dedup.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okNotNull(label, value) {
  if (value !== null && value !== undefined) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected non-null, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okNull(label, value) {
  if (value === null || value === undefined) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected null/undefined, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Lead } = await import('../../dist/db/models/lead.js');
const { canonicalizeWebsite, findDuplicateLeadId } = await import('../../dist/discovery/dedup.js');
const { persistCandidate: _persistCandidate, executeDiscovery } = await import('../../dist/jobs/workers/discovery.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');

// ============================================================
// Test 3 — canonicalizeWebsite correctness (no DB needed)
// ============================================================
console.log('\nTest 3 — canonicalizeWebsite correctness');

const cases = [
  ['https://www.ShopName.example/', 'shopname.example'],
  ['http://shopname.example', 'shopname.example'],
  ['www.shopname.example', 'shopname.example'],
  ['shopname.example', 'shopname.example'],
];

for (const [input, expected] of cases) {
  ok(`canonicalizeWebsite("${input}") → "${expected}"`, canonicalizeWebsite(input), expected);
}

ok(
  'shopname.example/bakery preserves path',
  canonicalizeWebsite('shopname.example/bakery'),
  'shopname.example/bakery',
);
ok(
  'shopname.example/bakery/ strips trailing slash',
  canonicalizeWebsite('shopname.example/bakery/'),
  'shopname.example/bakery',
);
ok(
  'empty string fallback returns empty string',
  canonicalizeWebsite(''),
  '',
);
// ftp:// scheme: URL constructor parses ftp:// natively — hostname = shopname.example, pathname = /files
{
  const ftp = canonicalizeWebsite('ftp://shopname.example/files');
  ok('ftp:// scheme stripped to host+path', ftp, 'shopname.example/files');
}

// ============================================================
// Test 1 — IG handle case-insensitive dedup
// ============================================================
console.log('\nTest 1 — IG handle case-insensitive dedup');

const t1LeadId = new Types.ObjectId();
await Lead.create({
  _id: t1LeadId,
  source: 'referral',
  business_name: 'Crumb Palace',
  channels: { instagram: { handle: 'crumbpalacebakes', followers: 1000 } },
  pipeline_stage: 'cold',
  deal_weight: 10,
  tier: 'C',
  engagement: { review_status: 'approved' },
});

/** Build a minimal CandidateLead */
function makeCandidate(overrides) {
  return {
    source: 'referral',
    business_name: overrides.business_name ?? 'Test Business',
    channels: overrides.channels ?? {},
    geo: { city: 'Pune', state: 'Maharashtra' },
    signals: {},
  };
}

const t1Candidate = makeCandidate({
  channels: { instagram: { handle: 'CrumbPalaceBakes', followers: 1500 } },
});

const t1DupId = await findDuplicateLeadId(t1Candidate);
okNotNull('findDuplicateLeadId returns existing lead._id for mixed-case handle match', t1DupId);
ok('returned _id matches the existing lead', t1DupId?.toString(), t1LeadId.toString());

// Different handle — should NOT dedup
const t1NoDup = makeCandidate({
  channels: { instagram: { handle: 'differentshop', followers: 500 } },
});
const t1NoDupId = await findDuplicateLeadId(t1NoDup);
okNull('findDuplicateLeadId returns null for a different handle', t1NoDupId);

// ============================================================
// Test 2 — Website canonical dedup
// ============================================================
console.log('\nTest 2 — Website canonical dedup');

const t2LeadId = new Types.ObjectId();
await Lead.create({
  _id: t2LeadId,
  source: 'gmaps',
  business_name: 'Shop Name',
  channels: { website: 'shopname.example' }, // already canonical
  pipeline_stage: 'cold',
  deal_weight: 10,
  tier: 'C',
  engagement: { review_status: 'approved' },
});

const t2Candidate = makeCandidate({
  channels: { website: 'https://www.ShopName.example/' },
});

const t2DupId = await findDuplicateLeadId(t2Candidate);
okNotNull('findDuplicateLeadId returns existing lead._id for canonical website match', t2DupId);
ok('returned _id matches the existing lead', t2DupId?.toString(), t2LeadId.toString());

// Different website — should NOT dedup
const t2NoDup = makeCandidate({ channels: { website: 'http://othershop.example' } });
const t2NoDupId = await findDuplicateLeadId(t2NoDup);
okNull('findDuplicateLeadId returns null for a different website', t2NoDupId);

// ============================================================
// Test 4 — persistCandidate writes lowercase handle + canonical website
// ============================================================
console.log('\nTest 4 — persistCandidate writes lowercase handle + canonical website');

// executeDiscovery with mock provider + DISABLE_QUEUE will call persistCandidate internally.
// Use a dummy run_id (no DB); we only care about the Lead doc it creates.
const { mockDiscoveryProvider } = await import('../../dist/discovery/mock-provider.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');

const t4Run = await DiscoveryRun.create({
  source: 'mock',
  geo: 'Pune',
  job_id: 'test-job-t4',
  started_at: new Date(),
});

// Override mock provider to return a controlled candidate
const mixedHandleCandidate = {
  source: 'mock',
  business_name: 'MixedCase Bakes Shop',
  channels: {
    instagram: { handle: 'MixedCase_Bakes', followers: 300 },
    website: 'https://www.MixedCaseBakes.example/',
  },
  geo: { city: 'Nashik', area: 'Camp', state: 'Maharashtra' },
  signals: {},
};

const fakeProvider = {
  name: 'mock',
  available: () => true,
  discover: async () => ({
    ok: true,
    candidates: [mixedHandleCandidate],
    cost_inr: 0,
  }),
};

// Disable the bank for this test (simpler — goes through legacy path)
// We do this by calling with a config that has banking disabled via fakeProvider + DISABLE_QUEUE
// Actually, we need to bypass bankEnabled() — the easiest is to just call the legacy path.
// executeDiscovery checks bankEnabled() from config; default is enabled.
// Instead use persistCandidate directly if it's exported, or check what executeDiscovery does.

// persistCandidate is not exported, so we test through executeDiscovery.
// With banking enabled, the flow banks then drains. The Lead will still be created.
const t4Summary = await executeDiscovery(
  fakeProvider,
  'mock',
  { geo: { city: 'Nashik', area: 'Camp', state: 'Maharashtra' }, max_results: 5 },
  t4Run._id,
  undefined,
);

ok('executeDiscovery created 1 new lead', t4Summary.new_leads_created, 1);

const t4Lead = await Lead.findOne({
  'channels.instagram.handle': { $exists: true },
  business_name: 'MixedCase Bakes Shop',
}).lean();

okNotNull('Lead doc exists for MixedCase Bakes Shop', t4Lead);
ok(
  'channels.instagram.handle stored lowercase',
  t4Lead?.channels?.instagram?.handle ?? null,
  'mixedcase_bakes',
);
ok(
  'channels.website stored canonical',
  t4Lead?.channels?.website ?? null,
  'mixedcasebakes.example',
);

// ============================================================
// Test 5 — Discovery queue has attempts=1, other queues have attempts=3
// ============================================================
console.log('\nTest 5 — Queue attempts configuration');

// getQueueByName returns a BullMQ Queue; but DISABLE_QUEUE short-circuits enqueue().
// The Queue itself is still constructed with the correct opts. We access opts directly.
const discoveryQueue = getQueueByName('discovery');
const enrichmentQueue = getQueueByName('enrichment');

// BullMQ Queue stores defaultJobOptions under opts.defaultJobOptions
const discoveryAttempts = discoveryQueue.opts?.defaultJobOptions?.attempts;
const enrichmentAttempts = enrichmentQueue.opts?.defaultJobOptions?.attempts;

ok('discovery queue attempts === 1', discoveryAttempts, 1);
ok('enrichment queue attempts === 3 (unchanged)', enrichmentAttempts, 3);

// ============================================================
// Cleanup
// ============================================================
await closeQueues().catch(() => { /* non-fatal in test env */ });
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
