/**
 * tests/unit/voice-webhook-idempotency.test.mjs 
 *
 * Voice go-live safety — inbound webhook hardening (src/webhooks/voice.ts).
 * Proves, entirely in mock mode with an in-memory fake Redis (no real network):
 *
 *   TC1 — Both secret compares are timing-safe (timingSafeEqual): a wrong secret
 *         of the SAME length is rejected (proves a real content compare, not a
 *         length check) on BOTH the Exotel Authorization-header (
 *         moved off the `?secret=` query param) and Vapi header paths;
 *         the correct secret is accepted.
 *   TC2 — end-of-call / status events dedup by provider event id (Redis SETNX):
 *         a replayed status/end-of-call event is a strict no-op.
 *   TC3 — create_meeting tool calls dedup by toolCallId: a replayed tool call
 *         never books a SECOND meeting.
 *   TC4 — Terminal-state guard: a 'completed' CallLog never regresses to an
 *         earlier state on a late/out-of-order event.
 *   TC5 — CallSid cross-check: an Exotel callback whose CallSid differs from the
 *         correlated row's provider_call_id never clobbers it.
 *   TC6 — The number+recency correlation fallback never clobbers a CallLog
 *         already carrying a DIFFERENT agent_call_id.
 *
 * Run: tsc && node tests/unit/voice-webhook-idempotency.test.mjs
 */

import '../helpers/env-preamble.mjs';

// Set BEFORE the first dynamic dist import so env() memoizes them.
process.env.VOICE_TELEPHONY_WEBHOOK_SECRET = 'tel_wh_secret';
process.env.VOICE_AGENT_WEBHOOK_SECRET = 'vapi_wh_secret';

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

// Express router invocation helper (same pattern as tests/unit/voice-telephony-dial.test.mjs).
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
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done(null, 404);
    });
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

