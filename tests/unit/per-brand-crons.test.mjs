/**
 * O5-2: per-brand crons loop brands from the registry INSIDE the job
 * body. Proves the cost-rollup and conversation-score cron BODIES
 * enumerate brands from the registry (∪ defaultBrand ∪ data-driven) and produce
 * per-brand output from a SINGLE job-body invocation — NOT one statically
 * registered cron per brand. Crons are skipped in AGENT_ENV=local, so we drive the
 * job bodies directly (runCostRollup() + runActiveConversationScoring()).
 *
 * NON-VACUOUS by construction (names a NON-DEFAULT brand 'globex' alongside
 * defaultBrand() 'acme'):
 *   - Section 1 (cost, two brands one tick): a brand-blind / single-loop impl
 *     would merge into ONE row → countDocuments({date}) would be 1, not 2.
 *   - Section 2 (score, two brands one tick): a brand-blind impl would file both
 *     under one brand → the per-brand ConversationScore asserts would fail.
 *   - Section 3 (registry addition picked up NEXT tick): globex has ZERO
 *     data; it appears ONLY after it is added to the registry (no cron
 *     re-registration). A data-driven-only loop would NEVER produce a globex row.
 *   - Section 4 (lossless + single-brand): globex has data but is NOT in the
 *     registry → still rolled up (a pure-registry loop would DROP it); empty
 *     registry ⇒ enumerateBrands() == [defaultBrand()] (single-brand identical).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/per-brand-crons.test.mjs
 *      (build dist first: tsc)
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST precede any project module import ────────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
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

const { Types } = await import('mongoose');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { runCostRollup, runActiveConversationScoring } = await import('../../dist/jobs/workers/analytics.js');
const { enumerateBrands, __setRegistryForTest } = await import('../../dist/config/registry.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// brand A = default ('acme'); brand B = NON-default ('globex'). Asserts name
// 'globex' explicitly so a forgotten brand thread (→ default) fails.
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');
ok('precondition: defaultBrand() === acme', BRAND_A, 'acme');

/** Set the registry brand list via the test seam (no cron re-registration). */
function setRegistryBrands(slugs) {
  __setRegistryForTest({ brands: slugs.map((slug) => ({ slug })), accounts: [] });
}

function seedCostRow({ brand, cost_inr, createdAt, model = 'claude-sonnet-4-6' }) {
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

async function seedActiveConversation({ brand, lastActivityAt }) {
  const lead = await Lead.create({
    source: 'mock',
    business_name: `${brand} bakers`,
    brand,
    pipeline_stage: 'engaged',
    tier: 'B',
    deal_weight: 20,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: lastActivityAt,
    last_activity_at: lastActivityAt,
    total_outbound: 1,
    total_inbound: 1,
  });
  await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Pricing kya hai?',
    brand,
    createdAt: lastActivityAt,
  });
  return conv._id;
}

// ============================================================
// Section 0 — enumerateBrands is registry-driven ∪ default ∪ data-driven (pure)
// ============================================================
console.log('\nSection 0 — enumerateBrands union semantics (pure, no DB writes)');

// Empty registry ⇒ single-brand: exactly [defaultBrand()] (byte-identical to today).
setRegistryBrands([]);
ok('empty registry ⇒ enumerateBrands() == [acme] (single-brand)',
  JSON.stringify(enumerateBrands()), JSON.stringify([BRAND_A]));
// Empty registry but a data-driven brand ⇒ lossless union picks it up.
ok('empty registry + data-driven globex ⇒ [acme, globex] (lossless)',
  JSON.stringify(enumerateBrands([BRAND_B])), JSON.stringify([BRAND_A, BRAND_B]));

// Registry-driven: a brand in the registry is enumerated even with NO data.
setRegistryBrands([BRAND_B, BRAND_A]);
ok('registry [globex, acme] ⇒ enumerate == [acme, globex] (default first, deduped)',
  JSON.stringify(enumerateBrands()), JSON.stringify([BRAND_A, BRAND_B]));
