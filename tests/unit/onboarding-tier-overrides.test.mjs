/**
 * onboarding tier_overrides.
 *
 * Proves:
 *   Section 1 — resolveMilestonesForLead(): Starter drops quarterly_review_meeting
 *     (by action) and reduces its "check-in" milestones to exactly the
 *     day_1/day_14/day_60 subset (kickoff_call/day_14_check/quarterly_prep),
 *     leaving day_0_welcome/monthly_usage_report/renewal_warmup untouched.
 *   Section 2 — max_meeting_minutes_total: the real Starter config lands at
 *     45/60 meeting minutes (only kickoff_call survives with a meeting_type);
 *     a synthetic two-deep_dive fixture proves the cap actively drops the
 *     second meeting once the running total would exceed it.
 *   Section 3 — Scale: dedicated_success_session (day 45) always added;
 *     quarterly_chai_camera added but condition-gated on
 *     customer_in_pune_areas (Lead.geo.city heuristic) — present for a
 *     Pune lead, absent for a non-Pune lead. Every default milestone id
 *     still present (Scale never skips/reduces).
 *   Section 4 — computeRecurringDue's new 'quarterly' cadence (previously only
 *     'monthly' was supported) — due once its quarter opens, excluded once
 *     sent for that quarter, fires again next quarter.
 *   Section 5 — Enterprise: founder_welcome_call (day 1) + dedicated_monthly_review
 *     (monthly) added; tierForcesReviewOnly('Enterprise') is true. A live sweep
 *     over an Enterprise lead proves kickoff_call (config approval:auto) is
 *     dispatched as a hardcoded review-gated Message (never reaches
 *     executeDispatch), not just that the pure resolver says so.
 *   Section 6 — Growth (or no tier at all) is byte-for-byte identical to
 *     the untiered getDefaultMilestones() output — no regression —
 *     verified both at the pure resolver level and via a live sweep dispatch
 *     set for a Growth-tagged lead.
 *
 * Run: tsc && node tests/unit/onboarding-tier-overrides.test.mjs
 */

import '../helpers/env-preamble.mjs';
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
  getDefaultMilestones,
  computeDueMilestones,
  resolveMilestonesForLead,
  tierForcesReviewOnly,
  sweepOnboardingMilestones,
} = await import('../../dist/onboarding/workflow-runner.js');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const DEFAULT_IDS = [
  'day_0_welcome',
  'kickoff_call',
  'data_migration_setup',
  'first_training',
  'day_14_check',
  'one_month_review',
  'quarterly_prep',
  'quarterly_review',
  'monthly_usage_report',
  'renewal_warmup',
];

// ══════════════════════════════════════════════════════════════
// Section 1 — Starter: skip + reduce_check_ins_to
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: Starter tier — skip quarterly_review_meeting, reduce check-ins to day_1/day_14/day_60 ===');

