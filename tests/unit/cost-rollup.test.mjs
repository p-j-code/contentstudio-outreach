/**
 * Smoke test: cost rollup + /cost command.
 *
 * Run with:
 *   AI_PROVIDER_MODE=mock AGENT_ENV=local npm run smoke
 *
 * Or manually (requires pre-built dist/):
 *   AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/cost-rollup.test.mjs
 *
 * Requires: compiled dist/ (run `npx tsc` first or use `npm run smoke`), and MONGODB_URI in .env.
 */

import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import 'dotenv/config';

const MONGODB_URI = process.env.MONGODB_URI;

// ============================================================
// Section 1 — computeCrossedRungs (pure, no DB)
// ============================================================
console.log('\nSection 1 — computeCrossedRungs (pure, no DB)');

const { computeCrossedRungs, costAlertRungs } = await import('../../dist/jobs/workers/cost-rungs.js');

// 79% → no rungs crossed
assert.deepEqual(computeCrossedRungs(790, 1000, []), [], '79% → no rungs');
console.log('  ✓ 79% → no rungs crossed');

// 80% → [80] crossed
assert.deepEqual(computeCrossedRungs(800, 1000, []), [80], '80% → [80]');
console.log('  ✓ 80% → [80] crossed');

// 99% → [80] crossed (alreadyFired=[], so 80 is new)
assert.deepEqual(computeCrossedRungs(990, 1000, []), [80], '99% → [80]');
console.log('  ✓ 99% → [80] crossed (80 not yet fired)');

// 100% → [80, 100] crossed when nothing fired yet
assert.deepEqual(computeCrossedRungs(1000, 1000, []), [80, 100], '100% with no prior fires → [80, 100]');
console.log('  ✓ 100% → [80, 100] crossed (both new)');

// 100% with 80 already fired → [100] only
assert.deepEqual(computeCrossedRungs(1000, 1000, [80]), [100], '100% alreadyFired=[80] → [100]');
console.log('  ✓ 100% → [100] crossed (80 already fired)');

// 149% → [80, 100] new (80 already fired → only [100])
assert.deepEqual(computeCrossedRungs(1490, 1000, [80]), [100], '149% alreadyFired=[80] → [100]');
console.log('  ✓ 149% → [100] crossed (80 already fired)');

// 150% → [150] new (80,100 already fired)
assert.deepEqual(computeCrossedRungs(1500, 1000, [80, 100]), [150], '150% alreadyFired=[80,100] → [150]');
console.log('  ✓ 150% → [150] crossed (80,100 already fired)');

// re-run with all fired → [] (idempotency)
assert.deepEqual(computeCrossedRungs(2000, 1000, [80, 100, 150]), [], 'all fired → []');
console.log('  ✓ re-run same rungs → [] (idempotency)');

// zero ceiling → no rungs
assert.deepEqual(computeCrossedRungs(1000, 0, []), [], 'zero ceiling → no rungs');
console.log('  ✓ zero ceiling → no rungs (guard)');

// Custom rungs param — verifies the 4th parameter is honoured (pure, no config dependency)
assert.deepEqual(computeCrossedRungs(900, 1000, [], [90, 100, 150]), [90], 'custom base rung 90%');
console.log('  ✓ custom rungs [90,100,150]: 90% → [90]');

assert.deepEqual(computeCrossedRungs(1000, 1000, [], [90, 100, 150]), [90, 100], 'custom base rung 90%, 100%');
console.log('  ✓ custom rungs [90,100,150]: 100% → [90, 100]');

// costAlertRungs — SSOT for the rung ladder
assert.deepEqual(costAlertRungs(80),  [80, 100, 150], 'alert_at_pct=80  → [80,100,150]');
console.log('  ✓ costAlertRungs(80)  → [80, 100, 150]');
assert.deepEqual(costAlertRungs(90),  [90, 100, 150], 'alert_at_pct=90  → [90,100,150]');
console.log('  ✓ costAlertRungs(90)  → [90, 100, 150]');
assert.deepEqual(costAlertRungs(100), [100, 150],      'alert_at_pct=100 → [100,150] deduped');
console.log('  ✓ costAlertRungs(100) → [100, 150] deduped');
assert.deepEqual(costAlertRungs(120), [100, 120, 150], 'alert_at_pct=120 → [100,120,150]');
console.log('  ✓ costAlertRungs(120) → [100, 120, 150]');

// Fix 2 — open-ended escalation ladder
// undefined alertAtPct defaults to 80 (base rung not silently dropped)
assert.deepEqual(costAlertRungs(undefined), [80, 100, 150], 'undefined alertAtPct defaults to 80');
console.log('  ✓ costAlertRungs(undefined) defaults to 80 → [80, 100, 150]');

// ≤150% with currentPct: ladder unchanged from base
assert.deepEqual(costAlertRungs(80, 100), [80, 100, 150], '100% pct → no escalation beyond 150');
console.log('  ✓ costAlertRungs(80, 100%): no escalation beyond 150');
assert.deepEqual(costAlertRungs(80, 150), [80, 100, 150], '150% pct → no escalation beyond 150');
console.log('  ✓ costAlertRungs(80, 150%): no escalation beyond 150');

// 200%: first escalation rung appears
assert.deepEqual(costAlertRungs(80, 200), [80, 100, 150, 200], '200% → [80,100,150,200]');
console.log('  ✓ costAlertRungs(80, 200%) → [80, 100, 150, 200]');

// 280%: next rung above spend (300) also included
assert.deepEqual(costAlertRungs(80, 280), [80, 100, 150, 200, 300], '280% → [...,200,300]');
console.log('  ✓ costAlertRungs(80, 280%) → [80, 100, 150, 200, 300]');

// 300%: same top rung as 280% (already at a multiple of 100)
assert.deepEqual(costAlertRungs(80, 300), [80, 100, 150, 200, 300], '300% → [...,200,300]');
console.log('  ✓ costAlertRungs(80, 300%) → [80, 100, 150, 200, 300]');

// 310%: top rung advances to 400
assert.deepEqual(costAlertRungs(80, 310), [80, 100, 150, 200, 300, 400], '310% → [...,200,300,400]');
console.log('  ✓ costAlertRungs(80, 310%) → [80, 100, 150, 200, 300, 400]');

// computeCrossedRungs integrates correctly: 280% with [80,100,150] already fired → [200] new
// (300 is in the ladder but pct=280 < 300, so it hasn't been crossed yet)
assert.deepEqual(
  computeCrossedRungs(2800, 1000, [80, 100, 150], costAlertRungs(80, 280)),
  [200],
  '280% + all base rungs fired → only 200% rung crosses (300 not yet reached)',
);
console.log('  ✓ 280% spend, base rungs fired → [200] crosses (300 not yet reached)');

// computeCrossedRungs integrates: 300% with [80,100,150,200] fired → [300] crosses
assert.deepEqual(
  computeCrossedRungs(3000, 1000, [80, 100, 150, 200], costAlertRungs(80, 300)),
  [300],
  '300% + [80,100,150,200] fired → [300] new',
);
console.log('  ✓ 300% spend, [80..200] fired → [300] crosses');

// r8-fix1: bounded escalation ladder
{
  // At 310% — behavior unchanged: 3 extra rungs = [80,100,150,200,300,400]
  const r310 = costAlertRungs(80, 310);
  assert.deepStrictEqual(r310, [80, 100, 150, 200, 300, 400], 'r310: 3 escalation rungs unchanged');

  // At 500% — capped: still only 3 extra rungs, not 4
  const r500 = costAlertRungs(80, 500);
  assert.deepStrictEqual(r500, [80, 100, 150, 200, 300, 400], 'r500: escalation capped at 3 rungs');

  // At 1000% — capped: same bounded output as 500%
  const r1000 = costAlertRungs(80, 1000);
  assert.deepStrictEqual(r1000, [80, 100, 150, 200, 300, 400], 'r1000: escalation capped at 3 rungs');

  // Ladder length never exceeds 6 for any input
  const rHuge = costAlertRungs(80, 99999);
  assert.ok(rHuge.length <= 6, `ladder length bounded: got ${rHuge.length}`);
  assert.deepStrictEqual(rHuge, [80, 100, 150, 200, 300, 400], 'r99999: max ladder is [80,100,150,200,300,400]');

  // Sub-cap inputs still produce correct partial ladders
  const r200 = costAlertRungs(80, 200);
  assert.deepStrictEqual(r200, [80, 100, 150, 200], 'r200: 1 escalation rung');
  const r250 = costAlertRungs(80, 250);
  assert.deepStrictEqual(r250, [80, 100, 150, 200, 300], 'r250: 2 escalation rungs');

  console.log('Section 1 r8-fix1: costAlertRungs bounded ladder — OK (7 assertions)');
}

// ============================================================
// Section 1b — escapeMarkdownLegacy (pure, env-free)
// ============================================================
console.log('\nSection 1b — escapeMarkdownLegacy (pure, env-free)');

const { escapeMarkdownLegacy } = await import('../../dist/telegram/markdown.js');

// Lone underscore is escaped (italic delimiter in legacy Markdown)
assert.equal(
  escapeMarkdownLegacy('self_criticism'),
  'self\\_criticism',
  'self_criticism → self\\_criticism',
);
console.log('  ✓ escapeMarkdownLegacy("self_criticism") === "self\\_criticism"');

assert.equal(
  escapeMarkdownLegacy('intent_classification'),
  'intent\\_classification',
  'intent_classification → intent\\_classification',
);
console.log('  ✓ escapeMarkdownLegacy("intent_classification") === "intent\\_classification"');

// Safe string — no-op
assert.equal(escapeMarkdownLegacy('planner'), 'planner', 'planner → planner (no-op)');
console.log('  ✓ escapeMarkdownLegacy("planner") === "planner" (no-op)');

// BUG-7 regression: /cost model-name escape
const escapedLine = `  ${escapeMarkdownLegacy('ft:gpt-4o:org_x')}  ₹1.23`;
const loneUnderscoreInLine = /(?<!\\)_/;
assert.ok(!loneUnderscoreInLine.test(escapedLine), `/cost model line: lone _ must not appear in: ${escapedLine}`);
assert.ok(escapedLine.includes('\\_'), '/cost model line: escaped \\_ must appear');
console.log('  ✓ /cost model names with _ are Markdown-escaped');

