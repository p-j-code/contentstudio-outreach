import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
// variant retirement partition (pure, no Mongo).
import assert from 'node:assert/strict';
import { partitionRetirement } from '../../dist/learning/bandit.js';

const OPTS = { retireAfter: 50, lossMargin: 0.15 };

// trailing arm with enough samples AND margin → retired
let r = partitionRetirement(
  [
    { mean: 0.8, total_scored: 60, status: 'active' }, // best
    { mean: 0.6, total_scored: 60, status: 'active' }, // trails 0.2 (>=0.15), 60>=50 → retire
  ],
  OPTS,
);
assert.deepEqual(r.survivorIdx, [0]);
assert.deepEqual(r.retireIdx, [1]);

// not enough samples → keep even if trailing
r = partitionRetirement([{ mean: 0.8, total_scored: 60 }, { mean: 0.5, total_scored: 10 }], OPTS);
assert.deepEqual(r.survivorIdx, [0, 1]);
assert.deepEqual(r.retireIdx, []);

// within margin → keep
r = partitionRetirement([{ mean: 0.8, total_scored: 60 }, { mean: 0.7, total_scored: 60 }], OPTS);
assert.deepEqual(r.survivorIdx, [0, 1]);
assert.deepEqual(r.retireIdx, []);

// already-retired arm is excluded but NOT re-flagged
r = partitionRetirement(
  [{ mean: 0.8, total_scored: 60 }, { mean: 0.5, total_scored: 60, status: 'retired' }],
  OPTS,
);
assert.deepEqual(r.survivorIdx, [0]);
assert.deepEqual(r.retireIdx, []);

//.17: retired arm must NOT be resurrected — live arm should be rescued instead
r = partitionRetirement(
  [{ mean: 0.8, total_scored: 60, status: 'retired' }, { mean: 0.6, total_scored: 60, status: 'active' }],
  OPTS,
);
assert.deepEqual(r.survivorIdx, [1], 'live arm rescued — retired arm with higher mean is NOT resurrected');
assert.deepEqual(r.retireIdx, []);

//.17: three arms — retired has highest mean, both live arms qualify → rescue best live arm
r = partitionRetirement(
  [
    { mean: 0.9, total_scored: 60, status: 'retired' }, // i=0, highest mean but retired
    { mean: 0.7, total_scored: 60, status: 'active' },  // i=1, trails 0.2≥0.15 → qualifies
    { mean: 0.5, total_scored: 60, status: 'active' },  // i=2, trails 0.4≥0.15 → qualifies
  ],
  OPTS,
);
assert.deepEqual(r.survivorIdx, [1], 'best live arm (i=1) rescued — retired arm (i=0) NOT resurrected');
assert.deepEqual(r.retireIdx, [2], 'lower live arm (i=2) still retires; retired arm stays retired');

// degenerate: every arm has status==='retired' → global best rescued as last resort
r = partitionRetirement(
  [
    { mean: 0.8, total_scored: 60, status: 'retired' },
    { mean: 0.6, total_scored: 60, status: 'retired' },
  ],
  OPTS,
);
assert.deepEqual(r.survivorIdx, [0], 'all-retired degenerate: global best rescued to guarantee a survivor');
assert.deepEqual(r.retireIdx, []);

console.log('✅ retirement partition — excludes trailing arms, respects sample/margin, never retires last live arm, does not resurrect retired arms.');
