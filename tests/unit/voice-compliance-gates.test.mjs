/**
 * Compliance, consent + suppression (India DND/TRAI): the
 * risk-critical safety floor before any real dial. Proves every gate WITHOUT a
 * real dial:
 *
 *   Section 1 — Pre-dial gate: a number that is SUPPRESSED (any source), on the
 *               DND registry, or OUTSIDE the call-time window is never dialed —
 *               placeCallForLead() (the trigger path) returns
 *               {ok:false, reason} for each, BEFORE any CallLog / Exotel / Vapi.
 *   Section 2 — A `do_not_call` voice outcome suppresses the number via the SAME
 *               suppressPhone() insert path WhatsApp opt-out uses → the number is
 *               blocked across ALL channels (proven via the WhatsApp channel
 *               selector), from ONE list, not a voice-only one.
 *   Section 3 — consent_given is persisted true ONLY when the transcript confirms
 *               the identity + recording disclosure was spoken; a connected call
 *               whose transcript lacks it → consent_given:false AND flagged for
 *               review (consent_review_required) — via the real vapi-events path.
 *   Section 4 — The existing kill-switch (isHalted / /pause) blocks a voice dial
 *               EXACTLY like it blocks WhatsApp/email — no second kill-switch.
 *   Section 5 — Daily cap AND per-lead attempt cap both hold BEFORE a dial,
 *               cheapest-first: the (cap+1)th call of the day is held, and a
 *               second attempt on the same lead within the window is held.
 *
 * Runs under AGENT_ENV=prod (voice has no whitelist case, so a non-prod env would
 * whitelist-block every dial and mask these gates — same technique the sibling
 * voice tests use) + AI_PROVIDER_MODE=mock + mongodb-memory-server.
 *
 * Run: node tests/unit/voice-compliance-gates.test.mjs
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
// superRefine: required in every non-local env
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
// superRefine: required in canary/prod
// The vapi-events webhook secret (Section 3 drives the real consent path).
process.env.VOICE_AGENT_WEBHOOK_SECRET = 'vapi_wh_secret';
// Keep the mock branch: no real voice provider keys anywhere in this file.
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_AGENT_API_KEY;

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
    router.handle(req, res, (err) => (err ? reject(err) : done(null, 404)));
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const {
  PhoneSuppression,
  isPhoneSuppressed,
  suppressPhone,
} = await import('../../dist/db/models/phone-suppression.js');
const {
  isDndRegistered,
  __setDndProviderForTest,
  transcriptConfirmsConsent,
  deriveConsentFields,
  voicePreDialCheck,
  applyVoiceComplianceOutcome,
  VOICE_OPT_OUT_SOURCE,
} = await import('../../dist/engagement/voice-compliance.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { placeCallForLead } = await import('../../dist/outreach/voice-runner.js');
const { guardSend } = await import('../../dist/engagement/whitelist-guard.js');
const { __setHaltConnectionForTest, setHalt } = await import('../../dist/engagement/halt-flag.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { createVoiceWebhookRouter } = await import('../../dist/webhooks/voice.js');

// The voice webhook now reuses the WA replay-dedup helper (Redis SETNX). Inject
// an in-memory fake so the dedup calls never touch the placeholder REDIS_URL
// (which would hang forever with maxRetriesPerRequest:null).
const { __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');
function makeFakeRedis() {
  const store = new Set();
  return {
    async set(key, _val, _ex, _ttl, mode) {
      if (mode === 'NX') {
        if (store.has(key)) return null;
        store.add(key);
        return 'OK';
      }
      store.add(key);
      return 'OK';
    },
  };
}
__setWebhookRedis(makeFakeRedis());

const haltConn = makeHaltConn();
__setHaltConnectionForTest(haltConn);

const BRAND = defaultBrand();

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
  // ============================================================
  // Section 1 — Pre-dial gate: suppression / DND / call-window each block a dial
  // ============================================================
  console.log('\nSection 1 — pre-dial gate blocks (no CallLog written) for suppression, DND, out-of-window');

  const openAccount = await makeVoiceAccount('voice-open'); // no working_hours = 24/7 in-window

  // (a) A number suppressed under ANY source is never dialed.
  const supLead = await makeVoiceLead('+910000013220');
  await suppressPhone('+910000013220', 'dnd_registry'); // any source blocks
  ok('any-source suppression is on the list', await isPhoneSuppressed('+910000013220'), true);
  let before = await CallLog.countDocuments({});
  let res = await placeCallForLead({ lead_id: supLead._id, account_id: openAccount._id });
  ok('suppressed number → ok:false', res.ok, false);
  ok('suppressed number → reason=suppressed', res.reason, 'suppressed');
  ok('suppressed number → NO CallLog written (blocked before dial)', await CallLog.countDocuments({}), before);

  // (b) A DND-registered number is never dialed (provider seam forces the flag).
  const dndLead = await makeVoiceLead('+910000013257');
  __setDndProviderForTest((n) => n === '910000013257');
  ok('isDndRegistered true via provider seam', await isDndRegistered('+910000013257'), true);
  before = await CallLog.countDocuments({});
  res = await placeCallForLead({ lead_id: dndLead._id, account_id: openAccount._id });
  ok('DND number → ok:false', res.ok, false);
  ok('DND number → reason=dnd_registered', res.reason, 'dnd_registered');
  ok('DND number → NO CallLog written (blocked before dial)', await CallLog.countDocuments({}), before);
  __setDndProviderForTest(null);
  ok('isDndRegistered default (empty config seed) → false', await isDndRegistered('+910000013257'), false);

  // (c) A number outside the account's call-time window is never dialed.
  //     working_hours 00:00–00:00 is an empty window → always out-of-hours.
  const closedAccount = await makeVoiceAccount('voice-closed', {
    working_hours: { start: '00:00', end: '00:00', tz: 'Asia/Kolkata' },
  });
  const windowLead = await makeVoiceLead('+910000013294');
  before = await CallLog.countDocuments({});
  res = await placeCallForLead({ lead_id: windowLead._id, account_id: closedAccount._id });
  ok('out-of-window → ok:false', res.ok, false);
  ok('out-of-window → reason=outside_call_window', res.reason, 'outside_call_window');
  ok('out-of-window → NO CallLog written (blocked before dial)', await CallLog.countDocuments({}), before);

  // Fail-closed: a DND provider that throws blocks the dial (never waves it through).
  __setDndProviderForTest(() => { throw new Error('registry down'); });
  ok('DND provider error → isDndRegistered fails CLOSED (true)', await isDndRegistered('+910000013331'), true);
  __setDndProviderForTest(null);

  // ============================================================
  // Section 2 — do_not_call → SAME suppression path → cross-channel block
  // ============================================================
  console.log('\nSection 2 — a do_not_call voice outcome suppresses the number across ALL channels');

  const DNC_NUMBER = '+910000013368';
  const dncLead = await makeVoiceLead(DNC_NUMBER, {
    channels: {
      whatsapp: { number: DNC_NUMBER, opted_in: true, opted_in_at: new Date() },
      email: { address: 'dnc-lead@test.com', verified: true, unsubscribed: false },
    },
    engagement: { review_status: 'approved' },
  });
  ok('number not suppressed before the outcome', await isPhoneSuppressed(DNC_NUMBER), false);

  const doNotCall = { outcome: 'do_not_call', summary: 'Asked not to be called again.', next_action: 'suppress', low_confidence: false };
  const suppressed = await applyVoiceComplianceOutcome(doNotCall, { to: DNC_NUMBER, lead_id: dncLead._id });
  ok('applyVoiceComplianceOutcome suppressed the number', suppressed, true);
  ok('number is now phone-suppressed (voice channel)', await isPhoneSuppressed(DNC_NUMBER), true);

  const supDoc = await PhoneSuppression.findOne({ number: '910000013368' }).lean();
  ok('suppression source is voice_opt_out', supDoc?.source, VOICE_OPT_OUT_SOURCE);

  // Lead-level universal gate set (same convention as the WhatsApp STOP path).
  const dncReloaded = await Lead.findById(dncLead._id).lean();
  ok('lead marked do_not_contact (universal cross-channel gate)', dncReloaded.pipeline_stage, 'do_not_contact');

  // Cross-channel: EMAIL is blocked end-to-end — executeDispatch refuses the
  // do_not_contact lead before any send (the same gate tests/unit/suppression.test.mjs proves).
  const emailAccount = await Account.create({
    account_key: 'dnc-email-account',
    channel: 'email',
    persona: 'brand_team',
    identifier: 'dnc@outreach.test',
    display_name: 'DNC Email',
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
  const dncConv = await Conversation.create({ lead_id: dncLead._id, channel: 'email', started_at: new Date() });
  const dncMsg = await Message.create({
    conversation_id: dncConv._id,
    lead_id: dncLead._id,
    account_id: emailAccount._id,
    channel: 'email',
    direction: 'outbound',
    body: 'Should never send after a voice do_not_call',
    approval: { mode: 'auto', status: 'approved' },
  });
  const emailDispatch = await executeDispatch(String(dncMsg._id));
  ok('EMAIL dispatch blocked after voice do_not_call (cross-channel)', emailDispatch.ok, false);
  ok('email dispatch reason = suppressed', emailDispatch.reason, 'suppressed');

  // Cross-channel: VOICE is blocked by the pre-dial gate (same list).
  const voiceGateAfterDnc = await voicePreDialCheck({ to: DNC_NUMBER, lead_id: dncLead._id, brand: BRAND });
  ok('VOICE pre-dial gate blocks the suppressed number', voiceGateAfterDnc.ok, false);
  ok('voice gate reason = suppressed', voiceGateAfterDnc.reason, 'suppressed');

  // Cross-channel: the SAME list blocks WhatsApp for this number.
  const waSelection = await selectOutreachChannel({
    lead: { _id: { toString: () => 'dnc' }, channels: { whatsapp: { number: DNC_NUMBER, verified: true, opted_in: true } }, enrichment_data: {} },
    brand: BRAND,
    priority: ['whatsapp'],
    used: [],
    liveAdapters: ['whatsapp'],
  });
  ok('WhatsApp selection HELD after voice do_not_call (cross-channel)', waSelection.hold, true);
  ok('WhatsApp hold reason names phone suppression', waSelection.reason, 'phone_suppressed:whatsapp');

  // A non-suppress outcome does NOT suppress.
  const interested = { outcome: 'interested', summary: 'Wants a demo.', next_action: 'schedule_callback', low_confidence: false };
  const notSuppressed = await applyVoiceComplianceOutcome(interested, { to: '+910000013405', lead_id: dncLead._id });
  ok('interested outcome does NOT suppress', notSuppressed, false);
  ok('interested number stays un-suppressed', await isPhoneSuppressed('+910000013405'), false);

  // ============================================================
  // Section 3 — consent_given derives from the transcript disclosure
  // ============================================================
  console.log('\nSection 3 — consent_given only when the transcript confirms the disclosure was spoken');

  const WITH = 'Agent: Namaste, main Acme ki AI assistant bol rahi hoon — yeh call record ho sakta hai.\nLead: haan boliye';
  const WITHOUT = 'Agent: Namaste, do minute baat kar sakte hain?\nLead: haan boliye';

  ok('transcriptConfirmsConsent(with disclosure) → true', transcriptConfirmsConsent(WITH), true);
  ok('transcriptConfirmsConsent(without disclosure) → false', transcriptConfirmsConsent(WITHOUT), false);

  const cWith = deriveConsentFields(WITH, true);
  ok('connected + disclosure → consent_given true', cWith.consent_given, true);
  ok('connected + disclosure → no review needed', cWith.consent_review_required, false);

  const cWithout = deriveConsentFields(WITHOUT, true);
  ok('connected + NO disclosure → consent_given false', cWithout.consent_given, false);
  ok('connected + NO disclosure → flagged for review', cWithout.consent_review_required, true);

  const cNoConnect = deriveConsentFields(WITH, false);
  ok('not connected → consent_given false', cNoConnect.consent_given, false);
  ok('not connected → no review flag (nobody spoke)', cNoConnect.consent_review_required, false);

  // Real path: the vapi-events end-of-call-report persists consent from the payload.
  const voiceRouter = createVoiceWebhookRouter();
  async function seedInFlight(to) {
    return CallLog.create({
      lead_id: (await makeVoiceLead(to))._id,
      account_id: openAccount._id,
      direction: 'outbound',
      to,
      status: 'ringing',
      variant_label: 'VOICE:real_opener/A',
      started_at: new Date(),
      mock: false,
    });
  }
  function postVapi(message) {
    return callRouter(voiceRouter, {
      url: '/vapi-events',
      path: '/vapi-events',
      headers: { 'x-vapi-secret': 'vapi_wh_secret' },
      body: { message },
    });
  }

  const rowMissing = await seedInFlight('+910000013442');
  await postVapi({
    type: 'end-of-call-report',
    call: { id: 'vapi_missing', customer: { number: '+910000013442' } },
    transcript: WITHOUT,
    endedReason: 'customer-ended-call',
  });
  const missingAfter = await CallLog.findById(rowMissing._id).lean();
  ok('webhook: connected call, missing disclosure → status completed', missingAfter.status, 'completed');
  ok('webhook: missing disclosure → consent_given FALSE', missingAfter.consent_given, false);
  ok('webhook: missing disclosure → consent_review_required TRUE (flagged, not silently passed)', missingAfter.consent_review_required, true);

  const rowWith = await seedInFlight('+910000013479');
  await postVapi({
    type: 'end-of-call-report',
    call: { id: 'vapi_with', customer: { number: '+910000013479' } },
    transcript: WITH,
    endedReason: 'customer-ended-call',
  });
  const withAfter = await CallLog.findById(rowWith._id).lean();
  ok('webhook: disclosure spoken → consent_given TRUE', withAfter.consent_given, true);
  ok('webhook: disclosure spoken → no review flag', withAfter.consent_review_required, false);

  // Mock adapter persists consent by the SAME rule (connected mock includes the disclosure).
  const mockLead = await makeVoiceLead('+910000013516');
  const mockRes = await placeCallForLead({ lead_id: mockLead._id, account_id: openAccount._id });
  okTruthy('mock placeCallForLead returns a result', mockRes);
  const mockRow = await CallLog.findOne({ lead_id: mockLead._id }).sort({ createdAt: -1 }).lean();
  const expectedConsent = deriveConsentFields(mockRow.transcript, mockRow.status === 'completed');
  ok('mock CallLog consent_given matches the transcript rule', mockRow.consent_given, expectedConsent.consent_given);
  ok('mock CallLog consent_review_required matches the transcript rule', mockRow.consent_review_required, expectedConsent.consent_review_required);

  // ============================================================
  // Section 4 — kill-switch (isHalted / /pause) blocks voice like WhatsApp
  // ============================================================
  console.log('\nSection 4 — the existing kill-switch blocks a voice dial exactly like WhatsApp');

  const haltLead = await makeVoiceLead('+910000013553');
  await setHalt('paused', true); // what /pause arms (global halt)

  // Same guardSend chokepoint, same result for voice AND whatsapp.
  const guardMsg = (channel) => ({
    to: '+910000013553',
    body: 'x',
    account_id: String(openAccount._id),
    metadata: { lead_id: String(haltLead._id), draft_id: 'kill-test', brand: BRAND },
  });
  const gVoice = await guardSend('t', 'voice', guardMsg('voice'));
  const gWa = await guardSend('t', 'whatsapp', guardMsg('whatsapp'));
  ok('kill-switch blocks voice at guardSend', gVoice.allowed, false);
  ok('kill-switch reason (voice) = halted', gVoice.reason, 'halted');
  ok('kill-switch blocks whatsapp at guardSend (same mechanism)', gWa.allowed, false);
  ok('kill-switch reason (whatsapp) = halted', gWa.reason, 'halted');

  // End-to-end: placeCallForLead is halted, no CallLog written.
  const beforeHalt = await CallLog.countDocuments({});
  const haltRes = await placeCallForLead({ lead_id: haltLead._id, account_id: openAccount._id });
  ok('placeCallForLead halted → ok:false', haltRes.ok, false);
  ok('placeCallForLead halted → reason=halted', haltRes.reason, 'halted');
  ok('halted → NO CallLog written', await CallLog.countDocuments({}), beforeHalt);

  await setHalt('paused', false); // /resume — lift for the remaining sections
  const gVoiceAfter = await guardSend('t', 'voice', guardMsg('voice'));
  ok('after /resume, voice guard allows again (prod)', gVoiceAfter.allowed, true);

  // ============================================================
  // Section 5 — daily cap AND per-lead attempt cap, both before a dial
  // ============================================================
  console.log('\nSection 5 — daily cap + per-lead attempt cap both hold before a dial (cheapest-first)');

  // (a) Daily cap: the (cap+1)th call of the day is held (incrementSendCounter).
  const cappedAccount = await makeVoiceAccount('voice-daily-capped', { daily_cap: 1, current_daily_count: 1 });
  const dailyLead = await makeVoiceLead('+910000013590');
  let beforeCap = await CallLog.countDocuments({});
  const dailyRes = await placeCallForLead({ lead_id: dailyLead._id, account_id: cappedAccount._id });
  ok('daily-cap-exhausted → ok:false', dailyRes.ok, false);
  ok('daily-cap-exhausted → reason=daily_cap_reached', dailyRes.reason, 'daily_cap_reached');
  ok('daily-cap-exhausted → NO CallLog written', await CallLog.countDocuments({}), beforeCap);

  // (b) Per-lead attempt cap: a prior REAL attempt in the window holds the next.
  const repeatLead = await makeVoiceLead('+910000013627');
  await CallLog.create({
    lead_id: repeatLead._id,
    brand: BRAND,
    account_id: openAccount._id,
    direction: 'outbound',
    to: '+910000013627',
    status: 'no_answer',
    variant_label: 'VOICE:real_opener/A',
    started_at: new Date(), // within the 24h window
    mock: false, // a REAL attempt — counts toward the cap
  });
  const gate = await voicePreDialCheck({ to: '+910000013627', lead_id: repeatLead._id, brand: BRAND });
  ok('per-lead gate trips after one real attempt', gate.ok, false);
  ok('per-lead gate reason = per_lead_attempt_cap', gate.reason, 'per_lead_attempt_cap');

  beforeCap = await CallLog.countDocuments({});
  const repeatRes = await placeCallForLead({ lead_id: repeatLead._id, account_id: openAccount._id });
  ok('second attempt on same lead → ok:false', repeatRes.ok, false);
  ok('second attempt → reason=per_lead_attempt_cap', repeatRes.reason, 'per_lead_attempt_cap');
  ok('per-lead cap → NO new CallLog written', await CallLog.countDocuments({}), beforeCap);

  // A mock (simulated) prior attempt does NOT consume the real-lead budget.
  const mockOnlyLead = await makeVoiceLead('+910000013664');
  await CallLog.create({
    lead_id: mockOnlyLead._id, brand: BRAND, account_id: openAccount._id, direction: 'outbound',
    to: '+910000013664', status: 'completed', variant_label: 'VOICE:mock_opener/A',
    started_at: new Date(), mock: true,
  });
  const mockGate = await voicePreDialCheck({ to: '+910000013664', lead_id: mockOnlyLead._id, brand: BRAND });
  ok('a prior MOCK attempt does not trip the per-lead cap', mockGate.ok, true);
} finally {
  __setDndProviderForTest(null);
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
