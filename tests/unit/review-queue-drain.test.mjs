/**
 * Tier A/B review queue — stop burning work, stop stranding leads.
 *
 * Section 1 — outreachReadyQuery() excludes pending_review while the gate is ON
 *             (this is what stops outreach_seed enqueuing doomed first_touch
 *             jobs for the same leads every weekday, forever)
 * Section 2 — ...and does NOT exclude it when the gate is OFF, so flipping
 *             engagement_review.enabled:false actually releases the backlog
 * Section 3 — outreachReadiness() mirrors the query on both sides of that flip
 * Section 4 — a `rejected` lead stays blocked either way (operator decision)
 * Section 5 — the reminder reports the pending queue, oldest-first, and is
 *             silent when the queue is empty
 * Section 6 — the reminder NEVER mutates a lead
 *
 * Run: node tests/unit/review-queue-drain.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
const okTrue = (label, v) => ok(label, Boolean(v), true);

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { outreachReadyQuery, outreachReadiness } = await import(
  '../../dist/lead-management/outreach-gate.js'
);
const { runLeadReviewReminder } = await import('../../dist/lead-management/review-reminder.js');

const BRAND = defaultBrand();

function setReviewEnabled(enabled) {
  const cfg = config();
  cfg.agent.engagement_review = { ...(cfg.agent.engagement_review ?? {}), enabled };
}

// This file is about the OPERATOR-REVIEW queue: what the gate holds, and what
// the reminder reports about it. config/agent.yaml now ships `review_tiers: []`
// (autonomous outreach — nothing is held, so the reminder correctly reports
// nothing), which would make Section 5 vacuous rather than failing. Pin the
// held tiers so this coverage stays real regardless of the shipped posture;
// the autonomous posture is covered in tests/unit/review-gate.test.mjs (tests 11-14).
config().agent.engagement_review = {
  ...(config().agent.engagement_review ?? {}),
  review_tiers: ['A', 'B'],
};

/** Minimal lead shaped to pass every OTHER readiness check, so the only
 *  variable under test is review_status. */
function leadFixture(overrides = {}) {
  return {
    brand: BRAND,
    business_name: 'Test Bakers',
    source: 'gmaps',
    tier: 'A',
    pipeline_stage: 'cold',
    deleted_at: null,
    signals: { contactable: true },
    enrichment_data: { web_research: { summary: 'x' } },
    channels: { email: { address: 'a@b.com' } },
    ...overrides,
  };
}

// ============================================================
console.log('\nSection 1 — gate ON: pending_review is excluded from the seed query');
setReviewEnabled(true);

const qOn = outreachReadyQuery();
const statusClauseOn = qOn['engagement.review_status'];
okTrue('query uses $nin when the gate is on', Array.isArray(statusClauseOn?.$nin));
okTrue('query excludes rejected', statusClauseOn.$nin.includes('rejected'));
okTrue('query excludes pending_review', statusClauseOn.$nin.includes('pending_review'));

// End-to-end against Mongo: a pending lead must not be returned by the seed query.
await Lead.create(leadFixture({ engagement: { review_status: 'pending_review' } }));
await Lead.create(leadFixture({ business_name: 'Approved Co', engagement: { review_status: 'approved' } }));
await Lead.create(leadFixture({ business_name: 'Rejected Co', engagement: { review_status: 'rejected' } }));

const seenOn = await Lead.find(outreachReadyQuery()).select('business_name').lean();
ok('seed query returns exactly the approved lead', seenOn.length, 1);
ok('...and it is the approved one', seenOn[0].business_name, 'Approved Co');

// ============================================================
console.log('\nSection 2 — gate OFF: the backlog is actually released');
setReviewEnabled(false);

const qOff = outreachReadyQuery();
const statusClauseOff = qOff['engagement.review_status'];
okTrue('query still excludes rejected', statusClauseOff.$nin.includes('rejected'));
ok('query no longer excludes pending_review', statusClauseOff.$nin.includes('pending_review'), false);

const seenOff = await Lead.find(outreachReadyQuery()).select('business_name').lean();
ok('turning the gate off releases the pending lead', seenOff.length, 2);
okTrue(
  'the previously-stranded lead is now visible',
  seenOff.some((l) => l.business_name === 'Test Bakers'),
);

// ============================================================
console.log('\nSection 3 — outreachReadiness() mirrors the query across the flip');
const pendingLead = await Lead.findOne({ business_name: 'Test Bakers' });

setReviewEnabled(true);
const rOn = outreachReadiness(pendingLead);
ok('gate ON: pending lead is not ready', rOn.ready, false);
okTrue(
  'gate ON: the reason names the review gate',
  rOn.missing.some((m) => m.includes('awaiting review approval')),
);

setReviewEnabled(false);
const rOff = outreachReadiness(pendingLead);
ok('gate OFF: the SAME lead is ready — the escape hatch works', rOff.ready, true);
ok('gate OFF: no review-gate reason remains', rOff.missing.length, 0);

// ============================================================
console.log('\nSection 4 — a rejected lead stays blocked either way');
const rejectedLead = await Lead.findOne({ business_name: 'Rejected Co' });
setReviewEnabled(false);
const rejOff = outreachReadiness(rejectedLead);
ok('gate OFF: rejected is still blocked (operator decision, not a gate)', rejOff.ready, false);
setReviewEnabled(true);
ok('gate ON: rejected is still blocked', outreachReadiness(rejectedLead).ready, false);

// ============================================================
console.log('\nSection 5 — the reminder reports the queue');
setReviewEnabled(true);

const res = await runLeadReviewReminder(['123456']);
ok('reminder counts the pending tier A/B lead', res.pending, 1);
ok('reminder reports per brand', res.per_brand.length >= 1, true);
const brandRow = res.per_brand.find((b) => b.brand === BRAND);
ok('brand row carries the pending count', brandRow.pending, 1);
okTrue('brand row carries an age in days', typeof brandRow.oldest_days === 'number');

// Silent when there is nothing to nag about.
await Lead.updateMany({}, { $set: { 'engagement.review_status': 'approved' } });
const resEmpty = await runLeadReviewReminder(['123456']);
ok('reminder reports 0 when the queue is empty', resEmpty.pending, 0);
ok(
  'reminder does not notify on an empty queue',
  resEmpty.per_brand.every((b) => b.notified === false),
  true,
);

// Config kill switches.
setReviewEnabled(false);
ok('reminder skips when the review gate is off', (await runLeadReviewReminder(['1'])).skipped, 'review_disabled');
setReviewEnabled(true);
config().agent.engagement_review.notify_on_pending = false;
ok('reminder skips when notify_on_pending is false', (await runLeadReviewReminder(['1'])).skipped, 'notify_disabled');
config().agent.engagement_review.notify_on_pending = true;

// ============================================================
console.log('\nSection 6 — the reminder never mutates a lead');
await clearTestDb();
setReviewEnabled(true);
const before = await Lead.create(leadFixture({ engagement: { review_status: 'pending_review' } }));
await runLeadReviewReminder(['123456']);
const after = await Lead.findById(before._id).lean();
ok('review_status untouched — reporting only, never auto-approval', after.engagement.review_status, 'pending_review');
ok('pipeline_stage untouched', after.pipeline_stage, 'cold');

await stopTestMongo();
console.log(`\n${fail === 0 ? '✅' : '❌'} review queue drain: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
