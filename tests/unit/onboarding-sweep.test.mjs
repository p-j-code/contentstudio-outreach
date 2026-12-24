/**
 * daily onboarding milestone sweep.
 *
 * Proves:
 *   Section 1 — sweepOnboardingMilestones() dispatches EXACTLY the milestone
 *     set computeDueMilestones()
 *     returns for each of 8 leads seeded at won_at = 1/5/7/14/30/60/90/335
 *     days ago (default/Growth tier, no overrides — tier_overrides stays
 *     unread, same as), and advances each lead's pipeline_stage
 *     onboarding_kickoff -> onboarding_in_progress on this first sweep pass.
 *   Section 2 — running the sweep a second time back-to-back dispatches
 *     nothing new for any of those 8 leads (idempotent).
 *   Section 3 — approval-mode wiring: a 'review' milestone (one_month_review)
 *     produces a hardcoded review-gated Message; an 'auto' milestone
 *     (kickoff_call) is dispatched through the REAL executeDispatch() ->
 *     guardSend() chain — proven via two REAL guardSend gates, not a bypass:
 *       3a. default DRY_RUN=true (test env floor) blocks it — approval.status
 *           reverts to 'approved', never force-written to 'sent'.
 *       3b. DRY_RUN=false + a non-whitelisted number blocks it at the
 *           whitelist gate specifically (reason: 'whitelist_block').
 *   Section 4 — a milestone naming a kb_intent absent from config/kb/intents/
 *     (day_14_check) falls back to a planner-generated draft (variant_label
 *     AI:*) instead of throwing or being silently skipped.
 *   Section 5 — the new cron is registered in scheduler.ts's source, gated by
 *     the SAME AGENT_ENV==='local' early return every other cron uses.
 *
 * Run: tsc && node tests/unit/onboarding-sweep.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const { computeDueMilestones, getDefaultMilestones, sweepOnboardingMilestones } = await import('../../dist/onboarding/workflow-runner.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-18T10:00:00.000Z');
const DAY0_SENT_AT = new Date(NOW.getTime() - 1000 * MS_PER_DAY); // long-past, arbitrary

async function makeWaAccount(overrides = {}) {
  return Account.create({
    account_key: `wa-sweep-${Date.now()}-${Math.random()}`,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000098',
    display_name: 'WA Sweep Test Account',
    roles: [],
    daily_cap: 100,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
    ...overrides,
  });
}

let leadCounter = 0;
async function makeOnboardingLead(daysAgo, overrides = {}) {
  leadCounter += 1;
  const wonAt = new Date(NOW.getTime() - daysAgo * MS_PER_DAY);
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Test Bakes ${leadCounter}`,
    owner_name: 'Rakesh Shah',
    pipeline_stage: 'onboarding_kickoff',
    won_at: wonAt,
    channels: { whatsapp: { number: `+9100000${String(40000 + leadCounter).padStart(5, '0')}`, verified: true, opted_in: true } },
    onboarding: { milestones_sent: [{ id: 'day_0_welcome', sent_at: DAY0_SENT_AT }] },
    ...overrides,
  });
}

function dueIds(wonAt, milestonesSent, now) {
  return computeDueMilestones({ wonAt, milestonesSent, now }).map((d) => d.id).sort();
}

await startTestMongo();

// ══════════════════════════════════════════════════════════════
// Section 1 — sweep dispatches exactly the due set per lead + advances stage
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: sweepOnboardingMilestones dispatches exactly the due set, advances stage ===');

await clearTestDb();
await makeWaAccount();

const DAY_OFFSETS = [1, 5, 7, 14, 30, 60, 90, 335];
const leadsByOffset = new Map();
for (const days of DAY_OFFSETS) {
  leadsByOffset.set(days, await makeOnboardingLead(days));
}

const firstSweep = await sweepOnboardingMilestones({ now: NOW });

await test('sweep checked exactly the 8 seeded onboarding_kickoff leads', () => {
  assert.equal(firstSweep.checked, DAY_OFFSETS.length);
});

await test('sweep advanced all 8 leads onboarding_kickoff -> onboarding_in_progress', () => {
  assert.equal(firstSweep.advanced_to_in_progress, DAY_OFFSETS.length);
});

for (const days of DAY_OFFSETS) {
  const lead = leadsByOffset.get(days);
  await test(`day ${days}: pipeline_stage advanced to onboarding_in_progress`, async () => {
    const fresh = await Lead.findById(lead._id).lean();
    assert.equal(fresh.pipeline_stage, 'onboarding_in_progress');
  });

  await test(`day ${days}: dispatched milestone set matches computeDueMilestones() exactly`, async () => {
    const wonAt = new Date(NOW.getTime() - days * MS_PER_DAY);
    const expected = dueIds(wonAt, [{ id: 'day_0_welcome', sent_at: DAY0_SENT_AT }], NOW);

    const leadResults = firstSweep.per_brand
      .flatMap((b) => b.results)
      .filter((r) => r.lead_id === String(lead._id));
    const actual = leadResults.map((r) => r.milestone_id).sort();
    assert.deepEqual(actual, expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

    // Every dispatched milestone persisted variant_label + landed in the ledger.
    const messages = await Message.find({ lead_id: lead._id }).lean();
    // +1 for day_0_welcome (never created by THIS sweep, only recorded in the
    // seed's onboarding.milestones_sent — no Message backing it in this test).
    assert.equal(messages.length, expected.length, 'exactly one Message per newly-dispatched milestone');
    for (const m of messages) {
      assert.ok(m.variant_label, `Message ${m._id} missing variant_label`);
    }

    const freshLead = await Lead.findById(lead._id).lean();
    const sentIds = freshLead.onboarding.milestones_sent.map((s) => s.id).sort();
    assert.deepEqual(sentIds, ['day_0_welcome', ...expected].sort(), 'ledger has day_0_welcome + every newly-dispatched id, no more');
  });
}

// ══════════════════════════════════════════════════════════════
// Section 2 — second sweep is a strict no-op for these leads
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: a second sweep pass does not duplicate anything ===');

const messageCountBeforeReplay = await Message.countDocuments({});
const secondSweep = await sweepOnboardingMilestones({ now: NOW });

await test('second sweep advances nobody (already onboarding_in_progress)', () => {
  assert.equal(secondSweep.advanced_to_in_progress, 0);
});

await test('second sweep dispatches nothing new for any of the 8 leads', () => {
  const dispatchedForSeeded = secondSweep.per_brand
    .flatMap((b) => b.results)
    .filter((r) => Array.from(leadsByOffset.values()).some((l) => String(l._id) === r.lead_id));
  assert.equal(dispatchedForSeeded.length, 0, `expected no new dispatches, got ${JSON.stringify(dispatchedForSeeded)}`);
});

await test('no new Message documents were created by the replay', async () => {
  assert.equal(await Message.countDocuments({}), messageCountBeforeReplay);
});

for (const days of DAY_OFFSETS) {
  const lead = leadsByOffset.get(days);
  await test(`day ${days}: milestones_sent ledger unchanged by replay`, async () => {
    const wonAt = new Date(NOW.getTime() - days * MS_PER_DAY);
    const expected = dueIds(wonAt, [{ id: 'day_0_welcome', sent_at: DAY0_SENT_AT }], NOW);
    const freshLead = await Lead.findById(lead._id).lean();
    const sentIds = freshLead.onboarding.milestones_sent.map((s) => s.id).sort();
    assert.deepEqual(sentIds, ['day_0_welcome', ...expected].sort());
  });
}

// ══════════════════════════════════════════════════════════════
// Section 3 — approval-mode wiring: review is hardcoded, auto is REAL-gated
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: review milestones are hardcoded review; auto milestones are REAL-gated (not bypassed) ===');

await test('one_month_review (approval:review) produces a hardcoded review-gated Message', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeOnboardingLead(31); // one_month_review (day 30) is due
  const sweep = await sweepOnboardingMilestones({ now: NOW });

  const result = sweep.per_brand.flatMap((b) => b.results).find((r) => r.lead_id === String(lead._id) && r.milestone_id === 'one_month_review');
  assert.ok(result, 'one_month_review must be dispatched');
  assert.equal(result.approval, 'review');
  assert.ok(!result.auto_dispatch, 'a review milestone never runs auto_dispatch');

  const message = await Message.findById(result.message_id).lean();
  assert.equal(message.approval.mode, 'review');
  assert.equal(message.approval.status, 'pending');
});

// Every milestone ships as 'review'. The next two tests opt kickoff_call in to
// 'auto' to prove that an automatic milestone still passes through guardSend().
const kickoffMilestone = getDefaultMilestones().find((m) => m.id === 'kickoff_call');
assert.equal(kickoffMilestone.approval, 'review');
kickoffMilestone.approval = 'auto';

await test('kickoff_call (approval:auto) is dispatched via executeDispatch()/guardSend() — default DRY_RUN=true blocks it, proving no bypass', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeOnboardingLead(2); // kickoff_call (day_range [1,3]) is due
  const sweep = await sweepOnboardingMilestones({ now: NOW });

  const result = sweep.per_brand.flatMap((b) => b.results).find((r) => r.lead_id === String(lead._id) && r.milestone_id === 'kickoff_call');
  assert.ok(result, 'kickoff_call must be dispatched');
  assert.equal(result.approval, 'auto');
  assert.ok(result.auto_dispatch, 'an auto milestone must carry an auto_dispatch result');
  assert.equal(result.auto_dispatch.ok, false, 'dry-run must block the send');
  assert.equal(result.auto_dispatch.reason, 'dry_run');

  const message = await Message.findById(result.message_id).lean();
  assert.equal(message.approval.mode, 'auto');
  // guardSend's dry-run block reverts the claim — status must NOT be force-set
  // to 'sent'. If this were a bypass it would read 'sent' with no provider id.
  assert.equal(message.approval.status, 'approved');
  assert.equal(message.provider_message_id, undefined);
});

await test('kickoff_call (approval:auto) under DRY_RUN=false is blocked at the WHITELIST gate specifically for a non-whitelisted number', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeOnboardingLead(2);

  const { clearEnvCache } = await import('../../dist/utils/env.js');
  const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
  const store = new Map();
  __setHaltConnectionForTest({
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); return 'OK'; },
    async del(k) { return store.delete(k) ? 1 : 0; },
  });
  process.env.DRY_RUN = 'false';
  clearEnvCache();
  try {
    const sweep = await sweepOnboardingMilestones({ now: NOW });
    const result = sweep.per_brand.flatMap((b) => b.results).find((r) => r.lead_id === String(lead._id) && r.milestone_id === 'kickoff_call');
    assert.ok(result, 'kickoff_call must still be dispatched (Message created) even when the send itself is blocked');
    assert.equal(result.auto_dispatch.ok, false);
    assert.equal(result.auto_dispatch.reason, 'whitelist_block', `expected whitelist_block, got ${JSON.stringify(result.auto_dispatch)}`);

    const message = await Message.findById(result.message_id).lean();
    assert.equal(message.approval.status, 'approved', 'whitelist block must revert the claim, never force to sent');
    assert.equal(message.provider_message_id, undefined);
  } finally {
    process.env.DRY_RUN = 'true';
    clearEnvCache();
    __setHaltConnectionForTest(null);
  }
});

// ══════════════════════════════════════════════════════════════
// Section 4 — kb_intent absent from config/kb/intents/ falls back to planner
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: day_14_check (kb_intent not in config/kb/intents/) falls back to a planner draft ===');

await test('day_14_check falls back to an AI-drafted Message instead of throwing or being skipped', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeOnboardingLead(15); // day_14_check (day 14) is due
  const sweep = await sweepOnboardingMilestones({ now: NOW });

  const result = sweep.per_brand.flatMap((b) => b.results).find((r) => r.lead_id === String(lead._id) && r.milestone_id === 'day_14_check');
  assert.ok(result, 'day_14_check must be dispatched, not silently skipped');
  const message = await Message.findById(result.message_id).lean();
  assert.ok(message.body && message.body.length > 0);
  assert.match(message.variant_label, /^AI:/, `expected AI: prefix, got ${message.variant_label}`);
  assert.equal(message.source, 'ai');
});

await stopTestMongo();

// ══════════════════════════════════════════════════════════════
// Section 5 — cron registration, gated by the shared AGENT_ENV==='local' guard
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: onboarding_milestone_sweep cron is registered, gated by AGENT_ENV===local ===');

await test('scheduler.ts registers onboarding_milestone_sweep on the analytics queue, after the shared local-env early return', () => {
  const src = readFileSync(new URL('../../src/jobs/scheduler.ts', import.meta.url), 'utf-8');
  // Anchor on the REGISTRATION SITE, not the first mention of the name. The
  // reconciliation work added an AGENT_REPEATABLE_NAMES constant near the top of
  // the file that also lists this name, so a bare indexOf(name) now matches
  // that constant — which sits ABOVE the guard and proves nothing about
  // reachability. That made this test fail while the actual gating was intact.
  const registration = src.match(/registerCron\(\s*\n\s*analyticsQueue,\s*\n\s*'onboarding_milestone_sweep'/);
  assert.ok(registration, 'must be added to the analytics queue');
  const cronIdx = registration.index;
  // Likewise pick the RIGHT guard: the file now has more than one
  // AGENT_ENV==='local' check, and only the early return inside
  // scheduleRecurringJobs() gates registration.
  const fnIdx = src.indexOf('export async function scheduleRecurringJobs');
  assert.ok(fnIdx >= 0, 'scheduleRecurringJobs must exist');
  const earlyReturnIdx = src.indexOf("env().AGENT_ENV === 'local'", fnIdx);
  assert.ok(earlyReturnIdx > fnIdx, 'shared AGENT_ENV===local early return must exist inside scheduleRecurringJobs');
  assert.ok(cronIdx > earlyReturnIdx, 'registration must be reachable only after (below) the local-env early return');
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