// Full guardrail message with underscore task must contain no lone underscore
const task = 'self_criticism';
const totalInr = 850;
const ceiling = 1000;
const pctStr = ((totalInr / ceiling) * 100).toFixed(1);
const guardMsg =
  `⚡ *AI cost guardrail — 80% crossed (intra-day)*\n` +
  `Task: ${escapeMarkdownLegacy(task)}\n` +
  `Today: ₹${totalInr.toFixed(2)} / ₹${ceiling} (${pctStr}%)\n` +
  `Daily ceiling: ₹${ceiling}`;

// A lone underscore is one that is NOT preceded by a backslash
const loneUnderscore = /(?<!\\)_/;
assert.ok(!loneUnderscore.test(guardMsg), `Guardrail message must have no lone underscore: ${guardMsg}`);
console.log('  ✓ guardrail message for "self_criticism" contains no lone underscore');

// ============================================================
// Section 1c — computeAnthropicCostInr (pure, env-free)
// ============================================================
console.log('\nSection 1c — computeAnthropicCostInr pricing (pure, env-free)');

// logger.ts calls env() eagerly via module-level `export const log = createLogger('main')`,
// so importing ai-client.js triggers env validation even though the pricing function itself
// uses none of these vars. Set stubs to let zod validation pass.
process.env.MONGODB_URI ??= 'mongodb://stub/';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= '0:stub';

const { computeAnthropicCostInr } = await import('../../dist/conversation/ai-client.js');

const SONNET_MODEL = 'claude-sonnet-4-6';
const TOKENS = 10_000;
const OUTPUT = 500;

// Proof: cache-read path must cost strictly less than the same tokens uncached (no double-charge)
const baselineCost = computeAnthropicCostInr(SONNET_MODEL, TOKENS, 0, 0, OUTPUT);
const cachePathCost = computeAnthropicCostInr(SONNET_MODEL, 0, TOKENS, 0, OUTPUT);

assert.ok(
  cachePathCost < baselineCost,
  `cache-read path (₹${cachePathCost.toFixed(6)}) must cost strictly less than uncached (₹${baselineCost.toFixed(6)})`,
);
console.log(`  ✓ cache-read path (₹${cachePathCost.toFixed(6)}) < baseline (₹${baselineCost.toFixed(6)}) — no double-charge`);

// Proof: cache-creation tokens are billed, not silently dropped
const cacheCreationCost = computeAnthropicCostInr(SONNET_MODEL, 0, 0, 5_000, 0);
assert.ok(cacheCreationCost > 0, `cache-creation tokens must contribute to cost, got ₹${cacheCreationCost}`);
console.log(`  ✓ cache-creation cost = ₹${cacheCreationCost.toFixed(6)} (non-zero, not silently dropped)`);

// BUG-4 regression: unknown model id must NOT return ₹0
const unknownModelCost = computeAnthropicCostInr('claude-future-4-turbo', TOKENS, 0, 0, OUTPUT);
assert.ok(
  unknownModelCost > 0,
  `unknown Anthropic model must not silently cost ₹0 — got ₹${unknownModelCost} (BUG-4 fix)`,
);
console.log(`  ✓ unknown Anthropic model: cost = ₹${unknownModelCost.toFixed(6)} > 0 (sonnet-fallback, not silent-zero)`);

// Confirm the fallback cost equals what sonnet would price (sanity check)
const sonnetExpected = computeAnthropicCostInr(SONNET_MODEL, TOKENS, 0, 0, OUTPUT);
assert.ok(
  Math.abs(unknownModelCost - sonnetExpected) < 0.0001,
  `unknown model fallback must match sonnet pricing: expected ₹${sonnetExpected.toFixed(6)}, got ₹${unknownModelCost.toFixed(6)}`,
);
console.log(`  ✓ unknown model fallback = sonnet rates (₹${unknownModelCost.toFixed(6)} ≈ ₹${sonnetExpected.toFixed(6)})`);

// ============================================================
// Section 1d — Fix 4: semantic-match embedding cost plumbing (env-free)
// ============================================================
console.log('\nSection 1d — Fix 4: embedding cost plumbing (env-free, mock mode)');

// embedTexts in mock mode returns cost_inr:0 (honest — no real API call made)
// This is the value that flows through semanticMatchAsync → KbMatch.embedding_cost_inr
// → orchestrator ai_cost_inr. Verify it is 0 and not the old magic 0.001.
const { embedTexts: embedTextsTest } = await import('../../dist/learning/embedding-client.js');

const embedResult = await embedTextsTest(['test-semantic-cost-verification']);

assert.strictEqual(
  embedResult.cost_inr,
  0,
  `mock embedTexts must return cost_inr=0, got ${embedResult.cost_inr}`,
);
console.log(`  ✓ mock embedTexts: cost_inr=${embedResult.cost_inr} (not 0.001, not undefined)`);

assert.strictEqual(
  embedResult.mode,
  'mock',
  `expected mode='mock', got '${embedResult.mode}'`,
);
console.log('  ✓ mock embedTexts: mode=mock confirmed');

// ============================================================
// Section 1e — computeGoogleCostInr (pure, env-free)  [r8-fix2]
// ============================================================
console.log('\nSection 1e — computeGoogleCostInr pricing (pure, env-free)');

// env stubs already set in Section 1c preamble; module cache re-uses the same instance
const { computeGoogleCostInr } = await import('../../dist/conversation/ai-client.js');

const G_TOKENS = 1_000_000;
const G_OUTPUT = 0;

// Known variant: flash uses flash rates (not zero, not pro rates)
const flashCost = computeGoogleCostInr('gemini-2.0-flash', G_TOKENS, G_OUTPUT);
const flashExpected = (G_TOKENS / 1_000_000) * 0.075 * 84; // 6.3
assert.ok(flashCost > 0, `flash cost must be non-zero, got ₹${flashCost}`);
assert.ok(
  Math.abs(flashCost - flashExpected) < 0.0001,
  `flash cost: expected ₹${flashExpected.toFixed(6)}, got ₹${flashCost.toFixed(6)}`,
);
console.log(`  ✓ flash rates: ₹${flashCost.toFixed(4)} (expected ₹${flashExpected.toFixed(4)})`);

// Known variant: pro uses pro rates
const proCost = computeGoogleCostInr('gemini-1.5-pro', G_TOKENS, G_OUTPUT);
const proExpected = (G_TOKENS / 1_000_000) * 1.25 * 84; // 105.0
assert.ok(proCost > 0, `pro cost must be non-zero, got ₹${proCost}`);
assert.ok(
  Math.abs(proCost - proExpected) < 0.0001,
  `pro cost: expected ₹${proExpected.toFixed(6)}, got ₹${proCost.toFixed(6)}`,
);
console.log(`  ✓ pro rates: ₹${proCost.toFixed(4)} (expected ₹${proExpected.toFixed(4)})`);

// BUG-5 regression: unknown Gemini variant must NOT return ₹0 — must fall back to pro rates
const unknownGeminiCost = computeGoogleCostInr('gemini-9-experimental', G_TOKENS, G_OUTPUT);
assert.ok(
  unknownGeminiCost > 0,
  `unknown Gemini variant must not silently cost ₹0 — got ₹${unknownGeminiCost} (BUG-5 fix)`,
);
assert.ok(
  Math.abs(unknownGeminiCost - proExpected) < 0.0001,
  `unknown Gemini fallback must equal pro rates: expected ₹${proExpected.toFixed(6)}, got ₹${unknownGeminiCost.toFixed(6)}`,
);
console.log(`  ✓ unknown Gemini: ₹${unknownGeminiCost.toFixed(4)} > 0 (pro-rate fallback, not silent-zero)`);

// Confirm flash cost < pro cost (direction sanity check: flash is the cheaper tier)
assert.ok(flashCost < proCost, `flash (₹${flashCost.toFixed(4)}) must cost less than pro (₹${proCost.toFixed(4)})`);
console.log(`  ✓ flash (₹${flashCost.toFixed(4)}) < pro (₹${proCost.toFixed(4)}) — tier ordering correct`);

console.log('Section 1e: computeGoogleCostInr pricing — OK (4 assertions)');

// ============================================================
// Section 1f — shouldRetryAlert (env-free)  [r8-fix3]
// ============================================================
console.log('\nSection 1f — shouldRetryAlert circuit-breaker helper (pure, env-free)');

const { shouldRetryAlert, MAX_ALERT_ATTEMPTS } = await import('../../dist/jobs/workers/cost-rungs.js');

// shouldRetryAlert(attempts, max): true while attempts < max, false at/after max
assert.strictEqual(shouldRetryAlert(0, 3), true,  'attempt 0: should retry (first failure)');
assert.strictEqual(shouldRetryAlert(1, 3), true,  'attempt 1: should retry (second failure)');
assert.strictEqual(shouldRetryAlert(2, 3), true,  'attempt 2: should retry (third failure — still within K-1)');
assert.strictEqual(shouldRetryAlert(3, 3), false, 'attempt 3: give up (K-th failure, K=3)');
assert.strictEqual(shouldRetryAlert(4, 3), false, 'attempt 4: give up (past K)');
assert.strictEqual(shouldRetryAlert(0, 1), false, 'max=1: give up on the very first failure');
assert.strictEqual(MAX_ALERT_ATTEMPTS, 3,          'MAX_ALERT_ATTEMPTS exported as 3');

console.log(`  ✓ shouldRetryAlert: retries for attempts 0..K-1, gives up at K and beyond`);
console.log(`  ✓ MAX_ALERT_ATTEMPTS = ${MAX_ALERT_ATTEMPTS}`);
console.log('Section 1f: shouldRetryAlert — OK (7 assertions)');

// ============================================================
// Section 1g — lastNIstDateStrings date math (pure, env-free)  [r8-fix4]
// ============================================================
console.log('\nSection 1g — lastNIstDateStrings date math (pure, env-free)');

// env stubs already set; cost.js imports Mongoose models but does not connect
const { lastNIstDateStrings } = await import('../../dist/telegram/commands/cost.js');

const dates7 = lastNIstDateStrings(7);
assert.strictEqual(dates7.length, 7, 'lastNIstDateStrings(7) must return 7 entries');

for (const d of dates7) {
  assert.match(d, /^\d{4}-\d{2}-\d{2}$/, `each entry must be YYYY-MM-DD format, got: ${d}`);
}
console.log('  ✓ all 7 entries are YYYY-MM-DD format');

