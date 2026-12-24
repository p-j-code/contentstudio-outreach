/**
 * Smoke test for WABA restriction fail-safe in event-router.
 * Pure parsing logic only — no DB, no API keys needed.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/waba-restriction-failsafe.test.mjs
 */
import assert from 'node:assert/strict';
import { parsePlatformEvent } from '../../dist/platform-monitor/event-router.js';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

const WABA_KEY = 'waba-123';

// ── Normal path: restriction_info[] present ─────────────────────────────────
console.log('\n=== restriction_info[] present (existing path unchanged) ===\n');
{
  const ev = parsePlatformEvent('account_update', {
    waba_info: WABA_KEY,
    event: 'ACCOUNT_RESTRICTION',
    restriction_info: [{ restriction_type: 'RESTRICTED_BIZ_INITIATED', expiration: 1800000000 }],
  });
  check(ev.kind === 'waba', 'kind=waba');
  check(Array.isArray(ev.upsert?.restrictions), 'restrictions is array');
  check(ev.upsert?.restrictions?.length === 1, 'one restriction entry');
  check(ev.upsert?.restrictions?.[0]?.type === 'RESTRICTED_BIZ_INITIATED', 'type from restriction_info');
  check(ev.upsert?.account_review_status === undefined, 'reviewStatus undefined for RESTRICTION');
}

// ── Fail-safe: no restriction_info (missing key) ────────────────────────────
console.log('\n=== ACCOUNT_RESTRICTION with no restriction_info (fail-safe) ===\n');
{
  const ev = parsePlatformEvent('account_update', {
    waba_info: WABA_KEY,
    event: 'ACCOUNT_RESTRICTION',
  });
  check(ev.kind === 'waba', 'kind=waba');
  check(Array.isArray(ev.upsert?.restrictions), 'restrictions is array (not undefined)');
  check(ev.upsert?.restrictions?.length === 1, 'exactly one synthetic entry');
  check(ev.upsert?.restrictions?.[0]?.type === 'ACCOUNT_RESTRICTION', 'synthetic type = event name');
  check(ev.upsert?.restrictions?.[0]?.expiration === null, 'synthetic expiration = null');
  check(ev.upsert?.account_review_status === undefined, 'reviewStatus undefined');
}

// ── Fail-safe: ACCOUNT_VIOLATION with no restriction_info ───────────────────
console.log('\n=== ACCOUNT_VIOLATION with no restriction_info (fail-safe) ===\n');
{
  const ev = parsePlatformEvent('account_update', {
    waba_info: WABA_KEY,
    event: 'ACCOUNT_VIOLATION',
  });
  check(ev.kind === 'waba', 'kind=waba');
  check(Array.isArray(ev.upsert?.restrictions), 'restrictions is array (not undefined)');
  check(ev.upsert?.restrictions?.[0]?.type === 'ACCOUNT_VIOLATION', 'synthetic type = ACCOUNT_VIOLATION');
}

// ── Fail-safe: restriction_info is not an array (null/string/object) ────────
console.log('\n=== ACCOUNT_RESTRICTION with restriction_info = {} (non-array) ===\n');
{
  const ev = parsePlatformEvent('account_update', {
    waba_info: WABA_KEY,
    event: 'ACCOUNT_RESTRICTION',
    restriction_info: {},  // not an array → parseRestrictions returns undefined
  });
  check(Array.isArray(ev.upsert?.restrictions), 'non-array restriction_info → synthetic fallback fires');
  check(ev.upsert?.restrictions?.[0]?.type === 'ACCOUNT_RESTRICTION', 'synthetic type correct');
}

// ── Non-restriction event: restrictions key omitted (existing behavior) ──────
console.log('\n=== VERIFIED_ACCOUNT (non-restriction event, no restriction_info) ===\n');
{
  const ev = parsePlatformEvent('account_update', {
    waba_info: WABA_KEY,
    event: 'VERIFIED_ACCOUNT',
    account_review_status: 'APPROVED',
  });
  check(ev.kind === 'waba', 'kind=waba');
  check(ev.upsert?.restrictions === undefined, 'restrictions omitted for non-restriction event');
  check(ev.upsert?.account_review_status === 'APPROVED', 'reviewStatus set for VERIFIED_ACCOUNT');
}

// ── No waba_id → ignored ─────────────────────────────────────────────────────
console.log('\n=== no waba_id → ignored ===\n');
{
  const ev = parsePlatformEvent('account_update', { event: 'ACCOUNT_RESTRICTION' });
  check(ev.kind === 'ignored', 'no waba_id → kind=ignored');
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ WABA restriction fail-safe logic correct.');
