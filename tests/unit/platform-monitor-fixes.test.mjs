/**
 * Smoke test: platform-monitor Bug 14 + Bug 24 fixes (round-17, fix-11)
 *
 * Bug 14: re-POST un-acked templates on recovery
 *   - crash before POST → re-POST on recovery
 *   - crash after 2xx but before posted:true → re-POST + "already exists" reconcile
 *   - crash after posted:true → bookkeeping-only (no re-POST)
 *   - normal flow marks posted:true before bookkeeping
 *
 * Bug 24: unknown tier defaults to finite cap (1000) + one-time alert
 *   - tierLimitFor returns conservative cap for unrecognized/unset tiers
 *   - isKnownTier correctly classifies known vs unknown tiers
 *   - decideCanSend enforces cap when tierLimit = 1000
 *
 * Tests 1-3: pure functions, no MongoDB/Redis.
 * Tests 4-6: require MongoDB (in-memory via startTestMongo).
 *
 * Run: node tests/unit/platform-monitor-fixes.test.mjs
 */

// Set env vars before any import.
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ||= 'WABA_TEST';
process.env.WHATSAPP_ACCESS_TOKEN        ||= 'tok_test';
process.env.MONGODB_URI                  ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME              ||= 'acme-test';
process.env.REDIS_URL                    ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN           ||= 'dummy';
process.env.AI_PROVIDER_MODE             ||= 'mock';
process.env.AGENT_ENV                    ||= 'local';
process.env.DISABLE_QUEUE                ||= '1';
process.env.DISABLE_TELEGRAM_SEND        ||= '1';

import assert from 'node:assert/strict';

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

function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

console.log('=== platform-monitor Bug 14 + Bug 24 fixes (round-17, fix-11) ===\n');

// ─────────────────────────────────────────────────────────────────────────────
// Tests 1-3: Pure function tests (no MongoDB)
// ─────────────────────────────────────────────────────────────────────────────

const { tierLimitFor, isKnownTier, UNKNOWN_TIER_DEFAULT_LIMIT } =
  await import('../../dist/platform-monitor/config.js');
const { decideCanSend } = await import('../../dist/platform-monitor/can-send.js');

// ── Test 1: tierLimitFor defaults ────────────────────────────────────────────
console.log('Test 1 — tierLimitFor defaults:');
ok('tierLimitFor(undefined) === 1000',  tierLimitFor(undefined),      1_000);
ok('tierLimitFor("") === 1000',         tierLimitFor(''),             1_000);
ok('tierLimitFor("TIER_GHOST") === 1000', tierLimitFor('TIER_GHOST'), 1_000);
ok('tierLimitFor("TIER_50") === 50',    tierLimitFor('TIER_50'),      50);
ok('tierLimitFor("TIER_250") === 250',  tierLimitFor('TIER_250'),     250);
ok('tierLimitFor("TIER_1K") === 1000',  tierLimitFor('TIER_1K'),      1_000);
ok('tierLimitFor("TIER_10K") === 10000', tierLimitFor('TIER_10K'),   10_000);
ok('tierLimitFor("TIER_100K") === 100000', tierLimitFor('TIER_100K'), 100_000);
ok('tierLimitFor("TIER_UNLIMITED") === Infinity', tierLimitFor('TIER_UNLIMITED'), Number.POSITIVE_INFINITY);
ok('UNKNOWN_TIER_DEFAULT_LIMIT === 1000', UNKNOWN_TIER_DEFAULT_LIMIT, 1_000);

// ── Test 2: isKnownTier ──────────────────────────────────────────────────────
console.log('\nTest 2 — isKnownTier:');
ok('isKnownTier("TIER_1K") === true',    isKnownTier('TIER_1K'),     true);
ok('isKnownTier("tier_1k") === true (case-insensitive)', isKnownTier('tier_1k'), true);
ok('isKnownTier("TIER_UNLIMITED") === true', isKnownTier('TIER_UNLIMITED'), true);
ok('isKnownTier(undefined) === false',   isKnownTier(undefined),     false);
ok('isKnownTier("") === false',          isKnownTier(''),            false);
ok('isKnownTier("TIER_GHOST") === false', isKnownTier('TIER_GHOST'), false);
ok('isKnownTier(null) === false',        isKnownTier(null),          false);

// ── Test 3: decideCanSend respects finite default cap ────────────────────────
console.log('\nTest 3 — decideCanSend respects finite default cap (tierLimit=1000, bufferPct=90):');
const baseSnap = {
  path: 'template',
  template: { status: 'APPROVED' },
  number: { quality_rating: 'GREEN', number_status: 'CONNECTED', flagged: false, restrictions: [] },
  waba: { account_review_status: 'APPROVED', restrictions: [] },
  windowOpen: false,
  send24hCount: 0,
  tierLimit: 1_000,      // what tierLimitFor returns for unknown tier
  bufferPct: 90,
  pauseQualityThreshold: 'RED',
  now: Date.now(),
};

