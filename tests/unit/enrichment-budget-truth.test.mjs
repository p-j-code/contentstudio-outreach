/**
 * Enrichment spending limits (src/enrichment/budget.ts).
 *
 *   A — leadSpendInr adds paid provider costs to AI costs.
 *   B — withinLeadBudget blocks a lead that reached its limit through provider
 *       costs alone.
 *   C — dailyEnrichmentSpendInr counts only today (IST).
 *   D — the daily limit covers all leads, blocks once crossed, and alerts the
 *       operator once a day.
 *   E — a limit of 0 or less turns that limit off.
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { config } = await import('../../dist/config/loader.js');
const { Types } = await import('mongoose');
const {
  leadSpendInr,
  withinLeadBudget,
  dailyEnrichmentSpendInr,
  __resetDailyEnrichmentAlertStateForTest,
} = await import('../../dist/enrichment/budget.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

function isoNow() {
  return new Date().toISOString();
}
function isoYesterday() {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}

async function makeLead(overrides = {}) {
  const lead = await Lead.create({
    source: 'manual',
    business_name: `Budget Test ${new Types.ObjectId()}`,
    ...overrides,
  });
  return lead;
}

// ═══════════════════════════════════════════════════════════════════════════
// Section A — leadSpendInr sums provider stamps + AiCallLog
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection A — leadSpendInr counts enrichment_data provider stamps');

await test('lead with only a Places Details stamp (no AiCallLog rows) counts that cost', async () => {
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'p1', researched_at: isoNow(), cost_inr: 0.85 } },
  });
  const spend = await leadSpendInr(String(lead._id));
  assert.equal(spend, 0.85);
});

await test('AI spend (AiCallLog) and provider spend (enrichment_data) are summed', async () => {
  const lead = await makeLead({
    enrichment_data: { web_research: { researched_at: isoNow(), cost_inr: 1.2 } },
  });
  await AiCallLog.create({
    task: 'enrichment_summary',
    provider: 'anthropic',
    model: 'test-model',
    lead_id: lead._id,
    mode: 'live',
    cost_inr: 0.5,
  });
  const spend = await leadSpendInr(String(lead._id));
  assert.equal(spend, 1.7);
});

await test('a lead with no enrichment_data at all still resolves (no throw), spend 0', async () => {
  const lead = await makeLead();
  const spend = await leadSpendInr(String(lead._id));
  assert.equal(spend, 0);
});

await test('a syntactically invalid ObjectId short-circuits to 0 without a DB read', async () => {
  const spend = await leadSpendInr('not-an-object-id');
  assert.equal(spend, 0);
});

// ═══════════════════════════════════════════════════════════════════════════
// Section B — per-lead cap blocks on provider spend alone
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection B — withinLeadBudget blocks on provider (non-AI) spend alone');

config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 5, daily_spend_ceiling_inr: 0 } });

await test('lead already at its per-lead cap via gmaps_details alone is blocked', async () => {
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'p2', researched_at: isoNow(), cost_inr: 5 } },
  });
  const budget = await withinLeadBudget(String(lead._id), 0);
  assert.equal(budget.ok, false);
});

await test('lead well under its per-lead cap via gmaps_details is allowed to proceed', async () => {
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'p3', researched_at: isoNow(), cost_inr: 0.85 } },
  });
  const budget = await withinLeadBudget(String(lead._id), 0.85);
  assert.equal(budget.ok, true);
});

await test('adding an estimated call on top of existing provider spend correctly blocks at the boundary', async () => {
  const lead = await makeLead({
    enrichment_data: { web_research: { researched_at: isoNow(), cost_inr: 3 } },
  });
  // 3 (already spent) + 2 (estimate) = 5 >= cap 5 → blocked (exclusive boundary).
  const budget = await withinLeadBudget(String(lead._id), 2);
  assert.equal(budget.ok, false);
});

// ═══════════════════════════════════════════════════════════════════════════
// Section C — daily accumulator respects the IST day boundary
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection C — dailyEnrichmentSpendInr only counts today (IST)');

await clearTestDb();

await test("yesterday's provider spend does not count toward today's total", async () => {
  await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'old', researched_at: isoYesterday(), cost_inr: 50 } },
  });
  const total = await dailyEnrichmentSpendInr();
  assert.equal(total, 0);
});

await test("today's provider spend across multiple leads/providers is summed", async () => {
  await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'today1', researched_at: isoNow(), cost_inr: 1.5 } },
  });
  await makeLead({
    enrichment_data: { web_research: { researched_at: isoNow(), cost_inr: 2.5 } },
  });
  const total = await dailyEnrichmentSpendInr();
  // 50 (yesterday, excluded) + 1.5 + 2.5 = 4 for today only.
  assert.equal(total, 4);
});

// ═══════════════════════════════════════════════════════════════════════════
// Section D — daily GLOBAL ceiling blocks + alerts (cross-lead)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection D — daily global ceiling blocks paid enrichment + alerts once/day');

await clearTestDb();
__resetDailyEnrichmentAlertStateForTest();

let alertMessages = [];
__setCriticalSendFnForTest(async (_brand, message) => {
  alertMessages.push(message);
  return true;
});

// Disable the per-lead cap so only the daily global ceiling is under test.
config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 0, daily_spend_ceiling_inr: 2 } });

// Two DIFFERENT leads' provider spend together cross the ₹2 global ceiling —
// proves the ceiling is cross-lead, not per-lead.
await makeLead({
  enrichment_data: { gmaps_details: { place_id: 'g1', researched_at: isoNow(), cost_inr: 1.5 } },
});
await makeLead({
  enrichment_data: { web_research: { researched_at: isoNow(), cost_inr: 1 } },
});

await test('a brand-new lead (zero own spend) is still blocked once the GLOBAL ceiling is crossed', async () => {
  const freshLead = await makeLead();
  const budget = await withinLeadBudget(String(freshLead._id), 0);
  assert.equal(budget.ok, false);
});

await test('crossing the ceiling fires exactly one critical operator alert', async () => {
  assert.equal(alertMessages.length, 1);
  assert.match(alertMessages[0], /enrichment spend ceiling/i);
});

await test('a second blocked call the same day does NOT fire a second alert (deduped)', async () => {
  const anotherLead = await makeLead();
  await withinLeadBudget(String(anotherLead._id), 0);
  assert.equal(alertMessages.length, 1);
});

__setCriticalSendFnForTest(null);

// ═══════════════════════════════════════════════════════════════════════════
// Section E — 0/negative disables each gate independently
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nSection E — disabling one gate leaves the other in force');

await clearTestDb();
__resetDailyEnrichmentAlertStateForTest();

await test('per_lead_budget_inr=0 disables the per-lead cap but the daily global ceiling still blocks', async () => {
  config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 0, daily_spend_ceiling_inr: 1 } });
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'e1', researched_at: isoNow(), cost_inr: 50 } },
  });
  // Own spend (50) is far over any sane per-lead cap, but the cap is disabled
  // (0) — it's the daily global ceiling (1, already crossed by this same
  // ₹50 stamp) that must be the one blocking here.
  const budget = await withinLeadBudget(String(lead._id), 0);
  assert.equal(budget.ok, false);
});

await test('daily_spend_ceiling_inr=0 disables the global ceiling but the per-lead cap still blocks', async () => {
  await clearTestDb();
  config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 2, daily_spend_ceiling_inr: 0 } });
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'e2', researched_at: isoNow(), cost_inr: 2 } },
  });
  const budget = await withinLeadBudget(String(lead._id), 0);
  assert.equal(budget.ok, false);
});

await test('both gates disabled → always ok, no DB spend read needed for the daily gate', async () => {
  await clearTestDb();
  config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 0, daily_spend_ceiling_inr: 0 } });
  const lead = await makeLead({
    enrichment_data: { gmaps_details: { place_id: 'e3', researched_at: isoNow(), cost_inr: 3999 } },
  });
  const budget = await withinLeadBudget(String(lead._id), 3999);
  assert.equal(budget.ok, true);
});

// Restore defaults for anything importing this module later in the same process.
config().__setAgentOverrideForTest({ enrichment: { per_lead_budget_inr: 5, daily_spend_ceiling_inr: 300 } });

await stopTestMongo();

console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('\n✅ enrichment spend truth (per-lead provider accounting + daily global ceiling) verified.');
process.exit(0);
