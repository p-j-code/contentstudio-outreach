/**
 * per-brand fairness in maintenance sweeps.
 *
 * seedFirstTouches (outreach.ts), reEnrichmentSweep (maintenance.ts), and
 * refreshTraceOutcomes (outcome-refresh.ts) each used to apply ONE shared
 * limit/cap across ALL brands per sweep run. In a multi-brand deploy a busy
 * brand's candidates could crowd out a quieter brand's entirely — e.g. a
 * global `.sort({icp_score:-1}).limit(N)` query with no brand clause puts
 * every high-scoring lead from the busy brand ahead of the quiet brand's
 * lower-scoring leads, so the quiet brand gets ZERO of the shared budget.
 *
 * Each section below seeds a NON-DEFAULT brand ('globex') alongside
 * defaultBrand() ('acme') such that:
 *   - acme has MORE due candidates than the sweep's `limit`, all scored/
 *     dated so they'd sort ahead of globex's under any shared-budget ordering.
 *   - globex has FEWER due candidates than `limit`.
 *
 * NON-VACUOUS: a brand-blind shared-limit implementation would starve globex
 * (0 processed) while acme eats the whole limit. The fix must show BOTH
 * brands make forward progress (per_brand entries with count > 0) after ONE
 * sweep run, for all three sweeps.
 *
 * Run: npx tsc && node tests/unit/maintenance-sweep-brand-fairness.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
 */