const snap = (o) => ({ ...baseSnap, ...o });

// effectiveCap = floor(1000 * 0.9) = 900
const r_899 = decideCanSend(snap({ send24hCount: 899 }));
ok('send24hCount=899 (below 900 effectiveCap) → allow', r_899.allow, true);

const r_900 = decideCanSend(snap({ send24hCount: 900 }));
ok('send24hCount=900 (at effectiveCap) → deny', r_900.allow, false);
ok('deny reason is tier_cap', r_900.reason, 'tier_cap');

// TIER_UNLIMITED still bypasses cap
const r_unlimited = decideCanSend(snap({ tierLimit: Number.POSITIVE_INFINITY, send24hCount: 10 ** 9 }));
ok('TIER_UNLIMITED (Infinity) never caps even at 1B sends', r_unlimited.allow, true);

// ── Test 3b: tierCapBufferPct clamp ─────────────────────────────────────────
console.log('\nTest 3b — tierCapBufferPct clamping:');
const { platformMonitorConfig } = await import('../../dist/platform-monitor/config.js');
const { config: loadConfig } = await import('../../dist/config/loader.js');
const cfg = loadConfig();

const origPm = cfg.agent.platform_monitor ?? {};

cfg.agent.platform_monitor = { ...origPm, tier_cap_buffer_pct: 150 };
ok('tierCapBufferPct 150 clamps to 100', platformMonitorConfig().tierCapBufferPct, 100);

cfg.agent.platform_monitor = { ...origPm, tier_cap_buffer_pct: -5 };
ok('tierCapBufferPct -5 clamps to 1', platformMonitorConfig().tierCapBufferPct, 1);

cfg.agent.platform_monitor = { ...origPm, tier_cap_buffer_pct: 0 };
ok('tierCapBufferPct 0 clamps to 1', platformMonitorConfig().tierCapBufferPct, 1);

cfg.agent.platform_monitor = { ...origPm, tier_cap_buffer_pct: 90 };
ok('tierCapBufferPct 90 (valid) stays 90', platformMonitorConfig().tierCapBufferPct, 90);

cfg.agent.platform_monitor = { ...origPm, tier_cap_buffer_pct: 100 };
ok('tierCapBufferPct 100 (valid upper bound) stays 100', platformMonitorConfig().tierCapBufferPct, 100);

// Restore
cfg.agent.platform_monitor = origPm;

// ─────────────────────────────────────────────────────────────────────────────
// Tests 4-6: Lifecycle recovery (require MongoDB)
// ─────────────────────────────────────────────────────────────────────────────

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { config } = await import('../../dist/config/loader.js');
const store = await import('../../dist/platform-monitor/store.js');
const lifecycle = await import('../../dist/platform-monitor/template-lifecycle.js');

config().agent.platform_monitor = {
  enabled: true,
  shadow_in_nonprod: false,
  pause_quality_threshold: 'RED',
  tier_cap_buffer_pct: 90,
  template_resubmit_mode: 'operator_confirm',
  template_resubmit_max_attempts: 3,
};

const PROPOSAL = {
  original_name: 'bakery_sample_ask',
  base_name:     'bakery_sample_ask',
  new_name:      'bakery_sample_ask_v2',
  language:      'en',
  category:      'MARKETING',
  components:    [{ type: 'BODY', text: 'Hi {{1}}, check our new arrivals at {{2}}.' }],
  example_values: ['Priya', 'Acme'],
  rationale:     'Removed salesy CTA.',
  change_summary: "Dropped 'buy now!!!'.",
  appeal:        { recommendation: 'resubmit', why: '' },
};

async function seedTemplate() {
  await store.upsertTemplate(
    {
      name:       'bakery_sample_ask',
      language:   'en',
      status:     'REJECTED',
      category:   'MARKETING',
      reason:     'salesy language',
      components: [{ type: 'BODY', text: 'Hi {{1}}, buy now!!!' }],
    },
    new Date(),
    'reconcile',
  );
}

// ── Test 4: crash-before-POST → re-POST on recovery ─────────────────────────
console.log('\nTest 4 — crash-before-POST recovery re-POSTs:');

await clearTestDb();
await seedTemplate();

// Simulate crash after setSubmitInFlight but before tlFetch received 2xx.
await store.setSubmitInFlight('bakery_sample_ask', 'en', {
  new_name: 'bakery_sample_ask_v2',
  ts: new Date(),
  posted: false,
});

let fetchCalledTest4 = false;
lifecycle.__setLifecycleFetch(async (_url, _opts) => {
  fetchCalledTest4 = true;
  return { ok: true, status: 200, json: async () => ({ id: 'meta-id-1', status: 'PENDING' }) };
});
lifecycle.__setLifecycleLiveWrite(null); // use real store

