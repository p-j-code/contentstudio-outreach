/**
 * Integration: review-gate end-to-end.
 *
 * Walks a lead through:
 *   1. Discovery creates it with `initialReviewStatus()` based on source
 *   2. ICP scorer assigns tier
 *   3. `postIcpReviewStatus()` flips to approved/pending based on tier
 *   4. Operator action via review-button handler updates final status
 *
 * Doesn't run the real workers (no BullMQ here) — instead drives the same
 * logic functions the workers use, against a real Mongo. That covers the
 * persistence + query layer that pure logic tests can't.
 */
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: review-gate end-to-end ===\n');
await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { initialReviewStatus, postIcpReviewStatus } = await import(
  '../../dist/lead-management/review-gate.js'
);
const { icpScorerProvider } = await import('../../dist/enrichment/icp-scorer.js');

// Mini helper: create a lead the way discovery would, then run ICP, then apply
// the resulting updates.
async function createAndScore({ source, signals, business_name = 'Test Co' }) {
  const initStatus = initialReviewStatus(source);
  const lead = await Lead.create({
    source,
    discovery_sources: [source],
    first_discovered_via: source,
    business_name,
    geo: { city: 'Pune' },
    signals,
    pipeline_stage: 'cold',
    deal_weight: 10,
    tier: 'C',
    engagement: {
      review_status: initStatus,
      ...(initStatus === 'approved' && {
        reviewed_at: new Date(),
        reviewed_by: 'auto:source_whitelist',
      }),
    },
  });

  // Run ICP synchronously and apply updates
  const result = await icpScorerProvider.enrich(lead);
  if (result.ok && result.updates) {
    if (result.updates.icp_score !== undefined) lead.icp_score = result.updates.icp_score;
    if (result.updates.tier !== undefined) lead.tier = result.updates.tier;
    if (result.updates.engagement) {
      const e = (lead.engagement ?? {});
      Object.assign(e, result.updates.engagement);
      lead.engagement = e;
      lead.markModified('engagement');
    }
    await lead.save();
  }
  return await Lead.findById(lead._id).lean();
}

// ============================================================
// Test 1: tier-A from referral lands in pending_review and stays there
// ============================================================
{
  const lead = await createAndScore({
    source: 'referral',
    signals: {
      has_website: true,
      ig_active: true,
      celebration_focus: true,
      festival_campaigns: true,
      estimated_store_count: 3,
    },
  });
  assert.equal(lead.tier, 'A', `expected tier A from strong signals, got ${lead.tier} (score ${lead.icp_score})`);
  assert.equal(lead.engagement.review_status, 'pending_review');
  console.log(`  ✓ referral + strong signals → tier A, pending_review (score ${lead.icp_score})`);
}

// ============================================================
// Test 2: a tier outside review_tiers auto-approves at ICP time
// ============================================================
// All three tiers ship as review; narrow the list to A and B for the rest of this file.
// ICP rubric: has_website +15, ig_active +15 = 30 → tier C (20-49 band).
// Just ig_active alone is 15, which lands in tier rejected (0-19) — kept that
// case for Test 2b below to verify rejected also auto-approves.
config().__setAgentOverrideForTest({
  engagement_review: { ...config().agent.engagement_review, review_tiers: ['A', 'B'] },
});
{
  await clearTestDb();
  const lead = await createAndScore({
    source: 'referral',
    signals: { has_website: true, ig_active: true, celebration_focus: false }, // 30 → C
  });
  assert.equal(lead.tier, 'C', `expected tier C, got ${lead.tier} (score ${lead.icp_score})`);
  assert.equal(lead.engagement.review_status, 'approved');
  console.log(`  ✓ referral + tier-C signals → tier C, auto-approved (score ${lead.icp_score})`);
}

// ============================================================
// Test 2b: ICP-rejected leads also auto-approve (engagement filter blocks
// by tier anyway, so review_status is irrelevant — but we set it to
// 'approved' for symmetry with other below-review-tier states).
// ============================================================
{
  await clearTestDb();
  const lead = await createAndScore({
    source: 'referral',
    signals: { has_website: false, ig_active: true, celebration_focus: false }, // 15 → rejected
  });
  assert.equal(lead.tier, 'rejected', `expected rejected, got ${lead.tier} (score ${lead.icp_score})`);
  assert.equal(lead.engagement.review_status, 'approved');
  console.log(`  ✓ referral + weak signals → tier rejected, auto-approved (score ${lead.icp_score})`);
}