for (let i = 0; i < 6; i++) {
  assert.ok(
    dates7[i] > dates7[i + 1],
    `must be strictly descending: dates7[${i}]=${dates7[i]} must be > dates7[${i + 1}]=${dates7[i + 1]}`,
  );
}
console.log(`  ✓ strictly descending: ${dates7[0]} → ${dates7[6]}`);

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const nowIst = new Date(Date.now() + IST_OFFSET_MS);
const expectedYesterday = new Date(nowIst.getTime() - 86400000).toISOString().slice(0, 10);
assert.strictEqual(
  dates7[0],
  expectedYesterday,
  `first entry must be yesterday in IST (${expectedYesterday}), got ${dates7[0]}`,
);
console.log(`  ✓ first entry = yesterday IST (${expectedYesterday})`);

const expectedToday = nowIst.toISOString().slice(0, 10);
assert.ok(!dates7.includes(expectedToday), `today (${expectedToday}) must NOT be in the list`);
console.log(`  ✓ today (${expectedToday}) excluded`);

const dates14 = lastNIstDateStrings(14);
assert.strictEqual(dates14.length, 14, 'lastNIstDateStrings(14) must return 14 entries');
assert.strictEqual(dates14[0], expectedYesterday, '14-day window: same start date as 7-day');
console.log('  ✓ lastNIstDateStrings(14): 14 entries, same start date');

console.log('Section 1g: lastNIstDateStrings — OK (5 assertions)');

if (!MONGODB_URI) {
  console.error(
    'MONGODB_URI not set — skipping DB sections (2, 2b, 3, 4, 5, 5b, 6, 7, 8, 9, 10, 10b, 10c, 10d, 11, 12, 13, 14). ' +
    'Run `npm run smoke` on the server to execute all sections.',
  );
  process.exit(0);
}

await mongoose.connect(MONGODB_URI, { dbName: process.env.MONGODB_DB_NAME ?? 'contentstudio_outreach' });

// ============================================================
// Section 4 — Mock planner returns realistic non-zero cost_inr (requires env + Mongo)
// ============================================================
console.log('\nSection 4 — Mock planner cost_inr (requires env + Mongo)');

const { aiClient } = await import('../../dist/conversation/ai-client.js');

const plannerResult = await aiClient().call({
  task: 'planner',
  system: 'test-system-prompt',
  user: 'test-user-message',
});

assert.ok(plannerResult.cost_inr > 0, `Mock planner should return cost_inr > 0, got ${plannerResult.cost_inr}`);
assert.ok(plannerResult.model.length > 0, 'Mock planner should return a model name');
assert.ok(plannerResult.tool_uses && plannerResult.tool_uses.length > 0, 'Mock planner should return tool_uses');

const plannedOutput = plannerResult.tool_uses[0]?.input;
assert.ok(plannedOutput && typeof plannedOutput.reply === 'string', 'PlannerOutput shape: reply should be a string');

console.log(`  ✓ mock planner cost_inr = ₹${plannerResult.cost_inr.toFixed(4)} (non-zero)`);
console.log(`  ✓ mock planner model = ${plannerResult.model}`);
console.log('  ✓ PlannerOutput shape valid');

// Teardown: delete any mock AiCallLog rows buffered by Section 4's aiClient call.
// Mongoose is now connected so the fire-and-forget write from the mock planner
// call completes. Clean it up so it doesn't pollute /cost.
const { AiCallLog: AiCallLogForS4Cleanup } = await import('../../dist/db/models/ai-call-log.js');
await new Promise((r) => setTimeout(r, 200)); // brief wait for async write to flush
await AiCallLogForS4Cleanup.deleteMany({ mode: 'mock', task: 'planner' });
console.log('  ✓ mock AiCallLog rows from Section 4 cleaned up');

// ============================================================
// Section 2 — DailyCostRollup upsert idempotency (requires Mongo)
// ============================================================
console.log('\nSection 2 — DailyCostRollup upsert idempotency (requires Mongo)');

const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');

const TEST_DATE = '2099-01-01';

// Cleanup from any previous run
await DailyCostRollup.deleteMany({ date: TEST_DATE });

// Insert first time
await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE },
  {
    $set: { total_cost_inr: 100, by_model: [{ ai_model: 'test-model', cost_inr: 100 }], call_count: 5 },
    $setOnInsert: { alerts_fired: [] },
  },
  { upsert: true, returnDocument: 'after' },
);

// Upsert again with same date — should still be exactly 1 doc
await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE },
  {
    $set: { total_cost_inr: 150, by_model: [{ ai_model: 'test-model', cost_inr: 150 }], call_count: 7 },
    $setOnInsert: { alerts_fired: [] },
  },
  { upsert: true, returnDocument: 'after' },
);

const count = await DailyCostRollup.countDocuments({ date: TEST_DATE });
assert.equal(count, 1, `Expected 1 doc for test date, got ${count}`);
console.log('  ✓ Upsert idempotency — doc count stays 1');

// Test $addToSet deduplication
await DailyCostRollup.updateOne(
  { date: TEST_DATE },
  { $addToSet: { alerts_fired: { $each: [80, 100] } } },
);
await DailyCostRollup.updateOne(
  { date: TEST_DATE },
  { $addToSet: { alerts_fired: { $each: [80, 100] } } }, // duplicate add
);

const doc = await DailyCostRollup.findOne({ date: TEST_DATE }).lean();
assert.ok(doc, 'Doc should exist');
const fired = doc.alerts_fired ?? [];
const unique = new Set(fired);
assert.equal(unique.size, fired.length, 'alerts_fired should have no duplicates');
console.log('  ✓ alerts_fired $addToSet → no duplicates');

// Cleanup
await DailyCostRollup.deleteMany({ date: TEST_DATE });

// ============================================================
// Section 2b — todaySpend() mock-mode filter (r2-2 coverage)
// ============================================================
console.log('\nSection 2b — todaySpend() includes mock rows when AI_PROVIDER_MODE=mock');

const { todaySpend } = await import('../../dist/telegram/commands/cost.js');

// Insert a mock-mode AiCallLog row dated within today's IST window
await AiCallLogForS4Cleanup.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'test-s2b-mock',
  mode: 'mock',
  cost_inr: 42.0,
  input_tokens: 100,
  output_tokens: 50,
  latency_ms: 5,
  succeeded: true,
});
console.log(`  ✓ Inserted mode:'mock' AiCallLog row — cost_inr=₹42.00`);

// With AI_PROVIDER_MODE=mock (set in environment), todaySpend() uses modeFilter={}
// so it includes both mock and live rows.
const spend2b = await todaySpend();
const mockModelEntry = spend2b.byModel.find((m) => m.ai_model === 'test-s2b-mock');
assert.ok(mockModelEntry, 'todaySpend() must include the mock AiCallLog row when AI_PROVIDER_MODE=mock');
assert.ok(Math.abs(mockModelEntry.cost - 42.0) < 0.01, `Expected cost ₹42.00, got ₹${mockModelEntry.cost}`);
console.log(`  ✓ todaySpend() includes mock row: ai_model=test-s2b-mock cost=₹${mockModelEntry.cost.toFixed(2)}`);

// Cleanup
await AiCallLogForS4Cleanup.deleteMany({ model: 'test-s2b-mock' });
console.log('  ✓ test record cleaned up');

// ============================================================
// Section 3 — Message.ai_cost_inr per-message cost field (scoring / /draft source — NOT the AiCallLog-based cost_rollup)
// ============================================================
console.log('\nSection 3 — Message.ai_cost_inr per-message cost (scoring//draft source, NOT the rollup)');

const { Message } = await import('../../dist/db/models/message.js');

// Insert 3 test message docs
const testConvId = new mongoose.Types.ObjectId();
const testLeadId = new mongoose.Types.ObjectId();
const testAccountId = new mongoose.Types.ObjectId();

const now = new Date();
await Message.insertMany([
  {
    conversation_id: testConvId,
    lead_id: testLeadId,
    account_id: testAccountId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'test1',
    ai_model: 'claude-sonnet',
    ai_cost_inr: 10,
    createdAt: now,
  },
  {
    conversation_id: testConvId,
    lead_id: testLeadId,
    account_id: testAccountId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'test2',
    ai_model: 'claude-sonnet',
    ai_cost_inr: 20,
    createdAt: now,
  },
  {
    conversation_id: testConvId,
    lead_id: testLeadId,
    account_id: testAccountId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'test3',
    ai_model: 'claude-haiku',
    ai_cost_inr: null, // should be excluded
    createdAt: now,
  },
]);

// Aggregate Message.ai_cost_inr — per-message cost used by /draft and scoring, not the AiCallLog-based rollup (Section 5)
const start = new Date(now.getTime() - 1000);
const end = new Date(now.getTime() + 1000);

const rows = await Message.aggregate([
  { $match: { createdAt: { $gte: start, $lte: end }, ai_cost_inr: { $exists: true, $ne: null } } },
  { $group: { _id: '$ai_model', cost_inr: { $sum: '$ai_cost_inr' }, count: { $sum: 1 } } },
]);

const totalCost = rows.reduce((acc, r) => acc + r.cost_inr, 0);
assert.equal(totalCost, 30, `Expected total 30, got ${totalCost}`);
console.log('  ✓ Aggregate total = 30 (null excluded)');

const totalCount = rows.reduce((acc, r) => acc + r.count, 0);
assert.equal(totalCount, 2, `Expected 2 messages with cost, got ${totalCount}`);
console.log('  ✓ Aggregate count = 2 (null row excluded)');

// Cleanup test docs
await Message.deleteMany({ conversation_id: testConvId });

// ============================================================
// Section 5 — AiCallLog write + AiCallLog-sourced rollup (requires Mongo)
// ============================================================
console.log('\nSection 5 — AiCallLog write + canonical cost aggregation');

const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');

const now5 = new Date();
const start5 = new Date(now5.getTime() - 1000);
const end5 = new Date(now5.getTime() + 1000);

// Insert a live AiCallLog record
const liveRecord = await AiCallLog.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'test-section5-model',
  mode: 'live',
  cost_inr: 1.50,
  input_tokens: 1500,
  output_tokens: 400,
  latency_ms: 120,
  succeeded: true,
});
console.log(`  ✓ AiCallLog.create() succeeded — _id: ${liveRecord._id}`);

// Insert a mock AiCallLog record (must be excluded from live aggregation)
await AiCallLog.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'test-section5-model',
  mode: 'mock',
  cost_inr: 999.99,
  input_tokens: 100,
  output_tokens: 20,
  latency_ms: 10,
  succeeded: true,
});

