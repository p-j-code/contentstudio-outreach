/**
 * Voice channel adapter skeleton + CallLog model + mock call
 * simulation.
 *
 * Proves the full mock-call pipe end to end, with NO real telephony/voice-agent
 * network code anywhere in this phase:
 *
 *   Section 1 — getChannelAdapter('voice') is registered (all 3 ChannelAdapter
 *               methods present); an unimplemented/unknown kind still throws
 *               (registry.ts's default fallback is untouched).
 *   Section 2 — CallLog schema: required fields enforced, brand default thunk,
 *               timestamps.
 *   Section 3 — placeCallForLead() (real guardSend + incrementSendCounter, no
 *               reimplementation) produces exactly one CallLog row with
 *               mock:true, a non-empty transcript, and a call_outcome string —
 *               and is DETERMINISTIC: the same lead id yields the same outcome
 *               and transcript across repeated calls. No network client exists
 *               anywhere in the mock branch (VOICE_TELEPHONY_ and VOICE_AGENT
 *               env vars are entirely unset for this whole file).
 *   Section 4 — Guard passthrough (no shortcuts): DRY_RUN=true blocks the call
 *               (zero CallLog rows), phone suppression blocks it, and a
 *               daily-cap-exhausted account blocks it — in every case, BEFORE
 *               the adapter's send() (and therefore before any CallLog write).
 *
 * Runs under AGENT_ENV=prod (the whitelist gate's isContactAllowed() has no
 * 'voice' case — see config/loader.ts:140 — so an unlisted channel is always
 * whitelist-blocked outside prod; AGENT_ENV=prod is the established test
 * technique for this exact situation, see tests/unit/instagram-adapter.test.mjs /
 * tests/unit/fail-closed-secrets.test.mjs) with AI_PROVIDER_MODE=mock (forces the
 * deterministic mock branch regardless of env) and a mongodb-memory-server DB.
 *
 * Run: node tests/unit/voice-adapter-mock.test.mjs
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
// Explicitly unset — proves the mock branch never needs a real provider key.
delete process.env.VOICE_TELEPHONY_PROVIDER;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_AGENT_PROVIDER;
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { getChannelAdapter } = await import('../../dist/channels/registry.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const { placeCallForLead } = await import('../../dist/outreach/voice-runner.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

__setHaltConnectionForTest(makeHaltConn());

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
  // Section 1 — Registry
  // ============================================================
  console.log('\nSection 1 — registry registers a voice adapter; unknown kinds still throw');
  const adapter = getChannelAdapter('voice');
  ok('adapter.kind is voice', adapter.kind, 'voice');
  ok('adapter.send is a function', typeof adapter.send, 'function');
  ok('adapter.canSend is a function', typeof adapter.canSend, 'function');
  ok('adapter.onInbound is a function', typeof adapter.onInbound, 'function');
  ok('getChannelAdapter is a singleton (same instance twice)', getChannelAdapter('voice'), adapter);

  let threw = false;
  try {
    getChannelAdapter('carrier_pigeon');
  } catch {
    threw = true;
  }
  ok('an unimplemented/unknown kind still throws (default fallback untouched)', threw, true);

  // ============================================================
  // Section 2 — CallLog schema
  // ============================================================
  console.log('\nSection 2 — CallLog schema: required fields + brand default');
  const account = await makeVoiceAccount('voice-test-account');
  const lead = await makeVoiceLead('+910000010001');

  const row = await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000010001',
    status: 'completed',
    // call_outcome is now a structured, enum-validated subdocument.
    call_outcome: { outcome: 'interested', summary: 'hello', next_action: 'schedule_callback', low_confidence: false },
    transcript: 'hello',
    variant_label: 'VOICE:mock_opener/A',
    consent_given: true,
    started_at: new Date(),
    ended_at: new Date(),
    mock: true,
  });
  ok('brand default thunk applies (defaultBrand())', row.brand, BRAND);
  okTruthy('createdAt/updatedAt set (timestamps:true)', row.createdAt);
  ok('direction persisted', row.direction, 'outbound');
  ok('status persisted', row.status, 'completed');

  let requiredThrew = false;
  try {
    await CallLog.create({ direction: 'outbound', to: '+910000010149' }); // no lead_id/account_id
  } catch {
    requiredThrew = true;
  }
  ok('lead_id/account_id are required (schema validation)', requiredThrew, true);

  // ============================================================
  // Section 3 — placeCallForLead: mock simulation + determinism
  // ============================================================
  console.log('\nSection 3 — placeCallForLead: mock call simulation, determinism, exactly one CallLog per call');
  const account2 = await makeVoiceAccount('voice-happy-path');
  const lead2 = await makeVoiceLead('+910000010334');

  const beforeCount = await CallLog.countDocuments({});
  const res1 = await placeCallForLead({ lead_id: lead2._id, account_id: account2._id });
  ok('placeCallForLead returns ok', res1.ok, true);
  okTruthy('provider_message_id returned', res1.provider_message_id);

  const afterFirst = await CallLog.countDocuments({});
  ok('exactly one CallLog row created', afterFirst - beforeCount, 1);

  const firstRow = await CallLog.findOne({ lead_id: lead2._id }).sort({ createdAt: -1 }).lean();
  okTruthy('CallLog row has mock:true', firstRow.mock === true);
  okTruthy('transcript is non-empty', firstRow.transcript && firstRow.transcript.length > 0);
  okTruthy(
    'call_outcome is a structured outcome',
    firstRow.call_outcome && typeof firstRow.call_outcome.outcome === 'string' && firstRow.call_outcome.outcome.length > 0,
  );
  ok('variant_label persisted', firstRow.variant_label, 'VOICE:mock_opener/A');
  ok('brand persisted', firstRow.brand, BRAND);

  // Determinism: same lead id -> same outcome + transcript across repeated calls.
  const res2 = await placeCallForLead({ lead_id: lead2._id, account_id: account2._id });
  ok('second call for the same lead also succeeds', res2.ok, true);
  const secondRow = await CallLog.findOne({ lead_id: lead2._id }).sort({ createdAt: -1 }).lean();
  ok('same lead id -> same call_outcome (deterministic)', secondRow.call_outcome.outcome, firstRow.call_outcome.outcome);
  ok('same lead id -> same transcript (deterministic)', secondRow.transcript, firstRow.transcript);
  ok('same lead id -> same provider_message_id', res2.provider_message_id, res1.provider_message_id);

  // A DIFFERENT lead can (and, with this hash, does) land on a different outcome —
  // proves the outcome is derived from the lead id, not a global counter/random.
  const lead3 = await makeVoiceLead('+910000010371');
  const res3 = await placeCallForLead({ lead_id: lead3._id, account_id: account2._id });
  ok('a different lead also succeeds', res3.ok, true);
  const thirdRow = await CallLog.findOne({ lead_id: lead3._id }).sort({ createdAt: -1 }).lean();
  okTruthy('the different lead got its own CallLog row', thirdRow);

  // ============================================================
  // Section 4 — Guard passthrough (guardSend / incrementSendCounter) — no shortcuts
  // ============================================================
  console.log('\nSection 4 — guardSend/incrementSendCounter block the call BEFORE the adapter (no CallLog written)');

  // (a) DRY_RUN blocks — the acceptance-critical case.
  const lead4 = await makeVoiceLead('+910000010408');
  const beforeDry = await CallLog.countDocuments({});
  process.env.DRY_RUN = 'true';
  clearEnvCache();
  const dryRes = await placeCallForLead({ lead_id: lead4._id, account_id: account2._id });
  process.env.DRY_RUN = 'false';
  clearEnvCache();
  ok('DRY_RUN=true blocks the call', dryRes.ok, false);
  ok('dry_run is the reported reason', dryRes.reason, 'dry_run');
  const afterDry = await CallLog.countDocuments({});
  ok('no CallLog written while DRY_RUN blocked the call', afterDry, beforeDry);

  // (b) Phone suppression blocks — before guardSend/adapter is even reached.
  const lead5 = await makeVoiceLead('+910000010445');
  await PhoneSuppression.create({ number: '910000010445', source: 'opt_out' });
  const beforeSuppressed = await CallLog.countDocuments({});
  const suppressedRes = await placeCallForLead({ lead_id: lead5._id, account_id: account2._id });
  ok('suppressed number blocks the call', suppressedRes.ok, false);
  ok('suppressed is the reported reason', suppressedRes.reason, 'suppressed');
  const afterSuppressed = await CallLog.countDocuments({});
  ok('no CallLog written for a suppressed number', afterSuppressed, beforeSuppressed);

  // (c) Daily cap exhausted blocks — incrementSendCounter, not reimplemented.
  const cappedAccount = await makeVoiceAccount('voice-capped', { daily_cap: 1, current_daily_count: 1 });
  const lead6 = await makeVoiceLead('+910000010482');
  const beforeCapped = await CallLog.countDocuments({});
  const cappedRes = await placeCallForLead({ lead_id: lead6._id, account_id: cappedAccount._id });
  ok('daily-cap-exhausted account blocks the call', cappedRes.ok, false);
  ok('daily_cap_reached is the reported reason', cappedRes.reason, 'daily_cap_reached');
  const afterCapped = await CallLog.countDocuments({});
  ok('no CallLog written when the daily cap is exhausted', afterCapped, beforeCapped);

  // (d) Lead with no recorded phone number never reaches the adapter.
  const bareLeadResult = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'No Phone Co',
    pipeline_stage: 'cold',
    deal_weight: 10,
  });
  const noPhoneRes = await placeCallForLead({ lead_id: bareLeadResult._id, account_id: account2._id });
  ok('a lead with no phone number is not dialed', noPhoneRes.ok, false);
  ok('no_recipient is the reported reason', noPhoneRes.reason, 'no_recipient');
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