// ============================================================
// Test 3: manual source auto-approves regardless of tier (it's in
// auto_approve_sources)
// ============================================================
{
  await clearTestDb();
  const lead = await createAndScore({
    source: 'manual',
    signals: {
      has_website: true,
      ig_active: true,
      celebration_focus: true,
      festival_campaigns: true,
      estimated_store_count: 3,
    },
  });
  assert.equal(lead.tier, 'A');
  assert.equal(
    lead.engagement.review_status,
    'approved',
    'manual + tier A should still auto-approve (manual is in auto_approve_sources)',
  );
  assert.equal(lead.engagement.reviewed_by, 'auto:source_whitelist');
  console.log('  ✓ manual + tier A → auto-approved (operator vouched at add time)');
}

// ============================================================
// Test 4: wholesale-only-hint triggers tier-rejected, which auto-approves
//         (engagement worker will skip it for being rejected, not for the gate)
// ============================================================
{
  await clearTestDb();
  const lead = await createAndScore({
    source: 'referral',
    signals: {
      has_website: true,
      ig_active: true,
      celebration_focus: true,
      wholesale_only_hint: true, // -40 deduction
    },
  });
  assert.equal(lead.tier, 'rejected', `expected rejected, got ${lead.tier} (score ${lead.icp_score})`);
  assert.equal(
    lead.engagement.review_status,
    'approved',
    'rejected tier auto-approves (engagement filter blocks by tier anyway)',
  );
  console.log('  ✓ wholesale_only_hint → tier rejected (review_status doesn\'t matter)');
}

// ============================================================
// Test 5: operator-rejected stays rejected on re-discovery (sticky)
// ============================================================
{
  await clearTestDb();
  // First discovery → tier A pending
  const first = await createAndScore({
    source: 'referral',
    signals: {
      has_website: true,
      ig_active: true,
      celebration_focus: true,
      festival_campaigns: true,
      estimated_store_count: 3,
    },
    business_name: 'Sticky Test',
  });
  assert.equal(first.engagement.review_status, 'pending_review');

  // Operator rejects via button handler logic
  const lead = await Lead.findById(first._id);
  const eng = lead.engagement ?? {};
  eng.review_status = 'rejected';
  eng.reviewed_at = new Date();
  eng.reviewed_by = 'tg:test-operator';
  lead.engagement = eng;
  lead.markModified('engagement');
  await lead.save();

  // Now simulate re-discovery: postIcpReviewStatus runs again with tier A
  const next = postIcpReviewStatus({
    current: 'rejected',
    source: 'gmaps', // different source, but still in review_tiers
    tier: 'A',
  });
  assert.equal(next, null, 'rejected is sticky — no change');
  console.log('  ✓ operator rejection is sticky against re-discovery from any source');
}

// ============================================================
// Test 6: review queue query (the one /lead review uses)
// ============================================================
{
  await clearTestDb();
  // Seed: 3 pending-A, 2 pending-B, 1 approved-A, 1 rejected-A, 1 pending-A-but-deleted
  const seeds = [
    { name: 'A1', tier: 'A', status: 'pending_review' },
    { name: 'A2', tier: 'A', status: 'pending_review' },
    { name: 'A3', tier: 'A', status: 'pending_review' },
    { name: 'B1', tier: 'B', status: 'pending_review' },
    { name: 'B2', tier: 'B', status: 'pending_review' },
    { name: 'A_approved', tier: 'A', status: 'approved' },
    { name: 'A_rejected', tier: 'A', status: 'rejected' },
    { name: 'A_deleted', tier: 'A', status: 'pending_review', deleted: true },
    { name: 'C_pending', tier: 'C', status: 'pending_review' }, // unusual: shouldn't be in tier A/B queue
  ];
  for (const s of seeds) {
    const lead = await Lead.create({
      source: 'referral',
      business_name: s.name,
      tier: s.tier,
      pipeline_stage: 'cold',
      engagement: { review_status: s.status },
      ...(s.deleted && { deleted_at: new Date() }),
    });
    void lead;
  }

  // This is the exact query from handleReview() in src/telegram/commands/lead.ts
  const pending = await Lead.find({
    'engagement.review_status': 'pending_review',
    tier: { $in: ['A', 'B'] },
    deleted_at: null,
  })
    .sort({ tier: 1, createdAt: -1 })
    .lean();

  assert.equal(pending.length, 5, `expected 5 pending A/B, got ${pending.length}`);
  // A first (sorted ascending: A < B alphabetically), then B
  assert.equal(pending[0].tier, 'A');
  assert.equal(pending[3].tier, 'B');
  // C_pending and A_deleted not in queue
  assert.ok(!pending.some((p) => p.business_name === 'C_pending'));
  assert.ok(!pending.some((p) => p.business_name === 'A_deleted'));
  console.log('  ✓ review-queue query returns 5 (A×3 + B×2), excludes C/approved/rejected/deleted');
}

console.log('\n✅ review-gate integration: 7/7 passed\n');
