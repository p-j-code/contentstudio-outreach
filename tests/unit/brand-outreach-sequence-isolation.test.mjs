/**
 * Per-brand OutreachSequence isolation.
 *
 * Proves pickAutoSequence's per-strategy sample-count aggregation and
 * rankSequenceStrategies' exploit-path read are scoped to the calling brand:
 * a brand with zero of its OWN sequence samples must still explore, even
 * when another brand has abundant, strongly-winning data for the same
 * strategy pool.
 *
 * NON-VACUOUS by construction: brand A (default) is seeded with
 * min_sample_size-or-more COMPLETED sequences for EVERY configured strategy
 * (so, pooled across brands, no strategy would look under-sampled), with
 * 'email_first_direct' engineered to have the best outcomes so the ranker
 * picks it #1. Brand B gets ZERO sequences. If pickAutoSequence's aggregation
 * were brand-less (the bug), brand B's own under-sampled check would see the
 * pooled (brand-A) counts, conclude nothing is under-sampled, and fall into
 * the ε-greedy exploit branch — reason would come back 'exploit_top' (or, if
 * the ranker itself were also unscoped, exploit brand A's top strategy
 * outright). With the fix, brand B's aggregation reads brand-B-only rows (all
 * zero), so every strategy is under-sampled and it must explore.
 * (Mutation check: drop the `$match: { brand }` from pickAutoSequence's
 * aggregation in sequences.ts and re-run — Section 3 goes red.)
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-outreach-sequence-isolation.test.mjs
 */

import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';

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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { pickAutoSequence, listSequenceStrategies } = await import('../../dist/outreach/sequences.js');
const { rankSequenceStrategies } = await import('../../dist/outreach/sequence-ranker.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// brand A = default ('acme'); brand B = NON-default ('globex'). The asserts
// below name 'globex' explicitly so a forgotten brand thread (→ pooled counts) fails.
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

const MIN_SAMPLE = 20; // scoring.variant_score.min_sample_size (config/agent.yaml)
const SEED_COUNT = 25; // comfortably over MIN_SAMPLE
const WINNER = 'email_first_direct';
// Derive the loser list from the LIVE config instead of hardcoding it — the
// header's "EVERY configured strategy" promise broke when agent.yaml gained
// `whatsapp_first`: the unsampled newcomer made pickAutoSequence
// (correctly) return explore_undersampled and Section 4's exploit_top
// expectation failed. Config-driven seeding keeps the fixture drift-proof.
const LOSERS = listSequenceStrategies()
  .map((s) => s.name)
  .filter((name) => name !== WINNER);
assert.ok(LOSERS.length >= 2, 'config must define at least 3 sequence strategies');

async function seedSequence({ brand, strategy_name, won }) {
  const lead = await Lead.create({
    source: 'mock',
    business_name: `Seed lead ${brand}/${strategy_name}/${Math.random()}`,
    brand,
    pipeline_stage: won ? 'won' : 'cold',
  });
  const startedAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000); // inside the ranker's 60d window
  await OutreachSequence.create({
    brand,
    lead_id: lead._id,
    strategy_name,
    status: 'completed',
    current_step: 3,
    total_steps: 3,
    started_at: startedAt,
    last_touch_at: startedAt,
    replied: won,
    first_reply_at: won ? startedAt : undefined,
    converted_won: won,
  });
}

// ============================================================
// Section 1 — seed brand A generously (every strategy over threshold),
// brand B with ZERO sequences.
// ============================================================
console.log('\nSection 1 — seed brand A (rich, strategy X winning) + brand B (zero samples)');

for (let i = 0; i < SEED_COUNT; i++) {
  await seedSequence({ brand: BRAND_A, strategy_name: WINNER, won: true });
}
for (const loser of LOSERS) {
  for (let i = 0; i < SEED_COUNT; i++) {
    await seedSequence({ brand: BRAND_A, strategy_name: loser, won: false });
  }
}

ok(
  `brand A has ${SEED_COUNT} completed '${WINNER}' sequences`,
  await OutreachSequence.countDocuments({ brand: BRAND_A, strategy_name: WINNER, status: 'completed' }),
  SEED_COUNT,
);
ok('brand B has ZERO OutreachSequence rows', await OutreachSequence.countDocuments({ brand: BRAND_B }), 0);

// ============================================================
// Section 2 — control: ranker independently confirms brand A's strategy X is
// the strong winner (proves the seed data is a real, non-vacuous "win").
// ============================================================
console.log("\nSection 2 — rankSequenceStrategies(brand A) ranks strategy X (winner) #1");

const rankedA = await rankSequenceStrategies({
  brand: BRAND_A,
  since: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
});
ok('brand A ranked list is non-empty', rankedA.length > 0, true);
ok(`brand A's #1 ranked strategy is '${WINNER}'`, rankedA[0]?.strategy, WINNER);
ok(`brand A's '${WINNER}' won_rate is 1 (all seeded rows won)`, rankedA[0]?.won_rate, 1);

// ============================================================
// Section 3 — the actual fix: pickAutoSequence(brand B) must still EXPLORE
// (own-brand sample count is zero for every strategy), never exploit brand
// A's pooled/leaked data.
// ============================================================
console.log('\nSection 3 — pickAutoSequence(brand B) explores despite brand A dominating the pool');

// rng chosen so that IF the code incorrectly fell through to the ε-greedy
// exploit branch, it would take the exploit path (0.1 < exploit_ratio=0.80),
// making an accidental "explore" outcome from randomness alone impossible.
const pickB = await pickAutoSequence({ brand: BRAND_B, rng: () => 0.1 });
ok('pickAutoSequence(brand B) returned a pick', pickB !== null, true);
ok(
  "brand B's reason is 'explore_undersampled' (its OWN sample count is 0, not brand A's)",
  pickB?.reason,
  'explore_undersampled',
);
ok("brand B's reason is NOT 'exploit_top' (no cross-brand exploit leak)", pickB?.reason !== 'exploit_top', true);

// ============================================================
// Section 4 — control: pickAutoSequence(brand A) DOES exploit its own
// well-sampled, strongly-winning strategy X — proves explore/exploit logic
// itself still works correctly when scoped to the brand that owns the data.
// ============================================================
console.log('\nSection 4 — pickAutoSequence(brand A) exploits its own winning strategy X');

const pickA = await pickAutoSequence({ brand: BRAND_A, rng: () => 0.1 });
ok("brand A's reason is 'exploit_top' (well-sampled on every strategy)", pickA?.reason, 'exploit_top');
ok(`brand A exploits its own top strategy '${WINNER}'`, pickA?.strategy.name, WINNER);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ pickAutoSequence is per-brand — a brand with zero of its own samples explores, never exploits another brand\'s pooled strategy data.',
  );
}