const { defaultBrand } = await import('../../dist/config/brand.js');
const { createVoiceWebhookRouter } = await import('../../dist/webhooks/voice.js');
const { expectedExotelStatusAuthHeader } = await import('../../dist/channels/voice-adapter.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { getSlotsForLead } = await import('../../dist/conversation/booking-flow.js');
const { __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');
const { Types } = (await import('mongoose')).default;

// In-memory fake Redis so the dedup SETNX never touches the placeholder
// REDIS_URL (which would hang forever with maxRetriesPerRequest:null).
__setWebhookRedis((() => {
  const store = new Map();
  return {
    async get(key) { return store.get(key) ?? null; },
    async set(key, value, _e, _t, mode) {
      if (mode === 'NX') {
        if (store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }
      store.set(key, value);
      return 'OK';
    },
  };
})());

const BRAND = defaultBrand();
await startTestMongo();
await clearTestDb();

const router = createVoiceWebhookRouter();

const account = await Account.create({
  account_key: `voice-p6a-idem-${Date.now()}`,
  channel: 'voice',
  persona: 'brand_team',
  identifier: 'voice-caller-id',
  display_name: 'Test idem account',
  daily_cap: 80,
  status: 'active',
  brand: BRAND,
});

let leadCounter = 0;
async function makeLead(number, overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Idem Bakes ${leadCounter}`,
    pipeline_stage: 'engaged',
    deal_weight: 60,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
    ...overrides,
  });
}

async function seedRow(fields) {
  return CallLog.create({
    lead_id: new Types.ObjectId(),
    account_id: account._id,
    brand: BRAND,
    direction: 'outbound',
    to: '+910000000000',
    status: 'ringing',
    variant_label: 'VOICE:real_opener/A',
    started_at: new Date(),
    mock: true,
    ...fields,
  });
}

// moved Exotel status-callback auth off the `?secret=` query param
// (a provider would log it verbatim) and onto an Authorization: Basic header
// baked into the callback URL's userinfo — see voice-adapter.ts's
// expectedExotelStatusAuthHeader / withBasicAuthUserinfo. Mirror that here.
function postExotel(callLogId, body, secret = 'tel_wh_secret') {
  return callRouter(router, {
    url: '/exotel-status',
    path: '/exotel-status',
    query: { call_log_id: callLogId },
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: expectedExotelStatusAuthHeader(secret),
    },
    _body: true,
    body,
  });
}

function postVapi(message, secret = 'vapi_wh_secret') {
  return callRouter(router, {
    url: '/vapi-events',
    path: '/vapi-events',
    headers: { 'x-vapi-secret': secret },
    body: { message },
  });
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: timing-safe secret compares ===');

await test('exotel: a wrong SAME-LENGTH secret is rejected (real content compare)', async () => {
  const row = await seedRow({ to: '+910000011851', status: 'queued' });
  // 'tel_wh_secret'.length === 13 → craft a wrong secret of identical length.
  const wrongSameLen = 'x'.repeat('tel_wh_secret'.length);
  const { body } = await postExotel(String(row._id), { CallSid: 'SID_1', Status: 'completed' }, wrongSameLen);
  assert.equal(body.skipped, 'bad_secret', 'wrong same-length secret rejected');
  const after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'queued', 'row untouched by a bad-secret request');
});

await test('vapi: a wrong SAME-LENGTH header is rejected', async () => {
  const wrongSameLen = 'y'.repeat('vapi_wh_secret'.length);
  const { body } = await postVapi({ type: 'status-update', call: { id: 'v1' }, status: 'in-progress' }, wrongSameLen);
  assert.equal(body.skipped, 'bad_secret', 'wrong same-length header rejected');
});

await test('exotel: the correct secret is accepted', async () => {
  const row = await seedRow({ to: '+910000011888', status: 'queued' });
  const { body } = await postExotel(String(row._id), { CallSid: 'SID_2', Status: 'ringing' });
  assert.notEqual(body.skipped, 'bad_secret', 'correct secret must be accepted');
  const after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'ringing', 'correct-secret request applied');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: replayed status / end-of-call events are no-ops ===');

await test('a replayed vapi end-of-call-report is a strict no-op (dedup)', async () => {
  const row = await seedRow({ to: '+910000011925', status: 'ringing', agent_call_id: 'vapi_eoc' });
  const eoc = {
    type: 'end-of-call-report',
    call: { id: 'vapi_eoc', customer: { number: '+910000011925' } },
    endedReason: 'customer-ended-call',
    durationSeconds: 42,
  };
  const first = await postVapi(eoc);
  assert.notEqual(first.body.skipped, 'replay', 'first delivery is processed');
  let after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'completed', 'first end-of-call completed the call');

  // Simulate an out-of-order clobber attempt: manually rewind, then replay.
  await CallLog.updateOne({ _id: row._id }, { $set: { status: 'ringing' } });
  const replay = await postVapi(eoc);
  assert.equal(replay.body.skipped, 'replay', 'replay is deduped');
  after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'ringing', 'replay did NOT re-apply — true no-op');
});

await test('a replayed exotel status callback is a strict no-op (dedup)', async () => {
  const row = await seedRow({ to: '+910000011962', status: 'queued', provider_call_id: 'EXO_R' });
  const first = await postExotel(String(row._id), { CallSid: 'EXO_R', Status: 'completed' });
  assert.notEqual(first.body.skipped, 'replay');
  await CallLog.updateOne({ _id: row._id }, { $set: { status: 'ringing' } });
  const replay = await postExotel(String(row._id), { CallSid: 'EXO_R', Status: 'completed' });
  assert.equal(replay.body.skipped, 'replay', 'replayed exotel status deduped');
  const after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'ringing', 'replay did NOT re-apply');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: create_meeting deduped by toolCallId ===');

await test('a replayed create_meeting toolCallId does not book a second meeting', async () => {
  const lead = await makeLead('+910000011999');
  await seedRow({ to: '+910000011999', status: 'answered', agent_call_id: 'vapi_book', lead_id: lead._id });
  const slots = await getSlotsForLead(lead, { limit: 5 });
  assert.ok(slots.length >= 1, 'precondition: bookable slots exist');
  const slot = slots[slots.length - 1];
  const toolCall = {
    type: 'tool-calls',
    call: { id: 'vapi_book', customer: { number: '+910000011999' } },
    toolCalls: [{ id: 'tcDUP', function: { name: 'create_meeting', arguments: { start_iso: slot.start, end_iso: slot.end, meeting_type: slot.meeting_type } } }],
  };

  const first = await postVapi(toolCall);
  const firstResult = JSON.parse(first.body.results[0].result);
  assert.equal(firstResult.booked, true, `first create_meeting books, got ${JSON.stringify(firstResult)}`);
  const bookedRow = await CallLog.findOne({ agent_call_id: 'vapi_book' }).lean();
  assert.ok(bookedRow.booking?.event_id, 'booking stamped on the CallLog');
  const firstEventId = bookedRow.booking.event_id;

  const replay = await postVapi(toolCall);
  const replayResult = JSON.parse(replay.body.results[0].result);
  assert.deepEqual(replayResult, firstResult, 'replayed toolCallId returns the exact original booking result');

  const reloaded = await CallLog.findOne({ agent_call_id: 'vapi_book' }).lean();
  assert.equal(reloaded.booking.event_id, firstEventId, 'no second meeting — booking event_id unchanged');
  const bookedCount = await CallLog.countDocuments({ agent_call_id: 'vapi_book', 'booking.event_id': { $exists: true } });
  assert.equal(bookedCount, 1, 'exactly one booked CallLog');
});

await test('a failed first create_meeting replay returns the same failure, never booked:true', async () => {
  const failedCall = {
    type: 'tool-calls',
    call: { id: 'vapi_book', customer: { number: '+910000011999' } },
    toolCalls: [{
      id: 'tcFAILED',
      function: {
        name: 'create_meeting',
        arguments: { start_iso: 'not-a-date', end_iso: 'also-not-a-date' },
      },
    }],
  };
  const first = JSON.parse((await postVapi(failedCall)).body.results[0].result);
  const replay = JSON.parse((await postVapi(failedCall)).body.results[0].result);
  assert.equal(first.booked, false);
  assert.equal(first.reason, 'invalid_arguments');
  assert.deepEqual(replay, first, 'failure result is replayed exactly');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC4: terminal-state guard (no regression from completed) ===');

await test('a late status-update never regresses a completed CallLog', async () => {
  const row = await seedRow({ to: '+910000012036', status: 'completed', agent_call_id: 'vapi_term' });
  const { body } = await postVapi({
    type: 'status-update',
    call: { id: 'vapi_term', customer: { number: '+910000012036' } },
    status: 'in-progress', // maps to 'answered' — a regression from 'completed'
  });
  assert.equal(body.skipped, 'noop', 'out-of-order regression dropped → nothing to update');
  const after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'completed', 'completed row did not regress to answered');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC5: Exotel CallSid cross-check ===');

await test('an exotel callback with a mismatched CallSid never clobbers the row', async () => {
  const row = await seedRow({ to: '+910000012073', status: 'ringing', provider_call_id: 'SID_REAL' });
  const { body } = await postExotel(String(row._id), { CallSid: 'SID_OTHER', Status: 'completed' });
  assert.equal(body.skipped, 'callsid_mismatch', 'mismatched CallSid is refused');
  const after = await CallLog.findById(row._id).lean();
  assert.equal(after.status, 'ringing', 'row untouched by a foreign CallSid');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC6: correlation fallback never clobbers a bound row ===');

await test('the number+recency fallback skips a row bound to a different agent_call_id', async () => {
  const NUM = '+910000012110';
  const bound = await seedRow({ to: NUM, status: 'answered', agent_call_id: 'vapi_bound', started_at: new Date() });
  const free = await seedRow({ to: NUM, status: 'ringing', started_at: new Date(Date.now() - 60_000) });

  // A brand-new vapi call id + this number: must correlate to the UNBOUND row.
  const { body } = await postVapi({
    type: 'status-update',
    call: { id: 'vapi_new', customer: { number: NUM } },
    status: 'in-progress',
  });
  assert.notEqual(body.skipped, 'no_match', 'the unbound row is correlated');

  const boundAfter = await CallLog.findById(bound._id).lean();
  assert.equal(boundAfter.agent_call_id, 'vapi_bound', 'the DIFFERENT-bound row was not clobbered');
  assert.equal(boundAfter.status, 'answered', 'the bound row status is untouched');

  const freeAfter = await CallLog.findById(free._id).lean();
  assert.equal(freeAfter.agent_call_id, 'vapi_new', 'the unbound row got stamped with the new call id');
});

console.log(`\n${failed === 0 ? '✅' : '❌'} voice webhook idempotency: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