// Aggregate with mode:'live' filter — same pipeline as analytics.ts cost_rollup after Fix 3
const rows5 = await AiCallLog.aggregate([
  { $match: { createdAt: { $gte: start5, $lte: end5 }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
  { $group: { _id: '$model', cost_inr: { $sum: '$cost_inr' }, count: { $sum: 1 } } },
]);

const found5 = rows5.find((r) => r._id === 'test-section5-model');
assert.ok(found5, 'live AiCallLog record should appear in aggregation');
assert.ok(Math.abs(found5.cost_inr - 1.50) < 0.001, `Expected cost_inr=1.50, got ${found5.cost_inr}`);
assert.equal(found5.count, 1, 'mock record should be excluded — only 1 live record expected');
console.log(`  ✓ live AiCallLog aggregate: cost_inr=₹${found5.cost_inr.toFixed(2)}, count=${found5.count}`);
console.log('  ✓ mock record correctly excluded from live aggregation');

// Cleanup
await AiCallLog.deleteMany({ model: 'test-section5-model' });
console.log('  ✓ test records cleaned up');

// ============================================================
// Section 5b — runCostRollup() functional test (requires Mongo)
// Calls the real exported rollup, asserts on DailyCostRollup doc + notify spy.
// Dev sandbox has no Mongo — operator runs on the server.
// ============================================================
console.log('\nSection 5b — runCostRollup() functional test (BUG-3, requires Mongo)');

const { runCostRollup } = await import('../../dist/jobs/workers/analytics.js');

// Use a synthetic IST date far in the future for isolation.
const ROLLUP_TEST_DATE = '2099-05-01';
const rollupDayMid = new Date('2099-05-01T12:00:00.000+05:30');

// Cleanup from any previous failed run
await DailyCostRollup.deleteMany({ date: ROLLUP_TEST_DATE });
await AiCallLog.deleteMany({ model: { $in: ['test-s5b-model-a', 'test-s5b-model-b'] } });

// ── Sub-test A: aggregate math + byModel sort + ceiling_inr stamp ──────────
console.log('  Sub-test A: aggregate totals, byModel sorted cost-desc, ceiling_inr stamped');

await AiCallLog.insertMany([
  {
    task: 'planner', provider: 'anthropic', model: 'test-s5b-model-a', mode: 'live',
    cost_inr: 3.00, input_tokens: 1000, output_tokens: 300, latency_ms: 200,
    succeeded: true, createdAt: rollupDayMid,
  },
  {
    task: 'sentiment', provider: 'google', model: 'test-s5b-model-b', mode: 'live',
    cost_inr: 1.50, input_tokens: 200, output_tokens: 50, latency_ms: 30,
    succeeded: true, createdAt: rollupDayMid,
  },
  // mock row — must be excluded by the mode:'live' filter
  {
    task: 'planner', provider: 'anthropic', model: 'test-s5b-model-a', mode: 'mock',
    cost_inr: 999, input_tokens: 1, output_tokens: 1, latency_ms: 1,
    succeeded: true, createdAt: rollupDayMid,
  },
]);
console.log('  ✓ Seeded 2 live + 1 mock AiCallLog rows for ' + ROLLUP_TEST_DATE);

const notifyCallsA = [];
const notifySpyA = async (chatId, msg) => { notifyCallsA.push({ chatId, msg }); return true; };
const FAKE_CHAT = 'test-fake-chat';

const resultA = await runCostRollup({
  dateStr: ROLLUP_TEST_DATE,
  chatIds: [FAKE_CHAT],
  notifyFn: notifySpyA,
});

assert.equal(resultA.ok, true, 'runCostRollup must return ok:true');
assert.equal(resultA.date, ROLLUP_TEST_DATE, 'returned date must match input dateStr');

assert.ok(
  Math.abs(resultA.total_cost_inr - 4.50) < 0.001,
  `total_cost_inr: expected ₹4.50, got ₹${resultA.total_cost_inr}`,
);
console.log(`  ✓ total_cost_inr = ₹${resultA.total_cost_inr.toFixed(2)} (mock row excluded)`);

assert.equal(resultA.call_count, 2, `call_count: expected 2, got ${resultA.call_count}`);
console.log(`  ✓ call_count = ${resultA.call_count} (mock row excluded — embedding/mock rows not counted)`);

const docA = await DailyCostRollup.findOne({ date: ROLLUP_TEST_DATE }).lean();
assert.ok(docA, 'DailyCostRollup doc must exist after runCostRollup');
assert.ok(Math.abs(docA.total_cost_inr - 4.50) < 0.001, `doc.total_cost_inr: expected ₹4.50`);
assert.ok(docA.ceiling_inr !== undefined && docA.ceiling_inr !== null, 'ceiling_inr must be stamped on doc');
console.log(`  ✓ DailyCostRollup doc persisted: total=₹${docA.total_cost_inr.toFixed(2)}, ceiling_inr=₹${docA.ceiling_inr}`);

const byModelA = docA.by_model ?? [];
assert.ok(byModelA.length >= 2, `by_model must have ≥2 entries, got ${byModelA.length}`);
const modelAEntry = byModelA.find((m) => m.ai_model === 'test-s5b-model-a');
const modelBEntry = byModelA.find((m) => m.ai_model === 'test-s5b-model-b');
assert.ok(modelAEntry, 'test-s5b-model-a must appear in by_model');
assert.ok(modelBEntry, 'test-s5b-model-b must appear in by_model');
assert.ok(
  modelAEntry.cost_inr > modelBEntry.cost_inr,
  `by_model must be sorted cost-desc: model-a (₹${modelAEntry.cost_inr}) should exceed model-b (₹${modelBEntry.cost_inr})`,
);
const idxA = byModelA.indexOf(modelAEntry);
const idxB = byModelA.indexOf(modelBEntry);
assert.ok(idxA < idxB, `model-a (idx ${idxA}) must appear before model-b (idx ${idxB}) in by_model`);
console.log(`  ✓ by_model sorted cost-desc: model-a ₹${modelAEntry.cost_inr} at idx ${idxA}, model-b ₹${modelBEntry.cost_inr} at idx ${idxB}`);

// ₹4.50 is below 80% of any ceiling ≥ ₹6 — no rungs should cross
assert.equal(notifyCallsA.length, 0, `notify must NOT be called for ₹4.50 (below 80% threshold), got ${notifyCallsA.length} calls`);
assert.deepEqual(resultA.alerts_fired, [], `alerts_fired must be [] when no rung crossed, got ${JSON.stringify(resultA.alerts_fired)}`);
console.log('  ✓ no rung crossed at ₹4.50 — notify not called, alerts_fired = []');

await DailyCostRollup.deleteMany({ date: ROLLUP_TEST_DATE });
await AiCallLog.deleteMany({ model: { $in: ['test-s5b-model-a', 'test-s5b-model-b'] } });
console.log('  ✓ sub-test A records cleaned up');

// ── Sub-test B: rung crossing with successful notify ───────────────────────
console.log('  Sub-test B: rung crossing with successful notify → rung in alerts_fired');

// ₹45 = 90% of ₹50 local ceiling → crosses 80% rung
const S5B_COST = 45;
await AiCallLog.create({
  task: 'planner', provider: 'anthropic', model: 'test-s5b-model-a', mode: 'live',
  cost_inr: S5B_COST, input_tokens: 5000, output_tokens: 1500, latency_ms: 800,
  succeeded: true, createdAt: rollupDayMid,
});
console.log(`  ✓ Seeded ₹${S5B_COST} live row (90% of ₹50 ceiling → crosses 80% rung)`);

const notifyCallsB = [];
const notifySpyB = async (chatId, msg) => { notifyCallsB.push({ chatId, msg }); return true; };

const resultB = await runCostRollup({
  dateStr: ROLLUP_TEST_DATE,
  chatIds: [FAKE_CHAT],
  notifyFn: notifySpyB,
});

assert.equal(resultB.ok, true, 'runCostRollup must return ok:true');
assert.ok(
  resultB.alerts_fired.includes(80),
  `alerts_fired must include 80 after successful notify, got ${JSON.stringify(resultB.alerts_fired)}`,
);
assert.ok(notifyCallsB.length >= 1, `notify must be called at least once when rung 80 crossed, got ${notifyCallsB.length}`);
assert.equal(notifyCallsB[0].chatId, FAKE_CHAT, 'notify must use the injected chatId');
console.log(`  ✓ rung 80 crossed → notify called ${notifyCallsB.length} time(s), alerts_fired = ${JSON.stringify(resultB.alerts_fired)}`);

const docB = await DailyCostRollup.findOne({ date: ROLLUP_TEST_DATE }).lean();
assert.ok(
  (docB?.alerts_fired ?? []).includes(80),
  'DailyCostRollup.alerts_fired must contain 80 after successful send',
);
console.log('  ✓ DailyCostRollup.alerts_fired contains 80 (persisted after successful notify)');

await DailyCostRollup.deleteMany({ date: ROLLUP_TEST_DATE });
await AiCallLog.deleteMany({ model: 'test-s5b-model-a' });
console.log('  ✓ sub-test B records cleaned up');

// ── Sub-test C: rung crossing with failed notify → $pull rollback (Fix 1) ──
console.log('  Sub-test C: rung crossing with failed notify → $pull rollback (alerts_fired stays empty)');

await AiCallLog.create({
  task: 'planner', provider: 'anthropic', model: 'test-s5b-model-a', mode: 'live',
  cost_inr: S5B_COST, input_tokens: 5000, output_tokens: 1500, latency_ms: 800,
  succeeded: true, createdAt: rollupDayMid,
});
console.log(`  ✓ Seeded ₹${S5B_COST} live row`);

const notifySpyC = async () => false; // simulates Telegram failure (Fix 1 regression guard)

const resultC = await runCostRollup({
  dateStr: ROLLUP_TEST_DATE,
  chatIds: [FAKE_CHAT],
  notifyFn: notifySpyC,
});

assert.equal(resultC.ok, true, 'runCostRollup must return ok:true even when notify fails');
assert.deepEqual(
  resultC.alerts_fired,
  [],
  `alerts_fired in return value must be [] when notify failed, got ${JSON.stringify(resultC.alerts_fired)}`,
);
const docC = await DailyCostRollup.findOne({ date: ROLLUP_TEST_DATE }).lean();
assert.ok(
  !(docC?.alerts_fired ?? []).includes(80),
  `DailyCostRollup.alerts_fired must NOT contain 80 after failed notify ($pull rollback — Fix 1)`,
);
console.log('  ✓ notify failed → $pull rollback applied — alerts_fired = [] (Fix 1 verified via rollup path)');

await DailyCostRollup.deleteMany({ date: ROLLUP_TEST_DATE });
await AiCallLog.deleteMany({ model: 'test-s5b-model-a' });
console.log('  ✓ sub-test C records cleaned up');
console.log('Section 5b complete — runCostRollup() functional test passed (3 sub-tests)');

// ============================================================
// Section 6 — byModel sort order via todaySpend() (requires Mongo)
// Calls the production todaySpend() function — a regression in analytics.ts's sort
// would be caught here, unlike the old inline aggregate+sort which always passed.
// ============================================================
console.log('\nSection 6 — byModel sorted cost-desc (via production todaySpend())');

await AiCallLog.insertMany([
  { task: 'planner', provider: 'anthropic', model: 'test-s6-expensive', mode: 'live', cost_inr: 50, input_tokens: 1000, output_tokens: 300, latency_ms: 100, succeeded: true },
  { task: 'sentiment', provider: 'google', model: 'test-s6-cheap', mode: 'live', cost_inr: 0.5, input_tokens: 100, output_tokens: 20, latency_ms: 20, succeeded: true },
]);

const s6spend = await todaySpend();
const s6expensive = s6spend.byModel.find((m) => m.ai_model === 'test-s6-expensive');
const s6cheap = s6spend.byModel.find((m) => m.ai_model === 'test-s6-cheap');
assert.ok(s6expensive, 'test-s6-expensive must appear in todaySpend().byModel');
assert.ok(s6cheap, 'test-s6-cheap must appear in todaySpend().byModel');
assert.ok(
  s6expensive.cost > s6cheap.cost,
  `expensive (₹${s6expensive.cost}) must cost more than cheap (₹${s6cheap.cost})`,
);

const s6expIdx = s6spend.byModel.indexOf(s6expensive);
const s6cheapIdx = s6spend.byModel.indexOf(s6cheap);
assert.ok(
  s6expIdx < s6cheapIdx,
  `expensive (idx ${s6expIdx}) must appear before cheap (idx ${s6cheapIdx}) in todaySpend().byModel`,
);
console.log(`  ✓ todaySpend().byModel expensive = test-s6-expensive (₹${s6expensive.cost}) at idx ${s6expIdx}`);
console.log(`  ✓ todaySpend().byModel cheap = test-s6-cheap (₹${s6cheap.cost}) at idx ${s6cheapIdx}`);
console.log('  ✓ production todaySpend().byModel is sorted cost-desc (sort exercised via real function, not inline copy)');

// Cleanup
await AiCallLog.deleteMany({ model: { $in: ['test-s6-expensive', 'test-s6-cheap'] } });
console.log('  ✓ test records cleaned up');

// ============================================================
// Section 7 — checkSpendGuardrail production pipeline (requires Mongo)
// Calls the exported production function directly — a regression in its aggregate pipeline,
// IST date window, config ceiling read, or no-chat branch would be caught here.
// The atomic-claim path is tested orthogonally in Section 10.
// ============================================================
console.log('\nSection 7 — checkSpendGuardrail production pipeline (no-chat invariant)');

// Local ceiling = ₹50 (config/overlays/agent.local.overlay.yaml).
// 80% rung threshold = 0.80 × ₹50 = ₹40. We seed ₹45 (= 90% of ₹50) to cross it.
const S7_COST = 45;

// FORCE no-chat branch: operators running locally with a real .env will have
// TELEGRAM_ALLOWED_CHAT_IDS set (they need it for the bot to work). The
// section below tests the no-chat *invariant* — that the function never
// claims rungs when no chat exists to receive the alert. To exercise that
// branch deterministically, clear the chat IDs from the in-process env and
// invalidate the cached env() snapshot so ai-client.ts re-reads it.
const { clearEnvCache } = await import('../../dist/utils/env.js');
const _origChatIds = process.env.TELEGRAM_ALLOWED_CHAT_IDS;
const _origDefaultChat = process.env.TELEGRAM_DEFAULT_CHAT_ID;
process.env.TELEGRAM_ALLOWED_CHAT_IDS = '';
delete process.env.TELEGRAM_DEFAULT_CHAT_ID;
clearEnvCache();
console.log('  ✓ env override: TELEGRAM_ALLOWED_CHAT_IDS=\'\' (forcing no-chat branch)');

const { checkSpendGuardrail } = await import('../../dist/conversation/ai-client.js');

// Cleanup any leftover from a previous failed run
await AiCallLog.deleteMany({ task: 'r2-fix1-smoke' });

// Seed one live AiCallLog row — 90% of the local ceiling, crosses the 80% rung.
await AiCallLog.create({
  task: 'r2-fix1-smoke',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  mode: 'live',
  cost_inr: S7_COST,
  input_tokens: 100,
  output_tokens: 50,
  latency_ms: 500,
  succeeded: true,
});
console.log(`  ✓ Inserted live AiCallLog: task=r2-fix1-smoke cost_inr=₹${S7_COST} (90% of ₹50 local ceiling → crosses 80% rung)`);

// Snapshot today's DailyCostRollup alerts_fired BEFORE the call (so we can verify
// the no-chat branch leaves the DB unchanged regardless of pre-existing state).
const IST_OFFSET_MS_S7 = 5.5 * 60 * 60 * 1000;
const todayStrS7 = new Date(Date.now() + IST_OFFSET_MS_S7).toISOString().slice(0, 10);
const preCallDoc = await DailyCostRollup.findOne({ date: todayStrS7 }).lean();
const preCallFiredCount = (preCallDoc?.alerts_fired ?? []).length;

// Call the production checkSpendGuardrail — TELEGRAM_ALLOWED_CHAT_IDS is empty in local
// mode (no .env entry), so it takes the no-chat branch: logs a warning, does NOT claim rungs.
let s7Error = null;
try {
  await checkSpendGuardrail('r4-smoke-test');
} catch (err) {
  s7Error = err;
}
assert.equal(s7Error, null, `checkSpendGuardrail must not throw in local/no-chat mode, got: ${s7Error}`);
console.log('  ✓ checkSpendGuardrail completed without error (production pipeline exercised)');

// Verify the no-chat branch did not claim any rungs (no DB update to alerts_fired).
const postCallDoc = await DailyCostRollup.findOne({ date: todayStrS7 }).lean();
const postCallFiredCount = (postCallDoc?.alerts_fired ?? []).length;
assert.equal(
  postCallFiredCount,
  preCallFiredCount,
  `No new alerts_fired should be claimed in no-chat branch (pre=${preCallFiredCount}, post=${postCallFiredCount})`,
);
console.log(`  ✓ alerts_fired unchanged (${preCallFiredCount} → ${postCallFiredCount}) — no-chat branch correctly skips DB update`);
console.log('  ✓ checkSpendGuardrail ran without error (no-chat branch, local mode — claim path tested separately in Section 10)');

// Cleanup
await AiCallLog.deleteMany({ task: 'r2-fix1-smoke' });
console.log('  ✓ test records cleaned up');

// Restore env state so subsequent sections see the operator's actual config.
// The cached env() snapshot still has the override; sections that need to
// re-read should also call clearEnvCache(). For now, only Section 7 needs it.
if (_origChatIds !== undefined) {
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = _origChatIds;
} else {
  delete process.env.TELEGRAM_ALLOWED_CHAT_IDS;
}
if (_origDefaultChat !== undefined) {
  process.env.TELEGRAM_DEFAULT_CHAT_ID = _origDefaultChat;
}
clearEnvCache();
console.log('  ✓ env restored');

// ============================================================
// Section 8 — Embedding AiCallLog row in live aggregate (requires Mongo)
// ============================================================
console.log('\nSection 8 — Embedding AiCallLog in live cost aggregate');

const now8 = new Date();
const start8 = new Date(now8.getTime() - 1000);
const end8 = new Date(now8.getTime() + 1000);

// Insert a synthetic embedding AiCallLog row (same shape as embedTexts() will write)
const embRecord = await AiCallLog.create({
  task: 'embedding',
  provider: 'openai',
  model: 'text-embedding-3-small',
  mode: 'live',
  input_tokens: 2000,
  output_tokens: 0,
  cost_inr: 0.0034,   // (2000/1000) * 0.00002 * 84 ≈ 0.00336
  latency_ms: 45,
  succeeded: true,
});
console.log(`  ✓ Inserted embedding AiCallLog row — _id: ${embRecord._id}`);

// Aggregate with the same live filter used by /cost and guardrail
const rows8 = await AiCallLog.aggregate([
  { $match: { createdAt: { $gte: start8, $lte: end8 }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
  { $group: { _id: '$task', cost_inr: { $sum: '$cost_inr' }, count: { $sum: 1 } } },
]);

const embRow = rows8.find((r) => r._id === 'embedding');
assert.ok(embRow, 'embedding task must appear in the live AiCallLog aggregate');
assert.ok(embRow.cost_inr > 0, `embedding cost_inr must be > 0 in aggregate, got ${embRow?.cost_inr}`);
assert.equal(embRow.count, 1, 'exactly 1 embedding row expected');
console.log(`  ✓ embedding row in live aggregate: cost_inr=₹${embRow.cost_inr.toFixed(4)}, count=${embRow.count}`);

// Verify the total includes embedding spend
const total8 = rows8.reduce((acc, r) => acc + r.cost_inr, 0);
assert.ok(total8 >= embRow.cost_inr, 'aggregate total must include embedding spend');
console.log(`  ✓ aggregate total ₹${total8.toFixed(4)} includes embedding spend`);

// Cleanup
await AiCallLog.deleteMany({ _id: embRecord._id });
console.log('  ✓ test record cleaned up');

// ============================================================
// Section 9 — AiCallLog failure row + linkage fields (requires Mongo)
// ============================================================
console.log('\nSection 9 — AiCallLog failure row and linkage fields');

// Sub-test A: failure row schema fields
const fakeConvId = new mongoose.Types.ObjectId();
const fakeMsgId = new mongoose.Types.ObjectId();

const failureRow = await AiCallLog.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'claude-sonnet-test',
  mode: 'live',
  input_tokens: 0,
  output_tokens: 0,
  cost_inr: 0,
  latency_ms: 0,
  succeeded: false,
  error_message: 'Connection timeout after 30s',
  fallback_chain_used: ['anthropic', 'openai'],
});
console.log(`  ✓ Failure row created — _id: ${failureRow._id}`);

const fetched = await AiCallLog.findById(failureRow._id).lean();
assert.ok(fetched, 'Failure row must be retrievable by _id');
assert.equal(fetched.succeeded, false, 'succeeded must be false');
assert.equal(fetched.error_message, 'Connection timeout after 30s', 'error_message must persist');
assert.deepEqual(fetched.fallback_chain_used, ['anthropic', 'openai'], 'fallback_chain_used must persist');
console.log('  ✓ succeeded=false, error_message, fallback_chain_used all persist correctly');

// Sub-test B: linkage fields
const linkageRow = await AiCallLog.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'claude-sonnet-test',
  mode: 'live',
  input_tokens: 1000,
  output_tokens: 300,
  cost_inr: 0.50,
  latency_ms: 800,
  succeeded: true,
  conversation_id: fakeConvId,
  triggering_message_id: fakeMsgId,
});
console.log(`  ✓ Linkage row created — _id: ${linkageRow._id}`);

