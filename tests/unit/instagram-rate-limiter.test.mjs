// Unit test for the IG rate-limiter sliding-window math.
//
// The Redis-backed checkAndConsumeIgQuota() in src/channels/instagram-rate-limiter.ts
// implements the same logic as decideSlidingWindow() — a pure function we can
// exercise without Redis. This test pins the formula so future refactors can't
// silently let us send more than Meta's 200/hr cap.
//
// Pattern follows tests/unit/cache-stats.test.mjs — no MongoDB, no Redis required.

import assert from 'node:assert/strict';

// Stub env vars BEFORE importing anything that calls env().
process.env.MONGODB_URI         ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL           ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN  ??= 'test-token';
process.env.AI_PROVIDER_MODE    ??= 'mock';
process.env.AGENT_ENV           ??= 'local';

const { decideSlidingWindow, configuredCapacity, IG_WINDOW_MS, IG_META_HARD_CEILING } =
  await import('../../dist/channels/instagram-rate-limiter.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const HOUR = 60 * 60 * 1000;

// ----- Window math -----
test('empty window admits the first send', () => {
  const r = decideSlidingWindow({ timestamps: [], now: 1_000_000, capacity: 180 });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
});

test('at capacity-1 still admits one more', () => {
  const now = 1_000_000;
  const stamps = Array.from({ length: 179 }, (_, i) => now - (i + 1) * 1000); // 179 sends in last 3min
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 180 });
  assert.equal(r.ok, true);
  assert.equal(r.count, 180);
});

test('at exact capacity rejects', () => {
  const now = 1_000_000;
  const stamps = Array.from({ length: 180 }, (_, i) => now - (i + 1) * 1000);
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 180 });
  assert.equal(r.ok, false);
  assert.ok(typeof r.retry_after_ms === 'number');
  assert.ok(r.retry_after_ms > 0);
});

test('entries older than the window are ignored', () => {
  const now = 10 * HOUR;
  // 200 stamps but ALL outside the 1-hour window → should treat as empty.
  const stamps = Array.from({ length: 200 }, (_, i) => now - HOUR - 1000 - i * 100);
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 180 });
  assert.equal(r.ok, true, 'all timestamps are stale — should admit');
  assert.equal(r.count, 1, 'count reflects only live entries (none) + the new one');
});

test('partial-stale mix: only live entries count', () => {
  const now = 10 * HOUR;
  const stale = Array.from({ length: 150 }, (_, i) => now - HOUR - 1000 - i * 100); // stale
  const live = Array.from({ length: 50 }, (_, i) => now - (i + 1) * 1000);          // live
  const r = decideSlidingWindow({
    timestamps: [...stale, ...live],
    now,
    capacity: 180,
  });
  assert.equal(r.ok, true, '50 live + admit = 51 ≤ 180');
  assert.equal(r.count, 51);
});

test('retry_after_ms = oldest_live + window - now', () => {
  // Oldest live entry is exactly 30 minutes old → retry should be ~30 min.
  const now = 10 * HOUR;
  const oldest = now - 30 * 60 * 1000;
  const stamps = [oldest, ...Array.from({ length: 179 }, (_, i) => now - (i + 1) * 1000)];
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 180 });
  assert.equal(r.ok, false);
  // We expect ~30 minutes remaining (1.8M ms). Allow 1s of slop for sort order.
  assert.ok(Math.abs(r.retry_after_ms - 30 * 60 * 1000) < 2000,
    `retry_after_ms=${r.retry_after_ms} not near 30min`);
});

test('retry_after_ms has a 1000ms floor', () => {
  // Edge case: oldest entry is about to age out → retry should still be ≥1s.
  const now = 10 * HOUR;
  const oldest = now - HOUR + 500; // 500ms from aging out
  const stamps = Array.from({ length: 180 }, (_, i) => i === 0 ? oldest : now - i * 1000);
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 180 });
  assert.equal(r.ok, false);
  assert.ok(r.retry_after_ms >= 1000, `retry_after_ms=${r.retry_after_ms} should be ≥1000`);
});

// ----- Boundary at the 200th send rolling over to 201st -----
test('send #200 at minute 59:59 → send #201 at 00:00 succeeds (oldest aged out)', () => {
  const t0 = 1_000_000;
  // Pack 180 sends across a full hour starting at t0.
  const stamps = Array.from({ length: 180 }, (_, i) => t0 + i * (HOUR / 180));
  const lastSendAt = t0 + 179 * (HOUR / 180);   // last of the burst
  // Try a new send right at the moment the oldest (t0) is about to age out.
  const tickPastOldest = t0 + HOUR + 1; // 1ms past the oldest's expiry
  const r = decideSlidingWindow({ timestamps: stamps, now: tickPastOldest, capacity: 180 });
  assert.equal(r.ok, true, 'oldest entry has aged out, new send should be admitted');
  // 179 live (oldest dropped) + 1 new = 180
  assert.equal(r.count, 180);
  // Sanity: this is well after the last send.
  assert.ok(tickPastOldest > lastSendAt);
});

// ----- Capacity hard ceiling -----
test('configuredCapacity respects Meta hard ceiling of 200', () => {
  assert.equal(IG_META_HARD_CEILING, 200, 'sanity: hard ceiling constant');
  // The function itself reads from config — we cannot easily mutate config()
  // here without spinning up the loader. Instead, exercise the logic via
  // decideSlidingWindow with capacity=200 (the absolute max) and confirm it
  // refuses the 201st send.
  const now = 1_000_000;
  const stamps = Array.from({ length: 200 }, (_, i) => now - (i + 1) * 1000);
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 200 });
  assert.equal(r.ok, false, 'cannot exceed Meta hard ceiling');
});

// ----- Capacity below Meta floor -----
test('configured capacity below Meta ceiling actually throttles earlier', () => {
  // If an operator (correctly) configures rate_limit_per_hour: 100 for warming,
  // the 101st send should be rejected even though Meta's cap is 200.
  const now = 1_000_000;
  const stamps = Array.from({ length: 100 }, (_, i) => now - (i + 1) * 1000);
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 100 });
  assert.equal(r.ok, false, 'must throttle at configured capacity, not at Meta ceiling');
});

// ----- IG_WINDOW_MS sanity -----
test('IG_WINDOW_MS is exactly one hour', () => {
  assert.equal(IG_WINDOW_MS, HOUR, 'IG window must be 1 hour to match Meta API');
});

// ----- Custom window_ms -----
test('custom window_ms (e.g. 1 min) drops stale entries appropriately', () => {
  const now = 1_000_000;
  const stamps = [
    now - 50_000,        // 50s ago → in a 1min window
    now - 70_000,        // 70s ago → OUT of a 1min window
    now - 80_000,        // 80s ago → OUT
  ];
  const r = decideSlidingWindow({ timestamps: stamps, now, capacity: 2, window_ms: 60_000 });
  assert.equal(r.ok, true, 'only 1 live entry, capacity is 2');
  assert.equal(r.count, 2);
});

// ----- configuredCapacity reads from config -----
test('configuredCapacity returns a sane default when config is missing', () => {
  // Without setting up real config files, configuredCapacity should fall back
  // to the default (180) — or, if the test loader sees the agent.yaml we
  // committed (which sets rate_limit_per_hour: 180), still returns 180.
  const cap = configuredCapacity();
  assert.ok(cap > 0, 'capacity must be positive');
  assert.ok(cap <= 200, 'capacity must not exceed Meta hard ceiling');
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
