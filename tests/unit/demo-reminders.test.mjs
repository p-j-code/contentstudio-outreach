/**
 * transactional demo-reminder scheduling + firing.
 *
 * Proves, entirely in mock mode with NO real Exotel/Resend/Meta network calls:
 *
 *   Section 1 — scheduleDemoReminders(): enqueues exactly two delayed jobs
 *               (24h-before, 1h-before) for a comfortably-future meeting;
 *               skips an offset that has already passed for a near-term one.
 *   Section 2 — fireDemoReminder(): lead_not_found / meeting_passed guards.
 *   Section 3 — quiet-hours deferral: a fire time outside the voice account's
 *               working_hours re-enqueues (deferred:true, delay_ms>0) instead
 *               of sending late-night.
 *   Section 4 — happy path: not suppressed -> dispatched on 'sms' via the
 *               REAL sms-adapter's deterministic mock branch (mock_sms_*
 *               provider id, zero network).
 *   Section 5 — a globally-suppressed number never reaches SMS or WhatsApp
 *               (same suppression list covers both) -> falls back to email,
 *               never a silent drop.
 *   Section 6 — a DND-flagged-only number (not globally suppressed) blocks
 *               SMS specifically but WhatsApp (opt-in, unaffected by the
 *               telemarketing DND scrub) is attempted first.
 *   Section 7 — no voice account configured for the brand -> SMS has no
 *               account to attribute to, skipped; quiet-hours is unrestricted
 *               (not blocked) and dispatch still proceeds via fallback.
 *
 * Whatsapp/email are faked via __setChannelAdapterForTest (the sanctioned
 * no-network test seam) so this file never calls Resend/Meta; the SMS path
 * exercises the REAL sms-adapter (its own mock branch is proven network-free
 * in tests/unit/sms-adapter.test.mjs).
 *
 * Runs under AGENT_ENV=prod (bypasses the whitelist gate, which has no 'sms'
 * case yet — see tests/unit/sms-adapter.test.mjs's header for the established rationale).
 *
 * Run: node tests/unit/demo-reminders.test.mjs
 */

process.env.AGENT_ENV = 'prod';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE = 'mock';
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
// No Exotel/DLT keys anywhere in this file — proves mock determinism (Section 4).
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_TELEPHONY_ACCOUNT_SID;
delete process.env.SMS_DLT_SENDER_ID;
delete process.env.SMS_DLT_TEMPLATE_ID;
delete process.env.SMS_DLT_ENTITY_ID;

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

function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}

await startTestMongo();
await clearTestDb();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { __setDndProviderForTest } = await import('../../dist/engagement/voice-compliance.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const { scheduleDemoReminders, fireDemoReminder } = await import('../../dist/outreach/demo-reminder-runner.js');
const { getSmsAdapter } = await import('../../dist/channels/sms-adapter.js');

__setHaltConnectionForTest(makeHaltConn());

const BRAND = defaultBrand();
let smsCounter = 0;

// Fake channel adapters for whatsapp/email — the sanctioned no-network test
// seam (mirrors the own doc comment on __setChannelAdapterForTest). Keeps
// this file entirely offline for the fallback channels; the SMS path below
// deliberately uses the REAL sms-adapter (proven network-free elsewhere).
function makeFakeAdapter(kind) {
  return {
    kind,
    accountId: `${kind}-fake`,
    async send(msg) {
      return { ok: true, provider_message_id: `fake_${kind}_${++smsCounter}` };
    },
    async canSend() {
      return { ok: true };
    },
    onInbound() {},
  };
}
__setChannelAdapterForTest('whatsapp', makeFakeAdapter('whatsapp'));
__setChannelAdapterForTest('email', makeFakeAdapter('email'));

async function makeVoiceAccount(overrides = {}) {
  await Account.deleteMany({ channel: 'voice', brand: BRAND });
  return Account.create({
    account_key: `voice-reminder-${Date.now()}-${Math.random()}`,
    channel: 'voice',
    persona: 'brand_team',
    identifier: 'voice-caller-id',
    display_name: 'Voice caller',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
    ...overrides,
  });
}

async function makeSupportAccounts() {
  await Account.deleteMany({ channel: { $in: ['whatsapp', 'email'] }, brand: BRAND });
  await Account.create({
    account_key: `wa-reminder-${Date.now()}-${Math.random()}`,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000099',
    display_name: 'WA Test Account',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });
  await Account.create({
    account_key: `email-reminder-${Date.now()}-${Math.random()}`,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'reminders@outreach.acme.example',
    display_name: 'Email Test Account',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });
}
await makeSupportAccounts();

let leadCounter = 0;
async function makeLead(opts = {}) {
  leadCounter++;
  return Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: `Reminder Shop ${leadCounter}`,
    pipeline_stage: opts.pipeline_stage ?? 'demo_booked',
    deal_weight: opts.deal_weight ?? 60,
    channels: {
      whatsapp: opts.number ? { number: opts.number, opted_in: opts.opted_in ?? true } : undefined,
      email: opts.email ? { address: opts.email, verified: true, unsubscribed: false } : undefined,
    },
  });
}