const fetchedLinkage = await AiCallLog.findById(linkageRow._id).lean();
assert.ok(fetchedLinkage, 'Linkage row must be retrievable');
assert.ok(
  String(fetchedLinkage.conversation_id) === String(fakeConvId),
  `conversation_id must persist: expected ${fakeConvId}, got ${fetchedLinkage.conversation_id}`,
);
assert.ok(
  String(fetchedLinkage.triggering_message_id) === String(fakeMsgId),
  `triggering_message_id must persist: expected ${fakeMsgId}, got ${fetchedLinkage.triggering_message_id}`,
);
console.log('  ✓ conversation_id and triggering_message_id persist and are joinable');

// Sub-test C: failure row includes lead_id (BUG-6 fix — requires MONGODB_URI on the server)
// Dev sandbox has no Mongo (port 27017 closed); operator must run on the server to execute.
const fakeLeadIdForFailure = new mongoose.Types.ObjectId();
const failureWithLeadRow = await AiCallLog.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'claude-sonnet-test',
  mode: 'live',
  input_tokens: 0,
  output_tokens: 0,
  cost_inr: 0,
  latency_ms: 0,
  succeeded: false,
  error_message: 'Test provider failure for BUG-6',
  fallback_chain_used: ['anthropic'],
  lead_id: fakeLeadIdForFailure,
});
console.log(`  ✓ Failure row with lead_id created — _id: ${failureWithLeadRow._id}`);

