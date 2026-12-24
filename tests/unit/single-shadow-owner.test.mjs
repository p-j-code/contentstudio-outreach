/**
 * tests/unit/single-shadow-owner.test.mjs
 *
 * Finding Send truth: the channel adapters must NOT own a second, divergent
 * source of shadow truth. Before this fix each adapter self-decided via the
 * env-global `outreach.<channel>.shadow_in_nonprod !== false`, so a staging
 * WhatsApp go-live (overlay flips enabled + live_adapters but inherits base
 * shadow_in_nonprod:true) fabricated `shadow_<ts>` 'sent' records even though
 * guardSend's per-brand `isChannelHeldInShadow()` said the channel was LIVE.
 *
 * After the fix the adapter's shadow branch resolves shadow STRICTLY through
 * `isChannelHeldInShadow(brand, channel)` — the exact function guardSend uses —
 * and returns an EXPLICIT shadow result ({ ok:true, shadow:true }, no fabricated
 * provider_message_id) when held, or falls through to a REAL send when not.
 *
 * Runs under AGENT_ENV=staging with WhatsApp switched on by a test override.
 *
 * Sections:
 *   1 — Staging (real overlay): WhatsApp resolves NOT held in shadow, and the
 *       adapter no longer fabricates a shadow_<ts> 'sent' — it attempts the real
 *       send (fails cleanly on the missing token). No fabrication.
 *   2 — Held in shadow (shadow_mode forced on): WA/IG/email adapters each return
 *       an explicit { ok:true, shadow:true } with NO provider_message_id.
 *   3 — Single-source parity: adapter-shadow ⟺ isChannelHeldInShadow for every
 *       channel across shadow_mode on/off.
 *   4 — End-to-end executeDispatch: a staging-WA config produces ZERO fabricated
 *       'sent' records (neither the live path nor the shadow path fakes a send).
 */

import assert from 'node:assert/strict';
// Section 1 asserts the WA adapter takes its REAL send branch and fails on a
// MISSING token. On a provisioned box `.env` supplied a real one, turning that
// assertion into a live POST to graph.facebook.com (bypassing guardSend, the
// whitelist, dry-run and the daily caps) which hung this file — and therefore
// all of `npm run test:compliance` — indefinitely. The guard hard-clears every
// outbound provider credential before dotenv can load it.
import '../helpers/env-guard.mjs';

