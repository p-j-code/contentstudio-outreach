/**
 * per-brand cost rollup + guardrail isolation.
 *
 * Proves cost tracking + the spend guardrail are scoped per (brand, date): a
 * brand-A spend never rolls into a brand-B row and never trips a brand-B rung.
 *
 * NON-VACUOUS by construction: every assertion names a NON-DEFAULT scoped brand
 * ('globex') alongside defaultBrand() ('acme'). If `brand` were dropped from
 * any `$match` or `$setOnInsert`, the globex rows would collapse onto the single
 * default-brand row and these asserts would FAIL:
 *   - Section 1: countDocuments({date}) would be 1, not 2, and the globex total
 *     would merge into the acme row.
 *   - Section 2: the real-time guardrail would create an `acme` (default) row
 *     instead of a `globex` row → `globex row exists` / `no default row` flip.
 *   - Section 3: readLiveSpendInr would sum both brands → globex ≠ 7.
 *   - Section 4: a date-only `_spendCache` would serve globex's 100 to acme →
 *     acme would be ceiling-blocked too.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-cost-isolation.test.mjs
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

function okApprox(label, value, expected, tolerance = 0.001) {
  if (typeof value === 'number' && Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value.toFixed(2)} ≈ ${expected.toFixed(2)})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');
const { runCostRollup } = await import('../../dist/jobs/workers/analytics.js');
const {
  checkSpendGuardrail,
  __readLiveSpendInr,
  __setRollupReader,
  aiClient,
  CostCeilingExceededError,
} = await import('../../dist/conversation/ai-client.js');
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

// brand A = default ('acme', base ceiling ₹50 in local); brand B = NON-default
// ('globex', ceiling overridden to ₹10 via the overlay seam below).
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

// Per-brand ceiling rides on the overlay — inject WITHOUT touching config/.
// globex ceiling = ₹10 (so ₹9 = 90% crosses the 80% rung); alert_at_pct inherits
// base (80). acme stays on the base ceiling (₹50) — single-brand identical.
config().__setBrandOverlayForTest(BRAND_B, { agent: { ai: { cost_ceiling_inr_per_day: 10 } } });

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istTodayStr() {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
}
function istTodayStart() {
  return new Date(`${istTodayStr()}T00:00:00.000+05:30`);
}

function seedRow({ brand, cost_inr, createdAt, model = 'claude-sonnet-4-6' }) {
  return AiCallLog.create({
    task: 'planner',
    provider: 'anthropic',
    model,
    mode: 'live',
    brand,
    cost_inr,
    input_tokens: 100,
    output_tokens: 50,
    latency_ms: 100,
    succeeded: true,
    createdAt,
  });
}

// ============================================================
// Section 1 — separate rollup rows + per-brand rung (analytics runCostRollup)
// ============================================================
console.log('\nSection 1 — runCostRollup writes one {brand,date} row per brand; rung only on the over-ceiling brand');

const ROLLUP_DATE = '2099-07-02';
const rollupMid = new Date(`${ROLLUP_DATE}T12:00:00.000+05:30`);

// globex ₹9 = 90% of its ₹10 ceiling → crosses 80% rung.
await seedRow({ brand: BRAND_B, cost_inr: 9, createdAt: rollupMid, model: 'globex-model' });
// acme ₹2 = 4% of its ₹50 ceiling → no rung.
await seedRow({ brand: BRAND_A, cost_inr: 2, createdAt: rollupMid, model: 'acme-model' });

const alertSpy = [];
const result = await runCostRollup({
  dateStr: ROLLUP_DATE,
  chatIds: ['fake-chat'],
  notifyFn: async (chatId, msg) => { alertSpy.push({ chatId, msg }); return true; },
});

ok('runCostRollup processed exactly 2 brands', result.brands, 2);
okApprox('aggregate total = ₹11 (9 + 2, summed across brands)', result.total_cost_inr, 11);

const rowCount = await DailyCostRollup.countDocuments({ date: ROLLUP_DATE });
ok('exactly TWO DailyCostRollup rows for the date — one per brand', rowCount, 2);

const globexRow = await DailyCostRollup.findOne({ brand: BRAND_B, date: ROLLUP_DATE }).lean();
const acmeRow = await DailyCostRollup.findOne({ brand: BRAND_A, date: ROLLUP_DATE }).lean();
ok('globex row exists', globexRow !== null, true);
ok('acme row exists', acmeRow !== null, true);
okApprox('globex row total = ₹9 (ONLY its own spend)', globexRow?.total_cost_inr, 9);
okApprox('acme row total = ₹2 (ONLY its own spend)', acmeRow?.total_cost_inr, 2);
// Per-brand ceiling persisted via forBrand(brand) — proves the overlay-driven ceiling.
okApprox('globex row ceiling_inr = ₹10 (per-brand overlay)', globexRow?.ceiling_inr, 10);
okApprox('acme row ceiling_inr = ₹50 (base ceiling)', acmeRow?.ceiling_inr, 50);

// Guardrail isolation: the 80% rung fired for globex ONLY.
ok('globex row alerts_fired contains 80', (globexRow?.alerts_fired ?? []).includes(80), true);
ok('acme row alerts_fired is empty (brand-A spend never tripped its rung)', (acmeRow?.alerts_fired ?? []).length, 0);
ok('exactly one alert sent (globex only)', alertSpy.length, 1);
ok('the alert names the globex brand', alertSpy[0]?.msg.includes('globex'), true);
ok('union alerts_fired in return value = [80]', JSON.stringify(result.alerts_fired), JSON.stringify([80]));

// ============================================================
// Section 2 — real-time guardrail writes are brand-keyed (no default-brand leak)
// ============================================================
console.log('\nSection 2 — checkSpendGuardrail(task, globex) writes ONLY the globex row (AC1: no default-brand rung row)');

await clearTestDb();

// Give the guardrail a chat so it takes the claim branch (the ensure-doc write
// lives inside `if (chatIds.length > 0)`). notify() returns false under
// DISABLE_TELEGRAM_SEND=1, so the claimed rung is $pull-rolled-back — that's fine:
// here we prove the WRITES are brand-keyed, not the alert delivery (the recorded-rung
// path is covered in Section 1 via the runCostRollup notify spy).
process.env.TELEGRAM_ALLOWED_CHAT_IDS = '111';
clearEnvCache();

const today = istTodayStr();
await seedRow({ brand: BRAND_B, cost_inr: 9, createdAt: new Date() }); // 90% of ₹10 globex ceiling

await checkSpendGuardrail('planner', BRAND_B);

const globexToday = await DailyCostRollup.findOne({ brand: BRAND_B, date: today }).lean();
const acmeToday = await DailyCostRollup.findOne({ brand: BRAND_A, date: today }).lean();
ok('a globex {brand,date} row was created by the globex guardrail', globexToday !== null, true);
okApprox('globex row total = ₹9 (its own spend, brand-scoped aggregate)', globexToday?.total_cost_inr, 9);
okApprox('globex row ceiling_inr = ₹10 (forBrand overlay)', globexToday?.ceiling_inr, 10);
// THE no-leak assertion: a brand-A (default) spend was NOT in scope, so NO acme
// row exists. If `brand` were dropped from the ensure-doc filter/$setOnInsert, the
// schema thunk would stamp brand=acme and THIS would be non-null → FAIL.
ok('NO default-brand (acme) row was created by the globex call', acmeToday, null);

process.env.TELEGRAM_ALLOWED_CHAT_IDS = '';
clearEnvCache();

// ============================================================
// Section 3 — the live-spend aggregate is brand-scoped (readLiveSpendInr)
// ============================================================
console.log('\nSection 3 — __readLiveSpendInr(start, brand) sums ONLY that brand (NFR-2 $match:{brand})');

await clearTestDb();

const now = new Date();
await seedRow({ brand: BRAND_B, cost_inr: 7, createdAt: now });
await seedRow({ brand: BRAND_A, cost_inr: 3, createdAt: now });

const startToday = istTodayStart();
const globexSpend = await __readLiveSpendInr(startToday, BRAND_B);
const acmeSpend = await __readLiveSpendInr(startToday, BRAND_A);
okApprox('readLiveSpendInr(globex) = ₹7 (not 10 — no cross-brand sum)', globexSpend, 7);
okApprox('readLiveSpendInr(acme) = ₹3 (not 10 — no cross-brand sum)', acmeSpend, 3);

// ============================================================
// Section 4 — pre-call gate + _spendCache are per-brand (LIVE-mode flip + seam)
// ============================================================
console.log('\nSection 4 — pre-call ceiling gate blocks globex (over) but lets acme (under) through');

await clearTestDb();

// The pre-call gate only runs in LIVE mode (mock short-circuits before it). Flip
// the env mode just for this section and drive spend through the _rollupReader
// seam: globex reads ₹100 (≥ its ₹10 ceiling → blocked); acme reads ₹0
// (< its ₹50 ceiling → passes the gate, then fails downstream on the absent API key).
process.env.AI_PROVIDER_MODE = 'live';
clearEnvCache();
__setRollupReader((brand) => Promise.resolve(brand === BRAND_B ? 100 : 0));

let globexBlocked = false;
try {
  await aiClient().call({ task: 'planner', brand: BRAND_B, system: 's', user: 'u' });
} catch (err) {
  globexBlocked = err instanceof CostCeilingExceededError;
}
ok('globex call BLOCKED by its own ₹10 ceiling (spent ₹100)', globexBlocked, true);

// acme gates on ITS OWN cached spend (₹0), NOT globex's cached ₹100. A date-only
// _spendCache would serve 100 here and wrongly block acme too.
let acmeBlockedByCeiling = false;
let acmeErr = null;
try {
  await aiClient().call({ task: 'planner', brand: BRAND_A, system: 's', user: 'u' });
} catch (err) {
  acmeErr = err;
  acmeBlockedByCeiling = err instanceof CostCeilingExceededError;
}
ok('acme NOT ceiling-blocked — passes its own gate (proves per-brand _spendCache)', acmeBlockedByCeiling, false);
ok('acme failed downstream instead (no API key), i.e. it got past the gate', acmeErr !== null, true);

// Restore mock mode + clear the seam so teardown / other files are unaffected.
__setRollupReader(null);
process.env.AI_PROVIDER_MODE = 'mock';
clearEnvCache();

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ cost rollup + guardrail are per-(brand,date); a brand-A spend never trips a brand-B row/rung/gate.');
}