await test('Starter milestone set is exactly the untouched + reduced ids, quarterly_review dropped', () => {
  const milestones = resolveMilestonesForLead({ subscription_tier: 'Starter' });
  const ids = milestones.map((m) => m.id).sort();
  const expected = ['day_0_welcome', 'kickoff_call', 'day_14_check', 'quarterly_prep', 'monthly_usage_report', 'renewal_warmup'].sort();
  assert.deepEqual(ids, expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(ids)}`);
});

await test('Starter drops data_migration_setup/first_training/one_month_review (check-ins outside day_1/14/60) and quarterly_review (skip)', () => {
  const milestones = resolveMilestonesForLead({ subscription_tier: 'Starter' });
  const ids = milestones.map((m) => m.id);
  for (const dropped of ['data_migration_setup', 'first_training', 'one_month_review', 'quarterly_review']) {
    assert.ok(!ids.includes(dropped), `${dropped} must be dropped for Starter`);
  }
});

// ══════════════════════════════════════════════════════════════
// Section 2 — max_meeting_minutes_total
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: Starter — total onboarding meeting minutes never exceed max_meeting_minutes_total (60) ===');

await test('real Starter config: only kickoff_call carries a meeting_type after reduction — 45/60 minutes', () => {
  const milestones = resolveMilestonesForLead({ subscription_tier: 'Starter' });
  const MEETING_MINUTES = { deep_dive: 45, chai_camera: 90, phone_call: 20 };
  const total = milestones.reduce((sum, m) => sum + (m.meeting_type ? (MEETING_MINUTES[m.meeting_type] ?? 0) : 0), 0);
  assert.equal(total, 45);
  assert.ok(total <= 60, 'must never exceed the configured cap');
});

await test('synthetic fixture: a second deep_dive meeting that would push past the 60-minute cap is dropped', () => {
  const customMilestones = [
    { id: 'm1', day: 1, action: 'a1', approval: 'auto', meeting_type: 'deep_dive' }, // 45 min
    { id: 'm2', day: 5, action: 'a2', approval: 'auto', meeting_type: 'deep_dive' }, // would be 90 total — dropped
    { id: 'm3', day: 10, action: 'a3', approval: 'auto' }, // no meeting_type — never dropped by the cap
  ];
  const overrides = { Starter: { max_meeting_minutes_total: 60 } };
  const result = resolveMilestonesForLead(
    { subscription_tier: 'Starter' },
    { milestones: customMilestones, overrides },
  );
  const ids = result.map((m) => m.id).sort();
  assert.deepEqual(ids, ['m1', 'm3'], `expected m2 dropped by the cap, got ${JSON.stringify(ids)}`);
});

// ══════════════════════════════════════════════════════════════
// Section 3 — Scale: add_milestones + condition gate
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: Scale tier — dedicated_success_session + condition-gated quarterly_chai_camera ===');

await test('Scale adds dedicated_success_session (day 45) unconditionally; every default milestone id survives', () => {
  const milestones = resolveMilestonesForLead({ subscription_tier: 'Scale', geo: { city: 'Nashik' } });
  const ids = milestones.map((m) => m.id);
  for (const id of DEFAULT_IDS) assert.ok(ids.includes(id), `${id} must still be present for Scale`);
  const session = milestones.find((m) => m.id === 'dedicated_success_session');
  assert.ok(session, 'dedicated_success_session must be added');
  assert.equal(session.day, 45);
  assert.equal(session.approval, 'review');
});

await test('quarterly_chai_camera is absent for a non-Pune lead, present for a Pune lead', () => {
  const nonPune = resolveMilestonesForLead({ subscription_tier: 'Scale', geo: { city: 'Nashik' } });
  assert.ok(!nonPune.some((m) => m.id === 'quarterly_chai_camera'), 'condition must exclude non-Pune leads');

  const pune = resolveMilestonesForLead({ subscription_tier: 'Scale', geo: { city: 'Pune' } });
  const camera = pune.find((m) => m.id === 'quarterly_chai_camera');
  assert.ok(camera, 'condition must include a Pune lead');
  assert.equal(camera.recurring, 'quarterly');
  assert.equal(camera.approval, 'review');
});

await test('a Scale lead with no geo at all is treated as condition-not-met (fails closed)', () => {
  const noGeo = resolveMilestonesForLead({ subscription_tier: 'Scale' });
  assert.ok(!noGeo.some((m) => m.id === 'quarterly_chai_camera'));
});

// ══════════════════════════════════════════════════════════════
// Section 4 — computeRecurringDue's new 'quarterly' cadence
// ══════════════════════════════════════════════════════════════
console.log("\n=== Section 4: computeDueMilestones supports 'quarterly' recurring (previously monthly-only) ===");

const QUARTERLY_MILESTONE = { id: 'q1', recurring: 'quarterly', day_of_month: 1, action: 'chai', approval: 'review' };

await test('quarterly milestone: not due before its quarter opens (relative to won_at)', () => {
  const due = computeDueMilestones({
    wonAt: new Date('2026-01-15T00:00:00.000Z'),
    milestonesSent: [],
    now: new Date('2026-01-20T00:00:00.000Z'), // Q1 occurrence (Jan 1) predates won_at (Jan 15)
    milestones: [QUARTERLY_MILESTONE],
  });
  assert.ok(!due.some((d) => d.id === 'q1'));
});

await test('quarterly milestone: due once its quarter opens; excluded once sent for that quarter; fires again next quarter', () => {
  const wonAt = new Date('2026-01-15T00:00:00.000Z');
  const due = computeDueMilestones({
    wonAt,
    milestonesSent: [],
    now: new Date('2026-04-03T00:00:00.000Z'), // Q2 opened April 1
    milestones: [QUARTERLY_MILESTONE],
  });
  const found = due.find((d) => d.id === 'q1');
  assert.ok(found, 'must be due once Q2 opens');

  const excluded = computeDueMilestones({
    wonAt,
    milestonesSent: [{ id: 'q1', sent_at: found.due_at }],
    now: new Date('2026-04-03T00:00:00.000Z'),
    milestones: [QUARTERLY_MILESTONE],
  });
  assert.ok(!excluded.some((d) => d.id === 'q1'), 'already-sent-for-this-quarter occurrence must be excluded');

  const nextQuarter = computeDueMilestones({
    wonAt,
    milestonesSent: [{ id: 'q1', sent_at: found.due_at }],
    now: new Date('2026-07-05T00:00:00.000Z'), // Q3 opened July 1
    milestones: [QUARTERLY_MILESTONE],
  });
  assert.ok(nextQuarter.some((d) => d.id === 'q1'), 'a later unsent quarter must still fire');
});

// ══════════════════════════════════════════════════════════════
// Section 5 — Enterprise: add_milestones + forced review
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: Enterprise tier — founder_welcome_call + dedicated_monthly_review added, forced review-only ===');

await test('Enterprise adds founder_welcome_call (day 1) + dedicated_monthly_review (monthly); default ids all survive', () => {
  const milestones = resolveMilestonesForLead({ subscription_tier: 'Enterprise' });
  const ids = milestones.map((m) => m.id);
  for (const id of DEFAULT_IDS) assert.ok(ids.includes(id), `${id} must still be present for Enterprise`);

  const founderCall = milestones.find((m) => m.id === 'founder_welcome_call');
  assert.ok(founderCall);
  assert.equal(founderCall.day, 1);
  assert.equal(founderCall.approval, 'review');

  const monthlyReview = milestones.find((m) => m.id === 'dedicated_monthly_review');
  assert.ok(monthlyReview);
  assert.equal(monthlyReview.recurring, 'monthly');
  assert.equal(monthlyReview.approval, 'review');
});

await test('tierForcesReviewOnly is true only for Enterprise', () => {
  assert.equal(tierForcesReviewOnly('Enterprise'), true);
  assert.equal(tierForcesReviewOnly('Starter'), false);
  assert.equal(tierForcesReviewOnly('Scale'), false);
  assert.equal(tierForcesReviewOnly('Growth'), false);
  assert.equal(tierForcesReviewOnly(undefined), false);
});

// ══════════════════════════════════════════════════════════════
// DB-backed sections — live sweep, real Message/approval enforcement
// ══════════════════════════════════════════════════════════════
await startTestMongo();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();
const NOW = new Date('2026-07-18T10:00:00.000Z');
const DAY0_SENT_AT = new Date(NOW.getTime() - 1000 * MS_PER_DAY);

async function makeWaAccount() {
  return Account.create({
    account_key: `wa-tier-${Date.now()}-${Math.random()}`,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000097',
    display_name: 'WA Tier Test Account',
    roles: [],
    daily_cap: 100,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });
}

let leadCounter = 0;
async function makeOnboardingLead(daysAgo, overrides = {}) {
  leadCounter += 1;
  const wonAt = new Date(NOW.getTime() - daysAgo * MS_PER_DAY);
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Tier Bakes ${leadCounter}`,
    owner_name: 'Rakesh Shah',
    pipeline_stage: 'onboarding_kickoff',
    won_at: wonAt,
    channels: { whatsapp: { number: `+9100000${String(50000 + leadCounter).padStart(5, '0')}`, verified: true, opted_in: true } },
    onboarding: { milestones_sent: [{ id: 'day_0_welcome', sent_at: DAY0_SENT_AT }] },
    ...overrides,
  });
}

