/**
 * health detection: onboarding_in_progress ->
 * activated -> healthy.
 *
 * Proves:
 *   Section 1 — runHealthDetectionForLead(): a lead in onboarding_in_progress
 *     with the kickoff_call milestone in its onboarding.milestones_sent
 *     ledger CASes to activated (activated_at stamped); a lead without that
 *     signal stays onboarding_in_progress.
 *   Section 2 — a lead in activated whose activated_at is >= 30 days old (and
 *     no at-risk history — enforced today via the CAS's own pipeline_stage
 *     guard, per health-detector.ts's file header) CASes to healthy
 *     (healthy_since stamped); a lead not yet 30 days activated stays put.
 *   Section 3 — both CAS writes are idempotent under a duplicate detector run
 *     for the same lead (direct advanceLeadToActivated/advanceLeadToHealthy
 *     double-call, AND a full runHealthDetectionForLead re-run against a
 *     freshly refetched, now-terminal lead).
 *   Section 4 — score-conversation.ts's extractSignals reads the real
 *     Lead.activated_at schema field (no forward-compat cast) correctly for
 *     churned_within_60d.
 *
 * Run: tsc && node tests/unit/onboarding-health.test.mjs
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
  HEALTHY_THRESHOLD_DAYS,
  hasActivationSignal,
  isHealthyEligible,
  advanceLeadToActivated,
  advanceLeadToHealthy,
  runHealthDetectionForLead,
} = await import('../../dist/onboarding/health-detector.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-19T10:00:00.000Z');

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Test Bakes ${leadCounter}`,
    owner_name: 'Rakesh Shah',
    pipeline_stage: 'onboarding_in_progress',
    won_at: new Date(NOW.getTime() - 40 * MS_PER_DAY),
    onboarding: { milestones_sent: [{ id: 'day_0_welcome', sent_at: new Date(NOW.getTime() - 39 * MS_PER_DAY) }] },
    ...overrides,
  });
}

await startTestMongo();
await clearTestDb();

console.log('\n=== Section 1: onboarding_in_progress -> activated ===');

await test('pure hasActivationSignal: true iff kickoff_call is in the ledger', () => {
  assert.equal(hasActivationSignal([{ id: 'day_0_welcome' }]), false);
  assert.equal(hasActivationSignal([{ id: 'day_0_welcome' }, { id: 'kickoff_call' }]), true);
});

await test('a lead with kickoff_call sent transitions to activated, activated_at stamped', async () => {
  const lead = await makeLead({
    onboarding: {
      milestones_sent: [
        { id: 'day_0_welcome', sent_at: new Date(NOW.getTime() - 39 * MS_PER_DAY) },
        { id: 'kickoff_call', sent_at: new Date(NOW.getTime() - 35 * MS_PER_DAY) },
      ],
    },
  });

  const result = await runHealthDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'activated');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'activated');
  assert.equal(fresh.activated_at.getTime(), NOW.getTime());
});

await test('a lead without kickoff_call sent stays onboarding_in_progress', async () => {
  const lead = await makeLead();

  const result = await runHealthDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'onboarding_in_progress');
  assert.equal(fresh.activated_at, undefined);
});

console.log('\n=== Section 2: activated -> healthy ===');

await test('pure isHealthyEligible: threshold is exactly HEALTHY_THRESHOLD_DAYS (30)', () => {
  assert.equal(HEALTHY_THRESHOLD_DAYS, 30);
  const justUnder = new Date(NOW.getTime() - (30 * MS_PER_DAY - 1000));
  const exactly = new Date(NOW.getTime() - 30 * MS_PER_DAY);
  assert.equal(isHealthyEligible(justUnder, NOW), false);
  assert.equal(isHealthyEligible(exactly, NOW), true);
  assert.equal(isHealthyEligible(undefined, NOW), false);
});

await test('an activated lead past the 30d threshold transitions to healthy, healthy_since stamped', async () => {
  const activatedAt = new Date(NOW.getTime() - 31 * MS_PER_DAY);
  const lead = await makeLead({ pipeline_stage: 'activated', activated_at: activatedAt });

  const result = await runHealthDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'healthy');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
  assert.equal(fresh.healthy_since.getTime(), NOW.getTime());
});

await test('an activated lead under the 30d threshold stays activated', async () => {
  const activatedAt = new Date(NOW.getTime() - 10 * MS_PER_DAY);
  const lead = await makeLead({ pipeline_stage: 'activated', activated_at: activatedAt });

  const result = await runHealthDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'activated');
  assert.equal(fresh.healthy_since, undefined);
});

console.log('\n=== Section 3: idempotency under a duplicate detector run ===');

await test('advanceLeadToActivated called twice for the same lead only writes once', async () => {
  const lead = await makeLead();
  const first = await advanceLeadToActivated(lead._id, NOW);
  assert.ok(first, 'first call CASes onboarding_in_progress -> activated');
  const second = await advanceLeadToActivated(lead._id, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second, null, 'second call is a no-op — filter no longer matches');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'activated');
  assert.equal(fresh.activated_at.getTime(), NOW.getTime(), 'activated_at from the FIRST call, not clobbered');
});

await test('advanceLeadToHealthy called twice for the same lead only writes once', async () => {
  const activatedAt = new Date(NOW.getTime() - 31 * MS_PER_DAY);
  const lead = await makeLead({ pipeline_stage: 'activated', activated_at: activatedAt });
  const first = await advanceLeadToHealthy(lead._id, NOW);
  assert.ok(first, 'first call CASes activated -> healthy');
  const second = await advanceLeadToHealthy(lead._id, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second, null, 'second call is a no-op — filter no longer matches');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
  assert.equal(fresh.healthy_since.getTime(), NOW.getTime(), 'healthy_since from the FIRST call, not clobbered');
});

await test('a full runHealthDetectionForLead re-run against a freshly refetched lead is a strict no-op', async () => {
  const lead = await makeLead({
    onboarding: {
      milestones_sent: [{ id: 'kickoff_call', sent_at: new Date(NOW.getTime() - 35 * MS_PER_DAY) }],
    },
  });

  const first = await runHealthDetectionForLead(lead, NOW);
  assert.equal(first.transition, 'activated');

  // Simulate a second sweep pass re-running against the SAME (now-stale)
  // pipeline_stage from a fresh refetch would show 'activated' with
  // activated_at only 1 day old — not yet healthy-eligible, so this also
  // proves the detector never double-fires activation.
  const refetched = await Lead.findById(lead._id);
  const second = await runHealthDetectionForLead(refetched, NOW);
  assert.equal(second.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'activated', 'still activated — not double-advanced or clobbered');
  assert.equal(fresh.activated_at.getTime(), NOW.getTime());
});

console.log('\n=== Section 4: score-conversation.ts reads the real activated_at field ===');

await test('extractSignals churned_within_60d reads Lead.activated_at with no forward-compat cast', async () => {
  const { _extractSignalsForTest } = await import('../../dist/learning/score-conversation.js');
  // extractSignals compares with the real clock, so this date must be relative to it.
  const activatedAt = new Date(Date.now() - 10 * MS_PER_DAY);
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Churned Co',
    pipeline_stage: 'churned',
    deal_weight: 5,
    tier: 'B',
    activated_at: activatedAt,
  });

  const conv = { started_at: new Date(NOW.getTime() - 60 * MS_PER_DAY), total_outbound: 3, total_inbound: 2, total_turns: 5 };
  const signals = _extractSignalsForTest(conv, lead, []);
  assert.equal(signals.churned_within_60d, true, 'activated 10d before a churn <60d ago');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
