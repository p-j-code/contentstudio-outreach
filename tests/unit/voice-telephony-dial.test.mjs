/**
 * Real telephony (Exotel) + voice-agent (Vapi) integration +
 * inbound call webhook.
 *
 * Sections:
 *   1. Regression — with NO real-dial (VOICE_TELEPHONY_ / VOICE_AGENT_) env vars,
 *      send() still takes the mock branch unchanged (spot checks; the
 *      full mock surface is covered exhaustively by tests/unit/voice-adapter-mock.test.mjs).
 *   2. Real-dial request shape — all new env vars set + AI_PROVIDER_MODE!='mock';
 *      buildExotelDialRequest() builds the exact URL/headers/body, send() wires
 *      it through __setVoiceFetch, returns {ok:true, provider_message_id:<sid>},
 *      and persists CallLog.provider_call_id — no live network call.
 *   3. Provider error handling — a RestException error body → {ok:false, error},
 *      never throws.
 *   4. exotel-status webhook — form-encoded status callback updates the matching
 *      CallLog for 2+ Status values; an unrecognized value maps to 'failed'
 *      without throwing. Auth is via Authorization: Basic (moved off
 *      the ?secret= query param); a request carrying the secret only in the
 *      query string is rejected.
 *   5. vapi-events webhook — an end-of-call-report writes transcript/recording/
 *      duration/status onto the in-flight CallLog matched by customer.number;
 *      a wrong x-vapi-secret is rejected (200, row unchanged).
 *   6. Whitelist regression — the real-dial happy path (through placeCallForLead's
 *      guard chain) only succeeds under AGENT_ENV=prod (voice has no whitelist
 *      case, so it's blocked in every non-prod env — same technique as
 *      tests/unit/voice-adapter-mock.test.mjs).
 *
 * Runs under AGENT_ENV=prod (whitelist gate has no 'voice' case) with a
 * mongodb-memory-server DB. No real network call anywhere.
 *
 * Run: node tests/unit/voice-telephony-dial.test.mjs
 */

import { Buffer } from 'node:buffer';

process.env.AGENT_ENV = 'prod';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE = 'mock'; // Section 1 wants the mock branch first.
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
// superRefine: required in every non-local env
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
// superRefine: required in canary/prod

// Section 1: prove the mock branch is reached with the real-dial config ABSENT.
delete process.env.VOICE_TELEPHONY_PROVIDER;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_TELEPHONY_CALLER_ID;
delete process.env.VOICE_TELEPHONY_ACCOUNT_SID;
delete process.env.VOICE_TELEPHONY_SUBDOMAIN;
delete process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL;
delete process.env.VOICE_TELEPHONY_WEBHOOK_SECRET;
delete process.env.VOICE_AGENT_PROVIDER;
delete process.env.VOICE_AGENT_API_KEY;
delete process.env.VOICE_AGENT_PHONE_NUMBER;
delete process.env.VOICE_AGENT_ASSISTANT_ID;
delete process.env.VOICE_AGENT_WEBHOOK_SECRET;

// The real-dial env set applied for Sections 2-6.
const VOICE_ENV = {
  VOICE_TELEPHONY_PROVIDER: 'exotel',
  VOICE_TELEPHONY_API_KEY: 'tel_key',
  VOICE_TELEPHONY_API_SECRET: 'tel_secret',
  VOICE_TELEPHONY_CALLER_ID: '00000012628',
  VOICE_TELEPHONY_ACCOUNT_SID: 'acct123',
  VOICE_TELEPHONY_SUBDOMAIN: 'api.exotel.com',
  VOICE_TELEPHONY_WEBHOOK_BASE_URL: 'https://outreach.example.com',
  VOICE_TELEPHONY_WEBHOOK_SECRET: 'tel_wh_secret',
  VOICE_AGENT_PROVIDER: 'vapi',
  VOICE_AGENT_API_KEY: 'agent_key',
  VOICE_AGENT_PHONE_NUMBER: '+910000012665',
  VOICE_AGENT_ASSISTANT_ID: 'asst_123',
  VOICE_AGENT_WEBHOOK_SECRET: 'vapi_wh_secret',
};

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

function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}

