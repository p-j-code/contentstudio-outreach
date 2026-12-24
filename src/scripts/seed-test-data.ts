/**
 * Test-data seeder.
 *
 * Populates a few discovery runs + ~30 leads spanning all tiers and review
 * states so the operator can poke at /lead review, /lead list, /discovery-rank,
 * /strategies rank, /strategies recommend without waiting for real discovery.
 *
 * Usage:
 *   npx tsc
 *   node dist/scripts/seed-test-data.js
 *
 * Or with a different DB:
 *   MONGODB_DB_NAME=acme-play node dist/scripts/seed-test-data.js
 *
 * Idempotency: drops any docs from this seeder's "Test" naming pattern before
 * inserting, so re-running is safe. Existing real data is untouched.
 */

import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { DiscoveryRun } from '../db/models/discovery-run.js';
import { defaultBrand } from '../config/brand.js';

const SEED_TAG = 'seed:test-data';
const NOW = Date.now();
const ONE_DAY = 24 * 60 * 60 * 1000;

interface LeadPlan {
  name: string;
  source: 'referral' | 'gmaps' | 'manual';
  tier: LeadDoc['tier'];
  icp: number;
  status: NonNullable<LeadDoc['engagement']>['review_status'];
  phone?: string;
  ig?: string;
  reviewed_by?: string;
}

