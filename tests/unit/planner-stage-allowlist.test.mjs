/**
 * tests/unit/planner-stage-allowlist.test.mjs
 *
 * applyLeadStateUpdate applied ANY planner-emitted
 * new_pipeline_stage directly to the lead. A hallucinated demo_booked / won /
 * churned from the Sonnet planner would mutate the lead straight into a
 * lifecycle/terminal stage, bypassing the dedicated atomic CAS writers that own
 * those transitions (advanceLeadToDemoBooked / advanceLeadToWon / advanceLeadTo
 * {Healthy,AtRisk,Churned,ExpansionReady} + booking/lifecycle sweeps).
 *
 * The fix: a fail-closed ALLOWLIST. The planner may set CONVERSATIONAL stages
 * only (cold, touched, engaged, negotiating). verbal_yes keeps its dedicated CAS
 * route (advanceLeadToVerbalYes). Every other emitted stage is logged and DROPPED
 * without mutating the lead.
 *
 * Sections:
 *   TC1 — Hallucinated lifecycle/terminal stages (demo_booked, won, churned,
 *         expansion_ready, at_risk, lost, parked) are DROPPED — stage unchanged.
 *   TC2 — Allowed conversational stages (engaged, negotiating) still apply.
 *   TC3 — verbal_yes still routes through its dedicated CAS (stamps the stage +
 *         expected_close_date) — the legit close path is NOT blocked.
 *
 * Run: tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/planner-stage-allowlist.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://localhost:27017/test-h7';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { _applyLeadStateUpdateForTest } = await import('../../dist/conversation/orchestrator.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = 'acme';

function makePlan(newStage, extra = {}) {
  return {
    reply: 'ok',
    intent: 'small_talk',
    confidence: 0.9,
    lead_state_update: {
      deal_weight_delta: 0,
      new_pipeline_stage: newStage,
      detected_pains: [],
      detected_signals_positive: [],
      detected_signals_negative: [],
      ...extra,
    },
    predicted_next_questions: [],
  };
}

async function freshLead(startStage = 'engaged') {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Bakers',
    pipeline_stage: startStage,
    deal_weight: 30,
    channels: { whatsapp: { number: `+9100000${Math.floor(passed * 7 + failed * 3 + 10000)}`, opted_in: true } },
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — Hallucinated lifecycle/terminal stages are DROPPED
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — planner-emitted lifecycle/terminal stages are logged + dropped');

for (const badStage of ['demo_booked', 'won', 'churned', 'expansion_ready', 'at_risk', 'lost', 'parked']) {
  await test(`hallucinated '${badStage}' does NOT change the lead stage (stays engaged)`, async () => {
    const lead = await freshLead('engaged');
    await _applyLeadStateUpdateForTest(lead, makePlan(badStage));
    assert.equal(lead.pipeline_stage, 'engaged', `in-memory stage should be unchanged, got '${lead.pipeline_stage}'`);
    const fromDb = await Lead.findById(lead._id).lean();
    assert.equal(fromDb.pipeline_stage, 'engaged', `persisted stage should be unchanged, got '${fromDb.pipeline_stage}'`);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — Allowed conversational stages still apply
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — allowed conversational transitions still apply');

await test("'engaged' applies from 'touched'", async () => {
  const lead = await freshLead('touched');
  await _applyLeadStateUpdateForTest(lead, makePlan('engaged'));
  assert.equal(lead.pipeline_stage, 'engaged');
  const fromDb = await Lead.findById(lead._id).lean();
  assert.equal(fromDb.pipeline_stage, 'engaged');
});

await test("'negotiating' applies from 'engaged'", async () => {
  const lead = await freshLead('engaged');
  await _applyLeadStateUpdateForTest(lead, makePlan('negotiating'));
  assert.equal(lead.pipeline_stage, 'negotiating');
  const fromDb = await Lead.findById(lead._id).lean();
  assert.equal(fromDb.pipeline_stage, 'negotiating');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — verbal_yes still routes through its dedicated CAS (not blocked)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — verbal_yes still advances via its dedicated CAS');

await test("'verbal_yes' advances the lead + stamps expected_close_date", async () => {
  const lead = await freshLead('negotiating');
  await _applyLeadStateUpdateForTest(lead, makePlan('verbal_yes', { expected_close_date: '2026-08-15' }));
  assert.equal(lead.pipeline_stage, 'verbal_yes', `expected verbal_yes, got '${lead.pipeline_stage}'`);
  const fromDb = await Lead.findById(lead._id).lean();
  assert.equal(fromDb.pipeline_stage, 'verbal_yes', 'verbal_yes must persist via the CAS');
  assert.ok(fromDb.expected_close_date, 'expected_close_date should be stamped by the CAS');
});

// ── Teardown ─────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