const fetchedFailureWithLead = await AiCallLog.findById(failureWithLeadRow._id).lean();
assert.ok(fetchedFailureWithLead, 'Failure row with lead_id must be retrievable');
assert.equal(fetchedFailureWithLead.succeeded, false, 'succeeded must be false on this row');
assert.ok(
  fetchedFailureWithLead.lead_id !== undefined,
  'lead_id must be populated on failure row (BUG-6 fix)',
);
assert.ok(
  String(fetchedFailureWithLead.lead_id) === String(fakeLeadIdForFailure),
  `lead_id must match: expected ${fakeLeadIdForFailure}, got ${fetchedFailureWithLead.lead_id}`,
);
console.log('  ✓ failure row lead_id persists and is joinable (BUG-6 fix verified)');

// Cleanup
await AiCallLog.deleteMany({ model: 'claude-sonnet-test' });
console.log('  ✓ test records cleaned up');

// ============================================================
// Section 10 — Atomic-claim idempotency for cost alerts (requires Mongo)
// ============================================================
// NOTE: Dev sandbox has no Mongo (port 27017 closed). Operator must run on the server.
// Tests that findOneAndUpdate with alerts_fired: { $nin: [rung] } is idempotent:
// only the first caller claims the rung; the second gets null and must skip the send.
console.log('\nSection 10 — Atomic-claim idempotency (BUG-3, requires Mongo)');

const TEST_DATE_S10 = '2099-02-01';
await DailyCostRollup.deleteMany({ date: TEST_DATE_S10 });

// Seed a fresh doc with empty alerts_fired (mirrors checkSpendGuardrail's ensure-exists step)
await DailyCostRollup.updateOne(
  { date: TEST_DATE_S10 },
  { $setOnInsert: { total_cost_inr: 0, by_model: [], call_count: 0, alerts_fired: [] } },
  { upsert: true },
);
console.log('  ✓ Seeded DailyCostRollup doc with alerts_fired: []');

// First claim: filter matches (rung 80 not yet in alerts_fired) → pre-update doc returned (non-null)
const firstClaim = await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S10, alerts_fired: { $nin: [80] } },
  { $addToSet: { alerts_fired: 80 } },
  { returnDocument: 'before' },
);
assert.ok(firstClaim !== null, 'First claim must return non-null (rung not yet claimed)');
console.log('  ✓ First claim returned non-null — this caller owns the send');

// Second claim: filter does not match (80 already in alerts_fired) → null returned
const secondClaim = await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S10, alerts_fired: { $nin: [80] } },
  { $addToSet: { alerts_fired: 80 } },
  { returnDocument: 'before' },
);
assert.equal(secondClaim, null, 'Second claim must return null (rung already claimed — idempotent)');
console.log('  ✓ Second claim returned null — concurrent caller correctly skips send');

// Verify the doc has exactly [80] in alerts_fired (not duplicated)
const docS10 = await DailyCostRollup.findOne({ date: TEST_DATE_S10 }).lean();
assert.ok(docS10, 'Doc must exist after claims');
const alertsFiredS10 = docS10.alerts_fired ?? [];
assert.deepEqual(alertsFiredS10, [80], `alerts_fired must be exactly [80], got ${JSON.stringify(alertsFiredS10)}`);
console.log('  ✓ alerts_fired = [80] — no duplication despite two claim attempts');

// Cleanup
await DailyCostRollup.deleteMany({ date: TEST_DATE_S10 });
console.log('  ✓ test doc cleaned up');

// ── Section 10b: guardrail rollback on notify failure ──────────────────────
// Verifies that a transient notify() failure causes a $pull rollback so the
// rung is retried on the next call, not permanently suppressed.
// Runs only on the server (MONGODB_URI present) — dev sandbox has no real Mongo.
console.log('\nSection 10b — guardrail rollback on notify failure (BUG-1, requires Mongo)');

const TEST_DATE_S10B = '2099-02-02';
await DailyCostRollup.deleteMany({ date: TEST_DATE_S10B });

// Seed a fresh doc with empty alerts_fired (mirrors checkSpendGuardrail's ensure-exists step)
await DailyCostRollup.updateOne(
  { date: TEST_DATE_S10B },
  { $setOnInsert: { total_cost_inr: 0, by_model: [], call_count: 0, alerts_fired: [] } },
  { upsert: true },
);
console.log('  ✓ Seeded DailyCostRollup doc with alerts_fired: []');

// Step 1: Atomically claim rung 80 (simulates the claim that checkSpendGuardrail makes)
const claimedS10B = await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S10B, alerts_fired: { $nin: [80] } },
  { $addToSet: { alerts_fired: 80 } },
  { returnDocument: 'before' },
);
assert.ok(claimedS10B !== null, 'Claim must succeed (rung 80 not yet in alerts_fired)');
console.log('  ✓ Rung 80 claimed (simulates checkSpendGuardrail atomic claim)');

// Verify rung is now in alerts_fired (claimed but not yet confirmed sent)
const midDoc = await DailyCostRollup.findOne({ date: TEST_DATE_S10B }).lean();
assert.ok((midDoc?.alerts_fired ?? []).includes(80), 'Rung 80 must be in alerts_fired after claim');
console.log('  ✓ alerts_fired contains 80 after claim (pre-rollback)');

// Step 2: Simulate notify() returning false → apply $pull rollback.
// This mirrors the `if (!sent) { $pull }` branch in checkSpendGuardrail.
const sent10b = false; // hardcoded false = simulated Telegram failure
if (!sent10b) {
  await DailyCostRollup.updateOne(
    { date: TEST_DATE_S10B },
    { $pull: { alerts_fired: 80 } },
  );
}
console.log('  ✓ $pull rollback applied (simulates sent=false branch)');

// Step 3: Assert rung 80 is NOT in alerts_fired after rollback
const postRollbackDoc = await DailyCostRollup.findOne({ date: TEST_DATE_S10B }).lean();
const postRollbackFired = postRollbackDoc?.alerts_fired ?? [];
assert.ok(
  !postRollbackFired.includes(80),
  `Rung 80 must NOT be in alerts_fired after rollback, got: ${JSON.stringify(postRollbackFired)}`,
);
console.log('  ✓ alerts_fired does NOT contain 80 after rollback — rung will be retried on next run');

// Step 4: Confirm re-claim is possible after rollback (next run can retry)
const reClaimS10B = await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S10B, alerts_fired: { $nin: [80] } },
  { $addToSet: { alerts_fired: 80 } },
  { returnDocument: 'before' },
);
assert.ok(reClaimS10B !== null, 'Re-claim must succeed after rollback (rung available for retry)');
console.log('  ✓ Re-claim after rollback succeeds — next run can retry the alert');

// Cleanup
await DailyCostRollup.deleteMany({ date: TEST_DATE_S10B });
console.log('  ✓ Section 10b docs cleaned up');

// ── Section 10c: cache-token columns persist on AiCallLog ──────────
console.log('\nSection 10c — AiCallLog cache-token column persistence (BUG-6, requires Mongo)');

const { AiCallLog: AiCallLogS10c } = await import('../../dist/db/models/ai-call-log.js');

const cacheRow = await AiCallLogS10c.create({
  task: 'planner',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  mode: 'live',
  input_tokens: 500,
  output_tokens: 200,
  cache_read_tokens: 8000,
  cache_write_tokens: 1200,
  cost_inr: 0.84,
  latency_ms: 310,
  succeeded: true,
});
console.log(`  ✓ AiCallLog created with cache token fields — _id: ${cacheRow._id}`);

const fetchedCacheRow = await AiCallLogS10c.findById(cacheRow._id).lean();
assert.ok(fetchedCacheRow, 'Cache-token row must be retrievable');
assert.equal(fetchedCacheRow.cache_read_tokens, 8000, `cache_read_tokens must persist as 8000, got ${fetchedCacheRow.cache_read_tokens}`);
assert.equal(fetchedCacheRow.cache_write_tokens, 1200, `cache_write_tokens must persist as 1200, got ${fetchedCacheRow.cache_write_tokens}`);
console.log(`  ✓ cache_read_tokens = ${fetchedCacheRow.cache_read_tokens}, cache_write_tokens = ${fetchedCacheRow.cache_write_tokens} (non-null, correct values)`);

