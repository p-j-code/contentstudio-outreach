/**
 * health detection: churned + recovery + the
 * composed daily lifecycle sweep.
 *
 * Proves:
 *   Section 1 — pure helpers: isChurnEligibleBySustainedAtRisk's exact
 *     CHURN_SUSTAINED_AT_RISK_DAYS (30.2's own worked number) boundary.
 *   Section 2 — sustained at_risk past the threshold with NO recovery signal
 *     CASes to churned (trigger: sustained_at_risk), churned_at stamped,
 *     Telegram alert fired.
 *   Section 3 — an at_risk lead whose trigger signal clears within the
 *     window (a fresh, clean inbound reply since at_risk_since) recovers to
 *     healthy instead — even when independently the lead is ALSO past the
 *     30-day sustained-inactivity threshold, proving "a cleared at-risk
 *     signal always recovers before a churn check runs".
 *   Section 4 — an explicit cancel_my_account KB intent hit transitions a
 *     healthy-or-at_risk lead straight to churned without waiting for any
 *     threshold; an explicit PhoneSuppression opt_out event does the same;
 *     and an explicit cancel signal wins over a lead that's ALSO past the
 *     sustained-inactivity churn threshold, proving "an explicit cancel
 *     signal always wins over a sustained-inactivity churn".
 *   Section 5 — idempotency: duplicate CAS calls and a duplicate
 *     runChurnDetectionForLead re-run are strict no-ops (no second alert).
 *   Section 6 — integration: runLifecycleDetectionForBrand seeds a single
 *     brand-scoped sweep call over a batch of leads in mixed states (due for
 *     activated, due for healthy, triggering at_risk, due to churn,
 *     recovering) and confirms every lead transitions correctly in one pass.
 *
 * Run: tsc && node tests/unit/onboarding-churn.test.mjs
 */

// ── Env setup — MUST be before any project module import (mirrors
// tests/unit/onboarding-at-risk.test.mjs: DISABLE_TELEGRAM_SEND deliberately left unset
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
delete process.env.TELEGRAM_DEFAULT_CHAT_ID;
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
  CHURN_SUSTAINED_AT_RISK_DAYS,
  CANCEL_ACCOUNT_INTENT_KEY,
  isChurnEligibleBySustainedAtRisk,
  hasExplicitCancelSignal,
  hasRecoverySignal,
  advanceLeadToChurned,
  advanceLeadToRecovered,
  runChurnDetectionForLead,
  runLifecycleDetectionForLead,
  runLifecycleDetectionForBrand,
} = await import('../../dist/onboarding/health-detector.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-19T10:00:00.000Z');

// Spy: capture (chatId, message) the moment notify() hands off to Telegram —
// same technique as tests/unit/onboarding-at-risk.test.mjs.
const tg = bot();
const sentAlerts = [];
tg.telegram.sendMessage = async (chatId, message) => {
  sentAlerts.push({ chatId, message });
  return {};
};

await startTestMongo();
await clearTestDb();