// Dedup across all three sources (default ∩ registry ∩ data-driven → no repeats).
ok('dedup across sources: registry [globex,acme] + data [globex,acme] ⇒ [acme, globex]',
  JSON.stringify(enumerateBrands([BRAND_B, BRAND_A])), JSON.stringify([BRAND_A, BRAND_B]));

// ============================================================
// Section 1 — TWO brands, ONE tick — cost: per-brand rollup rows
// ============================================================
console.log('\nSection 1 — cost: registry [globex, acme], one runCostRollup() → two {brand,date} rows');

await clearTestDb();
setRegistryBrands([BRAND_B, BRAND_A]);

const COST_DATE = '2099-08-01';
const costMid = new Date(`${COST_DATE}T12:00:00.000+05:30`);
// Both well below the ₹50 local ceiling (80% rung = ₹40) → no alerts to reason about.
await seedCostRow({ brand: BRAND_B, cost_inr: 5, createdAt: costMid, model: 'globex-model' });
await seedCostRow({ brand: BRAND_A, cost_inr: 3, createdAt: costMid, model: 'acme-model' });

const costResult = await runCostRollup({ dateStr: COST_DATE, chatIds: [] });

ok('runCostRollup processed exactly 2 brands in one tick', costResult.brands, 2);
okApprox('aggregate total = ₹8 (5 + 3, across brands)', costResult.total_cost_inr, 8);

const costRows = await DailyCostRollup.countDocuments({ date: COST_DATE });
ok('exactly TWO DailyCostRollup rows — one per brand (a merged row would be 1)', costRows, 2);

const globexCost = await DailyCostRollup.findOne({ brand: BRAND_B, date: COST_DATE }).lean();
const acmeCost = await DailyCostRollup.findOne({ brand: BRAND_A, date: COST_DATE }).lean();
ok('globex cost row exists', globexCost !== null, true);
ok('acme cost row exists', acmeCost !== null, true);
okApprox('globex row total = ₹5 (ONLY its own spend)', globexCost?.total_cost_inr, 5);
okApprox('acme row total = ₹3 (ONLY its own spend)', acmeCost?.total_cost_inr, 3);

// ============================================================
// Section 2 — TWO brands, ONE tick — score: per-brand ConversationScore rows
// ============================================================
console.log('\nSection 2 — score: registry [globex, acme], one score job body → per-brand scores');

await clearTestDb();
setRegistryBrands([BRAND_B, BRAND_A]);

const nowActive = new Date();
const convB = await seedActiveConversation({ brand: BRAND_B, lastActivityAt: nowActive });
const convA = await seedActiveConversation({ brand: BRAND_A, lastActivityAt: nowActive });

const scoreResult = await runActiveConversationScoring(7);

ok('score job iterated exactly 2 brands in one tick', scoreResult.brands, 2);
ok('score job scored exactly 2 conversations (one per brand)', scoreResult.scored, 2);

const scoreRows = await ConversationScore.countDocuments({});
ok('exactly TWO ConversationScore rows written', scoreRows, 2);

const globexScore = await ConversationScore.findOne({ conversation_id: convB }).lean();
const acmeScore = await ConversationScore.findOne({ conversation_id: convA }).lean();
ok('globex conversation scored', globexScore !== null, true);
ok('acme conversation scored', acmeScore !== null, true);
// The brand STAMP survives the per-brand loop — each score files under
// its own conversation's brand, never the schema-default thunk.
ok('globex score stamped brand=globex (not default-misfiled)', globexScore?.brand, BRAND_B);
ok('acme score stamped brand=acme', acmeScore?.brand, BRAND_A);
// Per-brand partitioning: globex's brand-scoped read never picked up acme's conv.
ok('countDocuments({brand:globex}) === 1 (no cross-brand overlap)',
  await ConversationScore.countDocuments({ brand: BRAND_B }), 1);
ok('countDocuments({brand:acme}) === 1', await ConversationScore.countDocuments({ brand: BRAND_A }), 1);

// ============================================================
// Section 3 — registry ADDITION picked up on the NEXT tick — NON-VACUOUS
// ============================================================
console.log('\nSection 3 — AC2: add globex to the registry → next tick rolls it up (no cron re-registration)');

await clearTestDb();