const r4 = await lifecycle.submitTemplate(PROPOSAL);
ok('Test 4: result.ok === true (re-POST succeeded)', r4.ok, true);
ok('Test 4: result.status === PENDING', r4.status, 'PENDING');
ok('Test 4: fetch WAS called (re-POST happened)', fetchCalledTest4, true);

const doc4 = await store.getTemplateState('bakery_sample_ask', 'en');
ok('Test 4: submit_in_flight cleared after recovery', doc4?.submit_in_flight, undefined);
ok('Test 4: resubmit_attempts incremented', (doc4?.resubmit_attempts ?? 0) >= 1, true);

// ── Test 5: crash-after-2xx → "already exists" reconcile ────────────────────
console.log('\nTest 5 — crash-after-2xx recovery via "already exists":');

await clearTestDb();
await seedTemplate();

// Same situation as Test 4: crash window between 2xx receipt and posted:true write.
await store.setSubmitInFlight('bakery_sample_ask', 'en', {
  new_name: 'bakery_sample_ask_v2',
  ts: new Date(),
  posted: false,
});

lifecycle.__setLifecycleLiveWrite(null);
lifecycle.__setLifecycleFetch(async () => ({
  ok: false,
  status: 400,
  json: async () => ({ error: { message: 'Template name already exists' } }),
}));

const r5 = await lifecycle.submitTemplate(PROPOSAL);
ok('Test 5: result.ok === true (reconciled to prior success)', r5.ok, true);
ok('Test 5: result.status === PENDING', r5.status, 'PENDING');

const doc5 = await store.getTemplateState('bakery_sample_ask', 'en');
ok('Test 5: submit_in_flight cleared after "already exists" reconcile', doc5?.submit_in_flight, undefined);
ok('Test 5: resubmit_attempts incremented', (doc5?.resubmit_attempts ?? 0) >= 1, true);

// ── Test 5b: "already exists" on a fresh first-attempt does NOT reconcile ────
console.log('\nTest 5b — fresh POST "already exists" is NOT reconciled (not a recovery):');

await clearTestDb();
await seedTemplate();
// No pre-existing in-flight marker → markerAlreadySet stays false.

lifecycle.__setLifecycleLiveWrite(null);
lifecycle.__setLifecycleFetch(async () => ({
  ok: false,
  status: 400,
  json: async () => ({ error: { message: 'Template name already exists' } }),
}));

const r5b = await lifecycle.submitTemplate(PROPOSAL);
ok('Test 5b: result.ok === false (non-recovery already-exists is a genuine error)', r5b.ok, false);
okTrue('Test 5b: error message present', typeof r5b.error === 'string' && r5b.error.length > 0);

const doc5b = await store.getTemplateState('bakery_sample_ask', 'en');
ok('Test 5b: submit_in_flight absent (cleared on error path)', doc5b?.submit_in_flight, undefined);

// ── Test 6: normal flow marks posted:true before bookkeeping ────────────────
console.log('\nTest 6 — normal flow: posted:false on setSubmitInFlight, then posted:true before runBookkeeping:');

await clearTestDb();
await seedTemplate();

// Build a spy-wrapped liveWrite that delegates to real store but captures calls.
const setInFlightCalls = [];
const spyLiveWrite = {
  setSubmitInFlight: async (name, lang, marker) => {
    setInFlightCalls.push({ name, lang, posted: marker.posted });
    return store.setSubmitInFlight(name, lang, marker);
  },
  clearSubmitInFlight: store.clearSubmitInFlight,
  recordResubmit:       store.recordResubmit,
  markSuperseded:       store.markSuperseded,
  clearTemplateProposal: store.clearTemplateProposal,
  upsertTemplate:       store.upsertTemplate,
};
lifecycle.__setLifecycleLiveWrite(spyLiveWrite);
lifecycle.__setLifecycleFetch(async () => ({
  ok: true,
  status: 200,
  json: async () => ({ id: 'meta-id-2', status: 'PENDING' }),
}));

const r6 = await lifecycle.submitTemplate(PROPOSAL);
ok('Test 6: result.ok === true', r6.ok, true);
ok('Test 6: setSubmitInFlight called exactly twice', setInFlightCalls.length, 2);
ok('Test 6: first call has posted:false (before POST)',  setInFlightCalls[0]?.posted, false);
ok('Test 6: second call has posted:true (after 2xx, before bookkeeping)', setInFlightCalls[1]?.posted, true);

const doc6 = await store.getTemplateState('bakery_sample_ask', 'en');
ok('Test 6: submit_in_flight cleared after bookkeeping', doc6?.submit_in_flight, undefined);
ok('Test 6: resubmit_attempts incremented', (doc6?.resubmit_attempts ?? 0) >= 1, true);

// Reset live-write override
lifecycle.__setLifecycleLiveWrite(null);

// ─────────────────────────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log('\n✅ platform-monitor Bug 14 + Bug 24 fixes passed\n');