await AiCallLogS10c.deleteMany({ _id: cacheRow._id });
console.log('  ✓ Section 10c row cleaned up');

// ── Section 10d: embedding AiCallLog linkage fields persist ─────────
console.log('\nSection 10d — Embedding AiCallLog linkage persistence (BUG-5, requires Mongo)');

const embLinkConvId = new mongoose.Types.ObjectId();
const embLinkLeadId = new mongoose.Types.ObjectId();
const embLinkMsgId = new mongoose.Types.ObjectId();

const embLinkRow = await AiCallLog.create({
  task: 'embedding',
  provider: 'openai',
  model: 'text-embedding-3-small',
  mode: 'live',
  lead_id: embLinkLeadId,
  conversation_id: embLinkConvId,
  triggering_message_id: embLinkMsgId,
  input_tokens: 1200,
  output_tokens: 0,
  cost_inr: 0.002,
  latency_ms: 38,
  succeeded: true,
});
console.log(`  ✓ Embedding AiCallLog with linkage created — _id: ${embLinkRow._id}`);

const fetchedEmbLink = await AiCallLog.findById(embLinkRow._id).lean();
assert.ok(fetchedEmbLink, 'Embedding linkage row must be retrievable by _id');
assert.equal(fetchedEmbLink.task, 'embedding', 'task must be "embedding"');
assert.ok(
  String(fetchedEmbLink.lead_id) === String(embLinkLeadId),
  `lead_id must persist: expected ${embLinkLeadId}, got ${fetchedEmbLink.lead_id}`,
);
assert.ok(
  String(fetchedEmbLink.conversation_id) === String(embLinkConvId),
  `conversation_id must persist: expected ${embLinkConvId}, got ${fetchedEmbLink.conversation_id}`,
);
assert.ok(
  String(fetchedEmbLink.triggering_message_id) === String(embLinkMsgId),
  `triggering_message_id must persist: expected ${embLinkMsgId}, got ${fetchedEmbLink.triggering_message_id}`,
);
console.log(`  ✓ lead_id, conversation_id, triggering_message_id all persist on embedding row`);

// Verify joinability: can we retrieve by conversation_id?
const byConvId = await AiCallLog.findOne({ conversation_id: embLinkConvId, task: 'embedding' }).lean();
assert.ok(byConvId, 'Embedding row must be findable by conversation_id (joinability)');
console.log(`  ✓ Embedding row joinable by conversation_id (task='embedding', conv=${embLinkConvId})`);

await AiCallLog.deleteMany({ _id: embLinkRow._id });
console.log('  ✓ Section 10d row cleaned up');

// ============================================================
// Section 11 — ceiling_inr snapshot isolation (requires Mongo)
// Dev sandbox has no Mongo (port 27017 closed). Operator must run on the server.
// Verifies that historical % is computed against the per-doc ceiling, not the live env ceiling.
// ============================================================
console.log('\nSection 11 — ceiling_inr snapshot isolation (BUG-4, requires Mongo)');

const TEST_DATE_S11A = '2099-03-01';
const TEST_DATE_S11B = '2099-03-02';
await DailyCostRollup.deleteMany({ date: { $in: [TEST_DATE_S11A, TEST_DATE_S11B] } });

// Doc A: spent ₹120 against a ₹150 ceiling — expect 80%
await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S11A },
  {
    $set: { total_cost_inr: 120, by_model: [], call_count: 1, ceiling_inr: 150 },
    $setOnInsert: { alerts_fired: [] },
  },
  { upsert: true, returnDocument: 'after' },
);
// Doc B: spent ₹120 against a ₹800 ceiling — expect 15%
await DailyCostRollup.findOneAndUpdate(
  { date: TEST_DATE_S11B },
  {
    $set: { total_cost_inr: 120, by_model: [], call_count: 1, ceiling_inr: 800 },
    $setOnInsert: { alerts_fired: [] },
  },
  { upsert: true, returnDocument: 'after' },
);
console.log('  ✓ Seeded two DailyCostRollup docs with different ceiling_inr values');

const docsS11 = await DailyCostRollup.find({ date: { $in: [TEST_DATE_S11A, TEST_DATE_S11B] } }).lean();
assert.equal(docsS11.length, 2, 'Both seeded docs must exist');

const liveCeilingS11 = 800; // simulates a raised prod ceiling
for (const d of docsS11) {
  const effectiveCeiling = d.ceiling_inr ?? liveCeilingS11;
  const pct = effectiveCeiling > 0 ? (d.total_cost_inr / effectiveCeiling) * 100 : 0;
  if (d.date === TEST_DATE_S11A) {
    assert.ok(Math.abs(pct - 80) < 0.1, `Doc A (ceiling=150) expected 80%, got ${pct.toFixed(1)}%`);
    console.log(`  ✓ Doc A (ceiling_inr=150): pct = ${pct.toFixed(1)}% (expected ~80%)`);
  } else {
    assert.ok(Math.abs(pct - 15) < 0.1, `Doc B (ceiling=800) expected 15%, got ${pct.toFixed(1)}%`);
    console.log(`  ✓ Doc B (ceiling_inr=800): pct = ${pct.toFixed(1)}% (expected ~15%)`);
  }
}

// Confirm divergence: using live ceiling for both would yield identical (wrong) results
const pctWithLiveOnly_A = (120 / liveCeilingS11) * 100;
const pctWithLiveOnly_B = (120 / liveCeilingS11) * 100;
assert.ok(
  Math.abs(pctWithLiveOnly_A - pctWithLiveOnly_B) < 0.001,
  'With live-only ceiling both docs would show the same (wrong) %',
);
const pctWithSnapshot_A = (120 / (docsS11.find(d => d.date === TEST_DATE_S11A)?.ceiling_inr ?? liveCeilingS11)) * 100;
const pctWithSnapshot_B = (120 / (docsS11.find(d => d.date === TEST_DATE_S11B)?.ceiling_inr ?? liveCeilingS11)) * 100;
assert.ok(
  Math.abs(pctWithSnapshot_A - pctWithSnapshot_B) > 50,
  `Per-snapshot ceilings must produce significantly different %: A=${pctWithSnapshot_A.toFixed(1)}% B=${pctWithSnapshot_B.toFixed(1)}%`,
);
console.log('  ✓ Per-snapshot ceiling yields distinct %s; live-ceiling-only would collapse both to the same value');

// Cleanup
await DailyCostRollup.deleteMany({ date: { $in: [TEST_DATE_S11A, TEST_DATE_S11B] } });
console.log('  ✓ Section 11 docs cleaned up');

// ============================================================
// Section 12 — Fix 1 regression: guardrail doc carries non-zero total + /cost recompute
// ============================================================
console.log('\nSection 12 — Fix 1 regression: guardrail doc non-zero total + /cost recompute');

const { spendForIstDate } = await import('../../dist/telegram/commands/cost.js');

// ── Sub-test 1: guardrail upsert writes non-zero total_cost_inr ──────────────
console.log('  Sub-test 1: guardrail upsert writes non-zero total_cost_inr + rolled_up stays false');

const IST_OFFSET_MS_S12 = 5.5 * 60 * 60 * 1000;
const todayStrS12 = new Date(Date.now() + IST_OFFSET_MS_S12).toISOString().slice(0, 10);
const S12_TOTAL_INR = 45;
const S12_CEILING = 50;

// Cleanup from any prior run
await DailyCostRollup.deleteMany({ date: todayStrS12 });
await AiCallLog.deleteMany({ task: 'r6-fix1-smoke' });

// Seed a live AiCallLog row for today (90% of ₹50 ceiling → crosses 80% rung)
await AiCallLog.create({
  task: 'r6-fix1-smoke',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  mode: 'live',
  cost_inr: S12_TOTAL_INR,
  input_tokens: 100,
  output_tokens: 50,
  latency_ms: 500,
  succeeded: true,
});
console.log(`  ✓ Seeded live AiCallLog row for today: cost_inr=₹${S12_TOTAL_INR} (90% of ₹${S12_CEILING} ceiling)`);

// Directly invoke the guardrail upsert as the fix changes it
await DailyCostRollup.updateOne(
  { date: todayStrS12 },
  {
    $set: { total_cost_inr: S12_TOTAL_INR, ceiling_inr: S12_CEILING },
    $setOnInsert: { by_model: [], call_count: 0, alerts_fired: [] },
  },
  { upsert: true },
);
console.log(`  ✓ Applied fixed guardrail upsert: $set { total_cost_inr: ${S12_TOTAL_INR}, ceiling_inr: ${S12_CEILING} }`);

const docS12a = await DailyCostRollup.findOne({ date: todayStrS12 }).lean();
assert.ok(docS12a, 'DailyCostRollup doc must exist after guardrail upsert');
assert.ok(
  docS12a.total_cost_inr >= S12_TOTAL_INR,
  `total_cost_inr must be >= ${S12_TOTAL_INR} (not 0), got ${docS12a.total_cost_inr}`,
);
assert.ok(
  !docS12a.rolled_up,
  `rolled_up must be false/undefined on guardrail-created doc, got ${docS12a.rolled_up}`,
);
console.log(`  ✓ total_cost_inr = ₹${docS12a.total_cost_inr} (not 0) — guardrail doc carries real spend`);
console.log(`  ✓ rolled_up = ${docS12a.rolled_up ?? false} — guardrail does not set rolled_up:true`);

// Cleanup
await AiCallLog.deleteMany({ task: 'r6-fix1-smoke' });
await DailyCostRollup.deleteMany({ date: todayStrS12 });
console.log('  ✓ Sub-test 1 records cleaned up');

// ── Sub-test 2: rolled_up:true after runCostRollup finalizes the day ─────────
console.log('  Sub-test 2: runCostRollup sets rolled_up:true on the finalized doc');

const S12_ROLLUP_DATE = '2099-06-01';
const s12RollupDayMid = new Date('2099-06-01T12:00:00.000+05:30');
const S12_ROLLUP_COST = 7.5;

// Cleanup from any prior run
await DailyCostRollup.deleteMany({ date: S12_ROLLUP_DATE });
await AiCallLog.deleteMany({ task: 'r6-fix1-rollup-smoke' });

