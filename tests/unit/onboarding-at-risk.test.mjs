/**
 * health detection: activated|healthy -> at_risk.
 *
 * Proves:
 *   Section 1 — pure helpers: matchFrustrationKeyword (config-driven keyword
 *     list), frustrationSignalFires (the keyword_match_plus_sentiment
 *     tie-break rule), isInactivityAtRisk (14d threshold).
 *   Section 2 — runFrustrationDetectionForMessage(): an activated lead with
 *     an inbound message containing a frustration keyword phrase + a
 *     non-positive sentiment CASes to at_risk, produces a review-gated
 *     save-play draft Message with variant_label persisted, and fires a
 *     Telegram alert (verified via a sendMessage spy — no real Telegram
 *     call).
 *   Section 3 — runInactivityDetectionForLead(): a healthy lead with no
 *     inbound reply for >= AT_RISK_INACTIVITY_DAYS also CASes to at_risk, via
 *     a distinct (message-body-free) I/O path.
 *   Section 4 — the keyword_match_plus_sentiment tie-break rule exercised
 *     end-to-end: the SAME keyword phrase with a positive sentiment does NOT
 *     fire; with a negative/neutral/confused/unclassified sentiment it DOES
 *     fire — consistently.
 *   Section 5 — idempotency: a duplicate detector run (either trigger, either
 *     function, direct CAS double-call) never produces a second save-play
 *     draft or a second Telegram alert for the same at-risk event.
 *
 * Run: tsc && node tests/unit/onboarding-at-risk.test.mjs
 */

// ── Env setup — MUST be before any project module import (mirrors
// tests/unit/brand-ops-surfaces.test.mjs: DISABLE_TELEGRAM_SEND deliberately left unset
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
// Hard-SET, not `delete`. src/utils/env.ts starts with `import 'dotenv/config'`,
// which runs on the first dist import below — and dotenv only skips keys already
// present in process.env. A `delete` left the slot open for dotenv to refill from
// the operator's real .env, so operatorChatId() resolved to the REAL chat id and
// the sendMessage-spy assert failed on any machine with a configured .env.
process.env.TELEGRAM_DEFAULT_CHAT_ID = 'SHARED_CHAT';
delete process.env.DISABLE_TELEGRAM_SEND;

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

const {
  AT_RISK_INACTIVITY_DAYS,
  SAVE_PLAY_VARIANT_LABEL,
  matchFrustrationKeyword,
  frustrationSignalFires,
  isInactivityAtRisk,
  advanceLeadToAtRisk,
  runFrustrationDetectionForMessage,
  runInactivityDetectionForLead,
} = await import('../../dist/onboarding/health-detector.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-19T10:00:00.000Z');

// Spy: capture (chatId, message) the moment notify() hands off to Telegram —
// same technique as tests/unit/brand-ops-surfaces.test.mjs.
const tg = bot();
const sentAlerts = [];
tg.telegram.sendMessage = async (chatId, message) => {
  sentAlerts.push({ chatId, message });
  return {};
};

await startTestMongo();
await clearTestDb();