await Account.create({
  account_key: `wa-churn-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000098',
  display_name: 'WA Churn Test Account',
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
    business_name: `Churn Bakes ${leadCounter}`,
    owner_name: 'Rakesh Mehta',
    pipeline_stage: 'at_risk',
    won_at: new Date(NOW.getTime() - 90 * MS_PER_DAY),
    activated_at: new Date(NOW.getTime() - 80 * MS_PER_DAY),
    healthy_since: new Date(NOW.getTime() - 50 * MS_PER_DAY),
    at_risk_since: new Date(NOW.getTime() - 31 * MS_PER_DAY),
    channels: { whatsapp: { number: `+9100000${String(20000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

async function makeInboundMessage(lead, body, createdAt, sentimentLabel) {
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

await test('isChurnEligibleBySustainedAtRisk: threshold is exactly CHURN_SUSTAINED_AT_RISK_DAYS (30)', () => {
  assert.equal(CHURN_SUSTAINED_AT_RISK_DAYS, 30);
  const justUnder = new Date(NOW.getTime() - (30 * MS_PER_DAY - 1000));
  const exactly = new Date(NOW.getTime() - 30 * MS_PER_DAY);
  assert.equal(isChurnEligibleBySustainedAtRisk(justUnder, NOW), false);
  assert.equal(isChurnEligibleBySustainedAtRisk(exactly, NOW), true);
  assert.equal(isChurnEligibleBySustainedAtRisk(undefined, NOW), false);
});

await test('CANCEL_ACCOUNT_INTENT_KEY matches the real KB intent file', () => {
  assert.equal(CANCEL_ACCOUNT_INTENT_KEY, 'cancel_my_account');
});

console.log('\n=== Section 2: sustained at_risk, no recovery -> churned ===');

let sustainedLead;
let sustainedResult;
await test('a lead at_risk for 31d+ with no re-engagement CASes to churned (sustained_at_risk)', async () => {
  sustainedLead = await makeLead(); // at_risk_since 31d ago, no inbound message at all since
  sustainedResult = await runChurnDetectionForLead(sustainedLead, NOW);
  assert.equal(sustainedResult.transition, 'churned');
  assert.equal(sustainedResult.trigger, 'sustained_at_risk');
});

await test('pipeline_stage flips to churned, churned_at stamped', async () => {
  const fresh = await Lead.findById(sustainedLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'churned');
  assert.equal(fresh.churned_at.getTime(), NOW.getTime());
});

await test('a Telegram alert was fired for the churn', async () => {
  assert.equal(sustainedResult.telegram_alert_sent, true);
  const alert = sentAlerts.find((a) => a.message.includes('Churn Bakes 1'));
  assert.ok(alert, 'expected a churn alert naming the business');
  assert.ok(alert.message.includes('Churned'));
});

await test('an at_risk lead NOT yet past the threshold stays at_risk', async () => {
  const lead = await makeLead({ at_risk_since: new Date(NOW.getTime() - 10 * MS_PER_DAY) });
  const result = await runChurnDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'at_risk');
});

console.log('\n=== Section 3: recovery — cleared signal wins over an already-past churn threshold ===');

let recoveringLead;
let recoveryResult;
await test('a cleared at-risk signal recovers to healthy even though 30d+ has also elapsed', async () => {
  // at_risk_since is 31 days ago (already past CHURN_SUSTAINED_AT_RISK_DAYS),
  // but a clean, non-frustration reply landed 2 days ago — recovery must win.
  recoveringLead = await makeLead();
  await makeInboundMessage(recoveringLead, 'Sab badhiya chal raha hai, thank you!', new Date(NOW.getTime() - 2 * MS_PER_DAY), 'positive');
  recoveryResult = await runChurnDetectionForLead(recoveringLead, NOW);
  assert.equal(recoveryResult.transition, 'healthy', 'recovery must win over the elapsed sustained-inactivity threshold');
});

await test('pipeline_stage flips at_risk -> healthy, healthy_since re-stamped', async () => {
  const fresh = await Lead.findById(recoveringLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
  assert.equal(fresh.healthy_since.getTime(), NOW.getTime());
  assert.equal(fresh.churned_at, undefined, 'never touched churned_at');
});

await test('hasRecoverySignal: false with no re-engagement since at_risk_since; false when the fresh reply itself re-fires frustration', async () => {
  const silentLead = await makeLead();
  assert.equal(await hasRecoverySignal(silentLead), false);

  const stillFrustratedLead = await makeLead();
  await makeInboundMessage(stillFrustratedLead, 'yeh bug hai, kaam nahi kar raha', new Date(NOW.getTime() - 1 * MS_PER_DAY), 'negative');
  assert.equal(await hasRecoverySignal(stillFrustratedLead), false);
});

console.log('\n=== Section 4: explicit cancel/opt-out always wins ===');

let cancelIntentLead;
let cancelIntentResult;
await test('a cancel_my_account KB intent hit CASes a healthy lead straight to churned (no threshold wait)', async () => {
  cancelIntentLead = await makeLead({ pipeline_stage: 'healthy', at_risk_since: undefined });
  await makeInboundMessage(cancelIntentLead, 'cancel karna hai', new Date(NOW.getTime() - 1000));
  cancelIntentResult = await runChurnDetectionForLead(cancelIntentLead, NOW);
  assert.equal(cancelIntentResult.transition, 'churned');
  assert.equal(cancelIntentResult.trigger, 'cancel_intent');
  const fresh = await Lead.findById(cancelIntentLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'churned');
  assert.ok(fresh.churned_at);
});

await test('an explicit PhoneSuppression opt_out event CASes an at_risk lead straight to churned', async () => {
  const lead = await makeLead({ at_risk_since: new Date(NOW.getTime() - 5 * MS_PER_DAY) }); // well under threshold
  await PhoneSuppression.create({ number: lead.channels.whatsapp.number.replace(/\D/g, ''), source: 'opt_out', lead_id: lead._id });
  const result = await runChurnDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'churned');
  assert.equal(result.trigger, 'opt_out');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'churned');
});

await test('an explicit cancel signal wins even when the lead is ALSO past the sustained-inactivity threshold', async () => {
  // at_risk_since 31d ago (churn-by-inactivity eligible) AND a cancel_my_account
  // intent hit — the cancel signal must fire, not sustained_at_risk.
  const lead = await makeLead();
  await makeInboundMessage(lead, 'cancel my account', new Date(NOW.getTime() - 1000));
  const result = await runChurnDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'churned');
  assert.equal(result.trigger, 'cancel_intent', 'explicit cancel must win over sustained_at_risk');
});

await test('hasExplicitCancelSignal: null for a lead with no cancel/opt-out signal at all', async () => {
  const lead = await makeLead();
  await makeInboundMessage(lead, 'sab thik hai', new Date(NOW.getTime() - 1000));
  assert.equal(await hasExplicitCancelSignal(lead), null);
});

console.log('\n=== Section 5: idempotency under duplicate detector runs ===');

await test('advanceLeadToChurned called twice for the same lead only writes once', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToChurned(lead._id, NOW, ['at_risk']);
  assert.ok(first, 'first call CASes at_risk -> churned');
  const second = await advanceLeadToChurned(lead._id, new Date(NOW.getTime() + MS_PER_DAY), ['at_risk']);
  assert.equal(second, null, 'second call is a no-op — filter no longer matches');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.churned_at.getTime(), NOW.getTime(), 'churned_at from the FIRST call, not clobbered');
});

