/**
 * Distributed voice attempt-cap hardening.
 *
 * Proves the Mongo ledger is an atomic rolling-window semaphore, expired leases
 * self-heal, mocks consume no real-call budget, and placeCallForLead releases an
 * unused reservation when the adapter fails before any provider request.
 */

import assert from 'node:assert/strict';

process.env.AGENT_ENV = 'prod';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE = 'live';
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
for (const [key, value] of Object.entries(VOICE_ENV)) process.env[key] = value;

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const mongoose = (await import('mongoose')).default;
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { VoiceAttemptBudget } = await import('../../dist/db/models/voice-attempt-budget.js');
const { CallLog, countRecentCallsForLead } = await import('../../dist/db/models/call-log.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const {
  reserveVoiceAttempt,
  releaseVoiceAttemptReservation,
  settleVoiceAttemptReservation,
} = await import('../../dist/engagement/voice-attempt-budget.js');
const { placeCallForLead } = await import('../../dist/outreach/voice-runner.js');
const { getVoiceAdapter, __setVoiceFetch } = await import('../../dist/channels/voice-adapter.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

const BRAND = defaultBrand();
const HOUR = 3_600_000;

function haltFake() {
  return { get: async () => null, set: async () => 'OK', del: async () => 1 };
}

async function makeLead(number, brand = BRAND) {
  return Lead.create({
    source: 'manual',
    brand,
    business_name: `Voice cap ${number}`,
    pipeline_stage: 'touched',
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
  });
}

async function makeAccount(key, brand = BRAND) {
  return Account.create({
    account_key: key,
    brand,
    channel: 'voice',
    persona: 'brand_team',
    identifier: key,
    display_name: key,
    roles: [],
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

try {
  await VoiceAttemptBudget.syncIndexes();
  clearEnvCache();
  config().__setAgentOverrideForTest({
    outreach: { voice: { enabled: true, per_lead_attempt_cap: { max_attempts: 1, window_hours: 24 } } },
  });
  __setHaltConnectionForTest(haltFake());
  let providerRequests = 0;
  __setVoiceFetch(async () => {
    providerRequests += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ Call: { Sid: `SID_${providerRequests}`, Status: 'in-progress' } }),
    };
  });

  // Atomic distributed cap: exactly three of twenty simultaneous claims win.
  const concurrentLead = new mongoose.Types.ObjectId();
  const concurrent = await Promise.all(
    Array.from({ length: 20 }, () =>
      reserveVoiceAttempt({
        brand: BRAND,
        lead_id: concurrentLead,
        max_attempts: 3,
        window_hours: 24,
      }),
    ),
  );
  assert.equal(concurrent.filter((result) => result.ok).length, 3);
  assert.equal(concurrent.filter((result) => !result.ok).length, 17);

  // Lease rollback and settlement semantics.
  const rollbackLead = new mongoose.Types.ObjectId();
  const first = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollbackLead,
    max_attempts: 1,
    window_hours: 1,
  });
  assert.equal(first.ok, true);
  assert.ok(first.ok && first.reservation);
  assert.equal(await releaseVoiceAttemptReservation(first.reservation), true);
  const replacement = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollbackLead,
    max_attempts: 1,
    window_hours: 1,
  });
  assert.equal(replacement.ok, true);
  assert.ok(replacement.ok && replacement.reservation);
  assert.equal(await settleVoiceAttemptReservation(replacement.reservation), true);
  assert.equal(await releaseVoiceAttemptReservation(replacement.reservation), false);

  // Exact rolling boundary and expired-lease reclaim.
  const epoch = new Date('2026-01-01T00:00:00.000Z');
  const rollingLead = new mongoose.Types.ObjectId();
  const rolling = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollingLead,
    max_attempts: 1,
    window_hours: 1,
    now: epoch,
    lease_ms: 10,
  });
  assert.ok(rolling.ok && rolling.reservation);
  const reclaimed = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollingLead,
    max_attempts: 1,
    window_hours: 1,
    now: new Date(epoch.getTime() + 11),
    lease_ms: 10,
  });
  assert.ok(reclaimed.ok && reclaimed.reservation);
  assert.equal(await settleVoiceAttemptReservation(rolling.reservation, new Date(epoch.getTime() + 11)), false);
  assert.equal(await settleVoiceAttemptReservation(reclaimed.reservation, new Date(epoch.getTime() + 12)), true);
  const atBoundary = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollingLead,
    max_attempts: 1,
    window_hours: 1,
    now: new Date(epoch.getTime() + 12 + HOUR),
  });
  assert.equal(atBoundary.ok, false); // inclusive rolling-window boundary
  const outsideWindow = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: rollingLead,
    max_attempts: 1,
    window_hours: 1,
    now: new Date(epoch.getTime() + 13 + HOUR),
  });
  assert.equal(outsideWindow.ok, true);

  // An expired permit leaves an audit row but is explicitly pre-provider: it
  // neither calls fetch nor poisons the historical rolling-window count.
  const expiredAdapterLead = new mongoose.Types.ObjectId();
  const expiredPermit = await reserveVoiceAttempt({
    brand: BRAND,
    lead_id: expiredAdapterLead,
    max_attempts: 1,
    window_hours: 24,
    now: new Date(Date.now() - 1_000),
    lease_ms: 1,
  });
  assert.ok(expiredPermit.ok && expiredPermit.reservation);
  const beforeExpiredFetches = providerRequests;
  const expiredSend = await getVoiceAdapter().send({
    to: '+910000012702',
    body: 'expired lease test',
    account_id: new mongoose.Types.ObjectId().toString(),
    metadata: {
      lead_id: expiredAdapterLead.toString(),
      draft_id: 'expired-voice-attempt',
      brand: BRAND,
      voice_attempt_authorization: {
        kind: 'reservation',
        token: expiredPermit.reservation.token,
      },
    },
  });
  assert.equal(expiredSend.ok, false);
  assert.equal(expiredSend.error, 'voice_attempt_reservation_expired');
  assert.equal(providerRequests, beforeExpiredFetches);
  const expiredAudit = await CallLog.findOne({ brand: BRAND, lead_id: expiredAdapterLead }).lean();
  assert.equal(expiredAudit?.provider_attempted, false);
  assert.equal(await countRecentCallsForLead(expiredAdapterLead, new Date(Date.now() - HOUR), BRAND), 0);

  // Same lead id in another brand has an independent budget.
  const otherBrand = await reserveVoiceAttempt({
    brand: 'other-brand',
    lead_id: rollbackLead,
    max_attempts: 1,
    window_hours: 1,
  });
  assert.equal(otherBrand.ok, true);

  // End-to-end concurrent placeCallForLead: one provider request, one cap block.
  const dialLead = await makeLead('+910000012739');
  const dialAccount = await makeAccount('voice-atomic-dial');
  const dialResults = await Promise.all([
    placeCallForLead({ lead_id: dialLead._id, account_id: dialAccount._id, brand: BRAND }),
    placeCallForLead({ lead_id: dialLead._id, account_id: dialAccount._id, brand: BRAND }),
  ]);
  assert.equal(dialResults.filter((result) => result.ok).length, 1);
  assert.equal(dialResults.filter((result) => result.reason === 'per_lead_attempt_cap').length, 1);
  assert.equal(providerRequests, 1);

  // Missing provider config fails before fetch and releases the unused lease.
  const failureLead = await makeLead('+910000012776');
  const failureAccount = await makeAccount('voice-pre-provider-failure');
  delete process.env.VOICE_TELEPHONY_CALLER_ID;
  clearEnvCache();
  const beforeFailureFetches = providerRequests;
  const failed = await placeCallForLead({
    lead_id: failureLead._id,
    account_id: failureAccount._id,
    brand: BRAND,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'channel_adapter_error');
  assert.equal(providerRequests, beforeFailureFetches);
  const failureBudget = await VoiceAttemptBudget.findOne({ brand: BRAND, lead_id: failureLead._id }).lean();
  assert.equal(failureBudget?.attempts.length, 0);
  process.env.VOICE_TELEPHONY_CALLER_ID = VOICE_ENV.VOICE_TELEPHONY_CALLER_ID;
  clearEnvCache();

  // Mock simulations neither reserve nor inherit the real-call cap.
  process.env.AI_PROVIDER_MODE = 'mock';
  clearEnvCache();
  const mockLead = await makeLead('+910000012813');
  const mockAccount = await makeAccount('voice-mock-no-budget');
  const mockResults = await Promise.all([
    placeCallForLead({ lead_id: mockLead._id, account_id: mockAccount._id, brand: BRAND }),
    placeCallForLead({ lead_id: mockLead._id, account_id: mockAccount._id, brand: BRAND }),
  ]);
  assert.equal(mockResults.every((result) => result.ok), true);
  assert.equal(await VoiceAttemptBudget.exists({ brand: BRAND, lead_id: mockLead._id }), null);
  assert.equal(await CallLog.countDocuments({ brand: BRAND, lead_id: mockLead._id, mock: true }), 2);

  // A brand-mismatched lookup cannot borrow another tenant's lead/account.
  const brandMismatch = await placeCallForLead({
    lead_id: dialLead._id,
    account_id: dialAccount._id,
    brand: 'other-brand',
  });
  assert.equal(brandMismatch.reason, 'lead_not_found');

  console.log('voice attempt budget: all assertions passed');
} finally {
  __setVoiceFetch(globalThis.fetch);
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}