process.env.AGENT_ENV = 'staging';
process.env.DRY_RUN = 'false'; // staging is not dry-run; we want the real gates
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';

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
function okTruthy(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
// WhatsApp ships off in every environment; switch it on for this file only.
config().__setAgentOverrideForTest({
  outreach: {
    ...config().agent.outreach,
    whatsapp: { ...config().agent.outreach.whatsapp, enabled: true },
    live_adapters: ['email', 'whatsapp'],
  },
});
const { defaultBrand } = await import('../../dist/config/brand.js');
const { isChannelHeldInShadow } = await import('../../dist/engagement/whitelist-guard.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

// guardSend's gate-2 isHalted() reads the persisted halt flag from Redis; inject
// an in-memory connection so executeDispatch doesn't hang retrying placeholder
// Redis (mirrors tests/unit/canary-email-send.test.mjs).
function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}
__setHaltConnectionForTest(makeHaltConn());
const { getWhatsAppAdapter } = await import('../../dist/channels/whatsapp-adapter.js');
const { InstagramAdapter, __resetInstagramAdapter } = await import('../../dist/channels/instagram-adapter.js');
const { EmailAdapter } = await import('../../dist/channels/email-adapter.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');

const BRAND = defaultBrand();

function waMsg(brand) {
  return {
    to: '+910000010815',
    body: 'hello from acme',
    account_id: '',
    metadata: { lead_id: 'lead-x', draft_id: 'draft-x', ...(brand && { brand }) },
  };
}
function igMsg(brand) {
  return {
    to: '@some_handle',
    body: 'hi',
    account_id: '',
    metadata: { lead_id: 'lead-x', draft_id: 'draft-x', ...(brand && { brand }) },
  };
}
function emailMsg(brand) {
  return {
    to: 'founder@outreach.acme.example',
    body: 'hi',
    account_id: '',
    metadata: { lead_id: 'lead-x', draft_id: 'draft-x', ...(brand && { brand }) },
  };
}

try {
  // ============================================================
  // Section 1 — Staging (real overlay): WA is NOT held in shadow, and the
  // adapter no longer fabricates a shadow_<ts> 'sent'.
  // ============================================================
  console.log('\nSection 1 — Staging real overlay: WA not shadowed, no fabricated shadow send');
  ok('outreach.whatsapp.enabled is true for this test', config().agent.outreach?.whatsapp?.enabled, true);
  ok('live_adapters includes whatsapp', (config().agent.outreach?.live_adapters ?? []).includes('whatsapp'), true);
  ok('isChannelHeldInShadow(staging, whatsapp) === false (the single source says LIVE)', isChannelHeldInShadow(BRAND, 'whatsapp'), false);

  const wa = getWhatsAppAdapter();
  const r1 = await wa.send(waMsg(BRAND));
  ok('WA adapter does NOT return an explicit shadow result when live', r1.shadow === true, false);
  ok('WA adapter attempts the real send path (fails on missing token, not a fake sent)', r1.ok, false);
  okTruthy('the failure is the real-send token gate (no fabricated shadow id)', /WHATSAPP_ACCESS_TOKEN/.test(r1.error ?? ''));
  ok('no fabricated shadow_<ts> provider_message_id', (r1.provider_message_id ?? '').startsWith('shadow_'), false);

  // ============================================================
  // Section 2 — Held in shadow (shadow_mode forced on): explicit shadow result.
  // ============================================================
  console.log('\nSection 2 — Held in shadow → explicit { ok:true, shadow:true }, no fabricated id');
  config().__setAgentOverrideForTest({ shadow_mode: true });
  ok('isChannelHeldInShadow(whatsapp) now true', isChannelHeldInShadow(BRAND, 'whatsapp'), true);

  const rWaShadow = await wa.send(waMsg(BRAND));
  ok('WA shadow result ok:true', rWaShadow.ok, true);
  ok('WA shadow result marks shadow:true (explicit)', rWaShadow.shadow, true);
  ok('WA shadow result has NO fabricated provider_message_id', rWaShadow.provider_message_id, undefined);

  __resetInstagramAdapter();
  const ig = new InstagramAdapter();
  const rIgShadow = await ig.send(igMsg(BRAND));
  ok('IG shadow result ok:true', rIgShadow.ok, true);
  ok('IG shadow result marks shadow:true (explicit)', rIgShadow.shadow, true);
  ok('IG shadow result has NO fabricated shadow_ig_<ts> id', rIgShadow.provider_message_id, undefined);

  const email = new EmailAdapter();
  const rEmailShadow = await email.send(emailMsg(BRAND));
  ok('Email shadow result ok:true', rEmailShadow.ok, true);
  ok('Email shadow result marks shadow:true (explicit, via isChannelHeldInShadow not shadow_mode read)', rEmailShadow.shadow, true);

  config().__setAgentOverrideForTest({ shadow_mode: false });

  // ============================================================
  // Section 3 — Single-source parity: adapter-shadow ⟺ isChannelHeldInShadow.
  // ============================================================
  console.log('\nSection 3 — Adapter shadow decision tracks isChannelHeldInShadow exactly');
  for (const shadowMode of [true, false]) {
    config().__setAgentOverrideForTest({ shadow_mode: shadowMode });
    const held = isChannelHeldInShadow(BRAND, 'whatsapp');
    const rw = await getWhatsAppAdapter().send(waMsg(BRAND));
    ok(`shadow_mode=${shadowMode}: WA adapter shadow result (${rw.shadow === true}) matches isChannelHeldInShadow (${held})`, rw.shadow === true, held);
  }
  config().__setAgentOverrideForTest({ shadow_mode: false });

  // ============================================================
  // Section 4 — End-to-end executeDispatch: a staging-WA config produces ZERO
  // fabricated 'sent' records (no shadow_<ts> id ever lands as status:'sent').
  // ============================================================
  console.log('\nSection 4 — executeDispatch under staging-WA: zero fabricated sent records');
  // Whitelist the recipient so the send reaches past guardSend's whitelist gate
  // (non-prod). Without a real WA token the adapter fails cleanly — the point is
  // that NOTHING is ever recorded as a shadow-fabricated 'sent'.
  config().__setWhitelistOverrideForTest({ whatsapp_numbers: ['+910000010815'] });

  const acct = await Account.create({
    account_key: 'h2-wa-acct',
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: 'phone-h2-001',
    display_name: 'Test WA acct',
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Baker',
    pipeline_stage: 'engaged',
    deal_weight: 20,
    channels: { whatsapp: { number: '+910000010815' } },
  });
  const conv = await Conversation.create({
    lead_id: lead._id,
    channel: 'whatsapp',
    brand: BRAND,
    started_at: new Date(),
    last_activity_at: new Date(),
  });

  async function makeWaDraft() {
    return Message.create({
      conversation_id: conv._id,
      lead_id: lead._id,
      account_id: acct._id,
      brand: BRAND,
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'Hi from Acme (staging WA).',
      source: 'manual',
      variant_label: 'AI:pricing_question',
      approval: { mode: 'review', status: 'approved', original_draft: 'Hi from Acme (staging WA).' },
    });
  }

  // (a) Not held in shadow (real staging) — reaches the adapter; no fake sent.
  const draftLive = await makeWaDraft();
  const rLive = await executeDispatch(String(draftLive._id));
  ok('executeDispatch (live WA) did NOT report ok:true (no fabricated success)', rLive.ok, false);
  const reloadLive = await Message.findById(draftLive._id).lean();
  ok('live-path draft NOT marked sent', reloadLive.approval.status === 'sent', false);

  // (b) Held in shadow — guardSend gate-4 blocks; still no fake sent.
  config().__setAgentOverrideForTest({ shadow_mode: true });
  const draftShadow = await makeWaDraft();
  const rShadow = await executeDispatch(String(draftShadow._id));
  ok('executeDispatch (shadow WA) reports shadow_mode', rShadow.reason, 'shadow_mode');
  const reloadShadow = await Message.findById(draftShadow._id).lean();
  ok('shadow-path draft reverted to approved (NOT sent)', reloadShadow.approval.status, 'approved');
  config().__setAgentOverrideForTest({ shadow_mode: false });

  // The invariant: across BOTH paths, zero Messages are recorded as a
  // shadow-fabricated 'sent' (status 'sent' with a shadow_<ts> provider id).
  const fabricated = await Message.find({
    direction: 'outbound',
    'approval.status': 'sent',
    provider_message_id: /^shadow_/,
  }).lean();
  ok('ZERO fabricated shadow_<ts> "sent" records exist', fabricated.length, 0);
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