await Account.create({
  account_key: `wa-at-risk-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000097',
  display_name: 'WA At-Risk Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `At-Risk Bakes ${leadCounter}`,
    owner_name: 'Meena Shah',
    pipeline_stage: 'activated',
    won_at: new Date(NOW.getTime() - 60 * MS_PER_DAY),
    activated_at: new Date(NOW.getTime() - 20 * MS_PER_DAY),
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

async function makeInboundMessage(lead, body, sentimentLabel, createdAt) {
  const { Conversation } = await import('../../dist/db/models/conversation.js');
  const conv = await Conversation.create({ lead_id: lead._id, channel: 'whatsapp', started_at: createdAt ?? NOW });
  const account = await Account.findOne({ channel: 'whatsapp', brand: BRAND });
  return Message.create({
    brand: BRAND,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: account._id,
    channel: 'whatsapp',
    direction: 'inbound',
    body,
    createdAt: createdAt ?? NOW,
    ...(sentimentLabel ? { sentiment: { label: sentimentLabel, confidence: 0.8 } } : {}),
  });
}

console.log('\n=== Section 1: pure helpers ===');

await test('matchFrustrationKeyword: finds a configured phrase, case-insensitively', () => {
  const phrase = matchFrustrationKeyword('Yaar yeh KAAM NAHI KAR RAHA hai, please help');
  assert.equal(phrase, 'kaam nahi kar raha');
  assert.equal(matchFrustrationKeyword('sab badhiya chal raha hai'), undefined);
});

await test('frustrationSignalFires: fires unless sentiment is positive', () => {
  assert.equal(frustrationSignalFires(false, 'negative'), false, 'no keyword — never fires');
  assert.equal(frustrationSignalFires(true, 'positive'), false, 'positive sentiment suppresses the keyword hit');
  assert.equal(frustrationSignalFires(true, 'negative'), true);
  assert.equal(frustrationSignalFires(true, 'neutral'), true);
  assert.equal(frustrationSignalFires(true, 'confused'), true);
  assert.equal(frustrationSignalFires(true, undefined), true, 'not-yet-classified sentiment still fires');
});

await test('isInactivityAtRisk: threshold is exactly AT_RISK_INACTIVITY_DAYS (14)', () => {
  assert.equal(AT_RISK_INACTIVITY_DAYS, 14);
  const justUnder = new Date(NOW.getTime() - (14 * MS_PER_DAY - 1000));
  const exactly = new Date(NOW.getTime() - 14 * MS_PER_DAY);
  assert.equal(isInactivityAtRisk(justUnder, NOW), false);
  assert.equal(isInactivityAtRisk(exactly, NOW), true);
  assert.equal(isInactivityAtRisk(undefined, NOW), false);
});

console.log('\n=== Section 2: frustration-keyword trigger — CAS + save-play + Telegram alert ===');

const frustratedLead = await makeLead();
const frustratedMsg = await makeInboundMessage(frustratedLead, 'Bhai app kaam nahi kar raha, kya karu?', 'negative');

let frustrationResult;
await test('runFrustrationDetectionForMessage CASes activated -> at_risk on a keyword+negative-sentiment hit', async () => {
  frustrationResult = await runFrustrationDetectionForMessage(
    frustratedLead,
    { body: frustratedMsg.body, sentiment: frustratedMsg.sentiment },
    NOW,
  );
  assert.equal(frustrationResult.transition, 'at_risk');
  assert.equal(frustrationResult.trigger, 'frustration_keyword');
});

await test('pipeline_stage flips activated -> at_risk, at_risk_since stamped', async () => {
  const fresh = await Lead.findById(frustratedLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'at_risk');
  assert.equal(fresh.at_risk_since.getTime(), NOW.getTime());
});

await test('a review-gated save-play draft Message was created with variant_label persisted', async () => {
  assert.ok(frustrationResult.save_play_message_id, 'expected a save-play message id');
  const draft = await Message.findById(frustrationResult.save_play_message_id).lean();
  assert.ok(draft, 'expected the save-play draft to exist');
  assert.equal(draft.variant_label, SAVE_PLAY_VARIANT_LABEL);
  assert.equal(draft.approval.mode, 'review');
  assert.equal(draft.approval.status, 'pending');
  assert.equal(draft.direction, 'outbound');
});

await test('a Telegram alert was fired via notify() (verified through the sendMessage spy)', async () => {
  assert.equal(frustrationResult.telegram_alert_sent, true);
  assert.equal(sentAlerts.length, 1);
  assert.equal(sentAlerts[0].chatId, 'SHARED_CHAT');
  assert.ok(sentAlerts[0].message.includes('At-Risk Bakes 1'), 'alert should name the business');
});

console.log('\n=== Section 3: inactivity trigger — distinct path from the keyword trigger ===');

const inactiveLead = await makeLead({
  pipeline_stage: 'healthy',
  activated_at: new Date(NOW.getTime() - 40 * MS_PER_DAY),
  healthy_since: new Date(NOW.getTime() - 10 * MS_PER_DAY),
});
// A reply well inside the window — establishes the inactivity baseline —
// followed by AT_RISK_INACTIVITY_DAYS+ of silence up to NOW.
await makeInboundMessage(
  inactiveLead,
  'Sab thik hai, thank you!',
  'positive',
  new Date(NOW.getTime() - (AT_RISK_INACTIVITY_DAYS + 1) * MS_PER_DAY),
);

let inactivityResult;
await test('runInactivityDetectionForLead CASes healthy -> at_risk after 14d+ of no reply', async () => {
  inactivityResult = await runInactivityDetectionForLead(inactiveLead, NOW);
  assert.equal(inactivityResult.transition, 'at_risk');
  assert.equal(inactivityResult.trigger, 'inactivity');
});

await test('the inactivity path never inspected message bodies — the last reply was positive/no keyword', async () => {
  const fresh = await Lead.findById(inactiveLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'at_risk');
  assert.ok(fresh.at_risk_since);
});

await test('a lead with a RECENT reply (< 14d) is not flagged by inactivity', async () => {
  const recentLead = await makeLead({ pipeline_stage: 'healthy', healthy_since: new Date(NOW.getTime() - 5 * MS_PER_DAY) });
  await makeInboundMessage(recentLead, 'all good thanks', 'positive', new Date(NOW.getTime() - 2 * MS_PER_DAY));
  const result = await runInactivityDetectionForLead(recentLead, NOW);
  assert.equal(result.transition, 'none');
  const fresh = await Lead.findById(recentLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
});

console.log('\n=== Section 4: keyword_match_plus_sentiment tie-break rule, exercised end-to-end ===');

await test('the SAME frustration phrase with POSITIVE sentiment does NOT drive the lead to at_risk', async () => {
  const lead = await makeLead();
  const msg = await makeInboundMessage(lead, 'lol yeh bug hai but I still love it', 'positive');
  const result = await runFrustrationDetectionForMessage(lead, { body: msg.body, sentiment: msg.sentiment }, NOW);
  assert.equal(result.transition, 'none', 'positive sentiment must suppress the keyword hit');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'activated');
});

for (const label of ['negative', 'neutral', 'confused', undefined]) {
  await test(`the SAME frustration phrase with sentiment=${label ?? 'unclassified'} DOES drive the lead to at_risk`, async () => {
    const lead = await makeLead();
    const msg = await makeInboundMessage(lead, 'yeh bug hai, fix karo please', label);
    const result = await runFrustrationDetectionForMessage(lead, { body: msg.body, sentiment: msg.sentiment }, NOW);
    assert.equal(result.transition, 'at_risk', `sentiment=${label} should fire per the tie-break rule`);
    const fresh = await Lead.findById(lead._id).lean();
    assert.equal(fresh.pipeline_stage, 'at_risk');
  });
}

console.log('\n=== Section 5: idempotency under a duplicate detector run ===');

await test('advanceLeadToAtRisk called twice for the same lead only writes once', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToAtRisk(lead._id, NOW);
  assert.ok(first, 'first call CASes activated -> at_risk');
  const second = await advanceLeadToAtRisk(lead._id, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second, null, 'second call is a no-op — filter no longer matches');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'at_risk');
  assert.equal(fresh.at_risk_since.getTime(), NOW.getTime(), 'at_risk_since from the FIRST call, not clobbered');
});

await test('a duplicate runFrustrationDetectionForMessage call against the now-at_risk lead is a strict no-op', async () => {
  const alertsBefore = sentAlerts.length;
  const draftsBefore = await Message.countDocuments({ lead_id: frustratedLead._id, variant_label: SAVE_PLAY_VARIANT_LABEL });

  const replay = await runFrustrationDetectionForMessage(
    frustratedLead,
    { body: frustratedMsg.body, sentiment: frustratedMsg.sentiment },
    new Date(NOW.getTime() + MS_PER_DAY),
  );
  assert.equal(replay.transition, 'none', 'lead is no longer activated/healthy — CAS filter no longer matches');

  const draftsAfter = await Message.countDocuments({ lead_id: frustratedLead._id, variant_label: SAVE_PLAY_VARIANT_LABEL });
  assert.equal(draftsAfter, draftsBefore, 'no second save-play draft');
  assert.equal(sentAlerts.length, alertsBefore, 'no second Telegram alert');
});

await test('a duplicate runInactivityDetectionForLead call against the now-at_risk lead is a strict no-op', async () => {
  const alertsBefore = sentAlerts.length;
  const draftsBefore = await Message.countDocuments({ lead_id: inactiveLead._id, variant_label: SAVE_PLAY_VARIANT_LABEL });

  const replay = await runInactivityDetectionForLead(inactiveLead, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(replay.transition, 'none');

  const draftsAfter = await Message.countDocuments({ lead_id: inactiveLead._id, variant_label: SAVE_PLAY_VARIANT_LABEL });
  assert.equal(draftsAfter, draftsBefore);
  assert.equal(sentAlerts.length, alertsBefore);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
