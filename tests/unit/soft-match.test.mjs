// tests/unit/soft-match.test.mjs
// Usage: tsc && node tests/unit/soft-match.test.mjs
// No API keys, no MongoDB, no Redis required.
//
// Covers the PURE soft-match decision logic: scoreNameMatch() — the Jaccard
// token overlap (bakery boilerplate + legal suffixes stripped) that decides
// whether to PROPOSE linking a provisional lead to a known business.
//
// proposeBusinessMatch() and relinkBusiness() are DB-bound → integration-tested.

import assert from 'node:assert/strict';

process.env.MONGODB_URI        = process.env.MONGODB_URI        ?? 'mongodb://localhost:27017/test';
process.env.REDIS_URL          = process.env.REDIS_URL          ?? 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? 'test-token';
process.env.AI_PROVIDER_MODE   = process.env.AI_PROVIDER_MODE   ?? 'mock';
process.env.AGENT_ENV          = process.env.AGENT_ENV          ?? 'local';

const { scoreNameMatch } = await import('../../dist/conversation/soft-match.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \u2713 ${name}`);
    passed++;
  } catch (err) {
    console.log(`  \u2717 ${name}: ${err.message}`);
    failed++;
  }
}

const THRESHOLD = 0.5; // mirror the module's MATCH_THRESHOLD for range assertions

console.log('\n— scoreNameMatch —');

await test('identical names score 1.0', () => {
  assert.equal(scoreNameMatch('Anu Bakery', 'Anu Bakery'), 1);
});

await test('boilerplate/legal suffixes ignored → "Anu Bakery" ≈ "Anu Bakers Pvt Ltd"', () => {
  const s = scoreNameMatch('Anu Bakery', 'Anu Bakers Pvt Ltd');
  assert.ok(s >= THRESHOLD, `expected a confident match, got ${s}`);
});

await test('different core token → low score, below threshold', () => {
  const s = scoreNameMatch('Anu Bakery', 'Ridge Bakers');
  assert.ok(s < THRESHOLD, `expected below-threshold, got ${s}`);
});

await test('shared distinctive token but extra words → partial', () => {
  const s = scoreNameMatch('Anu Bakery', 'Anu Party Supplies');
  // {anu} vs {anu, party, supplies} → 1/3 ≈ 0.33, below threshold (good: not the same shop)
  assert.ok(s > 0 && s < THRESHOLD, `expected partial sub-threshold, got ${s}`);
});

await test('boilerplate-only name scores 0 (nothing distinctive)', () => {
  assert.equal(scoreNameMatch('Bakers Pvt Ltd', 'Bread Cakes'), 0);
});

await test('empty / whitespace name scores 0', () => {
  assert.equal(scoreNameMatch('', 'Anu Bakery'), 0);
  assert.equal(scoreNameMatch('   ', 'Anu Bakery'), 0);
});

await test('case-insensitive', () => {
  assert.equal(scoreNameMatch('ANU bakery', 'anu BAKERS'), 1);
});

await test('two-token business matches its abbreviation-free variant', () => {
  // "Orchard Bakers" vs "Orchard" → {orchard} vs {orchard} = 1.0
  assert.equal(scoreNameMatch('Orchard Bakers', 'Orchard'), 1);
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
