/**
 * Run all integration tests sequentially.
 *
 * Usage:
 *   npx tsc                                       # build first
 *   node tests/integration/run-all.mjs            # uses mongodb-memory-server
 *
 *   # OR — point at your local Mongo (faster):
 *   MONGODB_TEST_URI=mongodb://localhost:27017/acme-test node tests/integration/run-all.mjs
 *
 * Each test file connects to its own DB (db name suffixed with timestamp).
 * Database is wiped between tests within a file via clearTestDb() in _setup.mjs.
 */

import { installTestRedisFakes, stopTestMongo } from './_setup.mjs';

await installTestRedisFakes();

const tests = [
  './manual-add.test.mjs',
  './review-gate.test.mjs',
  './discovery-flow.test.mjs',
  './csv-import.test.mjs',
  './contact-resolution.test.mjs',
  './relink.test.mjs',
  './conversation-index.test.mjs',
  './bandit-outcomes.test.mjs',
  './bandit-credit.test.mjs',
  './approval-autoflip.test.mjs',
  './close-funnel-money-path.test.mjs',
  './kb-promotion.test.mjs',
  './opener-bandit.test.mjs',
  './digest-decisions.test.mjs',
  './platform-reconcile.test.mjs',
  './platform-degradation.test.mjs',
  './platform-template-resubmit.test.mjs',
  // six-dimension cross-brand isolation (loads per-brand KB + a test
  // registry; kept LAST so its global KB/registry state can't bleed into the
  // others, and it resets the registry seam on exit).
  './cross-brand-isolation.test.mjs',
];

let failed = 0;
const t0 = Date.now();

for (const t of tests) {
  try {
    await import(t);
  } catch (err) {
    console.error(`\n❌ FAILED: ${t}\n`);
    console.error(err);
    failed++;
  }
}

await stopTestMongo();

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
console.log('━'.repeat(60));
if (failed === 0) {
  console.log(`✅ All ${tests.length} integration test files passed in ${elapsed}s`);
} else {
  console.log(`❌ ${failed} of ${tests.length} files failed (${elapsed}s)`);
  process.exit(1);
}