// Express router invocation helper (same pattern as tests/unit/instagram-webhook.test.mjs).
// For form-urlencoded routes we pre-set req.body + req._body=true so the mounted
// express.urlencoded() middleware short-circuits (no real request stream here).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code, raw) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code, raw });
      }
    };
    const res = {
      _code: 200,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code, null); return this; },
      send(raw) { done(null, this._code, raw); return this; },
      sendStatus(code) { done(null, code, null); return this; },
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
      else done(null, 404, null);
    });
    setTimeout(() => {
      if (!resolved) reject(new Error('Router handler timed out after 8s'));
    }, 8000);
  });
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { getVoiceAdapter, __setVoiceFetch, buildExotelDialRequest, expectedExotelStatusAuthHeader } = await import('../../dist/channels/voice-adapter.js');
const { createVoiceWebhookRouter } = await import('../../dist/webhooks/voice.js');
// The voice webhook now reuses the WA replay-dedup helper (Redis SETNX). Inject
// an in-memory fake so dedup never touches the placeholder REDIS_URL (which
// would hang forever with maxRetriesPerRequest:null).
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
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { VoiceAttemptBudget } = await import('../../dist/db/models/voice-attempt-budget.js');
const { reserveVoiceAttempt } = await import('../../dist/engagement/voice-attempt-budget.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { placeCallForLead } = await import('../../dist/outreach/voice-runner.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { Types } = (await import('mongoose')).default;

const BRAND = defaultBrand();

function applyVoiceEnv() {
  for (const [k, v] of Object.entries(VOICE_ENV)) process.env[k] = v;
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();
  // outreach.voice.enabled is now authoritative over the dial path: send()
  // forces sendMock() unless it is true, regardless of isMockCall(). The real-dial
  // sections below need the flag on for sendReal() to be reached.
  config().__setAgentOverrideForTest({ outreach: { voice: { enabled: true } } });
}

async function makeVoiceAccount(key, overrides = {}) {
  return Account.create({
    account_key: key,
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
    ...overrides,
  });
}

async function makeVoiceLead(number, overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
    ...overrides,
  });
}

