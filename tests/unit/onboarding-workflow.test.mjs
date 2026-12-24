/**
 * onboarding milestone config parser + due-date
 * engine + kickoff CAS.
 *
 * Proves:
 *   Section 1 — computeDueMilestones() against the REAL parsed
 *     config/onboarding/workflow.yaml default_milestones: a day-based
 *     milestone (day_14_check), a day_range-based milestone (kickoff_call),
 *     and the recurring monthly_usage_report, at various `now` offsets, with
 *     already-sent ids excluded.
 *   Section 2 — runOnboardingKickoff(): a won lead's pipeline_stage CASes to
 *     onboarding_kickoff exactly once, and a day_0_welcome Message is created
 *     in the same flow with variant_label persisted + Lead.onboarding.
 *     milestones_sent recording exactly one entry.
 *   Section 3 — a second identical call is a strict no-op (idempotent replay
 *     guard): no duplicate pipeline_stage write, no duplicate Message, ledger
 *     still has exactly one entry.
 *   Section 4 — draftMilestoneMessage() falls back to a planner-generated
 *     draft (never throws) when a milestone's kb_intent doesn't resolve to a
 *     loaded config/kb/intents/ file.
 *
 * Run: tsc && node tests/unit/onboarding-workflow.test.mjs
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
  draftMilestoneMessage,
  runOnboardingKickoff,
} = await import('../../dist/onboarding/workflow-runner.js');

// ══════════════════════════════════════════════════════════════
// Section 1 — computeDueMilestones against the real parsed config
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: computeDueMilestones (pure, real config) ===');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const WON_AT = new Date('2026-01-01T00:00:00.000Z');

await test('default_milestones parses with the expected ids present', () => {
  const milestones = getDefaultMilestones();
  const ids = milestones.map((m) => m.id);
  for (const expected of ['day_0_welcome', 'kickoff_call', 'data_migration_setup', 'day_14_check', 'monthly_usage_report']) {
    assert.ok(ids.includes(expected), `missing milestone id: ${expected}`);
  }
});

await test('day-based milestone (day_14_check) is not due before day 14, due at/after', () => {
  const notYet = computeDueMilestones({
    wonAt: WON_AT,
    milestonesSent: [],
    now: new Date(WON_AT.getTime() + 10 * MS_PER_DAY),
  });
  assert.ok(!notYet.some((d) => d.id === 'day_14_check'), 'day_14_check must not be due at day 10');

  const due = computeDueMilestones({
    wonAt: WON_AT,
    milestonesSent: [],
    now: new Date(WON_AT.getTime() + 14 * MS_PER_DAY),
  });
  const found = due.find((d) => d.id === 'day_14_check');
  assert.ok(found, 'day_14_check must be due at day 14');
  assert.equal(found.approval, 'review', 'every milestone ships as review');
  assert.equal(found.kb_intent, 'onboarding_day_14_check');
});

await test('day_range-based milestone (kickoff_call, day_range [1,3]) opens at the lower bound', () => {
  const before = computeDueMilestones({
    wonAt: WON_AT,
    milestonesSent: [],
    now: new Date(WON_AT.getTime() + 0.5 * MS_PER_DAY),
  });
  assert.ok(!before.some((d) => d.id === 'kickoff_call'), 'kickoff_call must not be due before day 1');

  const within = computeDueMilestones({
    wonAt: WON_AT,
    milestonesSent: [],
    now: new Date(WON_AT.getTime() + 2 * MS_PER_DAY),
  });
  assert.ok(within.some((d) => d.id === 'kickoff_call'), 'kickoff_call must be due within its day_range window');
});

await test('already-sent milestone ids are excluded from the due set', () => {
  const due = computeDueMilestones({
    wonAt: WON_AT,
    milestonesSent: [{ id: 'day_14_check', sent_at: new Date(WON_AT.getTime() + 14 * MS_PER_DAY) }],
    now: new Date(WON_AT.getTime() + 20 * MS_PER_DAY),
  });
  assert.ok(!due.some((d) => d.id === 'day_14_check'), 'already-sent day_14_check must be excluded');
});

await test('recurring monthly_usage_report: due once its period arrives, excluded once sent for that period', () => {
  // Before won -> occurrence predates the customer; not due.
  const tooEarly = computeDueMilestones({
    wonAt: new Date('2026-01-15T00:00:00.000Z'),
    milestonesSent: [],
    now: new Date('2026-01-20T00:00:00.000Z'), // occurrence for Jan (day 1) predates won_at (Jan 15)
  });
  assert.ok(!tooEarly.some((d) => d.id === 'monthly_usage_report'), 'must not be due before a full period has opened');

  // A full month later, the Feb-1 occurrence is due.
  const due = computeDueMilestones({
    wonAt: new Date('2026-01-15T00:00:00.000Z'),
    milestonesSent: [],
    now: new Date('2026-02-03T00:00:00.000Z'),
  });
  const found = due.find((d) => d.id === 'monthly_usage_report');
  assert.ok(found, 'monthly_usage_report must be due once its calendar period has opened');

  // Already sent for that exact period -> excluded; a later, unsent period still fires.
  const excluded = computeDueMilestones({
    wonAt: new Date('2026-01-15T00:00:00.000Z'),
    milestonesSent: [{ id: 'monthly_usage_report', sent_at: found.due_at }],
    now: new Date('2026-02-03T00:00:00.000Z'),
  });
  assert.ok(!excluded.some((d) => d.id === 'monthly_usage_report'), 'sent-for-this-period occurrence must be excluded');

  const nextPeriod = computeDueMilestones({
    wonAt: new Date('2026-01-15T00:00:00.000Z'),
    milestonesSent: [{ id: 'monthly_usage_report', sent_at: found.due_at }],
    now: new Date('2026-03-05T00:00:00.000Z'),
  });
  assert.ok(nextPeriod.some((d) => d.id === 'monthly_usage_report'), 'a later unsent period must still fire');
});

// ══════════════════════════════════════════════════════════════
// Section 2-4 — DB-backed kickoff flow
// ══════════════════════════════════════════════════════════════
await startTestMongo();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();

async function makeWaAccount() {
  return Account.create({
    account_key: `wa-onboarding-${Date.now()}-${Math.random()}`,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000099',
    display_name: 'WA Onboarding Test Account',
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

async function makeWonLead(overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Bakes',
    owner_name: 'Rakesh Shah',
    pipeline_stage: 'won',
    won_at: new Date(Date.now() - 3 * 60 * 60 * 1000), // 3h ago — past day_0_welcome's 2h offset
    channels: { whatsapp: { number: '+910000010001', verified: true, opted_in: true } },
    ...overrides,
  });
}

console.log('\n=== Section 2: runOnboardingKickoff — CAS + day_0_welcome dispatch ===');

await test('advances won -> onboarding_kickoff and creates a day_0_welcome Message with variant_label', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeWonLead();

  const result = await runOnboardingKickoff({ lead_id: String(lead._id) });
  assert.equal(result.ok, true);
  assert.equal(result.pipeline_stage, 'onboarding_kickoff');
  assert.equal(result.day0_dispatched, true);
  assert.ok(result.day0_message_id, 'a day0 message id is returned');

  const freshLead = await Lead.findById(lead._id).lean();
  assert.equal(freshLead.pipeline_stage, 'onboarding_kickoff');
  assert.equal(freshLead.onboarding.milestones_sent.length, 1);
  assert.equal(freshLead.onboarding.milestones_sent[0].id, 'day_0_welcome');
  assert.ok(freshLead.onboarding.milestones_sent[0].sent_at instanceof Date);

  const message = await Message.findById(result.day0_message_id).lean();
  assert.ok(message, 'day_0_welcome Message exists');
  assert.ok(message.variant_label, 'variant_label persisted');
  assert.match(message.variant_label, /^KB:onboarding_welcome\//);
  assert.equal(message.approval.mode, 'review');
  assert.equal(message.approval.status, 'pending');
  assert.equal(message.direction, 'outbound');
  assert.equal(message.channel, 'whatsapp');
});

console.log('\n=== Section 3: replayed job is a strict no-op ===');

await test('a second identical onboarding_kickoff call does not duplicate anything', async () => {
  await clearTestDb();
  await makeWaAccount();
  const lead = await makeWonLead();

  const first = await runOnboardingKickoff({ lead_id: String(lead._id) });
  assert.equal(first.day0_dispatched, true);

  const second = await runOnboardingKickoff({ lead_id: String(lead._id) });
  assert.equal(second.day0_dispatched, false, 'replay must not re-dispatch');
  assert.equal(second.reason, 'not_won', 'replay is rejected by the CAS guard (lead no longer won)');

  const freshLead = await Lead.findById(lead._id).lean();
  assert.equal(freshLead.pipeline_stage, 'onboarding_kickoff', 'pipeline_stage not re-written');
  assert.equal(freshLead.onboarding.milestones_sent.length, 1, 'ledger still has exactly one entry');

  const messages = await Message.find({ lead_id: lead._id }).lean();
  assert.equal(messages.length, 1, 'exactly one day_0_welcome Message ever created');
});

await test('a lead not in won stage is a safe no-op (lead_not_found for a missing id)', async () => {
  await clearTestDb();
  const { Types } = await import('mongoose');
  const result = await runOnboardingKickoff({ lead_id: String(new Types.ObjectId()) });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'lead_not_found');
  assert.equal(result.day0_dispatched, false);
});

console.log('\n=== Section 4: KB-missing fallback never throws ===');

await test('draftMilestoneMessage falls back to a planner draft when kb_intent does not resolve', async () => {
  await clearTestDb();
  const lead = await makeWonLead();
  const bogusMilestone = {
    id: 'day_0_welcome',
    action: 'send_welcome_message',
    approval: 'review',
    kb_intent: 'this_intent_does_not_exist_anywhere',
    due_at: new Date(),
  };

  const draft = await draftMilestoneMessage(lead, bogusMilestone, 'whatsapp', BRAND);
  assert.ok(draft.body && draft.body.length > 0, 'a usable draft body is returned, not a throw');
  assert.equal(draft.source, 'ai');
  assert.match(draft.variant_label, /^AI:/);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
