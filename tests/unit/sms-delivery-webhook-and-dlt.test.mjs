/**
 * SMS delivery-receipt webhook + DLT template registry.
 *
 * Section A — /webhook/sms/exotel-status (src/webhooks/sms.ts), mirroring
 * tests/unit/voice-webhook-idempotency.test.mjs's harness (fake in-memory Redis via
 * __setWebhookRedis, mongodb-memory-server, direct Router.handle invocation):
 *   A1 — an unauthenticated (missing/bad ?secret) receipt is dropped BEFORE any
 *        DB access (Message.findOne spy proves zero reads) and writes nothing.
 *   A2 — a valid receipt writes outreach_metadata.sms_delivery.{status,cost_inr}
 *        onto the matching outbound Message and stamps delivered_at.
 *   A3 — a replayed identical receipt is a strict no-op: skipped:'replay', no
 *        second write (updatedAt unchanged), no error, no alert of any kind.
 *   A4 — a failed-DND receipt normalizes the status and marks the Message
 *        approval.status='dispatch_failed' (mirrors whatsapp.ts handleStatus).
 *   A5 — an unknown SmsSid is a safe skipped:'no_match'.
 *   A6 — brand correlation cannot read or mutate another tenant's Message.
 *   A7 — the callback is rate-limited before authentication/body parsing.
 *
 * Section B — DLT registry refuse-gate (sms-adapter.ts sendReal), run under
 * AGENT_ENV=canary (a non-local env; adapter.send is driven directly, so no
 * guardSend/shadow interaction — the same approach as tests/unit/sms-adapter.test.mjs):
 *   B1 — a non-local real send with NO sms_template_key is REFUSED before any
 *        provider call and fires EXACTLY ONE sendToOperatorCritical alert.
 *   B2 — an UNREGISTERED key is refused the same way (one more alert).
 *   B3 — the SHIPPED registry (agent.yaml's `demo_reminder: {}`) lets the key
 *        through, dispatching under the SMS_DLT_* env trio ids (byte-identical
 *        to pre-registry behavior) — the DLT ids are traceable in the captured
 *        outbound request body.
 *   B4 — a registry entry with its own ids OVERRIDES the env trio per-field.
 *   B5 — a MOCK send is completely unaffected by the gate (no key needed).
 *   B6 — a LOCAL real-branch send is exempt from the gate (tests/unit/sms-adapter.test.mjs
 *        §4's standing contract).
 *
 * Section C — static threading checks (drift-guard style, mirrors
 * tests/unit/hygiene-sweep.test.mjs): demo-reminder-runner names the registry key,
 * executeDispatch threads it, agent.yaml registers it.
 *
 * Run: tsc && node tests/unit/sms-delivery-webhook-and-dlt.test.mjs
 */

// ---- Canary env (mirrors tests/unit/sms-whitelist-and-shadow.test.mjs's block) ----
process.env.AGENT_ENV = 'canary';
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
process.env.RAZORPAY_WEBHOOK_SECRET ||= 'stub-razorpay-webhook-secret';
// Shared Exotel webhook secret (same account/secret as voice — see sms.ts).
process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL = 'https://outreach.example.com';
process.env.VOICE_TELEPHONY_WEBHOOK_SECRET = 'sms_wh_secret';

// Everything imported DYNAMICALLY so the env block above runs first — a static
// import would be hoisted above it and dist modules validate env() at import
// time (see tests/helpers/env-preamble.mjs's doc comment for the full story).
const { readFileSync } = await import('node:fs');
const { startTestMongo, stopTestMongo } = await import('../integration/_setup.mjs');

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

// Express router invocation helper (same pattern as tests/unit/voice-webhook-idempotency.test.mjs).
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
      url: '/exotel-status',
      path: '/exotel-status',
      headers: {},
      query: {},
      body: {},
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