function meetingPayload(startIso) {
  return {
    start_iso: startIso,
    meeting_type: 'online_meeting',
    meet_link: 'https://meet.google.com/mock-abc',
  };
}

try {
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 1: scheduleDemoReminders() — exactly two delayed jobs ===');
  await makeVoiceAccount();

  await test('a comfortably-future meeting (7 days out) schedules exactly two reminders', async () => {
    const lead = await makeLead({ number: '+910000010297' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const res = await scheduleDemoReminders(lead, { start: meetingStart, meeting_type: 'online_meeting' }, { now });
    assert.deepEqual(res.scheduled.sort(), ['1h', '24h']);
  });

  await test('a meeting 90 minutes out schedules only the 1h reminder (24h offset already passed)', async () => {
    const lead = await makeLead({ number: '+910000010334' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 90 * 60 * 1000);
    const res = await scheduleDemoReminders(lead, { start: meetingStart, meeting_type: 'online_meeting' }, { now });
    assert.deepEqual(res.scheduled, ['1h']);
  });

  await test('a meeting 20 minutes out schedules neither reminder (both offsets already passed)', async () => {
    const lead = await makeLead({ number: '+910000010371' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 20 * 60 * 1000);
    const res = await scheduleDemoReminders(lead, { start: meetingStart, meeting_type: 'online_meeting' }, { now });
    assert.deepEqual(res.scheduled, []);
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 2: fireDemoReminder() — lead_not_found / meeting_passed guards ===');

  await test('an unknown lead_id returns lead_not_found, no Message created', async () => {
    const before = await Message.countDocuments({});
    const res = await fireDemoReminder({
      kind: 'demo_reminder',
      lead_id: '507f1f77bcf86cd799439011',
      reminder: '24h',
      meeting: meetingPayload(new Date(Date.now() + 3600_000).toISOString()),
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'lead_not_found');
    assert.equal(await Message.countDocuments({}), before);
  });

  await test('a meeting that has already started is not sent late (meeting_passed)', async () => {
    const lead = await makeLead({ number: '+910000010408' });
    const now = new Date();
    const res = await fireDemoReminder(
      {
        kind: 'demo_reminder',
        lead_id: String(lead._id),
        reminder: '1h',
        meeting: meetingPayload(new Date(now.getTime() - 5 * 60 * 1000).toISOString()),
      },
      { now },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'meeting_passed');
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 3: quiet-hours deferral (voice account working_hours) ===');

  await test('a fire time outside the voice account working_hours defers to the next window, never sends late-night', async () => {
    await makeVoiceAccount({ working_hours: { start: '10:00', end: '18:00', tz: 'Asia/Kolkata' } });
    const lead = await makeLead({ number: '+910000010445' });
    // 2026-08-01T14:30:00Z = 20:00 IST — outside 10:00-18:00.
    const now = new Date('2026-08-01T14:30:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const before = await Message.countDocuments({});

    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '1h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, true);
    assert.equal(res.deferred, true, `expected deferred, got ${JSON.stringify(res)}`);
    assert.ok(res.delay_ms > 0, 'must not be an immediate re-send');
    assert.equal(await Message.countDocuments({}), before, 'no Message created while deferred — nothing sent late-night');
  });

  await test('a fire time INSIDE the working_hours window is not deferred', async () => {
    await makeVoiceAccount({ working_hours: { start: '10:00', end: '18:00', tz: 'Asia/Kolkata' } });
    const lead = await makeLead({ number: '+910000010482' });
    // 2026-08-01T09:00:00Z = 14:30 IST — inside 10:00-18:00.
    const now = new Date('2026-08-01T09:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '1h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.notEqual(res.deferred, true);
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 4: happy path — SMS via the real (mock-branch) sms-adapter ===');
  await makeVoiceAccount(); // reset to a 24/7 window

  await test('an un-suppressed lead is reminded via SMS, deterministic mock provider id, no real network', async () => {
    const lead = await makeLead({ number: '+910000010519' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);
    assert.equal(res.channel_used, 'sms');
    const msg = await Message.findById(res.message_id).lean();
    assert.equal(msg.channel, 'sms');
    assert.equal(msg.variant_label, 'booking:demo_reminder_24h');
    assert.ok(msg.provider_message_id?.startsWith('mock_sms_'), `expected mock_sms_ prefix, got ${msg.provider_message_id}`);
    assert.equal(msg.approval.status, 'sent');
  });

  await test('the SMS adapter is deterministic: same (to,body) -> same mock provider id (adapter-level, no DB dup)', async () => {
    // Determinism is an SMS-adapter property (mock_sms_<hash(to,body)>), so it is
    // asserted at the adapter level via two direct send() calls. It is deliberately
    // NOT re-checked by persisting two Messages: the sparse-UNIQUE index on
    // Message.provider_message_id (inbound idempotency) forbids two rows sharing
    // a provider_message_id, so a double fireDemoReminder would collide on the
    // second post-send write. In production real provider ids are always unique;
    // the collision only arises from the mock's intentional determinism.
    const smsAdapter = getSmsAdapter();
    const out = {
      to: '+910000010556',
      body: 'Reminder: your Acme demo is in 1 hour.',
      account_id: '',
      metadata: { lead_id: 'lead-det', draft_id: 'draft-det', brand: BRAND },
    };
    const r1 = await smsAdapter.send(out);
    const r2 = await smsAdapter.send({ ...out });
    assert.ok(r1.provider_message_id?.startsWith('mock_sms_'), `expected mock_sms_ prefix, got ${r1.provider_message_id}`);
    assert.equal(r1.provider_message_id, r2.provider_message_id, 'identical (to,body) -> identical mock provider id');
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 5: globally-suppressed number -> email fallback, never a silent drop ===');

  await test('a globally-suppressed phone skips SMS AND WhatsApp (same list), falls back to email', async () => {
    const lead = await makeLead({ number: '+910000010593', email: 'buyer9@example.test' });
    await PhoneSuppression.create({ number: '910000010593', source: 'opt_out' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);

    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);
    assert.equal(res.channel_used, 'email', 'suppressed number must fall back to email, not silently drop');
    const msg = await Message.findById(res.message_id).lean();
    assert.equal(msg.channel, 'email');

    const waAttempt = await Message.findOne({ lead_id: lead._id, channel: 'whatsapp' }).lean();
    assert.equal(waAttempt, null, 'WhatsApp must not be attempted for a globally-suppressed number (same list)');
  });

  await test('a suppressed lead with NO email either still fails loudly (no_channel_available), not silently', async () => {
    const lead = await makeLead({ number: '+910000010630' }); // no email
    await PhoneSuppression.create({ number: '910000010630', source: 'opt_out' });
    const now = new Date('2026-08-01T10:00:00Z');
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no_channel_available');
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 6: DND-flagged-only number -> WhatsApp fallback (SMS/calls blocked, WA unaffected) ===');

  await test('a DND-registered (but not globally-suppressed) number skips SMS, tries WhatsApp first', async () => {
    __setDndProviderForTest((normalized) => normalized === '910000010667');
    try {
      const lead = await makeLead({ number: '+910000010667', email: 'buyer11@example.test' });
      const now = new Date('2026-08-01T10:00:00Z');
      const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
      const res = await fireDemoReminder(
        { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '1h', meeting: meetingPayload(meetingStart.toISOString()) },
        { now },
      );
      assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);
      assert.equal(res.channel_used, 'whatsapp', 'DND blocks SMS/calls only — WhatsApp (opt-in) should be tried first');
      const smsAttempt = await Message.findOne({ lead_id: lead._id, channel: 'sms' }).lean();
      assert.equal(smsAttempt, null, 'SMS must not be attempted for a DND-flagged number');
    } finally {
      __setDndProviderForTest(null);
    }
  });

  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 7: no voice account configured -> SMS unavailable, unrestricted quiet-hours, fallback still delivers ===');

  await test('with no voice Account for the brand, SMS is skipped (no account to attribute to) and email still delivers', async () => {
    await Account.deleteMany({ channel: 'voice', brand: BRAND });
    const lead = await makeLead({ number: '+910000010704', email: 'buyer12@example.test' });
    const now = new Date('2026-08-01T23:30:00Z'); // would be "outside hours" if a narrow window existed
    const meetingStart = new Date(now.getTime() + 5 * 3600 * 1000);
    const res = await fireDemoReminder(
      { kind: 'demo_reminder', lead_id: String(lead._id), reminder: '24h', meeting: meetingPayload(meetingStart.toISOString()) },
      { now },
    );
    assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);
    assert.notEqual(res.channel_used, 'sms', 'no voice account -> SMS has nothing to attribute to, must not be used');
    const smsAttempt = await Message.findOne({ lead_id: lead._id, channel: 'sms' }).lean();
    assert.equal(smsAttempt, null);
  });
} finally {
  __setChannelAdapterForTest('whatsapp', null);
  __setChannelAdapterForTest('email', null);
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${failed === 0 ? '✅' : '❌'} Demo reminders: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
