/**
 * Smoke test for cost ceiling gate.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/cost-ceiling.test.mjs
 * (mock mode, so rollup reader is the only Mongo surface exercised)
 */
import '../helpers/env-preamble.mjs';
import {
  aiClient,
  CostCeilingExceededError,
  __setRollupReader,
  __readLiveSpendInr,
} from '../../dist/conversation/ai-client.js';

let passed = 0, failed = 0;
function assert(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

// ── Test 1: mock mode is never blocked ───────────────────────────────────────
console.log('\n=== mock mode bypass ===\n');

// Even with rollup reader returning a spend way over ceiling, mock calls succeed.
__setRollupReader(async () => 99999);
try {
  const result = await aiClient().call({
    task: 'planner',
    system: 'test',
    user: 'hello',
  });
  assert(result !== null, 'mock call returns result despite over-ceiling rollup');
} catch (err) {
  assert(false, `mock call must not throw — got: ${err.message}`);
}

// ── Test 2: CostCeilingExceededError class shape ─────────────────────────────
console.log('\n=== CostCeilingExceededError class shape ===\n');

const err = new CostCeilingExceededError(850.50, 800);
assert(err instanceof Error, 'CostCeilingExceededError extends Error');
assert(err instanceof CostCeilingExceededError, 'instanceof CostCeilingExceededError');
assert(err.name === 'CostCeilingExceededError', `err.name = '${err.name}'`);
assert(err.spent === 850.50, `err.spent = ${err.spent} (expected 850.50)`);
assert(err.ceiling === 800, `err.ceiling = ${err.ceiling} (expected 800)`);
assert(err.message.includes('₹850.50'), `message includes spent: ${err.message}`);
assert(err.message.includes('₹800'), `message includes ceiling: ${err.message}`);

// ── Test 3: rollup reader seam + cache ───────────────────────────────────────
console.log('\n=== rollup reader seam + cache ===\n');

let readerCallCount = 0;
__setRollupReader(async (_date) => {
  readerCallCount++;
  return 0; // below any ceiling
});

// Mock mode skips the gate entirely — reader should not be called from mock path.
await aiClient().call({ task: 'planner', system: 'test', user: 'hello' });
assert(readerCallCount === 0, 'reader not called from mock mode (gate skipped)');

// ── Test 4: seam wires through the new aggregate path ────────────────────────
console.log('\n=== gate seam coverage ===\n');

// 4a. __setRollupReader overriding to above-ceiling value.
//     In mock mode the gate is bypassed, so the call still succeeds.
__setRollupReader(async (_date) => 600); // simulates ₹600 spend
const resultOverCeiling = await aiClient().call({ task: 'planner', system: 'test', user: 'hello' });
assert(resultOverCeiling !== null, 'mock call succeeds even when seam returns over-ceiling value (gate bypassed in mock mode)');

// 4b. Reset and confirm seam=null path works.
__setRollupReader(null);
const resultNullReader = await aiClient().call({ task: 'planner', system: 'test', user: 'hello' });
assert(resultNullReader !== null, 'mock call succeeds after seam cleared');

// 4c. CostCeilingExceededError is constructable at any spend/ceiling combination.
const errAtBoundary = new CostCeilingExceededError(500, 500);
assert(errAtBoundary.spent === errAtBoundary.ceiling, 'err.spent === err.ceiling at exact boundary');
assert(errAtBoundary.message.includes('>='), 'message includes >= operator');

// 4d. Exported aggregate helper returns the seam value when seam is active.
__setRollupReader(async () => 750);
const fakeStart = new Date(0); // any Date — ignored by seam
const seamedSpend = await __readLiveSpendInr(fakeStart);
assert(seamedSpend === 750, `seam overrides aggregate helper: expected 750 got ${seamedSpend}`);
__setRollupReader(null);

console.log('  ✓ seam wires through new aggregate path; mock bypass preserved');

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('All tests passed.');