const { createSmsWebhookRouter } = await import('../../dist/webhooks/sms.js');
const { __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');
const { Message } = await import('../../dist/db/models/message.js');
const { getSmsAdapter, __setSmsFetch } = await import('../../dist/channels/sms-adapter.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { config } = await import('../../dist/config/loader.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { expectedExotelStatusAuthHeader } = await import('../../dist/channels/voice-adapter.js');
const { Types } = (await import('mongoose')).default;

// In-memory fake Redis so the dedup SETNX never touches the placeholder
// REDIS_URL (which would hang forever with maxRetriesPerRequest:null).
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

// Capture every critical operator alert for the whole run — Section A asserts
// zero, Section B asserts exact per-refusal counts.
const alerts = [];
__setCriticalSendFnForTest(async (brand, message) => {
  alerts.push({ brand, message });
  return true;
});

await startTestMongo();
const router = createSmsWebhookRouter();
const SECRET = 'sms_wh_secret';

function makeMessageFixture(providerId, brand = 'acme') {
  return Message.create({
    brand,
    conversation_id: new Types.ObjectId(),
    lead_id: new Types.ObjectId(),
    account_id: new Types.ObjectId(),
    channel: 'sms',
    direction: 'outbound',
    body: 'Reminder: your Acme demo is tomorrow.',
    source: 'manual',
    variant_label: 'booking:demo_reminder_24h',
    approval: { mode: 'auto', status: 'sent', original_draft: 'x' },
    provider_message_id: providerId,
    sent_at: new Date(),
  });
}

// ============================================================
console.log('\nSection A — delivery-receipt webhook (/webhook/sms/exotel-status)');
// ============================================================

const msg1 = await makeMessageFixture('sms_real_777');

// --- A1: auth rejected BEFORE any DB access ---
{
  const origFindOne = Message.findOne.bind(Message);
  let findOneCalls = 0;
  Message.findOne = (...args) => { findOneCalls++; return origFindOne(...args); };

  const noSecret = await callRouter(router, {
    body: { SmsSid: 'sms_real_777', Status: 'sent', EventId: 'ev_1', Price: '0.18' },
  });
  ok('A1: missing secret → 200 (always-2xx convention)', noSecret.code, 200);
  ok('A1: missing secret → skipped bad_secret', noSecret.body?.skipped, 'bad_secret');

  const badSecret = await callRouter(router, {
    query: { secret: 'sms_wh_secreX' }, // same length, wrong content → timing-safe compare
    body: { SmsSid: 'sms_real_777', Status: 'sent', EventId: 'ev_1', Price: '0.18' },
  });
  ok('A1: same-length wrong secret → skipped bad_secret', badSecret.body?.skipped, 'bad_secret');
  ok('A1: zero Message reads before auth passed', findOneCalls, 0);
  Message.findOne = origFindOne;

  const after = await Message.findById(msg1._id);
  ok('A1: nothing written (no sms_delivery)', after.outreach_metadata?.sms_delivery, undefined);
  ok('A1: no operator alert from auth rejection', alerts.length, 0);
}

// --- A2: valid receipt writes status + cost ---
{
  const res = await callRouter(router, {
    headers: { authorization: expectedExotelStatusAuthHeader(SECRET) },
    body: { SmsSid: 'sms_real_777', Status: 'sent', EventId: 'ev_1', Price: '0.18' },
  });
  ok('A2: valid receipt → 200 ok', res.body?.ok, true);
  ok('A2: resolved status echoed', res.body?.status, 'sent');

  const after = await Message.findById(msg1._id);
  ok('A2: sms_delivery.status written', after.outreach_metadata?.sms_delivery?.status, 'sent');
  ok('A2: sms_delivery.cost_inr written (real cost)', after.outreach_metadata?.sms_delivery?.cost_inr, 0.18);
  ok('A2: sms_delivery.event_id written', after.outreach_metadata?.sms_delivery?.event_id, 'ev_1');
  okTruthy('A2: delivered_at stamped', after.delivered_at);
}

// --- A3: replayed identical receipt is a strict no-op ---
{
  const before = await Message.findById(msg1._id);
  const res = await callRouter(router, {
    query: { secret: SECRET },
    body: { SmsSid: 'sms_real_777', Status: 'sent', EventId: 'ev_1', Price: '0.18' },
  });
  ok('A3: replay → 200 skipped replay', res.body?.skipped, 'replay');
  const after = await Message.findById(msg1._id);
  ok('A3: no duplicate write (updatedAt unchanged)',
    after.updatedAt?.getTime(), before.updatedAt?.getTime());
  ok('A3: delivered_at unchanged', after.delivered_at?.getTime(), before.delivered_at?.getTime());
  ok('A3: no alert on replay (no double-alert)', alerts.length, 0);
}

// --- A4: failed receipt → dispatch_failed ---
{
  const msg2 = await makeMessageFixture('sms_real_888');
  const res = await callRouter(router, {
    query: { secret: SECRET },
    body: { SmsSid: 'sms_real_888', Status: 'failed-dnd', EventId: 'ev_2' },
  });
  ok('A4: failed receipt → 200 ok', res.body?.ok, true);
  const after = await Message.findById(msg2._id);
  ok('A4: status normalized to failed_dnd', after.outreach_metadata?.sms_delivery?.status, 'failed_dnd');
  ok('A4: approval.status → dispatch_failed', after.approval?.status, 'dispatch_failed');
  ok('A4: no delivered_at on a failure', after.delivered_at, undefined);
}

// --- A5: unknown SmsSid is a safe no-op ---
{
  const res = await callRouter(router, {
    query: { secret: SECRET },
    body: { SmsSid: 'sms_never_sent', Status: 'sent', EventId: 'ev_3' },
  });
  ok('A5: unknown SmsSid → skipped no_match', res.body?.skipped, 'no_match');
}

// --- A6: callback brand cannot resolve or mutate another tenant's Message ---
{
  const globex = await makeMessageFixture('sms_globex_only', 'globex');
  const wrongBrand = await callRouter(router, {
    query: { brand: 'acme' },
    headers: { authorization: expectedExotelStatusAuthHeader(SECRET) },
    body: { SmsSid: 'sms_globex_only', Status: 'sent', EventId: 'ev_brand_wrong' },
  });
  ok('A6: wrong callback brand cannot match another tenant', wrongBrand.body?.skipped, 'no_match');
  let after = await Message.findById(globex._id);
  ok('A6: cross-brand Message remains untouched', after.outreach_metadata?.sms_delivery, undefined);

  const invalidBrand = await callRouter(router, {
    query: { brand: 'Globex!' },
    headers: { authorization: expectedExotelStatusAuthHeader(SECRET) },
    body: { SmsSid: 'sms_globex_only', Status: 'sent', EventId: 'ev_brand_invalid' },
  });
  ok('A6: supplied invalid brand fails closed', invalidBrand.body?.skipped, 'bad_brand');

  const rightBrand = await callRouter(router, {
    query: { brand: 'globex' },
    headers: { authorization: expectedExotelStatusAuthHeader(SECRET) },
    body: { SmsSid: 'sms_globex_only', Status: 'sent', EventId: 'ev_brand_right' },
  });
  ok('A6: matching callback brand resolves its tenant', rightBrand.body?.status, 'sent');
  after = await Message.findById(globex._id);
  ok('A6: matching tenant Message is updated', after.outreach_metadata?.sms_delivery?.status, 'sent');
}

// --- A7: fixed-window abuse floor runs before auth/body parsing ---
{
  const limitedRouter = createSmsWebhookRouter();
  let last;
  for (let i = 0; i < 121; i++) {
    last = await callRouter(limitedRouter, {
      headers: { authorization: 'Basic invalid' },
      body: { SmsSid: `unparsed_${i}`, Status: 'sent' },
    });
  }
  ok('A7: request above the per-minute burst cap → 429', last?.code, 429);
  ok('A7: stable rate_limited error', last?.body?.error, 'rate_limited');
}

// ============================================================
console.log('\nSection B — DLT template registry refuse-gate (sendReal)');
// ============================================================

const adapter = getSmsAdapter();
const OUT_MSG = {
  to: '+910000010001',
  body: 'Reminder: your Acme demo is tomorrow.',
  account_id: 'acct1',
  metadata: { lead_id: 'lead1', draft_id: 'draft1', brand: 'acme' },
};

// Real-branch env (mirrors tests/unit/sms-adapter.test.mjs) — canary + live + full trio.
process.env.AI_PROVIDER_MODE = 'live';
process.env.VOICE_TELEPHONY_ACCOUNT_SID = 'AC_test_sid';
process.env.VOICE_TELEPHONY_API_KEY = 'exotel_key';
process.env.VOICE_TELEPHONY_API_SECRET = 'exotel_secret';
process.env.SMS_DLT_SENDER_ID = 'ACMETX';
process.env.SMS_DLT_TEMPLATE_ID = 'dlt_env_template';
process.env.SMS_DLT_ENTITY_ID = 'dlt_env_entity';
clearEnvCache();

const fetchCalls = [];
__setSmsFetch(async (url, init) => {
  fetchCalls.push({ url, body: init?.body });
  return {
    ok: true,
    status: 200,
    json: async () => ({ SMSMessage: { Sid: 'sms_real_999', Status: 'queued' } }),
  };
});

// --- B1: no template_key → refused, exactly one critical alert, zero provider calls ---
{
  const res = await adapter.send({ ...OUT_MSG });
  ok('B1: refused (ok:false)', res.ok, false);
  ok('B1: reason names the missing key', res.error, 'dlt_template_key_missing');
  ok('B1: exactly ONE critical operator alert fired', alerts.length, 1);
  okTruthy('B1: alert names the DLT registry', alerts[0]?.message.includes('outreach.sms.dlt_templates'));
  ok('B1: refused BEFORE dispatch (no provider call)', fetchCalls.length, 0);
}

// --- B2: unregistered key → refused the same way ---
{
  const res = await adapter.send({ ...OUT_MSG, sms_template_key: 'nope' });
  ok('B2: refused (ok:false)', res.ok, false);
  ok('B2: reason names the unregistered key', res.error, 'dlt_template_unregistered:nope');
  ok('B2: exactly one MORE alert (2 total)', alerts.length, 2);
  ok('B2: still no provider call', fetchCalls.length, 0);
}

// --- B3: SHIPPED registry entry (demo_reminder: {}) → allowed, env-trio ids traceable ---
{
  const res = await adapter.send({ ...OUT_MSG, sms_template_key: 'demo_reminder' });
  ok('B3: registered key sends (ok:true)', res.ok, true);
  ok('B3: provider Sid returned', res.provider_message_id, 'sms_real_999');
  ok('B3: exactly one provider call', fetchCalls.length, 1);
  ok('B3: no new alert on a legitimate send', alerts.length, 2);
  const params = new URLSearchParams(fetchCalls[0].body);
  ok('B3: From = env trio sender id (byte-identical fallback)', params.get('From'), 'ACMETX');
  ok('B3: DltTemplateId traceable in outbound request', params.get('DltTemplateId'), 'dlt_env_template');
  ok('B3: DltEntityId traceable in outbound request', params.get('DltEntityId'), 'dlt_env_entity');
  ok(
    'B3: per-send callback carries canonical Basic auth + brand correlation',
    params.get('StatusCallback'),
    'https://exotel-status:sms_wh_secret@outreach.example.com/webhook/sms/exotel-status?brand=acme',
  );
}

// --- B4: registry entry ids OVERRIDE the env trio per-field ---
{
  config().__setAgentOverrideForTest({
    outreach: {
      sms: {
        dlt_templates: {
          reg_test: { sender_id: 'ASHREG', template_id: 'dlt_T_reg', entity_id: 'dlt_E_reg' },
        },
      },
    },
  });
  const res = await adapter.send({ ...OUT_MSG, sms_template_key: 'reg_test' });
  ok('B4: overlay-registered key sends (ok:true)', res.ok, true);
  ok('B4: second provider call', fetchCalls.length, 2);
  const params = new URLSearchParams(fetchCalls[1].body);
  ok('B4: From = entry sender id (overrides env)', params.get('From'), 'ASHREG');
  ok('B4: DltTemplateId = entry template id', params.get('DltTemplateId'), 'dlt_T_reg');
  ok('B4: DltEntityId = entry entity id', params.get('DltEntityId'), 'dlt_E_reg');
  ok('B4: no new alert', alerts.length, 2);
}

// --- B5: mock send completely unaffected by the gate ---
{
  process.env.AI_PROVIDER_MODE = 'mock';
  clearEnvCache();
  const res = await adapter.send({ ...OUT_MSG }); // no template_key at all
  ok('B5: mock send succeeds without any template_key', res.ok, true);
  okTruthy('B5: deterministic mock id', res.provider_message_id?.startsWith('mock_sms_'));
  ok('B5: no alert', alerts.length, 2);
  ok('B5: no provider call', fetchCalls.length, 2);
}

// --- B6: local real-branch send exempt from the gate (tests/unit/sms-adapter.test.mjs §4 contract) ---
{
  process.env.AGENT_ENV = 'local';
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();
  const res = await adapter.send({ ...OUT_MSG }); // no template_key, local + live
  ok('B6: local real-branch send is NOT gated (ok:true)', res.ok, true);
  ok('B6: dispatched to provider', fetchCalls.length, 3);
  ok('B6: no alert', alerts.length, 2);
  const params = new URLSearchParams(fetchCalls[2].body);
  ok('B6: local ungated send still carries the env trio ids', params.get('DltTemplateId'), 'dlt_env_template');
  process.env.AGENT_ENV = 'canary';
  process.env.AI_PROVIDER_MODE = 'mock';
  clearEnvCache();
}

// ============================================================
console.log('\nSection C — static threading checks (drift guards)');
// ============================================================
{
  const runner = readFileSync('src/outreach/demo-reminder-runner.ts', 'utf8');
  okTruthy(
    "C1: demo-reminder-runner names the registry key (sms_template_key: 'demo_reminder')",
    runner.includes("sms_template_key: 'demo_reminder'"),
  );
  const orch = readFileSync('src/conversation/orchestrator.ts', 'utf8');
  okTruthy(
    'C2: executeDispatch threads outreach_metadata.sms_template_key into the OutboundMessage',
    orch.includes('sms_template_key: outreachMeta.sms_template_key'),
  );
  const yaml = readFileSync('config/agent.yaml', 'utf8');
  okTruthy(
    'C3: base agent.yaml registers demo_reminder in outreach.sms.dlt_templates',
    /dlt_templates:\s*\n\s+demo_reminder: \{\}/.test(yaml),
  );
}

// ---- teardown ----
__setSmsFetch(fetch);
__setCriticalSendFnForTest(null);
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
