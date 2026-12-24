import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import {
  initialReviewStatus,
  postIcpReviewStatus,
} from '../../dist/lead-management/review-gate.js';

import { config } from '../../dist/config/loader.js';

console.log('Review-gate sanity tests\n');

// Tests 1-10 exercise the OPERATOR-REVIEW posture:
//   engagement_review.enabled: true
//   auto_approve_sources: [manual]
//   review_tiers: [A, B]
//
// That is no longer what config/agent.yaml ships (autonomous outreach runs with
// `review_tiers: []`, covered in tests 11-14 below), so the posture is set here
// explicitly rather than inherited from the live YAML. A gate this load-bearing
// should be tested in BOTH configurations, and neither should be one config edit
// away from silently losing its coverage.
function setReviewTiers(tiers) {
  const cfg = config();
  cfg.agent.engagement_review = { ...cfg.agent.engagement_review, review_tiers: tiers };
}
setReviewTiers(['A', 'B']);

// ===== Test 1: manual source always auto-approves at lead creation =====
{
  const status = initialReviewStatus('manual');
  console.log(`Test 1 — initialReviewStatus('manual') = '${status}'`);
  assert.equal(status, 'approved');
  console.log('  ✓ Manual adds auto-approve at creation\n');
}

// ===== Test 2: non-manual sources hold pending_review initially =====
{
  const ig = initialReviewStatus('referral');
  const gmaps = initialReviewStatus('gmaps');
  const mock = initialReviewStatus('mock');
  console.log(`Test 2 — referral='${ig}', gmaps='${gmaps}', mock='${mock}'`);
  assert.equal(ig, 'pending_review');
  assert.equal(gmaps, 'pending_review');
  assert.equal(mock, 'pending_review');
  console.log('  ✓ Auto-discovery sources land in pending_review\n');
}

// ===== Test 3: tier A from referral stays pending_review post-ICP =====
{
  const result = postIcpReviewStatus({
    current: 'pending_review',
    source: 'referral',
    tier: 'A',
  });
  console.log(`Test 3 — tier A pending → ${result}`);
  assert.equal(result, null, 'No change — A stays pending_review');
  console.log('  ✓ Tier A from auto-discovery requires review\n');
}

// ===== Test 4: tier B from referral stays pending_review post-ICP =====
{
  const result = postIcpReviewStatus({
    current: 'pending_review',
    source: 'gmaps',
    tier: 'B',
  });
  console.log(`Test 4 — tier B pending → ${result}`);
  assert.equal(result, null);
  console.log('  ✓ Tier B from auto-discovery requires review\n');
}

// ===== Test 5: tier C from referral auto-approves post-ICP =====
{
  const result = postIcpReviewStatus({
    current: 'pending_review',
    source: 'referral',
    tier: 'C',
  });
  console.log(`Test 5 — tier C pending → ${result}`);
  assert.equal(result, 'approved');
  console.log('  ✓ Tier C auto-approves (below review_tiers threshold)\n');
}

// ===== Test 6: tier rejected auto-approves (engagement worker skips anyway) =====
{
  const result = postIcpReviewStatus({
    current: 'pending_review',
    source: 'gmaps',
    tier: 'rejected',
  });
  console.log(`Test 6 — tier rejected pending → ${result}`);
  assert.equal(result, 'approved', 'rejected leads bypass review (engagement filter blocks them anyway)');
  console.log('  ✓ Tier rejected does not need review (cant be engaged anyway)\n');
}

// ===== Test 7: manual source with tier A post-ICP — stays approved =====
{
  const result = postIcpReviewStatus({
    current: 'approved',
    source: 'manual',
    tier: 'A',
  });
  console.log(`Test 7 — manual tier A, current=approved → ${result}`);
  assert.equal(result, null, 'Already approved, no change');
  console.log('  ✓ Manual+approved is sticky\n');
}

// ===== Test 8: operator-rejected lead is sticky — ICP does not override =====
{
  const result = postIcpReviewStatus({
    current: 'rejected',
    source: 'referral',
    tier: 'A',
  });
  console.log(`Test 8 — operator-rejected, tier A → ${result}`);
  assert.equal(result, null);
  console.log('  ✓ Operator rejection is sticky against re-discovery\n');
}

// ===== Test 9: operator-approved lead with tier A — sticky, no re-review =====
{
  const result = postIcpReviewStatus({
    current: 'approved',
    source: 'referral',
    tier: 'A',
  });
  console.log(`Test 9 — operator-approved A → ${result}`);
  assert.equal(result, null);
  console.log('  ✓ Once approved, multi-source re-discovery does not bounce back to review\n');
}

// ===== Test 10: undefined current (legacy lead pre-PR4), tier C → approved =====
{
  const result = postIcpReviewStatus({
    current: undefined,
    source: 'gmaps',
    tier: 'C',
  });
  console.log(`Test 10 — undefined current, tier C → ${result}`);
  assert.equal(result, 'approved');
  console.log('  ✓ Legacy leads (pre-PR4) get sensible defaults via ICP\n');
}

// ============================================================
// Autonomous posture — `review_tiers: []` (what config/agent.yaml ships).
// No tier waits for an operator, but the gate MECHANISM stays live: a manual
// rejection is still sticky, and a lead is still only released once the ICP
// scorer has actually tiered it.
// ============================================================
setReviewTiers([]);

// ===== Test 11: tier A auto-approves post-ICP (no operator step) =====
{
  const result = postIcpReviewStatus({ current: 'pending_review', source: 'referral', tier: 'A' });
  console.log(`Test 11 — autonomous: tier A pending → ${result}`);
  assert.equal(result, 'approved');
  console.log('  ✓ Tier A flows through with no operator step\n');
}

// ===== Test 12: tier B likewise =====
{
  const result = postIcpReviewStatus({ current: 'pending_review', source: 'gmaps', tier: 'B' });
  console.log(`Test 12 — autonomous: tier B pending → ${result}`);
  assert.equal(result, 'approved');
  console.log('  ✓ Tier B flows through with no operator step\n');
}

// ===== Test 13: an operator rejection is STILL sticky =====
{
  const result = postIcpReviewStatus({ current: 'rejected', source: 'referral', tier: 'A' });
  console.log(`Test 13 — autonomous: operator-rejected tier A → ${result}`);
  assert.equal(result, null, 'A rejection must survive autonomous mode');
  console.log('  ✓ Autonomy does not override an explicit rejection\n');
}

// ===== Test 14: discovery still stamps pending_review before the ICP scorer =====
{
  // The release happens at postIcpReviewStatus, NOT at persist time. Nothing is
  // emailed on a lead we have not scored and tiered.
  const status = initialReviewStatus('gmaps');
  console.log(`Test 14 — autonomous: initialReviewStatus('gmaps') = '${status}'`);
  assert.equal(status, 'pending_review');
  console.log('  ✓ A lead is only released once the ICP scorer has tiered it\n');
}

console.log('All review-gate tests passed ✓');