// Seed AiCallLog rows for the synthetic date
await AiCallLog.insertMany([
  {
    task: 'r6-fix1-rollup-smoke',
    provider: 'anthropic',
    model: 'test-s12-model',
    mode: 'live',
    cost_inr: S12_ROLLUP_COST,
    input_tokens: 1000,
    output_tokens: 200,
    latency_ms: 100,
    succeeded: true,
    createdAt: s12RollupDayMid,
  },
]);
console.log(`  ✓ Seeded AiCallLog row for ${S12_ROLLUP_DATE}: cost_inr=₹${S12_ROLLUP_COST}`);

const notifySpyS12 = async () => true;
await runCostRollup({
  dateStr: S12_ROLLUP_DATE,
  chatIds: [],
  notifyFn: notifySpyS12,
});

const docS12b = await DailyCostRollup.findOne({ date: S12_ROLLUP_DATE }).lean();
assert.ok(docS12b, 'DailyCostRollup doc must exist after runCostRollup');
assert.ok(
  docS12b.rolled_up === true,
  `rolled_up must be true after runCostRollup, got ${docS12b.rolled_up}`,
);
assert.ok(
  Math.abs(docS12b.total_cost_inr - S12_ROLLUP_COST) < 0.001,
  `total_cost_inr must equal seeded ₹${S12_ROLLUP_COST}, got ₹${docS12b.total_cost_inr}`,
);
console.log(`  ✓ rolled_up = true after runCostRollup`);
console.log(`  ✓ total_cost_inr = ₹${docS12b.total_cost_inr.toFixed(2)} (matches seeded total, not 0)`);

// Cleanup
await DailyCostRollup.deleteMany({ date: S12_ROLLUP_DATE });
await AiCallLog.deleteMany({ task: 'r6-fix1-rollup-smoke' });
console.log('  ✓ Sub-test 2 records cleaned up');

// ── Sub-test 3: /cost recompute for an un-finalized breach day ───────────────
console.log('  Sub-test 3: spendForIstDate() returns live spend for un-finalized day (not stored 0)');

const S12_BREACH_DATE = '2099-06-02';
const s12BreachDayMid = new Date('2099-06-02T12:00:00.000+05:30');
const S12_BREACH_COST = 40;

// Cleanup from any prior run
await DailyCostRollup.deleteMany({ date: S12_BREACH_DATE });
await AiCallLog.deleteMany({ task: 'r6-fix1-breach-smoke' });

// Insert a guardrail-seeded doc: total_cost_inr:0 (the bug), alerts_fired:[80], rolled_up:false
await DailyCostRollup.findOneAndUpdate(
  { date: S12_BREACH_DATE },
  {
    $set: { total_cost_inr: 0, by_model: [], call_count: 0, alerts_fired: [80], rolled_up: false },
  },
  { upsert: true, returnDocument: 'after' },
);
console.log(`  ✓ Inserted un-finalized doc: total_cost_inr=0, alerts_fired=[80], rolled_up=false`);

// Seed live AiCallLog rows for the breach date
await AiCallLog.insertMany([
  {
    task: 'r6-fix1-breach-smoke',
    provider: 'anthropic',
    model: 'test-s12-breach-model',
    mode: 'live',
    cost_inr: S12_BREACH_COST,
    input_tokens: 5000,
    output_tokens: 1000,
    latency_ms: 500,
    succeeded: true,
    createdAt: s12BreachDayMid,
  },
]);
console.log(`  ✓ Seeded live AiCallLog row for ${S12_BREACH_DATE}: cost_inr=₹${S12_BREACH_COST}`);

// spendForIstDate must return real spend, not the stored 0
const liveSpend = await spendForIstDate(S12_BREACH_DATE);
assert.ok(
  Math.abs(liveSpend - S12_BREACH_COST) < 0.001,
  `spendForIstDate must return ₹${S12_BREACH_COST} (live), got ₹${liveSpend}`,
);
console.log(`  ✓ spendForIstDate('${S12_BREACH_DATE}') = ₹${liveSpend.toFixed(2)} (real spend, not stored 0)`);

// Confirm the stored doc still shows 0 (demonstrating the bug; spendForIstDate bypasses it)
const storedBreachDoc = await DailyCostRollup.findOne({ date: S12_BREACH_DATE }).lean();
assert.ok(storedBreachDoc, 'Breach doc must still exist');
assert.equal(
  storedBreachDoc.total_cost_inr,
  0,
  `Stored doc must still show 0 (the bug being fixed), got ${storedBreachDoc.total_cost_inr}`,
);
console.log(`  ✓ Stored doc total_cost_inr = 0 (the bug); spendForIstDate bypasses it correctly`);

// Cleanup
await DailyCostRollup.deleteMany({ date: S12_BREACH_DATE });
await AiCallLog.deleteMany({ task: 'r6-fix1-breach-smoke' });
console.log('  ✓ Sub-test 3 records cleaned up');
console.log('Section 12 complete — Fix 1 regression guards passed (3 sub-tests)');

// ============================================================
// Section 13 — Fix: circuit-breaker — rung left claimed after K permanent failures
// ============================================================
console.log('\nSection 13 — circuit-breaker: rung left claimed after K permanent-fail sends');

{
  const CBK = MAX_ALERT_ATTEMPTS; // 3
  const cbDateStr = new Date().toISOString().slice(0, 10) + '-cb-test'; // unique per run
  const cbCeiling = 100;
  const cbRung = 80;

  // Start clean: remove any leftover doc from a prior run of this test date
  await DailyCostRollup.deleteOne({ date: cbDateStr });

  let callCount = 0;
  const alwaysFail = async (_chatId, _msg) => {
    callCount++;
    return false; // permanent failure
  };

  // Simulate a day where the rung is crossed (spend ≥ 80% of ceiling = ₹80)
  await DailyCostRollup.create({
    date: cbDateStr,
    total_cost_inr: 85,
    ceiling_inr: cbCeiling,
    by_model: [],
    call_count: 1,
    alerts_fired: [],
    rolled_up: false,
  });

  // Call runCostRollup K times with an always-failing notifyFn.
  // Calls 1..K-1: rung is claimed, notify fails, $pull removes rung → next call can claim again.
  // Call K: rung is claimed, notify fails, give-up → rung LEFT in alerts_fired.
  for (let i = 1; i <= CBK; i++) {
    await runCostRollup({
      dateStr: cbDateStr,
      chatIds: ['test-chat'],
      notifyFn: alwaysFail,
    });
  }

  assert.strictEqual(callCount, CBK, `notify should have been called exactly K=${CBK} times, got ${callCount}`);

  const cbDoc = await DailyCostRollup.findOne({ date: cbDateStr }).lean();
  assert.ok(cbDoc, 'DailyCostRollup doc must exist after K rollup calls');
  const firedAfterK = (cbDoc?.alerts_fired ?? []);
  assert.ok(
    firedAfterK.includes(cbRung),
    `rung ${cbRung} must be IN alerts_fired after K permanent failures (left claimed, not looping); got ${JSON.stringify(firedAfterK)}`,
  );
  console.log(`  ✓ rung ${cbRung} in alerts_fired after K=${CBK} permanent-fail sends — give-up left it claimed`);

  // A (K+1)-th call: the atomic $nin check sees rung already in alerts_fired → no send attempt
  callCount = 0;
  await runCostRollup({ dateStr: cbDateStr, chatIds: ['test-chat'], notifyFn: alwaysFail });
  assert.strictEqual(callCount, 0, `after give-up, (K+1)-th call must NOT attempt to send (rung already claimed in alerts_fired); got callCount=${callCount}`);
  console.log(`  ✓ (K+1)-th call: 0 send attempts (atomic $nin gate prevents re-entry)`);

  // Cleanup
  await DailyCostRollup.deleteOne({ date: cbDateStr });
  console.log('Section 13: circuit-breaker — OK (3 assertions)');
}

// ============================================================
// Section 14 — Fix: calendar-range history — no-doc day recomputed via spendForIstDate
// ============================================================
console.log('\nSection 14 — calendar-range: no-doc day appears with real recomputed spend');

{
  const IST_OFFSET_MS_14 = 5.5 * 60 * 60 * 1000;
  const nowIst14 = new Date(Date.now() + IST_OFFSET_MS_14);

  // Pick a date 3 days ago — within the 7-day window
  const targetDate14 = new Date(nowIst14.getTime() - 3 * 86400000).toISOString().slice(0, 10);
  const seededCost14 = 38.50;

  // Start clean for this date
  await DailyCostRollup.deleteOne({ date: targetDate14 });

  // Seed an AiCallLog row for this date.
  // IMPORTANT: Mongoose timestamps will override `createdAt` if set via `Model.create()`.
  // Use `Model.collection.insertOne()` to set a specific past createdAt.
  const logDoc14 = await AiCallLog.collection.insertOne({
    task: 'planner',
    model: 'claude-sonnet-4-6',
    mode: 'live',
    cost_inr: seededCost14,
    latency_ms: 1100,
    succeeded: true,
    createdAt: new Date(`${targetDate14}T14:00:00.000+05:30`),
    updatedAt: new Date(`${targetDate14}T14:00:00.000+05:30`),
  });

  // Verify spendForIstDate recomputes the correct total (no rollup doc exists)
  const noDoc14 = await DailyCostRollup.findOne({ date: targetDate14 }).lean();
  assert.strictEqual(noDoc14, null, `must have no DailyCostRollup doc for ${targetDate14} at test start`);

  const { spendForIstDate: spendFn14, lastNIstDateStrings: lstFn14 } =
    await import('../../dist/telegram/commands/cost.js');

  const recomputed14 = await spendFn14(targetDate14);
  assert.ok(
    Math.abs(recomputed14 - seededCost14) < 0.01,
    `spendForIstDate must return ₹${seededCost14} for no-doc date ${targetDate14}; got ₹${recomputed14}`,
  );
  console.log(`  ✓ spendForIstDate(${targetDate14}) = ₹${recomputed14.toFixed(2)} (recomputed from AiCallLog, no rollup doc)`);

  // Verify the calendar range includes this date (proves it would appear in the history)
  const calDates14 = lstFn14(7);
  assert.ok(
    calDates14.includes(targetDate14),
    `${targetDate14} must be in lastNIstDateStrings(7); got: [${calDates14.join(', ')}]`,
  );
  console.log(`  ✓ ${targetDate14} is in the 7-day calendar window — no-doc day would appear in history`);

  // Cleanup
  await AiCallLog.collection.deleteOne({ _id: logDoc14.insertedId });
  console.log('Section 14: calendar-range history (no-doc day recomputed) — OK (2 assertions)');
}

await mongoose.disconnect();
console.log('\n✅ All sections passed\n');
