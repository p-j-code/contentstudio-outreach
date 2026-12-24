/**
 * Call → demo booking / human handoff.
 *
 * Proves, entirely in mock mode with NO real API keys / no Redis:
 *
 *   Section 1 — LIVE booking reuses the EXACT existing bookSlotForLead: an
 *               interested outcome path (bookDemoForVoiceCall) produces the
 *               deterministic mock event_id ONLY bookSlotForLead mints, advances
 *               pipeline_stage → demo_booked, and fires the SAME confirmation
 *               Message (variant_label booking:meeting_confirmation) the human tap
 *               fires — reuse, not reimplementation.
 *   Section 2 — Double-booking race: two near-simultaneous interested outcomes for
 *               one lead yield at most ONE calendar event (one wins, one
 *               already_booked) via the atomic advanceLeadToDemoBooked claim.
 *   Section 3 — Pipeline advance + follow-up go through the shared code path (no
 *               parallel Lead.updateOne): the single demo_booked write site is the
 *               CAS, proven by a second attempt returning already_booked.
 *   Section 4 — callback_requested re-enqueues a follow-up call that respects the
 *               per-lead attempt-cap AND the call-window (never an immediate
 *               retry); processVoiceCallOutcome routes do_not_call → suppression.
 *   Section 5 — The Vapi function-calling webhook: get_slots / create_meeting
 *               execute the real functions; an unknown function is a safe no-op;
 *               bad args are refused; auth is the x-vapi-secret header.
 *
 * Run: node tests/unit/voice-booking-handoff.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

// The vapi-events webhook authenticates with this shared secret (Section 5).
process.env.VOICE_AGENT_WEBHOOK_SECRET = 'vapi_wh_secret';
// Keep the deterministic mock branch everywhere — no real voice provider keys.
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_AGENT_API_KEY;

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

// Express router invocation helper (same pattern as tests/unit/voice-compliance-gates.test.mjs).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) { resolved = true; resolve({ body, code }); }
    };
    const res = {
      _code: 200,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code); return this; },
      send(raw) { done(raw, this._code); return this; },
      sendStatus(code) { done(null, code); return this; },
    };
    const req = {
      method: 'POST',
      url: '/',
      path: '/',
      headers: {},
      query: {},
      body: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => (err ? reject(err) : done(null, 404)));
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { CallLog, countRecentCallsForLead } = await import('../../dist/db/models/call-log.js');
const { isPhoneSuppressed } = await import('../../dist/db/models/phone-suppression.js');
const {
  getSlotsForLead,
  bookDemoForVoiceCall,
  advanceLeadToDemoBooked,
} = await import('../../dist/conversation/booking-flow.js');
const {
  scheduleVoiceCallback,
  computeCallbackDelayMs,
  processVoiceCallOutcome,
} = await import('../../dist/outreach/voice-runner.js');
const { createVoiceWebhookRouter, buildVapiAssistantTools } = await import('../../dist/webhooks/voice.js');
// The voice webhook reuses the WA replay-dedup helper (Redis SETNX) for
// end-of-call/status events + create_meeting toolCallIds. Inject an in-memory
// fake so dedup never touches the placeholder REDIS_URL (which would hang).
const { __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');
__setWebhookRedis((() => {
  const store = new Set();
  return {
    async set(key, _v, _e, _t, mode) {
      if (mode === 'NX') {
        if (store.has(key)) return null;
        store.add(key);
        return 'OK';
      }
      store.add(key);
      return 'OK';
    },
  };
})());

let account;
async function seedAccount() {
  account = await Account.create({
    account_key: `voice-book-${Date.now()}`,
    status: 'active',
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000001',
    display_name: 'Voice Test Account',
    daily_cap: 100,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });
}
await seedAccount();

async function makeLead(opts = {}) {
  return Lead.create({
    source: 'mock',
    business_name: `Voice Book Shop ${Date.now()}-${Math.random()}`,
    pipeline_stage: opts.pipeline_stage ?? 'engaged',
    deal_weight: opts.deal_weight ?? 80,
    channels: { whatsapp: { number: opts.number ?? '+910000012850', opted_in: true } },
    engagement: { review_status: 'approved' },
  });
}

// ══════════════════════════════════════════════════════════════
// Section 1 — LIVE booking reuses the EXACT bookSlotForLead
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: live booking reuses bookSlotForLead (criterion 1 + 3) ===');

await test('bookDemoForVoiceCall returns the deterministic mock event only bookSlotForLead mints', async () => {
  const lead = await makeLead();
  const now = new Date();
  const slots = await getSlotsForLead(lead, { now, limit: 3 });
  assert.ok(slots.length >= 1, 'precondition: at least one bookable slot');
  const slot = slots[0];

  const result = await bookDemoForVoiceCall({
    lead_id: lead._id,
    account_id: account._id,
    slot,
    now,
  });

  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result)}`);
  // The mock event_id format is produced ONLY by bookSlotForLead's mock branch —
  // this proves the call site is the EXACT existing function, not a reimplementation.
  const expectedEventId = `mock_event_${String(lead._id)}_${new Date(slot.start).getTime()}`;
  assert.equal(result.event_id, expectedEventId, 'event_id must match bookSlotForLead mock format');
  assert.equal(result.mock, true, 'no OAuth in test → mock event (same mock-vs-real behavior)');
  assert.ok(result.meet_link, 'expected a mock meet_link');
});

await test('pipeline_stage advances to demo_booked + confirmation Message reuses the human follow-up shape', async () => {
  const lead = await makeLead();
  const now = new Date();
  const slots = await getSlotsForLead(lead, { now, limit: 3 });
  const result = await bookDemoForVoiceCall({ lead_id: lead._id, account_id: account._id, slot: slots[0], now });
  assert.equal(result.ok, true);

  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'demo_booked', 'pipeline_stage advanced via the shared path');

  // Same confirmation the human tap fires (sendBookingConfirmation): variant_label,
  // source, and it went through dispatchApprovedDraft (→ approval.status 'queued').
  const confirmation = await Message.findOne({ lead_id: lead._id, variant_label: 'booking:meeting_confirmation' }).lean();
  assert.ok(confirmation, 'confirmation Message should exist (WhatsApp/email follow-up fired)');
  assert.equal(confirmation.direction, 'outbound');
  assert.equal(confirmation.source, 'manual');
  assert.equal(confirmation.channel, 'whatsapp');
  assert.equal(confirmation.approval.status, 'queued', 'went through dispatchApprovedDraft, not a direct adapter call');
});

// ══════════════════════════════════════════════════════════════
// Section 2 — Double-booking / race is impossible
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: double-booking race → at most ONE event (criterion 2) ===');

await test('two near-simultaneous interested outcomes for one lead → at most ONE calendar event', async () => {
  const lead = await makeLead();
  const now = new Date();
  const slots = await getSlotsForLead(lead, { now, limit: 3 });
  assert.ok(slots.length >= 2, 'precondition: at least two distinct slots');

  // Fire two bookings concurrently, with DIFFERENT slots (the callback-vs-original
  // race). The atomic advanceLeadToDemoBooked claim must let only one create an event.
  const [a, b] = await Promise.all([
    bookDemoForVoiceCall({ lead_id: lead._id, account_id: account._id, slot: slots[0], now }),
    bookDemoForVoiceCall({ lead_id: lead._id, account_id: account._id, slot: slots[1], now }),
  ]);

  const winners = [a, b].filter((r) => r.ok);
  const losers = [a, b].filter((r) => !r.ok);
  assert.equal(winners.length, 1, `exactly one booking should win, got ${JSON.stringify([a, b])}`);
  assert.equal(losers.length, 1, 'exactly one booking should lose');
  assert.equal(losers[0].reason, 'already_booked', 'the loser must fail with already_booked');

  // At most ONE confirmation follow-up (one event) for this lead.
  const confirmations = await Message.countDocuments({ lead_id: lead._id, variant_label: 'booking:meeting_confirmation' });
  assert.equal(confirmations, 1, 'exactly one confirmation → exactly one event');
});

// ══════════════════════════════════════════════════════════════
// Section 3 — Single demo_booked write site (shared CAS)
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: shared advance is the single demo_booked write site (criterion 3) ===');

await test('advanceLeadToDemoBooked is an atomic CAS: second call returns null (already booked)', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToDemoBooked(lead._id);
  assert.ok(first, 'first advance wins');
  assert.equal(first.pipeline_stage, 'demo_booked');
  const second = await advanceLeadToDemoBooked(lead._id);
  assert.equal(second, null, 'second advance loses the CAS (no double advance)');
});

await test('a second live booking on an already-booked lead is refused (no parallel advance)', async () => {
  const lead = await makeLead();
  const now = new Date();
  const slots = await getSlotsForLead(lead, { now, limit: 3 });
  const first = await bookDemoForVoiceCall({ lead_id: lead._id, account_id: account._id, slot: slots[0], now });
  assert.equal(first.ok, true);
  const second = await bookDemoForVoiceCall({ lead_id: lead._id, account_id: account._id, slot: slots[1], now });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_booked');
});

// ══════════════════════════════════════════════════════════════
// Section 4 — callback re-enqueue respects cap + window
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: callback re-enqueue respects attempt-cap + call-window (criterion 4) ===');

await test('scheduleVoiceCallback enqueues with a non-immediate delay when under the cap', async () => {
  const lead = await makeLead();
  const res = await scheduleVoiceCallback({ lead_id: lead._id, account_id: account._id, now: new Date() });
  assert.equal(res.scheduled, true, `expected scheduled, got ${JSON.stringify(res)}`);
  assert.ok(res.delay_ms > 0, 'must not be an immediate retry');
});

await test('scheduleVoiceCallback respects the per-lead attempt cap (does not ignore it)', async () => {
  const lead = await makeLead({ number: '+910000012887' });
  // One REAL prior dial (mock:false) — countRecentCallsForLead sees it, cap=1 reached.
  await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000012887',
    status: 'completed',
    started_at: new Date(),
    mock: false,
  });
  const recent = await countRecentCallsForLead(lead._id, new Date(Date.now() - 24 * 3600 * 1000));
  assert.equal(recent, 1, 'precondition: one real call counted');

  const res = await scheduleVoiceCallback({ lead_id: lead._id, account_id: account._id, now: new Date() });
  assert.equal(res.scheduled, false, 'must not schedule when at cap');
  assert.equal(res.reason, 'per_lead_attempt_cap');
});

await test('computeCallbackDelayMs lands the re-attempt INSIDE the call-window', () => {
  const wh = { start: '10:00', end: '18:00', tz: 'Asia/Kolkata' };
  // Pick a "now" late enough that now + base(3h) is outside the window, forcing a
  // push to the next window open. 20:00 IST = 14:30 UTC.
  const now = new Date('2026-07-17T14:30:00Z');
  const delay = computeCallbackDelayMs(wh, now);
  assert.ok(delay >= 3 * 3600 * 1000, 'delay must be at least the base 3h (never immediate)');
  const fire = new Date(now.getTime() + delay);
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour12: false, hour: 'numeric', timeZone: 'Asia/Kolkata' }).format(fire).replace('24', '0'));
  assert.ok(hour >= 10 && hour < 18, `fire time must be in [10,18) IST, got hour=${hour}`);
});

await test('computeCallbackDelayMs on a 24/7 window returns the base delay unchanged', () => {
  const delay = computeCallbackDelayMs(null, new Date());
  assert.equal(delay, 3 * 3600 * 1000);
});

await test('processVoiceCallOutcome routes a callback_requested transcript → callback scheduled', async () => {
  const lead = await makeLead({ number: '+910000012924' });
  // A simulated (mock:true) connected call → does NOT consume the real attempt cap.
  const call = await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000012924',
    status: 'completed',
    transcript: 'Agent: ... Lead: abhi thoda kaam me hoon, please call back kal subah.',
    started_at: new Date(),
    mock: true,
  });
  const res = await processVoiceCallOutcome(call._id, { now: new Date() });
  assert.equal(res.routed, 'callback_scheduled', `expected callback_scheduled, got ${JSON.stringify(res)}`);
  assert.equal(res.outcome, 'callback_requested');
});

await test('processVoiceCallOutcome routes a do_not_call transcript → phone suppressed', async () => {
  const lead = await makeLead({ number: '+910000012961' });
  const call = await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000012961',
    status: 'completed',
    transcript: 'Lead: please do not call me again, number hata do.',
    started_at: new Date(),
    mock: true,
  });
  const res = await processVoiceCallOutcome(call._id, { now: new Date() });
  assert.equal(res.routed, 'suppressed', `expected suppressed, got ${JSON.stringify(res)}`);
  assert.equal(await isPhoneSuppressed('+910000012961'), true, 'number must be suppressed (one-list)');
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'do_not_contact', 'lead marked do_not_contact (all channels)');
});

// ══════════════════════════════════════════════════════════════
// Section 5 — Vapi function-calling webhook
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: Vapi function-calling webhook (criterion 5) ===');

const router = createVoiceWebhookRouter();

async function seedActiveCall(lead, vapiCallId) {
  return CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: lead.channels.whatsapp.number,
    status: 'answered',
    agent_call_id: vapiCallId,
    started_at: new Date(),
    mock: true,
  });
}

function toolCallReq(vapiCallId, toolCalls, secret = 'vapi_wh_secret') {
  return {
    url: '/vapi-events',
    path: '/vapi-events',
    headers: { 'x-vapi-secret': secret },
    body: { message: { type: 'tool-calls', call: { id: vapiCallId }, toolCalls } },
  };
}

await test('get_slots function-call returns real bookable slots', async () => {
  const lead = await makeLead({ number: '+910000012998' });
  await seedActiveCall(lead, 'vapi_call_slots');
  const { body, code } = await callRouter(router, toolCallReq('vapi_call_slots', [
    { id: 'tc1', function: { name: 'get_slots', arguments: { meeting_type: 'online_meeting' } } },
  ]));
  assert.equal(code, 200);
  assert.ok(Array.isArray(body.results), 'tool-calls response shape { results: [...] }');
  const parsed = JSON.parse(body.results[0].result);
  assert.ok(Array.isArray(parsed.slots) && parsed.slots.length >= 1, 'get_slots returns slots');
  assert.ok(parsed.slots[0].start_iso && parsed.slots[0].label, 'slot has start_iso + label');
  assert.equal(body.results[0].toolCallId, 'tc1', 'echoes the toolCallId');
});

await test('create_meeting function-call books the demo live (reuses bookDemoForVoiceCall)', async () => {
  const lead = await makeLead({ number: '+910000013035' });
  await seedActiveCall(lead, 'vapi_call_book');
  const slots = await getSlotsForLead(lead, { limit: 5 });
  const slot = slots[slots.length - 1]; // a comfortably-future slot
  const { body, code } = await callRouter(router, toolCallReq('vapi_call_book', [
    { id: 'tc2', function: { name: 'create_meeting', arguments: { start_iso: slot.start, end_iso: slot.end, meeting_type: slot.meeting_type } } },
  ]));
  assert.equal(code, 200);
  const parsed = JSON.parse(body.results[0].result);
  assert.equal(parsed.booked, true, `expected booked, got ${JSON.stringify(parsed)}`);
  assert.ok(parsed.meet_link, 'meet link returned to the agent');

  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'demo_booked', 'live booking advanced the pipeline');
  const callRow = await CallLog.findOne({ agent_call_id: 'vapi_call_book' }).lean();
  assert.ok(callRow.booking && callRow.booking.event_id, 'CallLog.booking stamped for the audit/review gate');
});

await test('an unknown function name is a safe no-op (not a crash)', async () => {
  const lead = await makeLead({ number: '+910000013072' });
  await seedActiveCall(lead, 'vapi_call_unknown');
  const { body, code } = await callRouter(router, toolCallReq('vapi_call_unknown', [
    { id: 'tc3', function: { name: 'frobnicate', arguments: {} } },
  ]));
  assert.equal(code, 200, 'still 200 — never a crash');
  const parsed = JSON.parse(body.results[0].result);
  assert.equal(parsed.error, 'unknown_function');
});

await test('create_meeting with invalid args is refused defensively (no calendar write)', async () => {
  const lead = await makeLead({ number: '+910000013109' });
  await seedActiveCall(lead, 'vapi_call_badargs');
  const { body, code } = await callRouter(router, toolCallReq('vapi_call_badargs', [
    { id: 'tc4', function: { name: 'create_meeting', arguments: { start_iso: 'not-a-date' } } },
  ]));
  assert.equal(code, 200);
  const parsed = JSON.parse(body.results[0].result);
  assert.equal(parsed.booked, false);
  assert.equal(parsed.reason, 'invalid_arguments');
  const reloaded = await Lead.findById(lead._id).lean();
  assert.notEqual(reloaded.pipeline_stage, 'demo_booked', 'bad args must not advance the pipeline');
});

await test('a function-call with a bad x-vapi-secret is rejected (auth enforced)', async () => {
  const lead = await makeLead({ number: '+910000013146' });
  await seedActiveCall(lead, 'vapi_call_auth');
  const { body } = await callRouter(router, toolCallReq('vapi_call_auth', [
    { id: 'tc5', function: { name: 'get_slots', arguments: {} } },
  ], 'WRONG_SECRET'));
  assert.equal(body.skipped, 'bad_secret', 'bad secret is rejected before any execution');
});

await test('the legacy single functionCall shape is supported (result envelope)', async () => {
  const lead = await makeLead({ number: '+910000013183' });
  await seedActiveCall(lead, 'vapi_call_legacy');
  const { body, code } = await callRouter(router, {
    url: '/vapi-events',
    path: '/vapi-events',
    headers: { 'x-vapi-secret': 'vapi_wh_secret' },
    body: { message: { type: 'function-call', call: { id: 'vapi_call_legacy' }, functionCall: { name: 'get_slots', parameters: {} } } },
  });
  assert.equal(code, 200);
  const parsed = JSON.parse(body.result); // legacy → { result } not { results }
  assert.ok(Array.isArray(parsed.slots), 'legacy functionCall returns slots');
});

await test('buildVapiAssistantTools serializes the EXISTING get_slots/create_meeting schemas', () => {
  const tools = buildVapiAssistantTools('https://example.test/webhook/voice/vapi-events');
  const names = tools.map((t) => t.function.name).sort();
  assert.deepEqual(names, ['create_meeting', 'get_slots']);
  assert.ok(tools.every((t) => t.type === 'function' && t.server.url.endsWith('/webhook/voice/vapi-events')));
  assert.ok(tools.every((t) => t.server.secret === 'vapi_wh_secret'), 'server callback authed by x-vapi-secret');
});

// ══════════════════════════════════════════════════════════════
console.log(`\n${failed === 0 ? '✅' : '❌'} Voice booking/handoff: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