const ADD_DATE = '2099-08-02';
const addMid = new Date(`${ADD_DATE}T12:00:00.000+05:30`);
// Seed ONLY acme spend. globex has ZERO data this date — so a globex row can
// appear ONLY because the registry loop enumerates it, never from the data.
await seedCostRow({ brand: BRAND_A, cost_inr: 4, createdAt: addMid, model: 'acme-model' });

// Tick 1 — registry = [acme] only.
setRegistryBrands([BRAND_A]);
await runCostRollup({ dateStr: ADD_DATE, chatIds: [] });

ok('tick 1 (registry=[acme]): exactly ONE row for the date', await DailyCostRollup.countDocuments({ date: ADD_DATE }), 1);
ok('tick 1: NO globex row yet (globex not in registry, no globex data)',
  await DailyCostRollup.findOne({ brand: BRAND_B, date: ADD_DATE }).lean(), null);

// Tick 2 — ADD globex to the registry via the seam. SAME job body, NO cron re-registration.
setRegistryBrands([BRAND_A, BRAND_B]);
await runCostRollup({ dateStr: ADD_DATE, chatIds: [] });

ok('tick 2 (registry=[acme,globex]): now TWO rows for the date', await DailyCostRollup.countDocuments({ date: ADD_DATE }), 2);
const globexAdded = await DailyCostRollup.findOne({ brand: BRAND_B, date: ADD_DATE }).lean();
ok('tick 2: globex row NOW appears — proves the loop reads the CURRENT registry each tick', globexAdded !== null, true);
okApprox('tick 2: globex row total = ₹0 (it had no data — it came from the REGISTRY, not the data)', globexAdded?.total_cost_inr, 0);
// acme unchanged across the re-tick (idempotent upsert).
const acmeAfter = await DailyCostRollup.findOne({ brand: BRAND_A, date: ADD_DATE }).lean();
okApprox('acme row total still ₹4 across re-tick (idempotent)', acmeAfter?.total_cost_inr, 4);

// ============================================================
// Section 4 — LOSSLESS: a brand with data but NOT in the registry still rolls up
// ============================================================
console.log('\nSection 4 — lossless: globex has data but is NOT in the registry → still rolled up');

await clearTestDb();

const LOSS_DATE = '2099-08-03';
const lossMid = new Date(`${LOSS_DATE}T12:00:00.000+05:30`);
// Registry has ONLY acme; globex is absent from it but HAS spend.
setRegistryBrands([BRAND_A]);
await seedCostRow({ brand: BRAND_B, cost_inr: 6, createdAt: lossMid, model: 'globex-model' });
await seedCostRow({ brand: BRAND_A, cost_inr: 2, createdAt: lossMid, model: 'acme-model' });

const lossResult = await runCostRollup({ dateStr: LOSS_DATE, chatIds: [] });

ok('lossless: 2 brands rolled up though globex is NOT in the registry (data-driven union)', lossResult.brands, 2);
const globexLoss = await DailyCostRollup.findOne({ brand: BRAND_B, date: LOSS_DATE }).lean();
ok('lossless: the non-registry globex row still exists (no spend dropped)', globexLoss !== null, true);
okApprox('lossless: globex row carries its own ₹6 (not merged, not lost)', globexLoss?.total_cost_inr, 6);

// Single-brand: empty registry + no data ⇒ one iteration (defaultBrand only).
await clearTestDb();
setRegistryBrands([]);
const SINGLE_DATE = '2099-08-04';
const singleMid = new Date(`${SINGLE_DATE}T12:00:00.000+05:30`);
await seedCostRow({ brand: BRAND_A, cost_inr: 1, createdAt: singleMid, model: 'acme-model' });
const singleResult = await runCostRollup({ dateStr: SINGLE_DATE, chatIds: [] });
ok('single-brand (empty registry): exactly ONE iteration (defaultBrand)', singleResult.brands, 1);
ok('single-brand: the one row is the default brand (acme)', singleResult.per_brand[0]?.brand, BRAND_A);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ per-brand crons loop the registry INSIDE the job body — one cron each, ' +
    'registry additions picked up next tick (no re-registration), registry ∪ defaultBrand ∪ data-driven (lossless), ' +
    'single-brand byte-identical.',
  );
}
