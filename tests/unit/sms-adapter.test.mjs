/**
 * SMS channel adapter (DLT-registered, Exotel).
 *
 * Proves, with NO real telephony network code anywhere in this file:
 *
 *   Section 1 — getChannelAdapter('sms') is registered (all ChannelAdapter
 *               methods present, singleton instance).
 *   Section 2 — Mock-mode send: deterministic (same to+body -> same
 *               provider_message_id), zero network calls (no Exotel/DLT env
 *               vars set anywhere in this file).
 *   Section 3 — Real-branch request shape (pure buildExotelSmsRequest, no live
 *               network) — DLT entity/template ids + auth header + body shape.
 *   Section 4 — Real-branch send(), wired through the __setSmsFetch seam
 *               (still no real network) — success + provider error paths.
 *   Section 5 — canSend() phone validation.
 *
 * Runs under AGENT_ENV=prod (the whitelist gate's isContactAllowed() has no
 * 'sms' case, so an unlisted channel is always whitelist-blocked outside prod
 * — same established technique as tests/unit/voice-adapter-mock.test.mjs) with
 * AI_PROVIDER_MODE=mock (forces the deterministic mock branch by default).
 *
 * Run: node tests/unit/sms-adapter.test.mjs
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
process.env.RAZORPAY_WEBHOOK_SECRET ||= 'stub-razorpay-webhook-secret';
// superRefine: required in canary/prod
// Explicitly unset — proves the mock branch never needs a real provider key.
delete process.env.VOICE_TELEPHONY_PROVIDER;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_TELEPHONY_ACCOUNT_SID;
delete process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL;
delete process.env.VOICE_TELEPHONY_WEBHOOK_SECRET;
delete process.env.SMS_DLT_SENDER_ID;
delete process.env.SMS_DLT_TEMPLATE_ID;
delete process.env.SMS_DLT_ENTITY_ID;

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

const { getChannelAdapter } = await import('../../dist/channels/registry.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const {
  buildExotelSmsRequest,
  __setSmsFetch,
} = await import('../../dist/channels/sms-adapter.js');

// ============================================================
// Section 1 — Registry
// ============================================================
console.log('\nSection 1 — registry registers an sms adapter');
const adapter = getChannelAdapter('sms');
ok('adapter.kind is sms', adapter.kind, 'sms');
ok('adapter.send is a function', typeof adapter.send, 'function');
ok('adapter.canSend is a function', typeof adapter.canSend, 'function');
ok('adapter.onInbound is a function', typeof adapter.onInbound, 'function');
ok('getChannelAdapter is a singleton (same instance twice)', getChannelAdapter('sms'), adapter);

// ============================================================
// Section 2 — Mock-mode send: deterministic, zero network
// ============================================================
console.log('\nSection 2 — mock-mode send: deterministic, zero network calls');

ok('AI_PROVIDER_MODE is mock (precondition)', process.env.AI_PROVIDER_MODE, 'mock');
ok('VOICE_TELEPHONY_API_KEY unset (precondition)', process.env.VOICE_TELEPHONY_API_KEY, undefined);
ok('SMS_DLT_TEMPLATE_ID unset (precondition)', process.env.SMS_DLT_TEMPLATE_ID, undefined);

const msgA = {
  to: '+910000010001',
  body: 'Reminder: your Acme demo is tomorrow.',
  account_id: 'acct1',
  metadata: { lead_id: 'lead1', draft_id: 'draft1', brand: 'acme' },
};

const res1 = await adapter.send(msgA);
ok('mock send returns ok', res1.ok, true);
okTruthy('mock send returns a provider_message_id', res1.provider_message_id);
okTruthy('mock provider_message_id is prefixed mock_sms_', res1.provider_message_id?.startsWith('mock_sms_'));

const res2 = await adapter.send(msgA);
ok('same (to, body) -> same provider_message_id (deterministic)', res2.provider_message_id, res1.provider_message_id);

const res3 = await adapter.send({ ...msgA, body: 'A different reminder body' });
ok('a different body -> a different provider_message_id', res3.provider_message_id !== res1.provider_message_id, true);

// ============================================================
// Section 3 — real-branch request shape (pure function, no live network)
// ============================================================
console.log('\nSection 3 — real-branch Exotel SMS request shape (pure, no live network)');

process.env.VOICE_TELEPHONY_ACCOUNT_SID = 'AC_test_sid';
process.env.VOICE_TELEPHONY_API_KEY = 'exotel_key';
process.env.VOICE_TELEPHONY_API_SECRET = 'exotel_secret';
process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL = 'https://outreach.example.com';
process.env.VOICE_TELEPHONY_WEBHOOK_SECRET = 'sms_callback_secret';
process.env.SMS_DLT_SENDER_ID = 'ACMETX';
process.env.SMS_DLT_TEMPLATE_ID = 'dlt_template_123';
process.env.SMS_DLT_ENTITY_ID = 'dlt_entity_456';
clearEnvCache();

const req = buildExotelSmsRequest(msgA);
ok('url targets Sms/send.json under the account sid', req.url, 'https://api.exotel.com/v1/Accounts/AC_test_sid/Sms/send.json');
const expectedAuth = 'Basic ' + Buffer.from('exotel_key:exotel_secret').toString('base64');
ok('authorization header is HTTP Basic (API_KEY:API_SECRET)', req.headers.authorization, expectedAuth);
ok('content-type is form-urlencoded', req.headers['content-type'], 'application/x-www-form-urlencoded');

const bodyParams = new URLSearchParams(req.body);
ok('From is the DLT sender id', bodyParams.get('From'), 'ACMETX');
ok('To is digits-only (no +)', bodyParams.get('To'), '910000010001');
ok('Body carries the message text', bodyParams.get('Body'), msgA.body);
ok('DltEntityId is set', bodyParams.get('DltEntityId'), 'dlt_entity_456');
ok('DltTemplateId is set', bodyParams.get('DltTemplateId'), 'dlt_template_123');
ok(
  'StatusCallback carries canonical Basic auth and the originating brand',
  bodyParams.get('StatusCallback'),
  'https://exotel-status:sms_callback_secret@outreach.example.com/webhook/sms/exotel-status?brand=acme',
);

delete process.env.VOICE_TELEPHONY_ACCOUNT_SID;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL;
delete process.env.VOICE_TELEPHONY_WEBHOOK_SECRET;
delete process.env.SMS_DLT_SENDER_ID;
delete process.env.SMS_DLT_TEMPLATE_ID;
delete process.env.SMS_DLT_ENTITY_ID;
clearEnvCache();

// ============================================================
// Section 4 — real-branch send(), via the fetch seam (still no live network)
// ============================================================
console.log('\nSection 4 — real-branch send() wired through __setSmsFetch (no live network)');

process.env.AI_PROVIDER_MODE = 'live';
process.env.VOICE_TELEPHONY_ACCOUNT_SID = 'AC_test_sid';
process.env.VOICE_TELEPHONY_API_KEY = 'exotel_key';
process.env.VOICE_TELEPHONY_API_SECRET = 'exotel_secret';
process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL = 'https://outreach.example.com';
process.env.VOICE_TELEPHONY_WEBHOOK_SECRET = 'sms_callback_secret';
process.env.SMS_DLT_SENDER_ID = 'ACMETX';
process.env.SMS_DLT_TEMPLATE_ID = 'dlt_template_123';
process.env.SMS_DLT_ENTITY_ID = 'dlt_entity_456';
clearEnvCache();

let capturedUrl;
__setSmsFetch(async (url) => {
  capturedUrl = url;
  return {
    ok: true,
    status: 200,
    json: async () => ({ SMSMessage: { Sid: 'sms_real_123', Status: 'queued' } }),
  };
});

// every non-local real send must name a registered DLT template key
// (sendReal's TRAI/DLT refuse-gate). Use the SHIPPED registry entry
// (outreach.sms.dlt_templates.demo_reminder, which falls back to the SMS_DLT_*
// env trio set above — byte-identical request to pre-169). The refuse-gate
// itself is covered by tests/unit/sms-delivery-webhook-and-dlt.test.mjs Section B.
const msgReal = { ...msgA, sms_template_key: 'demo_reminder' };
const realRes = await adapter.send(msgReal);
ok('captured the real Exotel URL', capturedUrl, 'https://api.exotel.com/v1/Accounts/AC_test_sid/Sms/send.json');
ok('real send returns ok', realRes.ok, true);
ok('real send returns the provider Sid', realRes.provider_message_id, 'sms_real_123');

__setSmsFetch(async () => ({
  ok: false,
  status: 400,
  json: async () => ({ RestException: { Code: 400, Message: 'invalid sender id', Status: 400 } }),
}));
const errRes = await adapter.send(msgReal);
ok('a provider error response returns ok:false (never throws)', errRes.ok, false);
ok('error message is surfaced', errRes.error, 'invalid sender id');

__setSmsFetch(fetch);
delete process.env.VOICE_TELEPHONY_ACCOUNT_SID;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_TELEPHONY_WEBHOOK_BASE_URL;
delete process.env.VOICE_TELEPHONY_WEBHOOK_SECRET;
delete process.env.SMS_DLT_SENDER_ID;
delete process.env.SMS_DLT_TEMPLATE_ID;
delete process.env.SMS_DLT_ENTITY_ID;
clearEnvCache();

const missingCfgRes = await adapter.send(msgA);
ok('live mode with missing credentials fails closed', missingCfgRes.ok, false);
okTruthy('missing credential names are surfaced', missingCfgRes.error?.startsWith('sms_config_missing:'));

process.env.AI_PROVIDER_MODE = 'mock';
clearEnvCache();
const resetMockRes = await adapter.send(msgA);
ok('explicit mock mode restores deterministic simulation', resetMockRes.provider_message_id, res1.provider_message_id);

// ============================================================
// Section 5 — canSend() phone validation
// ============================================================
console.log('\nSection 5 — canSend() phone validation');

const validRes = await adapter.canSend('+910000010001');
ok('a valid E.164 number is accepted', validRes.ok, true);

const shortRes = await adapter.canSend('12345');
ok('a too-short number is rejected', shortRes.ok, false);
ok('rejection reason is invalid_phone', shortRes.reason, 'invalid_phone');

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
