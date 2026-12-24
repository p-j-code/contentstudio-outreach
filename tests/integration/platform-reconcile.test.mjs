/**
 * Integration: platform reconcile (poll → state, divergence → alert/pause, LWW).
 *
 * Injects a fake Graph fetch (no network) and asserts:
 *   1. A reconcile maps Meta's response into platform_state (template/number/waba).
 *   2. A changed value (number → RED) counts as a divergence AND pauses the
 *      WhatsApp Account (the one automatic side effect).
 *   3. Last-write-wins by event time: a fresher webhook is NOT clobbered by a
 *      later but older-stamped reconcile.
 */
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = 'WABA_TEST';
process.env.WHATSAPP_OFFICIAL_PHONE_NUMBER_ID = 'PN_TEST';
process.env.WHATSAPP_ACCESS_TOKEN = 'tok_test';

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: platform reconcile ===\n');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { config } = await import('../../dist/config/loader.js');
const { runReconcile, __setReconcileFetch } = await import('../../dist/platform-monitor/reconcile.js');
const { getTemplateState, getPhoneNumberState, getWabaState } = await import('../../dist/platform-monitor/store.js');
const { applyPhoneNumber } = await import('../../dist/platform-monitor/apply.js');
const { Account } = await import('../../dist/db/models/account.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const BRAND = defaultBrand();

// Enable the monitor with live polling on (shadow off) so reconcile runs.
config().agent.platform_monitor = {
  enabled: true,
  shadow_in_nonprod: false,
  pause_quality_threshold: 'RED',
  tier_cap_buffer_pct: 90,
  reconcile_interval: '0 * * * *',
};

// Fake Graph fetch — routes by URL shape.
function makeFetch(state) {
  return async (url) => {
    let body = {};
    if (url.includes('/message_templates')) body = { data: state.templates };
    else if (url.includes('account_review_status')) body = { account_review_status: state.waba };
    else body = state.number; // phone number GET (?fields=quality_rating,...)
    return { ok: true, status: 200, json: async () => body };
  };
}

const TPL = [{ name: 'demo_demo_ask_v1', language: 'en', status: 'APPROVED', category: 'MARKETING', quality_score: { score: 'GREEN' } }];

// Seed an active WhatsApp account so we can observe the auto-pause later.
// account_key + display_name are required on the Account schema ();
// include them so the seed validates (they were omitted before, which only
// surfaced once this suite became runnable hermetically — see report BR-3 note).
await Account.create({ brand: BRAND, account_key: 'pn_test', display_name: 'PN Test', channel: 'whatsapp', identifier: 'PN_TEST', status: 'active', persona: 'primary' });

// ---- 1. healthy reconcile maps into state ----
__setReconcileFetch(makeFetch({ templates: TPL, number: { quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K', status: 'CONNECTED', name_status: 'APPROVED' }, waba: 'APPROVED' }));
const sum1 = await runReconcile();
assert.equal(sum1.skipped, undefined, 'reconcile should run (not skipped)');
assert.equal(sum1.templates, 1, 'one template polled');
assert.equal(sum1.numbers, 1, 'one number polled');
assert.equal(sum1.waba, 1, 'waba polled');
assert.equal((await getTemplateState('demo_demo_ask_v1', 'en')).status, 'APPROVED');
assert.equal((await getPhoneNumberState('PN_TEST')).quality_rating, 'GREEN');
assert.equal((await getPhoneNumberState('PN_TEST')).messaging_limit_tier, 'TIER_1K');
assert.equal((await getWabaState('WABA_TEST')).account_review_status, 'APPROVED');
console.log('  ✓ reconcile maps Meta response into platform_state');

// ---- 2. divergence (RED) → counted + WhatsApp paused ----
__setReconcileFetch(makeFetch({ templates: TPL, number: { quality_rating: 'RED', messaging_limit_tier: 'TIER_1K', status: 'CONNECTED' }, waba: 'APPROVED' }));
const sum2 = await runReconcile();
assert.equal((await getPhoneNumberState('PN_TEST')).quality_rating, 'RED', 'state now RED');
assert.ok(sum2.divergences >= 1, 'RED change counted as a divergence');
const acct = await Account.findOne({ brand: BRAND, channel: 'whatsapp', identifier: 'PN_TEST' }).lean();
assert.equal(acct.status, 'paused', 'RED quality auto-paused the WhatsApp account');
assert.ok(String(acct.paused_reason).startsWith('platform_monitor:'), 'pause reason is monitor-owned');
console.log('  ✓ RED divergence counted and WhatsApp outbound auto-paused');

// ---- 3. last-write-wins: fresher webhook beats a later, older-stamped reconcile ----
const future = new Date(Date.now() + 60 * 60 * 1000); // webhook event "from the future"
await applyPhoneNumber({ phone_number_id: 'PN_TEST', quality_rating: 'GREEN', status: 'CONNECTED', number_status: 'CONNECTED' }, future, 'webhook');
assert.equal((await getPhoneNumberState('PN_TEST')).quality_rating, 'GREEN', 'webhook set GREEN');
// A reconcile now (stamped "now", older than the webhook) tries to set RED again:
__setReconcileFetch(makeFetch({ templates: TPL, number: { quality_rating: 'RED', status: 'CONNECTED' }, waba: 'APPROVED' }));
await runReconcile();
assert.equal((await getPhoneNumberState('PN_TEST')).quality_rating, 'GREEN', 'stale reconcile did NOT clobber the fresher webhook (LWW by event time)');
console.log('  ✓ last-write-wins by event time (stale reconcile cannot clobber a fresher webhook)');

console.log('\n✅ platform reconcile integration passed\n');