try {
  const adapter = getVoiceAdapter();
  await VoiceAttemptBudget.syncIndexes();

  // ============================================================
  // Section 1 — mock-branch regression (voice env absent)
  // ============================================================
  console.log('\nSection 1 — mock branch unchanged with no VOICE_* env vars');
  clearEnvCache();
  const s1LeadId = new Types.ObjectId().toString();
  const s1AccountId = new Types.ObjectId().toString();
  const s1Before = await CallLog.countDocuments({});
  const s1Res = await adapter.send({
    to: '+910000010001',
    body: 'Namaste! Acme se baat kar rahi hoon.',
    account_id: s1AccountId,
    metadata: { lead_id: s1LeadId, draft_id: 'd1', brand: BRAND },
  });
  ok('mock send returns ok', s1Res.ok, true);
  okTruthy('mock provider_message_id is a mock_call_* id', String(s1Res.provider_message_id).startsWith('mock_call_'));
  const s1After = await CallLog.countDocuments({});
  ok('exactly one CallLog row created', s1After - s1Before, 1);
  const s1Row = await CallLog.findOne({ lead_id: s1LeadId }).sort({ createdAt: -1 }).lean();
  ok('CallLog.mock is true (mock branch)', s1Row.mock, true);
  ok('mock variant_label unchanged', s1Row.variant_label, 'VOICE:mock_opener/A');
  okTruthy('no provider_call_id on a mock row', !s1Row.provider_call_id);

  // ============================================================
  // Section 2 — real-dial request shape + provider_call_id persistence
  // ============================================================
  console.log('\nSection 2 — real-dial request shape (buildExotelDialRequest + send)');
  applyVoiceEnv();

  const s2Msg = {
    to: '+910000010001',
    body: 'Namaste! Acme se baat kar rahi hoon.',
    account_id: new Types.ObjectId().toString(),
    metadata: {
      lead_id: new Types.ObjectId().toString(),
      draft_id: 'd2',
      brand: BRAND,
    },
  };
  // Transport-unit section calls the adapter directly (the real application
  // path uses placeCallForLead in Section 6), so acquire the same atomic permit
  // the runner would attach before invoking the adapter.
  const s2Permit = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: s2Msg.metadata.lead_id,
    max_attempts: 1,
    window_hours: 24,
  });
  if (!s2Permit.ok || !s2Permit.reservation) throw new Error('could not reserve s2 voice attempt');
  s2Msg.metadata.voice_attempt_authorization = {
    kind: 'reservation',
    token: s2Permit.reservation.token,
  };

  // 2a. Pure builder — deterministic assertions with a fixed call_log_id.
  const built = buildExotelDialRequest(s2Msg, 'FIXEDLOGID');
  ok('builder url is the connect.json endpoint', built.url, 'https://api.exotel.com/v1/Accounts/acct123/Calls/connect.json');
  const expectedAuth = 'Basic ' + Buffer.from('tel_key:tel_secret').toString('base64');
  ok('builder Basic auth header', built.headers.authorization, expectedAuth);
  ok('builder content-type header', built.headers['content-type'], 'application/x-www-form-urlencoded');
  const bp = new URLSearchParams(built.body);
  ok('builder From = lead digits (no +)', bp.get('From'), '910000010001');
  ok('builder To = Vapi number digits (no +)', bp.get('To'), '910000012665');
  ok('builder CallerId', bp.get('CallerId'), '00000012628');
  ok('builder Record', bp.get('Record'), 'true');
  ok('builder TimeLimit', bp.get('TimeLimit'), '180');
  ok('builder TimeOut', bp.get('TimeOut'), '30');
  ok('builder StatusCallbackEvents[0]', bp.get('StatusCallbackEvents[0]'), 'terminal');
  ok('builder StatusCallbackEvents[1]', bp.get('StatusCallbackEvents[1]'), 'answered');
  const scb = bp.get('StatusCallback');
  okTruthy('StatusCallback points at /webhook/voice/exotel-status', scb && scb.includes('@outreach.example.com/webhook/voice/exotel-status'));
  okTruthy('StatusCallback carries the shared secret via Basic-auth userinfo, not a ?secret= query param', scb && scb.includes('exotel-status:tel_wh_secret@') && !scb.includes('secret=tel_wh_secret'));
  okTruthy('StatusCallback carries our call_log_id', scb && scb.includes('call_log_id=FIXEDLOGID'));

  // 2b. send() wires it through the injected fetch + persists provider_call_id.
  let captured = null;
  __setVoiceFetch(async (url, init) => {
    captured = { url, init };
    return { ok: true, status: 200, json: async () => ({ Call: { Sid: 'CALLSID123', Status: 'in-progress' } }) };
  });
  const s2Res = await adapter.send(s2Msg);
  ok('real send returns ok', s2Res.ok, true);
  ok('provider_message_id is the call sid', s2Res.provider_message_id, 'CALLSID123');
  okTruthy('fetch was called', captured !== null);
  ok('fetch method is POST', captured?.init?.method, 'POST');
  ok('fetch url is the connect.json endpoint', captured?.url, 'https://api.exotel.com/v1/Accounts/acct123/Calls/connect.json');
  const sentParams = new URLSearchParams(captured?.init?.body ?? '');
  ok('sent From is the lead digits', sentParams.get('From'), '910000010001');
  okTruthy('sent StatusCallback carries a real call_log_id (not FIXED)', (sentParams.get('StatusCallback') ?? '').includes('call_log_id=') && !(sentParams.get('StatusCallback') ?? '').includes('FIXEDLOGID'));
  const s2Row = await CallLog.findOne({ provider_call_id: 'CALLSID123' }).lean();
  okTruthy('a CallLog row was persisted with the provider_call_id', s2Row);
  ok('persisted row is not mock', s2Row?.mock, false);
  ok('persisted row status is ringing', s2Row?.status, 'ringing');
  ok('persisted row real-dial variant_label', s2Row?.variant_label, 'VOICE:real_opener/A');
  ok('persisted row records a genuine provider attempt', s2Row?.provider_attempted, true);

  // ============================================================
  // Section 3 — provider error handling (no throw)
  // ============================================================
  console.log('\nSection 3 — provider error returns {ok:false}, never throws');
  __setVoiceFetch(async () => ({
    ok: false,
    status: 400,
    json: async () => ({ RestException: { Code: 1234, Message: 'Invalid CallerId', Status: 400 } }),
  }));
  let threw3 = false;
  let s3Res = null;
  const s3LeadId = new Types.ObjectId().toString();
  const s3Permit = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: s3LeadId,
    max_attempts: 1,
    window_hours: 24,
  });
  if (!s3Permit.ok || !s3Permit.reservation) throw new Error('could not reserve s3 voice attempt');
  try {
    s3Res = await adapter.send({
      to: '+910000012554',
      body: 'test',
      account_id: new Types.ObjectId().toString(),
      metadata: {
        lead_id: s3LeadId,
        draft_id: 'd3',
        brand: BRAND,
        voice_attempt_authorization: { kind: 'reservation', token: s3Permit.reservation.token },
      },
    });
  } catch {
    threw3 = true;
  }
  ok('provider error does NOT throw', threw3, false);
  ok('provider error → ok:false', s3Res?.ok, false);
  ok('provider error → RestException.Message surfaced', s3Res?.error, 'Invalid CallerId');
  const s3Row = await CallLog.findOne({ brand: BRAND, lead_id: s3LeadId }).lean();
  ok('provider rejection still counts as a genuine provider attempt', s3Row?.provider_attempted, true);

  // ============================================================
  // Section 4 — exotel-status webhook
  // ============================================================
  console.log('\nSection 4 — exotel-status webhook updates the CallLog by call_log_id');
  const voiceRouter = createVoiceWebhookRouter();

  async function seedQueuedRow(to) {
    return CallLog.create({
      lead_id: new Types.ObjectId(),
      account_id: new Types.ObjectId(),
      direction: 'outbound',
      to,
      status: 'queued',
      variant_label: 'VOICE:real_opener/A',
      started_at: new Date(),
      mock: false,
    });
  }

  async function postExotelStatus(callLogId, formBody, secret = 'tel_wh_secret') {
    return callRouter(voiceRouter, {
      url: '/exotel-status',
      path: '/exotel-status',
      query: { call_log_id: callLogId },
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: expectedExotelStatusAuthHeader(secret),
      },
      _body: true,
      body: formBody,
    });
  }

  // 4a. completed (via DialCallStatus) + RecordingUrl
  const rowA = await seedQueuedRow('+910000013701');
  const respA = await postExotelStatus(String(rowA._id), {
    CallSid: 'EXO_A',
    Status: 'completed',
    DialCallStatus: 'completed',
    RecordingUrl: 'https://rec.exotel.com/a.mp3',
  });
  ok('4a response 200 ok', respA.code, 200);
  const rowAAfter = await CallLog.findById(rowA._id).lean();
  ok('4a status → completed', rowAAfter.status, 'completed');
  ok('4a recording_url written', rowAAfter.recording_url, 'https://rec.exotel.com/a.mp3');
  okTruthy('4a ended_at stamped', rowAAfter.ended_at);

  // 4b. ringing (via Status, no DialCallStatus)
  const rowB = await seedQueuedRow('+910000010852');
  const respB = await postExotelStatus(String(rowB._id), { CallSid: 'EXO_B', Status: 'ringing' });
  ok('4b response 200 ok', respB.code, 200);
  const rowBAfter = await CallLog.findById(rowB._id).lean();
  ok('4b status → ringing', rowBAfter.status, 'ringing');

  // 4c. unrecognized status → 'failed', no throw
  const rowC = await seedQueuedRow('+910000013738');
  let threw4c = false;
  let respC = null;
  try {
    respC = await postExotelStatus(String(rowC._id), { CallSid: 'EXO_C', Status: 'made_up_status' });
  } catch {
    threw4c = true;
  }
  ok('4c unrecognized status does NOT throw', threw4c, false);
  ok('4c response 200 ok', respC?.code, 200);
  const rowCAfter = await CallLog.findById(rowC._id).lean();
  ok('4c unrecognized status → failed', rowCAfter.status, 'failed');

  // 4d. bad secret → skipped, row unchanged
  const rowD = await seedQueuedRow('+910000013775');
  const respD = await postExotelStatus(String(rowD._id), { CallSid: 'EXO_D', Status: 'completed' }, 'wrong-secret');
  ok('4d bad secret → 200', respD.code, 200);
  ok('4d bad secret → skipped:bad_secret', respD.body?.skipped, 'bad_secret');
  const rowDAfter = await CallLog.findById(rowD._id).lean();
  ok('4d row unchanged (still queued)', rowDAfter.status, 'queued');

  // 4e. secret carried ONLY in the (legacy) ?secret= query param, no Authorization
  // header — moved auth off the query string; this must now be
  // rejected exactly like a missing/wrong header, never accepted as a fallback.
  const rowE4 = await seedQueuedRow('+910000013812');
  const respE4 = await callRouter(voiceRouter, {
    url: '/exotel-status',
    path: '/exotel-status',
    query: { secret: 'tel_wh_secret', call_log_id: String(rowE4._id) },
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    _body: true,
    body: { CallSid: 'EXO_E4', Status: 'completed' },
  });
  ok('4e query-only secret → 200', respE4.code, 200);
  ok('4e query-only secret → skipped:bad_secret (query-string auth no longer accepted)', respE4.body?.skipped, 'bad_secret');
  const rowE4After = await CallLog.findById(rowE4._id).lean();
  ok('4e row unchanged (still queued)', rowE4After.status, 'queued');

  // ============================================================
  // Section 5 — vapi-events webhook
  // ============================================================
  console.log('\nSection 5 — vapi-events end-of-call-report writes transcript/recording/duration');

  async function seedInFlightRow(to) {
    return CallLog.create({
      lead_id: new Types.ObjectId(),
      account_id: new Types.ObjectId(),
      direction: 'outbound',
      to,
      status: 'ringing',
      variant_label: 'VOICE:real_opener/A',
      started_at: new Date(),
      mock: false,
    });
  }

  function postVapi(message, secret = 'vapi_wh_secret') {
    return callRouter(voiceRouter, {
      url: '/vapi-events',
      path: '/vapi-events',
      headers: { 'x-vapi-secret': secret },
      body: { message },
    });
  }

  // 5a. end-of-call-report matched by customer.number
  const rowE = await seedInFlightRow('+910000013849');
  const respE = await postVapi({
    type: 'end-of-call-report',
    call: { id: 'vapi_call_1', customer: { number: '+910000013849' } },
    transcript: 'Agent: Namaste...\nLead: haan bataiye',
    summary: 'Lead interested in a demo',
    endedReason: 'customer-ended-call',
    recordingUrl: 'https://rec.vapi.ai/e.mp3',
    durationSeconds: 87,
  });
  ok('5a response 200 ok', respE.code, 200);
  const rowEAfter = await CallLog.findById(rowE._id).lean();
  ok('5a transcript written', rowEAfter.transcript, 'Agent: Namaste...\nLead: haan bataiye');
  ok('5a recording_url written', rowEAfter.recording_url, 'https://rec.vapi.ai/e.mp3');
  ok('5a duration_sec written', rowEAfter.duration_sec, 87);
  ok('5a status → completed', rowEAfter.status, 'completed');
  ok('5a agent_call_id stamped', rowEAfter.agent_call_id, 'vapi_call_1');
  okTruthy('5a ended_at stamped', rowEAfter.ended_at);

  // 5b. wrong x-vapi-secret → rejected, row unchanged
  const rowF = await seedInFlightRow('+910000013886');
  const respF = await postVapi({
    type: 'end-of-call-report',
    call: { id: 'vapi_call_2', customer: { number: '+910000013886' } },
    transcript: 'should not be written',
    durationSeconds: 40,
  }, 'wrong-secret');
  ok('5b bad secret → 200', respF.code, 200);
  ok('5b bad secret → skipped:bad_secret', respF.body?.skipped, 'bad_secret');
  const rowFAfter = await CallLog.findById(rowF._id).lean();
  ok('5b row status unchanged (still ringing)', rowFAfter.status, 'ringing');
  okTruthy('5b transcript NOT written', !rowFAfter.transcript);

  // ============================================================
  // Section 6 — whitelist regression: real-dial happy path only under prod
  // ============================================================
  console.log('\nSection 6 — real-dial happy path succeeds through the guard chain under AGENT_ENV=prod');
  __setHaltConnectionForTest(makeHaltConn());
  __setVoiceFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ Call: { Sid: 'CALLSID_PROD', Status: 'in-progress' } }),
  }));
  const s6Account = await makeVoiceAccount('voice-prod-happy');
  const s6Lead = await makeVoiceLead('+910000013923');
  const s6Res = await placeCallForLead({ lead_id: s6Lead._id, account_id: s6Account._id });
  ok('real-dial placeCallForLead succeeds under prod', s6Res.ok, true);
  okTruthy('real-dial returned the provider call sid', s6Res.provider_message_id === 'CALLSID_PROD');
} finally {
  __setHaltConnectionForTest(null);
  __setVoiceFetch(globalThis.fetch);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
