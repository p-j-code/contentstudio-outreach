/**
 * Voice touch-runner dispatch-spine integration.
 *
 * The heavier half of: a sequence touch that lands on `voice` (proposed by
 * the selector) now dispatches a REAL voice call through the SAME
 * dispatch spine as text — executeStep → executeDispatch → (voice branch) →
 * placeCallForLead → voicePreDialCheck/guardSend/incrementSendCounter → voice
 * adapter → CallLog. "Selector proposes, placeCallForLead still disposes."
 *
 *   Section 1 — grep-provable spine: guardSend precedes the adapter.send in
 *               voice-runner.js, and executeDispatch's voice branch delegates to
 *               placeCallForLead (no direct, unguarded adapter call).
 *   Section 2 — happy path: selector_enabled:true, an eligible lead's voice touch
 *               dispatches end-to-end to a mock CallLog. The CallLog carries the
 *               REAL selector-chosen VOICE:<script>/<letter> arm (not the static
 *               VOICE:mock_opener/A placeholder) and round-trips through
 *               parseVariantLabel; the daily-cap counter was consumed exactly once.
 *   Section 3 — bandit credit: the mock demo_booked outcome credits the SAME arm
 *               the touch dialed, via 171's processVoiceCallOutcome wiring.
 *   Section 4 — never force-dials: an over per-lead-cap touch and a DND-registered
 *               touch both HOLD at dispatch (voicePreDialCheck) — zero new CallLog
 *               rows. An over-daily-cap touch parks at account selection.
 *
 * Runs under AGENT_ENV=prod (the whitelist gate has no 'voice' case, so voice is
 * always whitelist-blocked outside prod — the same technique test-voice-adapter-
 * mock.mjs uses) with AI_PROVIDER_MODE=mock (deterministic mock branch, no real
 * dial) + DRY_RUN=false (so guardSend actually allows and the mock CallLog is
 * written) and a mongodb-memory-server DB.
 *
 * Run: npx tsc && node tests/unit/voice-touch-runner-dispatch.test.mjs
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
// Prove the mock branch never needs a real provider key.
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_TELEPHONY_API_SECRET;
delete process.env.VOICE_AGENT_API_KEY;

import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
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

// ══════════════════════════════════════════════════════════════
// Section 1 — grep-provable spine (static, no DB needed)
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: grep-provable dispatch spine ===\n');

const voiceRunnerSrc = readFileSync('./dist/outreach/voice-runner.js', 'utf8');
const guardIdx = voiceRunnerSrc.indexOf('guardSend(');
const sendIdx = voiceRunnerSrc.indexOf('adapter.send(');
ok('voice-runner.js calls guardSend()', guardIdx >= 0, true);
ok('voice-runner.js calls adapter.send()', sendIdx >= 0, true);
ok('guardSend() precedes adapter.send() (no unguarded dial path)', guardIdx >= 0 && sendIdx > guardIdx, true);

const orchSrc = readFileSync('./dist/conversation/orchestrator.js', 'utf8');
ok("executeDispatch's voice branch delegates to placeCallForLead", orchSrc.includes('placeCallForLead'), true);
ok("dispatchClaimedDraft branches on channel === 'voice'", /channel === 'voice'/.test(orchSrc), true);

// ══════════════════════════════════════════════════════════════
// DB-backed sections
// ══════════════════════════════════════════════════════════════
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest(makeHaltConn());

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const { executeStep } = await import('../../dist/outreach/touch-runner.js');
const { processVoiceCallOutcome } = await import('../../dist/outreach/voice-runner.js');
const { parseVariantLabel } = await import('../../dist/learning/bandit.js');

const BRAND = defaultBrand();

// ---- Config: turn on the voice selector + a voice-only sequence + auto-send ----
const outreach = config().agent.outreach;
outreach.live_adapters = ['voice'];
outreach.auto_send = true;
outreach.voice.enabled = false; // config-off ⇒ deterministic mock branch (no real dial)
outreach.voice.selector_enabled = true;
outreach.voice.selector_policy = outreach.voice.selector_policy ?? {};
outreach.voice.selector_policy.min_deal_weight = 0;
outreach.voice.selector_policy.requires_prior_non_response = false;
outreach.voice.dnd_registry = outreach.voice.dnd_registry ?? {};
outreach.voice.dnd_registry.seeded_numbers = [];
outreach.voice.per_lead_attempt_cap = { max_attempts: 1, window_hours: 24 };
// A single-step, voice-only sequence strategy (injected for the test).
outreach.sequences = {
  ...(outreach.sequences ?? {}),
  voice_only_test: { steps: [{ channel_priority: ['voice'], days_after_prev: 0, angle: 'default' }] },
};

let acctCounter = 0;
async function makeVoiceAccount(overrides = {}) {
  acctCounter += 1;
  return Account.create({
    account_key: `voice-tr-${acctCounter}`,
    channel: 'voice',
    persona: 'brand_team',
    identifier: 'voice-caller-id',
    display_name: 'Voice touch-runner test account',
    roles: [],
    daily_cap: 40,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    // No working_hours ⇒ 24/7 window (always in-window for selection + pre-dial).
    ...overrides,
  });
}

let leadCounter = 0;
async function makeVoiceLead(number, overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Voice TR Bakes ${leadCounter}`,
    pipeline_stage: 'engaged',
    deal_weight: 40,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
    enrichment_data: { channel_validation: { phone_valid: true } },
    ...overrides,
  });
}

async function makeSeq(lead) {
  return OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: 'voice_only_test',
    status: 'active',
    current_step: 0,
    total_steps: 1,
    started_at: new Date(),
    brand: BRAND,
  });
}

try {
  // ══════════════════════════════════════════════════════════════
  // Section 2 — happy path: full sequence touch lands on voice, dispatches
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 2: voice touch dispatches end-to-end through the spine (mock) ===\n');

  const account = await makeVoiceAccount();
  const lead = await makeVoiceLead('+910000013960');
  const seq = await makeSeq(lead);

  const before = await CallLog.countDocuments({});
  const res = await executeStep(seq, lead, 1);
  ok('executeStep(voice) ok:true', res.ok, true);
  ok('executeStep selected the voice channel', res.channel, 'voice');
  ok('executeStep auto_sent:true (dispatched, not held)', res.auto_sent, true);

  const after = await CallLog.countDocuments({});
  ok('exactly one CallLog row written for the voice touch', after - before, 1);

  const callLog = await CallLog.findOne({ lead_id: lead._id }).sort({ createdAt: -1 }).lean();
  okTruthy('CallLog row exists', callLog);
  ok('CallLog is a mock call (no real dial)', callLog.mock, true);

  const draft = await Message.findById(res.message_id).lean();
  ok('draft Message channel is voice', draft.channel, 'voice');
  ok('draft Message finalized as sent', draft.approval.status, 'sent');

  // Criterion 3 — the CallLog carries the REAL selector-chosen arm, not the placeholder.
  okTruthy('CallLog.variant_label is a VOICE:cold_opener/<letter> arm', /^VOICE:cold_opener\/[A-Z]$/.test(callLog.variant_label));
  ok('CallLog.variant_label is NOT the static placeholder', callLog.variant_label !== 'VOICE:mock_opener/A', true);
  ok('CallLog.variant_label matches the draft Message variant_label', callLog.variant_label, draft.variant_label);
  const parsed = parseVariantLabel(callLog.variant_label);
  okTruthy('variant_label round-trips through parseVariantLabel', parsed);
  ok('parsed intent_key is cold_opener', parsed?.intent_key, 'cold_opener');
  okTruthy('parsed variant_letter present', parsed?.variant_letter);

  // Daily-cap counter consumed exactly once (incrementSendCounter ran in the spine).
  const acctAfter = await Account.findById(account._id).lean();
  ok('voice account daily counter incremented exactly once', acctAfter.current_daily_count, 1);

  // Sequence advanced/closed on the confirmed dispatch.
  const seqAfter = await OutreachSequence.findById(seq._id).lean();
  ok('sequence touch recorded as sent', seqAfter.touches[0].approval_status, 'sent');

  // ══════════════════════════════════════════════════════════════
  // Section 3 — bandit credit via 171's wiring
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 3: mock call outcome credits the SAME arm via 171 wiring ===\n');

  const armKeyLetter = parsed.variant_letter;
  const armBefore = await VariantStats.findOne({ brand: BRAND, intent_key: 'cold_opener', variant_letter: armKeyLetter }).lean();
  okTruthy('the sampled arm exists (anchored at sample time)', armBefore);

  // Force a credit-worthy outcome deterministically, then run the post-call router
  // exactly as the vapi-events webhook would (fire-and-forget in prod).
  // Replace the whole call_outcome subdoc (the mock's callback_requested → a
  // credit-worthy demo_booked). The fresh subdoc carries no bandit_credited flag,
  // so processVoiceCallOutcome's CAS claim is clear to credit.
  await CallLog.updateOne(
    { _id: callLog._id },
    { $set: { call_outcome: { outcome: 'demo_booked', summary: 'Booked a demo.', next_action: 'book_demo', low_confidence: false } } },
  );
  const route = await processVoiceCallOutcome(callLog._id);
  okTruthy('processVoiceCallOutcome routed the outcome', route);

  const armAfter = await VariantStats.findOne({ brand: BRAND, intent_key: 'cold_opener', variant_letter: armKeyLetter }).lean();
  ok('arm alpha increased (credited)', armAfter.alpha > (armBefore?.alpha ?? 2), true);
  ok('arm total_scored incremented', armAfter.total_scored, (armBefore?.total_scored ?? 0) + 1);

  // ══════════════════════════════════════════════════════════════
  // Section 4 — never force-dials past the compliance/cap gauntlet
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 4: over-cap / DND / over-daily-cap hold, never force-dial ===\n');

  // (a) per-lead attempt cap (voicePreDialCheck) — a prior REAL dial this window.
  const capLead = await makeVoiceLead('+910000013997');
  const capSeq = await makeSeq(capLead);
  await CallLog.create({
    lead_id: capLead._id,
    account_id: account._id,
    brand: BRAND,
    direction: 'outbound',
    to: '+910000013997',
    status: 'completed',
    started_at: new Date(),
    variant_label: 'VOICE:cold_opener/A',
    mock: false, // a REAL prior dial counts against the per-lead cap
  });
  const beforeCap = await CallLog.countDocuments({});
  const capRes = await executeStep(capSeq, capLead, 1);
  ok('over per-lead-cap touch reports per_lead_attempt_cap', capRes.reason, 'per_lead_attempt_cap');
  ok('over per-lead-cap touch was NOT auto-sent', capRes.auto_sent, false);
  const afterCap = await CallLog.countDocuments({});
  ok('no new CallLog written for the capped touch (never dialed)', afterCap, beforeCap);

  // (b) DND-registered number (voicePreDialCheck) — selector proposes, pre-dial disposes.
  const dndLead = await makeVoiceLead('+910000014034');
  const dndSeq = await makeSeq(dndLead);
  outreach.voice.dnd_registry.seeded_numbers = ['910000014034'];
  const beforeDnd = await CallLog.countDocuments({});
  const dndRes = await executeStep(dndSeq, dndLead, 1);
  outreach.voice.dnd_registry.seeded_numbers = [];
  ok('DND-registered touch reports dnd_registered', dndRes.reason, 'dnd_registered');
  const afterDnd = await CallLog.countDocuments({});
  ok('no CallLog written for a DND-registered number (never dialed)', afterDnd, beforeDnd);

  // (c) suppressed number (voicePreDialCheck) — global phone suppression blocks the dial.
  const supLead = await makeVoiceLead('+910000014071');
  const supSeq = await makeSeq(supLead);
  await PhoneSuppression.create({ number: '910000014071', source: 'opt_out' });
  const beforeSup = await CallLog.countDocuments({});
  const supRes = await executeStep(supSeq, supLead, 1);
  ok('suppressed touch reports suppressed', supRes.reason, 'suppressed');
  const afterSup = await CallLog.countDocuments({});
  ok('no CallLog written for a suppressed number (never dialed)', afterSup, beforeSup);

  // (d) over-daily-cap parks at account selection (never force-dials).
  const cappedAccount = await makeVoiceAccount({ daily_cap: 1, current_daily_count: 1 });
  // Make it the ONLY usable voice account so selection has no capacity anywhere.
  await Account.updateMany({ channel: 'voice', _id: { $ne: cappedAccount._id } }, { $set: { status: 'paused' } });
  const capAcctLead = await makeVoiceLead('+910000014108');
  const capAcctSeq = await makeSeq(capAcctLead);
  const beforeAcctCap = await CallLog.countDocuments({});
  const capAcctRes = await executeStep(capAcctSeq, capAcctLead, 1);
  ok('over-daily-cap touch holds (no_account_available), never dials', capAcctRes.reason, 'no_account_available');
  const afterAcctCap = await CallLog.countDocuments({});
  ok('no CallLog written when every voice account is at daily cap', afterAcctCap, beforeAcctCap);
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ voice touches dispatch through the SAME spine (executeDispatch → guardSend → adapter), credit a real arm, and never force-dial past the compliance/cap gauntlet.');
}