await test('advanceLeadToRecovered called twice for the same lead only writes once', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToRecovered(lead._id, NOW);
  assert.ok(first, 'first call CASes at_risk -> healthy');
  const second = await advanceLeadToRecovered(lead._id, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second, null, 'second call is a no-op — filter no longer matches (lead is healthy, not at_risk)');
});

await test('a duplicate runChurnDetectionForLead call against the now-churned lead is a strict no-op', async () => {
  const alertsBefore = sentAlerts.length;
  const replay = await runChurnDetectionForLead(sustainedLead, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(replay.transition, 'none', 'lead is no longer activated/healthy/at_risk — CAS filter no longer matches');
  assert.equal(sentAlerts.length, alertsBefore, 'no second Telegram alert');
});

console.log('\n=== Section 6: integration — one sweep call over a mixed-state batch ===');

// Clean slate: sections 1-5 left assorted stray activated/healthy/at_risk
// leads on this SAME brand (e.g. an at_risk lead with no re-engagement past
// the 30d threshold) — runLifecycleDetectionForBrand is brand-scoped, not
// scoped to "leads created by this section", so a stray would silently churn
// during this sweep and break the exact-count assertions below. Clear and
// re-seed just the Account this section needs.
await clearTestDb();
await Account.create({
  account_key: `wa-churn-sweep-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000099',
  display_name: 'WA Churn Sweep Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

const dueForActivated = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Sweep Activated Co',
  pipeline_stage: 'onboarding_in_progress',
  won_at: new Date(NOW.getTime() - 20 * MS_PER_DAY),
  onboarding: { milestones_sent: [{ id: 'day_0_welcome', sent_at: new Date(NOW.getTime() - 15 * MS_PER_DAY) }, { id: 'kickoff_call', sent_at: new Date(NOW.getTime() - 10 * MS_PER_DAY) }] },
  channels: { whatsapp: { number: '+910000011666', opted_in: true } },
});

const dueForHealthy = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Sweep Healthy Co',
  pipeline_stage: 'activated',
  won_at: new Date(NOW.getTime() - 60 * MS_PER_DAY),
  activated_at: new Date(NOW.getTime() - 31 * MS_PER_DAY),
  channels: { whatsapp: { number: '+910000011703', opted_in: true } },
});

const dueForAtRisk = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Sweep AtRisk Co',
  pipeline_stage: 'healthy',
  won_at: new Date(NOW.getTime() - 90 * MS_PER_DAY),
  activated_at: new Date(NOW.getTime() - 80 * MS_PER_DAY),
  healthy_since: new Date(NOW.getTime() - 20 * MS_PER_DAY),
  channels: { whatsapp: { number: '+910000011740', opted_in: true } },
});
// 15d silence > AT_RISK_INACTIVITY_DAYS (14) — trips the inactivity trigger.
await makeInboundMessage(dueForAtRisk, 'thanks!', new Date(NOW.getTime() - 15 * MS_PER_DAY), 'positive');

const dueForChurn = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Sweep Churn Co',
  pipeline_stage: 'at_risk',
  won_at: new Date(NOW.getTime() - 100 * MS_PER_DAY),
  activated_at: new Date(NOW.getTime() - 90 * MS_PER_DAY),
  healthy_since: new Date(NOW.getTime() - 60 * MS_PER_DAY),
  at_risk_since: new Date(NOW.getTime() - 35 * MS_PER_DAY),
  channels: { whatsapp: { number: '+910000011777', opted_in: true } },
});

const dueForRecovery = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Sweep Recovery Co',
  pipeline_stage: 'at_risk',
  won_at: new Date(NOW.getTime() - 100 * MS_PER_DAY),
  activated_at: new Date(NOW.getTime() - 90 * MS_PER_DAY),
  healthy_since: new Date(NOW.getTime() - 60 * MS_PER_DAY),
  at_risk_since: new Date(NOW.getTime() - 8 * MS_PER_DAY),
  channels: { whatsapp: { number: '+910000011814', opted_in: true } },
});
await makeInboundMessage(dueForRecovery, 'sab thik ho gaya, dhanyavaad', new Date(NOW.getTime() - 1 * MS_PER_DAY), 'positive');

let sweepSummary;
await test('runLifecycleDetectionForBrand transitions every mixed-state lead correctly in ONE call', async () => {
  sweepSummary = await runLifecycleDetectionForBrand(BRAND, { now: NOW });
  assert.equal(sweepSummary.activated, 1);
  assert.equal(sweepSummary.healthy, 2, 'one proxy-threshold healthy + one at_risk recovery');
  assert.equal(sweepSummary.at_risk, 1);
  assert.equal(sweepSummary.churned, 1);
});

await test('each mixed-state lead landed on the expected stage', async () => {
  assert.equal((await Lead.findById(dueForActivated._id).lean()).pipeline_stage, 'activated');
  assert.equal((await Lead.findById(dueForHealthy._id).lean()).pipeline_stage, 'healthy');
  assert.equal((await Lead.findById(dueForAtRisk._id).lean()).pipeline_stage, 'at_risk');
  assert.equal((await Lead.findById(dueForChurn._id).lean()).pipeline_stage, 'churned');
  assert.equal((await Lead.findById(dueForRecovery._id).lean()).pipeline_stage, 'healthy');
});

await test('a duplicate sweep call over the same batch produces no further transitions', async () => {
  const churnedAtBefore = (await Lead.findById(dueForChurn._id).lean()).churned_at.getTime();
  const alertsBefore = sentAlerts.length;

  const replaySummary = await runLifecycleDetectionForBrand(BRAND, { now: new Date(NOW.getTime() + MS_PER_DAY) });
  // All 5 leads already landed on a terminal-for-this-pass stage; the
  // churned lead can never transition again, so a replay must not re-churn
  // it (or fire a second alert) — the CAS filter no longer matches.
  assert.equal(replaySummary.churned, 0, 'the already-churned lead does not churn again');
  assert.equal(sentAlerts.length, alertsBefore, 'no second churn alert on replay');

  const freshChurn = await Lead.findById(dueForChurn._id).lean();
  assert.equal(freshChurn.churned_at.getTime(), churnedAtBefore, 'churned_at not clobbered by the replay');
});

await test('runLifecycleDetectionForLead exposes the same composition for a single already-loaded lead', async () => {
  const lead = await makeLead({
    pipeline_stage: 'healthy',
    at_risk_since: undefined,
    healthy_since: new Date(NOW.getTime() - 2 * MS_PER_DAY), // recent — no inactivity trigger
  });
  const result = await runLifecycleDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none', 'a fresh healthy lead with no signal at all stays put');
});

await stopTestMongo();

// ══════════════════════════════════════════════════════════════
// Section 7 — cron registration, gated by the shared AGENT_ENV==='local' guard
// (mirrors tests/unit/onboarding-sweep.test.mjs's Section 5 exactly)
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 7: lifecycle_detection_sweep cron is registered, gated by AGENT_ENV===local ===');

const { readFileSync } = await import('node:fs');

await test('scheduler.ts registers lifecycle_detection_sweep on the analytics queue, after the shared local-env early return', () => {
  const src = readFileSync(new URL('../../src/jobs/scheduler.ts', import.meta.url), 'utf-8');
  // Anchor on the REGISTRATION SITE, not the first mention of the name — see the
  // matching note in tests/unit/onboarding-sweep.test.mjs. AGENT_REPEATABLE_NAMES near the top
  // of scheduler.ts also lists this name, above the guard, so a bare
  // indexOf(name) stopped proving anything about reachability.
  const registration = src.match(/registerCron\(\s*\n\s*analyticsQueue,\s*\n\s*'lifecycle_detection_sweep'/);
  assert.ok(registration, 'must be added to the analytics queue');
  const cronIdx = registration.index;
  const fnIdx = src.indexOf('export async function scheduleRecurringJobs');
  assert.ok(fnIdx >= 0, 'scheduleRecurringJobs must exist');
  const earlyReturnIdx = src.indexOf("env().AGENT_ENV === 'local'", fnIdx);
  assert.ok(earlyReturnIdx > fnIdx, 'shared AGENT_ENV===local early return must exist inside scheduleRecurringJobs');
  assert.ok(cronIdx > earlyReturnIdx, 'registration must be reachable only after (below) the local-env early return');
});

await test('scheduler.ts logs the lifecycle_detection_sweep registration at startup', () => {
  const src = readFileSync(new URL('../../src/jobs/scheduler.ts', import.meta.url), 'utf-8');
  assert.match(src, /log\.info\(\{ cron: lifecycleSweepCron, businessTz \}, 'Lifecycle detection sweep scheduled'\)/);
});

await test('analytics.ts worker delegates the lifecycle_detection_sweep job kind to runDailyLifecycleSweep', () => {
  const src = readFileSync(new URL('../../src/jobs/workers/analytics.ts', import.meta.url), 'utf-8');
  assert.match(src, /case 'lifecycle_detection_sweep':/);
  assert.match(src, /runDailyLifecycleSweep/);
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