import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
function okTrue(label, cond) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label} (condition was false)`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { seedFirstTouches } = await import('../../dist/jobs/workers/outreach.js');
const { reEnrichmentSweep } = await import('../../dist/jobs/workers/maintenance.js');
const { refreshTraceOutcomes } = await import('../../dist/conversation-traces/outcome-refresh.js');
const { __setRegistryForTest } = await import('../../dist/config/registry.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const BRAND_A = defaultBrand(); // 'acme' — the busy brand
const BRAND_B = 'globex'; // the quiet brand
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');
ok('precondition: defaultBrand() === acme', BRAND_A, 'acme');

function setRegistryBrands(slugs) {
  __setRegistryForTest({ brands: slugs.map((slug) => ({ slug })), accounts: [] });
}
setRegistryBrands([BRAND_B, BRAND_A]);

const SWEEP_LIMIT = 2;

// ============================================================================
// Section 1 — seedFirstTouches: shared-budget starvation scenario
// ============================================================================
console.log('\nSection 1 — seedFirstTouches: busy acme (5 candidates) vs quiet globex (2 candidates), limit=2');

await clearTestDb();
setRegistryBrands([BRAND_B, BRAND_A]);

// Busy brand: 5 outreach-ready leads, all with a HIGH icp_score so a
// brand-blind global sort-by-icp_score-desc would rank every one of them
// ahead of globex's lower-scoring leads.
for (let i = 0; i < 5; i++) {
  await Lead.create({
    source: 'mock',
    brand: BRAND_A,
    business_name: `Acme Busy Bakes ${i}`,
    tier: 'A',
    icp_score: 90 + i,
    // Explicit: Lead.engagement.review_status DEFAULTS to 'pending_review'
    // (lead.ts), and outreachReadyQuery() now excludes that while the review
    // gate is on — matching outreachReadiness(), which has always blocked it.
    // Without this these fixtures are seeded but rejected `not_ready`
    // downstream, so the sweep's fairness would be measured over work that can
    // never produce a touch.
    engagement: { review_status: 'approved' },
    channels: { whatsapp: { number: `+9100000112${i}`, verified: true } },
  });
}
// Quiet brand: 2 outreach-ready leads, LOW icp_score.
for (let i = 0; i < 2; i++) {
  await Lead.create({
    source: 'mock',
    brand: BRAND_B,
    business_name: `Globex Quiet Bakes ${i}`,
    tier: 'A',
    icp_score: 10 + i,
    engagement: { review_status: 'approved' },
    channels: { whatsapp: { number: `+9100000115${i}`, verified: true } },
  });
}

const seedResult = await seedFirstTouches(SWEEP_LIMIT);

ok('seedFirstTouches iterated exactly 2 brands', seedResult.per_brand.length, 2);
const seedA = seedResult.per_brand.find((b) => b.brand === BRAND_A);
const seedB = seedResult.per_brand.find((b) => b.brand === BRAND_B);
okTrue('busy acme seeded up to the per-brand limit (2)', seedA?.seeded === SWEEP_LIMIT);
okTrue(
  'quiet globex ALSO made forward progress (not starved to 0 by acme)',
  seedB !== undefined && seedB.seeded > 0,
);
ok('globex seeded both of its 2 candidates (under the per-brand limit)', seedB?.seeded, 2);
ok('total seeded = 4 (2 + 2, not capped at the shared limit of 2)', seedResult.seeded, 4);

// ============================================================================
// Section 2 — reEnrichmentSweep: shared-budget starvation scenario
// ============================================================================
console.log('\nSection 2 — reEnrichmentSweep: busy acme (5 stale leads) vs quiet globex (2 stale leads), limit=2');

await clearTestDb();
setRegistryBrands([BRAND_B, BRAND_A]);

for (let i = 0; i < 5; i++) {
  await Lead.create({
    source: 'mock',
    brand: BRAND_A,
    business_name: `Acme Stale Bakes ${i}`,
    tier: 'B',
  });
}
for (let i = 0; i < 2; i++) {
  await Lead.create({
    source: 'mock',
    brand: BRAND_B,
    business_name: `Globex Stale Bakes ${i}`,
    tier: 'B',
  });
}

const enrichResult = await reEnrichmentSweep(SWEEP_LIMIT);

ok('reEnrichmentSweep iterated exactly 2 brands', enrichResult.per_brand.length, 2);
const enrichA = enrichResult.per_brand.find((b) => b.brand === BRAND_A);
const enrichB = enrichResult.per_brand.find((b) => b.brand === BRAND_B);
okTrue('busy acme enqueued up to the per-brand limit (2)', enrichA?.enqueued === SWEEP_LIMIT);
okTrue(
  'quiet globex ALSO made forward progress (not starved to 0 by acme)',
  enrichB !== undefined && enrichB.enqueued > 0,
);
ok('globex enqueued both of its 2 stale leads (under the per-brand limit)', enrichB?.enqueued, 2);
ok('total enqueued = 4 (2 + 2, not capped at the shared limit of 2)', enrichResult.enqueued, 4);

// ============================================================================
// Section 3 — refreshTraceOutcomes: shared-budget starvation scenario
// ============================================================================
console.log('\nSection 3 — refreshTraceOutcomes: busy acme (5 due traces) vs quiet globex (2 due traces), limit=2');

await clearTestDb();
setRegistryBrands([BRAND_B, BRAND_A]);

async function seedDueTrace(brand, label) {
  const lead = await Lead.create({
    source: 'mock',
    brand,
    business_name: `${label} Trace Bakes`,
    tier: 'A',
    pipeline_stage: 'engaged',
  });
  const message = await Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: lead._id,
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi, following up on your enquiry!',
    brand,
  });
  await ConversationTrace.create({
    brand,
    lead_id: lead._id,
    message_id: message._id,
    task: 'planner',
    channel: 'whatsapp',
    system_prompt: 'sys',
    user_prompt: 'user',
    model_response: 'resp',
    final_sent: 'resp',
    operator_decision: 'approved_verbatim',
    // No outcome.last_refreshed_at ⇒ "never refreshed" ⇒ due for refresh.
  });
}

for (let i = 0; i < 5; i++) await seedDueTrace(BRAND_A, `Acme${i}`);
for (let i = 0; i < 2; i++) await seedDueTrace(BRAND_B, `Globex${i}`);

const traceResult = await refreshTraceOutcomes(SWEEP_LIMIT);

ok('refreshTraceOutcomes iterated exactly 2 brands', traceResult.per_brand.length, 2);
const traceA = traceResult.per_brand.find((b) => b.brand === BRAND_A);
const traceB = traceResult.per_brand.find((b) => b.brand === BRAND_B);
okTrue('busy acme refreshed up to the per-brand limit (2)', traceA?.scanned === SWEEP_LIMIT);
okTrue(
  'quiet globex ALSO made forward progress (not starved to 0 by acme)',
  traceB !== undefined && traceB.scanned > 0,
);
ok('globex refreshed both of its 2 due traces (under the per-brand limit)', traceB?.scanned, 2);
ok('total scanned = 4 (2 + 2, not capped at the shared limit of 2)', traceResult.scanned, 4);
ok('total updated = 4 (every scanned trace had no prior outcome ⇒ updated)', traceResult.updated, 4);

// ============================================================================
// Summary
// ============================================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ seedFirstTouches / reEnrichmentSweep / refreshTraceOutcomes each apply their limit ' +
    'PER brand (enumerateBrands) — a busy brand no longer starves a quieter brand of the shared run budget.',
  );
}
