/**
 * email suppression guard unification.
 *
 * `guardedEmailRecipient` (src/engagement/email-suppression.ts) is now THE
 * one place that decides "can this address receive an email" — extracted
 * from orchestrator.ts's `recipientForChannel`, which was the only genuinely
 * correct implementation but not the only email egress path. Every email-
 * sending call site (orchestrator.ts, demo-reminder-runner.ts,
 * health-detector.ts, workflow-runner.ts, no-show-detector.ts,
 * expansion-nudge.ts, booking-flow.ts's calendar-invite attendee, and
 * jobs/workers/outreach.ts's live-adapter eligibility check) now routes
 * through it.
 *
 * Proves:
 *   Section 1 — guardedEmailRecipient() unit behaviour: no address,
 *               hard-bounce (verified===false), unsubscribed, globally
 *               suppressed (EmailSuppression list), and a clean address.
 *   Section 2 — orchestrator.ts's own dispatch path (executeDispatch) still
 *               blocks a suppressed address, now backed by the shared guard.
 *   Section 3 — demo-reminder-runner.ts refuses a hard-bounced/unsubscribed
 *               lead's address (email is the only channel candidate — a
 *               phone-less lead) instead of silently attempting a send.
 *   Section 4 — health-detector.ts's at-risk save-play path refuses a
 *               globally-suppressed address (no whatsapp on the lead) — no
 *               save-play draft is created, even though the CAS to at_risk
 *               still succeeds.
 *   Section 5 — defense in depth: a draft created WITHOUT going through any
 *               pre-check ("a caller forgot the guard") is still refused by
 *               executeDispatch's own recipientForChannel gate before the
 *               email adapter is ever invoked.
 *   Section 6 — (acceptance fix) jobs/workers/outreach.ts's
 *               hasChannelForLiveAdapters now routes its email check through
 *               guardedEmailRecipient() — a globally-suppressed, phone-less,
 *               email-only lead no longer counts as having a live channel,
 *               so handleFirstTouch refuses to seed a sequence for it.
 *
 * Run: tsc && node tests/unit/email-suppression-guard-unification.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.TELEGRAM_ALLOWED_CHAT_IDS = 'SHARED_CHAT';
process.env.UNSUBSCRIBE_SECRET ||= 'test-guard-unification-secret';
delete process.env.TELEGRAM_DEFAULT_CHAT_ID;
delete process.env.DISABLE_TELEGRAM_SEND;

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { guardedEmailRecipient } = await import('../../dist/engagement/email-suppression.js');
const { EmailSuppression } = await import('../../dist/db/models/email-suppression.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { fireDemoReminder } = await import('../../dist/outreach/demo-reminder-runner.js');
const { runInactivityDetectionForLead, SAVE_PLAY_VARIANT_LABEL } = await import('../../dist/onboarding/health-detector.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const { bot } = await import('../../dist/telegram/bot.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { handleFirstTouch } = await import('../../dist/jobs/workers/outreach.js');
const { config } = await import('../../dist/config/loader.js');

// Stub the halt-flag's Redis connection — REDIS_URL is a placeholder in this
// file, and guardSend's isHalted() check would otherwise hang forever against
// an unreachable ioredis connection (mirrors tests/unit/demo-reminders.test.mjs).
function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}
__setHaltConnectionForTest(makeHaltConn());

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Telegram spy — never make a real call (mirrors tests/unit/onboarding-at-risk.test.mjs).
const tg = bot();
tg.telegram.sendMessage = async () => ({});

// Fake email adapter — no-network seam. Also lets Section 5 assert the
// adapter's send() was never invoked for a suppressed recipient.
let emailSendCount = 0;
__setChannelAdapterForTest('email', {
  kind: 'email',
  accountId: 'email-fake',
  async send() {
    emailSendCount++;
    return { ok: true, provider_message_id: `fake_email_${emailSendCount}` };
  },
  async canSend() {
    return { ok: true };
  },
  onInbound() {},
});

await startTestMongo();
await clearTestDb();

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: `Guard Test ${leadCounter}`,
    pipeline_stage: overrides.pipeline_stage ?? 'cold',
    engagement: { review_status: 'approved' },
    ...overrides,
  });
}

try {
  console.log('\n=== Section 1: guardedEmailRecipient() unit behaviour ===');

  await test('no address -> null', async () => {
    assert.equal(await guardedEmailRecipient(undefined), null);
    assert.equal(await guardedEmailRecipient({ address: '' }), null);
  });

  await test('hard-bounce/complaint flag (verified===false) -> null', async () => {
    const result = await guardedEmailRecipient({ address: 'bounced@example.com', verified: false });
    assert.equal(result, null);
  });

  await test('unsubscribed===true -> null', async () => {
    const result = await guardedEmailRecipient({ address: 'unsub@example.com', unsubscribed: true });
    assert.equal(result, null);
  });

  await test('globally suppressed address (EmailSuppression list) -> null', async () => {
    await EmailSuppression.updateOne(
      { address: 'globally-suppressed@example.com' },
      { $set: { address: 'globally-suppressed@example.com', source: 'hard_bounce' } },
      { upsert: true },
    );
    const result = await guardedEmailRecipient({ address: 'globally-suppressed@example.com', verified: true, unsubscribed: false });
    assert.equal(result, null);
  });

  await test('a clean address is returned unchanged', async () => {
    const result = await guardedEmailRecipient({ address: 'clean@example.com', verified: true, unsubscribed: false });
    assert.equal(result, 'clean@example.com');
  });

  console.log('\n=== Section 2: orchestrator.ts executeDispatch() still blocks a suppressed address ===');

  const emailAccount = await Account.create({
    account_key: `email-guard-${Date.now()}`,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'sender@acme.example',
    display_name: 'Email Guard Test',
    daily_cap: 100,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });

  async function makeDraft(lead, channel = 'email') {
    const conv = await Conversation.create({ lead_id: lead._id, channel, started_at: new Date() });
    return Message.create({
      conversation_id: conv._id,
      lead_id: lead._id,
      account_id: emailAccount._id,
      brand: BRAND,
      channel,
      direction: 'outbound',
      body: 'Guard-unification test message',
      approval: { mode: 'auto', status: 'approved' },
    });
  }

  await test('executeDispatch refuses a hard-bounced lead (verified===false)', async () => {
    const lead = await makeLead({ channels: { email: { address: 'bounced-lead@example.com', verified: false } } });
    const draft = await makeDraft(lead);
    const result = await executeDispatch(String(draft._id));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_recipient');
  });

  console.log('\n=== Section 3: demo-reminder-runner.ts refuses a suppressed address (email is the only candidate) ===');

  function meetingPayload(startIso) {
    return { start_iso: startIso, meeting_type: 'online_meeting', meet_link: 'https://meet.google.com/mock-guard' };
  }

  await test('a hard-bounced lead (no phone on file) is refused a demo reminder, never reaches the adapter', async () => {
    const lead = await makeLead({ channels: { email: { address: 'bounced-reminder@example.com', verified: false } } });
    const before = emailSendCount;
    const now = new Date('2026-07-28T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, false, `expected refusal, got ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'no_channel_available');
    assert.equal(emailSendCount, before, 'the email adapter must never be invoked for a suppressed address');
  });

  await test('an unsubscribed lead (no phone on file) is refused a demo reminder', async () => {
    const lead = await makeLead({ channels: { email: { address: 'unsub-reminder@example.com', verified: true, unsubscribed: true } } });
    const now = new Date('2026-07-28T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no_channel_available');
  });

  await test('a clean address (no phone on file) IS delivered on email — sanity control', async () => {
    // DRY_RUN is 'true' for the rest of this file (guard-refusal tests don't
    // depend on it — recipientForChannel runs before guardSend's dry_run gate).
    // This one test needs an actual guardSend pass-through to prove a CLEAN
    // address is not swallowed by the same "no_channel_available" outcome a
    // suppressed one produces, so it's temporarily flipped off. `clean-reminder@
    // outreach.acme.example` clears the local whitelist via allow_any_internal_domain.
    process.env.DRY_RUN = 'false';
    clearEnvCache();
    try {
      const lead = await makeLead({
        channels: { email: { address: 'clean-reminder@outreach.acme.example', verified: true, unsubscribed: false } },
      });
      const before = emailSendCount;
      const now = new Date('2026-07-28T10:00:00Z');
      const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
      const res = await fireDemoReminder(
        { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
        { now },
      );
      assert.equal(res.ok, true, `expected success, got ${JSON.stringify(res)}`);
      assert.equal(res.channel_used, 'email');
      assert.equal(emailSendCount, before + 1);
    } finally {
      process.env.DRY_RUN = 'true';
      clearEnvCache();
    }
  });

  console.log('\n=== Section 4: health-detector.ts at-risk save-play refuses a globally-suppressed address ===');

  await test('a healthy lead with no whatsapp + a globally-suppressed email gets NO save-play draft', async () => {
    await EmailSuppression.updateOne(
      { address: 'atrisk-suppressed@example.com' },
      { $set: { address: 'atrisk-suppressed@example.com', source: 'complaint' } },
      { upsert: true },
    );
    const now = new Date('2026-07-28T10:00:00Z');
    const lead = await makeLead({
      pipeline_stage: 'healthy',
      healthy_since: new Date(now.getTime() - 20 * MS_PER_DAY),
      channels: { email: { address: 'atrisk-suppressed@example.com', verified: true, unsubscribed: false } },
    });

    const result = await runInactivityDetectionForLead(lead, now);
    assert.equal(result.transition, 'at_risk', 'the CAS itself is independent of channel availability');
    assert.equal(result.save_play_message_id, undefined, 'no channel available -> no draft created');

    const draftCount = await Message.countDocuments({ lead_id: lead._id, variant_label: SAVE_PLAY_VARIANT_LABEL });
    assert.equal(draftCount, 0, 'a suppressed address must never receive an onboarding/health email draft');
  });

  await test('control: a healthy lead with a CLEAN email (no whatsapp) DOES get a save-play draft', async () => {
    const now = new Date('2026-07-28T10:00:00Z');
    const lead = await makeLead({
      pipeline_stage: 'healthy',
      healthy_since: new Date(now.getTime() - 20 * MS_PER_DAY),
      channels: { email: { address: 'atrisk-clean@example.com', verified: true, unsubscribed: false } },
    });

    const result = await runInactivityDetectionForLead(lead, now);
    assert.equal(result.transition, 'at_risk');
    assert.ok(result.save_play_message_id, 'a clean address should get a save-play draft');
  });

  console.log('\n=== Section 5: defense in depth — executeDispatch blocks even a caller that forgot the guard ===');

  await test('a draft created directly (no pre-check) against a suppressed lead is still refused; adapter never called', async () => {
    const lead = await makeLead({ channels: { email: { address: 'forgot-guard@example.com', unsubscribed: true } } });
    // Simulate a caller that skipped guardedEmailRecipient entirely and just created the draft.
    const draft = await makeDraft(lead);
    const before = emailSendCount;
    const result = await executeDispatch(String(draft._id));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_recipient');
    assert.equal(emailSendCount, before, 'the adapter must never be reached — executeDispatch is the mandatory chokepoint');
  });

  console.log('\n=== Section 6: outreach.ts hasChannelForLiveAdapters refuses a globally-suppressed, phone-less lead ===');

  config().agent.outreach_readiness = { enabled: false };
  config().agent.outreach = { ...(config().agent.outreach ?? {}), live_adapters: ['email'] };

  await test('a globally-suppressed, phone-less lead is not seeded (no_channel_for_live_adapters)', async () => {
    await EmailSuppression.updateOne(
      { address: 'firsttouch-suppressed@example.com' },
      { $set: { address: 'firsttouch-suppressed@example.com', source: 'hard_bounce' } },
      { upsert: true },
    );
    const lead = await makeLead({
      channels: { email: { address: 'firsttouch-suppressed@example.com', verified: true, unsubscribed: false } },
    });
    const result = await handleFirstTouch({ kind: 'first_touch', lead_id: String(lead._id) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_channel_for_live_adapters');
    const updated = await Lead.findById(lead._id).lean();
    assert.equal(updated.outreach_skip_reason, 'no_channel_for_live_adapters');
  });

  await test('control: a clean phone-less lead IS seeded (email counts as a live channel)', async () => {
    const lead = await makeLead({
      channels: { email: { address: 'firsttouch-clean@example.com', verified: true, unsubscribed: false } },
    });
    const result = await handleFirstTouch({ kind: 'first_touch', lead_id: String(lead._id) });
    assert.notEqual(result.reason, 'no_channel_for_live_adapters');
  });
} finally {
  __setChannelAdapterForTest('email', null);
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${failed === 0 ? '✅' : '❌'} Email suppression guard unification: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