async function main(): Promise<void> {
  await connectMongo();
  try {
    // Wipe previous seed data
    const delLeads = await Lead.deleteMany({ 'source_metadata.seed_tag': SEED_TAG });
    const delRuns = await DiscoveryRun.deleteMany({ geo: `seed:${SEED_TAG}` });
    console.log(`Cleared ${delLeads.deletedCount} prior seed leads, ${delRuns.deletedCount} prior seed runs`);

    // ============================================================
    // DISCOVERY RUNS — spread across last 14 days, mix of strategies
    // ============================================================
    const runs = [
      // ig_focused — 4 invocations
      ...Array(4)
        .fill(0)
        .map((_, i) => ({
          source: 'referral' as const,
          strategy_run_id: `seed-ig-focused-${i}`,
          strategy_name: 'ig_focused',
          started_at: new Date(NOW - (10 - i * 2) * ONE_DAY),
          cost_inr: 6.5 + i * 0.5,
          candidates_found: 18,
          new_leads_created: 14,
          duplicates_skipped: 4,
        })),
      // gmaps_only — 3 invocations, expensive
      ...Array(3)
        .fill(0)
        .map((_, i) => ({
          source: 'gmaps' as const,
          strategy_run_id: `seed-gmaps-only-${i}`,
          strategy_name: 'gmaps_only',
          started_at: new Date(NOW - (8 - i * 3) * ONE_DAY),
          cost_inr: 145 + i * 5,
          candidates_found: 20,
          new_leads_created: 16,
          duplicates_skipped: 4,
        })),
      // ig_plus_gmaps — 2 invocations (one of each component each)
      ...Array(2)
        .fill(0)
        .flatMap((_, i) => [
          {
            source: 'referral' as const,
            strategy_run_id: `seed-mix-${i}`,
            strategy_name: 'ig_plus_gmaps',
            started_at: new Date(NOW - (5 - i * 2) * ONE_DAY),
            cost_inr: 5,
            candidates_found: 15,
            new_leads_created: 11,
            duplicates_skipped: 4,
          },
          {
            source: 'gmaps' as const,
            strategy_run_id: `seed-mix-${i}`,
            strategy_name: 'ig_plus_gmaps',
            started_at: new Date(NOW - (5 - i * 2) * ONE_DAY + 100),
            cost_inr: 60,
            candidates_found: 8,
            new_leads_created: 6,
            duplicates_skipped: 2,
          },
        ]),
    ];

    const runDocs = [];
    for (const r of runs) {
      const doc = await DiscoveryRun.create({
        brand: defaultBrand(),
        ...r,
        geo: `seed:${SEED_TAG}`,
        finished_at: new Date(r.started_at.getTime() + 60_000),
        ok: true,
      });
      runDocs.push(doc);
    }
    console.log(`Created ${runDocs.length} discovery runs`);

    // ============================================================
    // LEADS — varied tiers, statuses, sources
    // ============================================================
    const leadPlans: LeadPlan[] = [
      // Tier A pending — these will show up in /lead review
      { name: 'Test Hearthside Kothrud', source: 'referral', tier: 'A', icp: 85, status: 'pending_review', phone: '+910000015033' },
      { name: 'Test Windmill Aundh', source: 'referral', tier: 'A', icp: 82, status: 'pending_review', ig: 'test_windmill_aundh' },
      { name: 'Test Larkspur Hadapsar', source: 'gmaps', tier: 'A', icp: 81, status: 'pending_review', phone: '+910000015070' },
      // Tier B pending
      { name: 'Test Riverside', source: 'referral', tier: 'B', icp: 68, status: 'pending_review', ig: 'test_riverside' },
      { name: 'Test JS Cakes', source: 'gmaps', tier: 'B', icp: 55, status: 'pending_review', phone: '+910000015107' },
      // Tier C auto-approved
      { name: 'Test Local Baker', source: 'referral', tier: 'C', icp: 35, status: 'approved' },
      { name: 'Test Roadside Bakes', source: 'gmaps', tier: 'C', icp: 28, status: 'approved' },
      // Rejected (wholesale_only_hint)
      { name: 'Test Wholesale Co', source: 'referral', tier: 'rejected', icp: 5, status: 'approved' },
      // Manual additions — always approved
      { name: 'Test Manual Add 1', source: 'manual', tier: 'A', icp: 90, status: 'approved', phone: '+910000015144' },
      { name: 'Test Manual Add 2', source: 'manual', tier: 'B', icp: 60, status: 'approved', ig: 'test_manual_2' },
      // Operator-rejected (sticky)
      { name: 'Test Was Rejected', source: 'referral', tier: 'A', icp: 80, status: 'rejected', reviewed_by: 'tg:test-operator' },
      // Already approved leads (operator OK'd these earlier)
      { name: 'Test Was Approved A', source: 'referral', tier: 'A', icp: 88, status: 'approved', reviewed_by: 'tg:test-operator' },
      { name: 'Test Was Approved B', source: 'gmaps', tier: 'B', icp: 62, status: 'approved', reviewed_by: 'tg:test-operator' },
    ];

    let leadCount = 0;
    for (let i = 0; i < leadPlans.length; i++) {
      const p = leadPlans[i]!;
      const runForSource = runDocs.find((r) => r.source === p.source);
      await Lead.create({
        brand: defaultBrand(),
        source: p.source,
        discovery_sources: [p.source],
        first_discovered_via: p.source,
        ...(runForSource && { first_discovery_run_id: runForSource._id }),
        ...(runForSource?.strategy_name && { first_discovered_strategy: runForSource.strategy_name }),
        discovered_via_attempts: [
          { source: p.source, ts: new Date(NOW - (15 - i) * ONE_DAY * 0.5) },
        ],
        business_name: p.name,
        geo: { city: 'Pune', area: 'Kothrud', state: 'Maharashtra' },
        channels: {
          ...(p.phone && { whatsapp: { number: p.phone } }),
          ...(p.ig && { instagram: { handle: p.ig } }),
        },
        signals: {
          has_website: p.icp > 50,
          ig_active: Boolean(p.ig),
          celebration_focus: p.tier === 'A' || p.tier === 'B',
          ...(p.tier === 'rejected' && { wholesale_only_hint: true }),
        },
        icp_score: p.icp,
        tier: p.tier,
        pipeline_stage:
          p.status === 'rejected' ? 'lost' : p.tier === 'rejected' ? 'lost' : 'cold',
        deal_weight: 10,
        source_metadata: { seed_tag: SEED_TAG },
        engagement: {
          review_status: p.status,
          ...(p.status !== 'pending_review' && {
            reviewed_at: new Date(NOW - (10 - i) * ONE_DAY * 0.3),
            reviewed_by: p.reviewed_by ?? 'auto:icp_tier',
          }),
        },
      });
      leadCount++;
    }
    console.log(`Created ${leadCount} test leads`);

    // ============================================================
    // SUMMARY
    // ============================================================
    const counts = {
      total: await Lead.countDocuments({ 'source_metadata.seed_tag': SEED_TAG }),
      tier_a_pending: await Lead.countDocuments({
        'source_metadata.seed_tag': SEED_TAG,
        tier: 'A',
        'engagement.review_status': 'pending_review',
      }),
      tier_b_pending: await Lead.countDocuments({
        'source_metadata.seed_tag': SEED_TAG,
        tier: 'B',
        'engagement.review_status': 'pending_review',
      }),
      approved: await Lead.countDocuments({
        'source_metadata.seed_tag': SEED_TAG,
        'engagement.review_status': 'approved',
      }),
      rejected: await Lead.countDocuments({
        'source_metadata.seed_tag': SEED_TAG,
        'engagement.review_status': 'rejected',
      }),
    };
    console.log('');
    console.log('Seed summary:');
    console.log(`  Total leads:        ${counts.total}`);
    console.log(`  Tier A pending:     ${counts.tier_a_pending}  (try /lead review)`);
    console.log(`  Tier B pending:     ${counts.tier_b_pending}`);
    console.log(`  Approved:           ${counts.approved}`);
    console.log(`  Rejected:           ${counts.rejected}`);
    console.log(`  Discovery runs:     ${runDocs.length} (try /discovery-rank and /strategies rank)`);
    console.log('');
    console.log('To remove all seed data:');
    console.log(`  Lead.deleteMany({ "source_metadata.seed_tag": "${SEED_TAG}" })`);
    console.log(`  DiscoveryRun.deleteMany({ geo: "seed:${SEED_TAG}" })`);
  } finally {
    await disconnectMongo();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
