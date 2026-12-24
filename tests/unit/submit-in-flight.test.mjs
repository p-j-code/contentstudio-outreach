/**
 * Smoke test: submitTemplate in-flight marker
 *
 * Closes the partial-write window: a marker written to Mongo BEFORE the Meta
 * POST lets a subsequent call detect a previously interrupted bookkeeping
 * sequence and recover without re-POSTing.
 *
 * 4 cases (share one in-memory Mongo instance):
 *   1. Happy path: no marker, POST succeeds → marker absent after call
 *   2. POST fails: marker set, then cleared in catch block
 *   3. Recovery: marker present with matching new_name → skip POST, replay bookkeeping
 *   4. Stale marker: marker present with different new_name → clear + normal POST
 *
 * Run: node tests/unit/submit-in-flight.test.mjs
 */

// Set env vars before any module import.
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ||= 'WABA_TEST';
process.env.WHATSAPP_ACCESS_TOKEN       ||= 'tok_test';
process.env.MONGODB_URI                 ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME             ||= 'acme-test';
process.env.REDIS_URL                   ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN          ||= 'dummy';
process.env.AI_PROVIDER_MODE            ||= 'mock';
process.env.AGENT_ENV                   ||= 'local';
process.env.DISABLE_QUEUE               ||= '1';
process.env.DISABLE_TELEGRAM_SEND       ||= '1';

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { config }                                             = await import('../../dist/config/loader.js');
const { upsertTemplate, getTemplateState, setSubmitInFlight } = await import('../../dist/platform-monitor/store.js');
const lifecycle                                              = await import('../../dist/platform-monitor/template-lifecycle.js');

config().agent.platform_monitor = {
  enabled: true,
  shadow_in_nonprod: false,
  pause_quality_threshold: 'RED',
  tier_cap_buffer_pct: 90,
  template_resubmit_mode: 'operator_confirm',
  template_resubmit_max_attempts: 3,
};

const BASE_PROPOSAL = {
  original_name: 'demo_demo_ask',
  base_name:     'demo_demo_ask',
  new_name:      'demo_demo_ask_v2',
  language:      'en',
  category:      'MARKETING',
  components:    [{ type: 'BODY', text: 'Hi {{1}}, new arrivals at {{2}}. Reply to see collection.' }],
  example_values: ['Priya', 'Acme'],
  rationale:     'Removed salesy CTA.',
  change_summary: "Dropped 'buy now!!!'.",
  appeal:        { recommendation: 'resubmit', why: '' },
};

async function seedTemplate() {
  await upsertTemplate(
    {
      name:       'demo_demo_ask',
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

console.log('=== submitTemplate in-flight marker (BUG-12.14) ===\n');

// ─────────────────────────────────────────────────────────
// Case 1: happy path — no marker, POST succeeds
// ─────────────────────────────────────────────────────────
console.log('Case 1 — happy path: no marker, POST succeeds');

await clearTestDb();
await seedTemplate();

lifecycle.__setLifecycleLiveWrite(null);   // use real store
lifecycle.__setLifecycleFetch(async (_url, _opts) => ({
  ok: true,
  status: 200,
  json: async () => ({ id: '999', status: 'PENDING' }),
}));

const r1 = await lifecycle.submitTemplate(BASE_PROPOSAL);
ok('result.ok is true', r1.ok, true);
ok('result.status is PENDING', r1.status, 'PENDING');

const doc1 = await getTemplateState('demo_demo_ask', 'en');
ok('submit_in_flight absent after happy path', doc1?.submit_in_flight, undefined);
ok('resubmit_attempts incremented', (doc1?.resubmit_attempts ?? 0) >= 1, true);
ok('pending_proposal cleared', doc1?.pending_proposal, undefined);

const new1 = await getTemplateState('demo_demo_ask_v2', 'en');
ok('new version doc created', new1?.status, 'PENDING');

// ─────────────────────────────────────────────────────────
// Case 2: POST fails — marker set, then cleared
// ─────────────────────────────────────────────────────────
console.log('\nCase 2 — POST fails: marker set, then cleared');

await clearTestDb();
await seedTemplate();

lifecycle.__setLifecycleLiveWrite(null);
lifecycle.__setLifecycleFetch(async () => {
  throw new Error('Meta 500');
});

const r2 = await lifecycle.submitTemplate(BASE_PROPOSAL);
ok('result.ok is false on POST failure', r2.ok, false);
ok('error message present', typeof r2.error === 'string' && r2.error.length > 0, true);

const doc2 = await getTemplateState('demo_demo_ask', 'en');
ok('submit_in_flight absent after failed POST', doc2?.submit_in_flight, undefined);

// ─────────────────────────────────────────────────────────
// Case 3: recovery — marker present with matching new_name
// ─────────────────────────────────────────────────────────
console.log('\nCase 3 — recovery: marker present with matching new_name');

await clearTestDb();
await seedTemplate();

// Simulate a previous run that POSTed (2xx confirmed) but didn't finish bookkeeping.
// posted:true means "POST reached Meta" — recovery must skip the re-POST.
await setSubmitInFlight('demo_demo_ask', 'en', {
  new_name: 'demo_demo_ask_v2',
  ts: new Date(),
  posted: true,
});

lifecycle.__setLifecycleLiveWrite(null);
let fetchCalledCase3 = false;
lifecycle.__setLifecycleFetch(async () => {
  fetchCalledCase3 = true;
  throw new Error('should not have been called — recovery must skip POST');
});

const r3 = await lifecycle.submitTemplate(BASE_PROPOSAL);
ok('result.ok true (recovery succeeded)', r3.ok, true);
ok('fetch NOT called during recovery', fetchCalledCase3, false);

const doc3 = await getTemplateState('demo_demo_ask', 'en');
ok('submit_in_flight absent after recovery', doc3?.submit_in_flight, undefined);
ok('resubmit_attempts incremented by recovery bookkeeping', (doc3?.resubmit_attempts ?? 0) >= 1, true);

// ─────────────────────────────────────────────────────────
// Case 4: stale marker — marker present with different new_name
// ─────────────────────────────────────────────────────────
console.log('\nCase 4 — stale marker: marker present with different new_name');

await clearTestDb();
await seedTemplate();

// Stale marker from a superseded run (e.g. a _v3 attempt that was abandoned).
await setSubmitInFlight('demo_demo_ask', 'en', {
  new_name: 'demo_demo_ask_v3',
  ts: new Date(),
});

lifecycle.__setLifecycleLiveWrite(null);
let fetchCalledCase4 = false;
lifecycle.__setLifecycleFetch(async (_url, _opts) => {
  fetchCalledCase4 = true;
  return { ok: true, status: 200, json: async () => ({ id: '888', status: 'PENDING' }) };
});

// Submit with the current proposal (new_name = v2, not v3).
const r4 = await lifecycle.submitTemplate(BASE_PROPOSAL);
ok('result.ok true after stale marker cleared', r4.ok, true);
ok('fetch WAS called (stale marker triggered normal POST)', fetchCalledCase4, true);

const doc4 = await getTemplateState('demo_demo_ask', 'en');
ok('submit_in_flight absent after stale-marker path', doc4?.submit_in_flight, undefined);

// ─────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log('\n✅ submitTemplate in-flight marker tests passed\n');