console.log('\n=== Section 5b: live sweep — Enterprise kickoff_call (config approval:auto) forced to review, never auto-dispatched ===');

await test('Enterprise lead: kickoff_call is dispatched as a hardcoded review-gated Message, no auto_dispatch attempted', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeOnboardingLead(2, { subscription_tier: 'Enterprise' }); // kickoff_call (day_range [1,3]) due

  const sweep = await sweepOnboardingMilestones({ now: NOW });
  const results = sweep.per_brand.flatMap((b) => b.results).filter((r) => r.lead_id === String(lead._id));

  const kickoff = results.find((r) => r.milestone_id === 'kickoff_call');
  assert.ok(kickoff, 'kickoff_call must still be dispatched');
  assert.equal(kickoff.approval, 'review', 'Enterprise forces review even though config marks kickoff_call auto');
  assert.ok(!kickoff.auto_dispatch, 'a forced-review milestone must never attempt executeDispatch');

  const message = await Message.findById(kickoff.message_id).lean();
  assert.equal(message.approval.mode, 'review');
  assert.equal(message.approval.status, 'pending');

  const founderCall = results.find((r) => r.milestone_id === 'founder_welcome_call');
  assert.ok(founderCall, 'Enterprise-added founder_welcome_call must also be dispatched');
  assert.equal(founderCall.approval, 'review');
});

console.log('\n=== Section 6: Growth / no-tier — byte-for-byte identical to untiered behavior ===');

await test('resolveMilestonesForLead returns the exact base list for Growth and for no tier at all', () => {
  const base = getDefaultMilestones();
  assert.deepEqual(resolveMilestonesForLead({ subscription_tier: 'Growth' }), base);
  assert.deepEqual(resolveMilestonesForLead({}), base);
});

await test('live sweep: a Growth-tagged lead dispatches the exact same milestone set as an untiered lead', async () => {
  await clearTestDb();
  await makeWaAccount();

  const premierLead = await makeOnboardingLead(31, { subscription_tier: 'Growth' }); // one_month_review due
  const untaggedLead = await makeOnboardingLead(31); // no subscription_tier at all

  const sweep = await sweepOnboardingMilestones({ now: NOW });
  const premierResults = sweep.per_brand.flatMap((b) => b.results).filter((r) => r.lead_id === String(premierLead._id));
  const untaggedResults = sweep.per_brand.flatMap((b) => b.results).filter((r) => r.lead_id === String(untaggedLead._id));
  const premierIds = premierResults.map((r) => r.milestone_id).sort();
  const untaggedIds = untaggedResults.map((r) => r.milestone_id).sort();

  assert.deepEqual(premierIds, untaggedIds, 'Growth must dispatch identically to an untiered lead');
  assert.ok(premierIds.includes('one_month_review'));

  const oneMonthResult = premierResults.find((r) => r.milestone_id === 'one_month_review');
  const oneMonthMsg = await Message.findById(oneMonthResult.message_id).lean();
  assert.equal(oneMonthMsg.approval.mode, 'review'); // one_month_review's own config approval — not force-changed
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
