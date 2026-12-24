/**
 * Voice warm-transfer-to-human handoff.
 *
 * Proves, entirely in mock mode with NO real API keys / no Redis:
 *
 *   - processVoiceCallOutcome fires exactly ONE Telegram alert (via
 *     sendToOperator -> notify(), verified through a sendMessage spy — no real
 *     Telegram call) and returns routed:'transferred' when:
 *       (a) the extracted outcome's next_action is 'transfer_to_human'.
 *       (b) the outcome is a bare 'interested' with no live booking on the call.
 *   - a demo_booked outcome does NOT trigger the alert path (its confirmation
 *     is already a separate message — no double-alert).
 *   - a replayed/duplicate call to processVoiceCallOutcome for the SAME
 *     CallLog never fires a second alert (CAS-before-side-effect, mirroring
 *     health-detector.ts's at-risk alert discipline).
 *
 * Run: tsc && node tests/unit/voice-warm-transfer.test.mjs
 */

// ── Env setup — MUST be before any project module import (mirrors
// tests/unit/onboarding-at-risk.test.mjs: DISABLE_TELEGRAM_SEND deliberately left unset
// so notify() reaches the sendMessage spy instead of being short-circuited). ──
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.TELEGRAM_ALLOWED_CHAT_IDS = 'SHARED_CHAT';
delete process.env.TELEGRAM_DEFAULT_CHAT_ID;
delete process.env.DISABLE_TELEGRAM_SEND;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_AGENT_API_KEY;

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

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { processVoiceCallOutcome } = await import('../../dist/outreach/voice-runner.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();

// Spy: capture (chatId, message) the moment notify() hands off to Telegram —
// same technique as tests/unit/onboarding-at-risk.test.mjs.
const tg = bot();
const sentAlerts = [];
tg.telegram.sendMessage = async (chatId, message) => {
  sentAlerts.push({ chatId, message });
  return {};
};

await startTestMongo();
await clearTestDb();

const account = await Account.create({
  account_key: `voice-transfer-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000098',
  display_name: 'Voice Transfer Test Account',
  daily_cap: 100,
  status: 'active',
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Transfer Bakes ${leadCounter}`,
    owner_name: 'Rakesh Mehta',
    pipeline_stage: 'engaged',
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

async function makeCall(lead, callOutcome, extra = {}) {
  return CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    brand: BRAND,
    direction: 'outbound',
    to: lead.channels.whatsapp.number,
    status: 'completed',
    started_at: new Date(),
    mock: true,
    call_outcome: callOutcome,
    ...extra,
  });
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== (a) next_action transfer_to_human fires the alert ===');

await test('transfer_to_human next_action → exactly one alert, routed:transferred', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'not_now',
    summary: 'Lead asked to speak with a real person about pricing.',
    next_action: 'transfer_to_human',
    low_confidence: false,
  });

  const alertsBefore = sentAlerts.length;
  const res = await processVoiceCallOutcome(call._id);
  assert.equal(res.routed, 'transferred', `expected transferred, got ${JSON.stringify(res)}`);
  assert.equal(res.outcome, 'not_now');
  assert.equal(sentAlerts.length, alertsBefore + 1, 'exactly one alert fired');

  const alert = sentAlerts[sentAlerts.length - 1];
  assert.ok(alert.message.includes('Transfer Bakes 1'), 'alert includes lead business name');
  assert.ok(alert.message.includes(lead.channels.whatsapp.number), 'alert includes lead phone');
  assert.ok(alert.message.includes('speak with a real person'), 'alert includes call summary');
  assert.ok(/call back|call.*personally/i.test(alert.message), 'alert includes a clear call-to-action');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== (b) bare interested-with-no-booking fires the alert ===');

await test('interested outcome with no live booking on the call → alert + routed:transferred', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'interested',
    summary: 'Lead is interested, wants to move forward.',
    next_action: 'schedule_callback',
    low_confidence: false,
  });
  // Precondition: no live booking on this CallLog.
  const reloaded = await CallLog.findById(call._id).lean();
  assert.equal(reloaded.booking, undefined, 'precondition: no booking stamped on this call');

  const alertsBefore = sentAlerts.length;
  const res = await processVoiceCallOutcome(call._id);
  assert.equal(res.routed, 'transferred', `expected transferred, got ${JSON.stringify(res)}`);
  assert.equal(res.outcome, 'interested');
  assert.equal(sentAlerts.length, alertsBefore + 1, 'exactly one alert fired');
});

await test('interested outcome WITH a live booking on the call does NOT fire the transfer alert', async () => {
  const lead = await makeLead();
  const call = await makeCall(
    lead,
    {
      outcome: 'interested',
      summary: 'Lead is interested and we already booked a demo live.',
      next_action: 'schedule_callback',
      low_confidence: false,
    },
    { booking: { event_id: `mock_event_${String(lead._id)}_123`, meeting_type: 'online_meeting', mock: true } },
  );

  const alertsBefore = sentAlerts.length;
  const res = await processVoiceCallOutcome(call._id);
  assert.notEqual(res.routed, 'transferred', `must not route as transferred when a live booking exists, got ${JSON.stringify(res)}`);
  assert.equal(sentAlerts.length, alertsBefore, 'no alert fired — booking already happened');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== (c) demo_booked does NOT double-alert ===');

await test('demo_booked outcome does not trigger the warm-transfer alert path', async () => {
  const lead = await makeLead();
  const call = await makeCall(
    lead,
    {
      outcome: 'demo_booked',
      summary: 'Demo booked for Friday 4pm.',
      next_action: 'book_demo',
      low_confidence: false,
    },
    { booking: { event_id: `mock_event_${String(lead._id)}_456`, meeting_type: 'online_meeting', mock: true } },
  );

  const alertsBefore = sentAlerts.length;
  const res = await processVoiceCallOutcome(call._id);
  assert.notEqual(res.routed, 'transferred', `demo_booked must never route as transferred, got ${JSON.stringify(res)}`);
  assert.equal(sentAlerts.length, alertsBefore, 'no alert fired for a demo_booked outcome');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== (d) replayed/duplicate outcome never double-alerts ===');

await test('a second processVoiceCallOutcome call for the SAME CallLog does not fire a second alert', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'not_now',
    summary: 'Lead asked to speak with a real person.',
    next_action: 'transfer_to_human',
    low_confidence: false,
  });

  const first = await processVoiceCallOutcome(call._id);
  assert.equal(first.routed, 'transferred');
  const alertsAfterFirst = sentAlerts.length;

  const second = await processVoiceCallOutcome(call._id);
  assert.notEqual(second.routed, 'transferred', 'a replayed call must not re-fire the transfer route');
  assert.equal(sentAlerts.length, alertsAfterFirst, 'no second Telegram alert for the same CallLog');

  const reloaded = await CallLog.findById(call._id).lean();
  assert.equal(reloaded.call_outcome.transfer_alerted, true, 'CAS flag persisted after the winning claim');
});

// ══════════════════════════════════════════════════════════════
console.log(`\n${failed === 0 ? '✅' : '❌'} Voice warm-transfer handoff: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
