/**
 * Smoke test: atomic daily send counter
 *
 * Section 1 — Missing account returns false
 * Section 2 — Fresh-day increment (under cap)
 * Section 3 — Cap enforcement: count at cap returns false
 * Section 4 — Stale-day lazy reset
 * Section 5 — Concurrency: only 1 of N simultaneous increments succeeds at (cap-1)
 * Section 6 — cap=0 account is BLOCKED (not unlimited)
 *
 * Run: node tests/unit/atomic-send-counter.test.mjs
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Minimal env so modules don't crash on import
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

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

function approxEqual(label, value, expected, toleranceMs = 60_000) {
  const diff = Math.abs(value - expected);
  if (diff <= toleranceMs) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ~${new Date(expected).toISOString()}, got ${new Date(value).toISOString()} (diff ${diff}ms)`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { incrementSendCounter } = await import('../../dist/engagement/account-selector.js');
const { Types } = await import('mongoose');

// Helper: compute IST midnight for today (matches startOfDayIST in account-selector)
function startOfDayIST() {
  const now = new Date();
  const istNow = new Date(now.getTime() + 5.5 * 3600_000);
  const istMidnight = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()));
  return new Date(istMidnight.getTime() - 5.5 * 3600_000);
}

// ============================================================
// Section 1 — Missing account returns false
// ============================================================
console.log('\nSection 1 — Missing account returns false');

const missingId = new Types.ObjectId();
const missingResult = await incrementSendCounter(missingId);
ok('returns false for non-existent account id', missingResult, false);

// ============================================================
// Section 2 — Fresh-day increment (under cap)
// ============================================================
console.log('\nSection 2 — Fresh-day increment (under cap)');

const acct2 = await Account.create({
  account_key: 'test-atomic-section2',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sec2@acme.example',
  display_name: 'Section 2',
  roles: [],
  daily_cap: 5,
  status: 'active',
  current_daily_count: 3,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 10,
});

const lifetimeBefore2 = acct2.total_sent_lifetime;
const result2 = await incrementSendCounter(acct2._id);
ok('returns true when under cap', result2, true);

const reloaded2 = await Account.findById(acct2._id).lean();
ok('current_daily_count incremented to 4', reloaded2.current_daily_count, 4);
ok('total_sent_lifetime incremented by 1', reloaded2.total_sent_lifetime, lifetimeBefore2 + 1);

// ============================================================
// Section 3 — Cap enforcement: count at cap returns false
// ============================================================
console.log('\nSection 3 — Cap enforcement: count at cap returns false');

const acct3 = await Account.create({
  account_key: 'test-atomic-section3',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sec3@acme.example',
  display_name: 'Section 3',
  roles: [],
  daily_cap: 5,
  status: 'active',
  current_daily_count: 5,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 20,
});

const result3 = await incrementSendCounter(acct3._id);
ok('returns false when at cap', result3, false);

const reloaded3 = await Account.findById(acct3._id).lean();
ok('current_daily_count unchanged at 5', reloaded3.current_daily_count, 5);

// ============================================================
// Section 4 — Stale-day lazy reset
// ============================================================
console.log('\nSection 4 — Stale-day lazy reset');

const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000);
const acct4 = await Account.create({
  account_key: 'test-atomic-section4',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sec4@acme.example',
  display_name: 'Section 4',
  roles: [],
  daily_cap: 5,
  status: 'active',
  current_daily_count: 5,
  current_daily_reset_at: twoDaysAgo,
  total_sent_lifetime: 30,
});

const result4 = await incrementSendCounter(acct4._id);
ok('returns true on stale day (reset + increment)', result4, true);

const reloaded4 = await Account.findById(acct4._id).lean();
ok('current_daily_count reset to 1', reloaded4.current_daily_count, 1);
ok('total_sent_lifetime incremented', reloaded4.total_sent_lifetime, 31);
approxEqual(
  'current_daily_reset_at is approximately today IST midnight',
  reloaded4.current_daily_reset_at.getTime(),
  startOfDayIST().getTime(),
);

// ============================================================
// Section 5 — Concurrency: N simultaneous increments at (cap - 1)
// ============================================================
console.log('\nSection 5 — Concurrency: only 1 winner at (cap - 1)');

const acct5 = await Account.create({
  account_key: 'test-atomic-section5',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sec5@acme.example',
  display_name: 'Section 5',
  roles: [],
  daily_cap: 3,
  status: 'active',
  current_daily_count: 2,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 50,
});

const concResults = await Promise.allSettled([
  incrementSendCounter(acct5._id),
  incrementSendCounter(acct5._id),
  incrementSendCounter(acct5._id),
  incrementSendCounter(acct5._id),
  incrementSendCounter(acct5._id),
]);

const values = concResults.map((r) => (r.status === 'fulfilled' ? r.value : false));
const trueCount = values.filter(Boolean).length;
const falseCount = values.filter((v) => !v).length;

ok('exactly 1 concurrent increment succeeds', trueCount, 1);
ok('exactly 4 concurrent increments are cap-blocked', falseCount, 4);

const reloaded5 = await Account.findById(acct5._id).lean();
ok('current_daily_count ends at exactly cap (3)', reloaded5.current_daily_count, 3);

// ============================================================
// Section 6 — cap=0 account is BLOCKED (not unlimited)
// ============================================================
console.log('\nSection 6 — cap=0 account is BLOCKED (not unlimited)');

const acct6 = await Account.create({
  account_key: 'test-atomic-section6',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sec6@acme.example',
  display_name: 'Section 6',
  roles: [],
  daily_cap: 0,
  status: 'active',
  current_daily_count: 999,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 1000,
});

const result6 = await incrementSendCounter(acct6._id);
ok('returns false for cap=0 account — DM sends blocked', result6, false);

const reloaded6 = await Account.findById(acct6._id).lean();
ok('current_daily_count unchanged at 999 (no increment)', reloaded6.current_daily_count, 999);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
