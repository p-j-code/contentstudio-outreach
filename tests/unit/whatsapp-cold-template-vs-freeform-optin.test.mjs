/**
 * Smoke test: P2 — criterion 5, proven LITERALLY against the real
 * send gate now that the implementation distinguishes template vs free-form.
 *
 * Criterion 5: "A non-opted-in, non-suppressed lead can only be sequenced onto
 * a cold WA template send; once opted_in flips true, a free-form (24h-window)
 * send becomes selectable for that lead — both states proven by test."
 *
 * The real gate is `WhatsAppAdapter.canSend(to, { isTemplate })` — the exact
 * call `executeDispatch()` makes for every WhatsApp dispatch before
 * `adapter.send()` (orchestrator.ts, right after computing the draft's
 * `outreach_metadata.wa_template`). As implemented:
 *   - isTemplate:true  → the cold approved-template path — allowed regardless
 *                        of opt-in (the only way to reach a cold lead).
 *   - isTemplate:false → free-form — requires opted_in===true (or the legacy
 *                        signals.whatsapp_opt_in escape hatch).
 *
 * So this proves, on ONE lead across both states:
 *   pre-opt-in  (opted_in false/undefined): cold TEMPLATE allowed, free-form REFUSED
 *   post-opt-in (opted_in true, via maybeCaptureWhatsAppOptIn): free-form ALLOWED
 *
 * Runs under AGENT_ENV=staging (own process — config()/env() are per-process
 * singletons, see tests/unit/whatsapp-staging-golive.test.mjs) because
 * outreach.whatsapp.enabled is false in the local overlay: canSend()
 * would short-circuit to 'wa_disabled_in_config' before reaching the opt-in
 * check under AGENT_ENV=local.
 *
 * Run: npx tsc && node tests/unit/whatsapp-cold-template-vs-freeform-optin.test.mjs
 * Requires: mongodb-memory-server or MONGODB_TEST_URI env var.
 */

import assert from 'node:assert/strict';
import { randomMobile } from '../helpers/phone.mjs';

process.env.AGENT_ENV = 'staging';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= 'test-chat-id';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
process.env.WHATSAPP_ACCESS_TOKEN ||= 'stub-wa-token-for-canSend-gate-check';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { maybeCaptureWhatsAppOptIn } = await import('../../dist/conversation/orchestrator.js');
const { getChannelAdapter } = await import('../../dist/channels/registry.js');
const { config } = await import('../../dist/config/loader.js');
// WhatsApp ships off in every environment; switch it on for this file only.
config().__setAgentOverrideForTest({
  outreach: {
    ...config().agent.outreach,
    whatsapp: { ...config().agent.outreach.whatsapp, enabled: true },
    live_adapters: ['email', 'whatsapp'],
  },
});

console.log('\n=== Preconditions (the config gate this test exercises) ===');
await test('WhatsApp is on for this test', async () => {
  assert.equal(config().agent.outreach?.whatsapp?.enabled, true);
});
await test('require_opt_in defaults true (not overridden false)', async () => {
  assert.notEqual(config().agent.outreach?.whatsapp?.require_opt_in, false);
});

const adapter = getChannelAdapter('whatsapp');
const NUMBER = `+91${randomMobile()}`;
const BRAND = 'acme';

// Insert an opted-in lookalike first. A brandless number lookup would match
// this row and incorrectly authorize Acme's free-form send.
await Lead.create({
  brand: 'globex',
  source: 'mock',
  business_name: 'Other-brand Opted-in Lookalike',
  channels: { whatsapp: { number: NUMBER, opted_in: true } },
  pipeline_stage: 'touched',
  engagement: { review_status: 'approved' },
});

const lead = await Lead.create({
  brand: BRAND,
  source: 'mock',
  business_name: 'Cold-template-vs-freeform Test Biz',
  channels: { whatsapp: { number: NUMBER, opted_in: false } },
  pipeline_stage: 'touched',
  engagement: { review_status: 'approved' },
});

console.log('\n=== Criterion 5 — pre-opt-in: cold TEMPLATE only ===');

await test('pre-opt-in: cold TEMPLATE send is ALLOWED (isTemplate:true) — the lead can be sequenced onto it', async () => {
  const result = await adapter.canSend(NUMBER, { isTemplate: true, brand: BRAND });
  assert.equal(result.ok, true, `template send should be allowed pre-opt-in, got ${JSON.stringify(result)}`);
});

await test('pre-opt-in: FREE-FORM send is REFUSED (isTemplate:false → wa_opt_in_required)', async () => {
  const result = await adapter.canSend(NUMBER, { isTemplate: false, brand: BRAND });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'wa_opt_in_required');
});

await test('pre-opt-in: default (unspecified) send is treated as free-form → REFUSED', async () => {
  const result = await adapter.canSend(NUMBER);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'wa_opt_in_required');
});

await test('same number is evaluated independently for another brand', async () => {
  const result = await adapter.canSend(NUMBER, { isTemplate: false, brand: 'globex' });
  assert.equal(result.ok, true);
});

console.log('\n=== The P2 capture path flips opt-in ===');

await test('maybeCaptureWhatsAppOptIn() flips opted_in=true for this same lead', async () => {
  await maybeCaptureWhatsAppOptIn(lead, 'whatsapp');
  assert.equal(lead.channels.whatsapp.opted_in, true);
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels.whatsapp.opted_in, true, 'flip must be persisted');
});

console.log('\n=== Criterion 5 — post-opt-in: FREE-FORM becomes selectable ===');

await test('post-opt-in: FREE-FORM send is now ALLOWED (isTemplate:false) for the SAME lead/number', async () => {
  const result = await adapter.canSend(NUMBER, { isTemplate: false, brand: BRAND });
  assert.equal(result.ok, true, `free-form send should be allowed post-opt-in, got ${JSON.stringify(result)}`);
});

await test('post-opt-in: template send remains allowed too (unchanged)', async () => {
  const result = await adapter.canSend(NUMBER, { isTemplate: true, brand: BRAND });
  assert.equal(result.ok, true);
});

await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
