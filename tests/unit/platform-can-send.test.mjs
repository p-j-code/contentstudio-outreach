// Platform monitor — canSend truth table (pure, no Mongo/Redis).
// Exercises the exported pure decision core decideCanSend over the full matrix:
// template approval, number quality vs threshold, restrictions, tier cap,
// freeform window, and WABA-level blocks.
import assert from 'node:assert/strict';
// Stub env vars BEFORE importing anything that calls env() (pattern from
// tests/unit/instagram-rate-limiter.test.mjs). decideCanSend itself is pure.
process.env.MONGODB_URI        ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL          ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE   ??= 'mock';
process.env.AGENT_ENV          ??= 'local';
const { decideCanSend } = await import('../../dist/platform-monitor/can-send.js');

console.log('=== platform-monitor: canSend truth table ===\n');

const base = {
  path: 'template',
  template: { status: 'APPROVED' },
  number: { quality_rating: 'GREEN', number_status: 'CONNECTED', restrictions: [] },
  waba: { account_review_status: 'APPROVED', restrictions: [] },
  windowOpen: false,
  send24hCount: 0,
  tierLimit: 1000,
  bufferPct: 90,
  pauseQualityThreshold: 'RED',
  now: Date.now(),
};
const snap = (o) => ({ ...base, ...o });

// ---- template approval ----
assert.equal(decideCanSend(snap({})).allow, true, 'APPROVED template + healthy number → allow');
assert.equal(decideCanSend(snap({ template: { status: 'PAUSED' } })).allow, false, 'PAUSED template → deny');
assert.equal(decideCanSend(snap({ template: { status: 'REJECTED' } })).allow, false, 'REJECTED → deny');
assert.equal(decideCanSend(snap({ template: { status: 'DISABLED' } })).allow, false, 'DISABLED → deny');
assert.equal(decideCanSend(snap({ template: null })).reason, 'template_unknown', 'unknown template → deny template_unknown');
console.log('  ✓ template must be APPROVED (PAUSED/REJECTED/DISABLED/unknown → deny)');

// ---- number quality vs threshold ----
assert.equal(decideCanSend(snap({ number: { quality_rating: 'RED', number_status: 'CONNECTED' } })).allow, false, 'RED → deny (threshold RED)');
assert.equal(decideCanSend(snap({ number: { quality_rating: 'YELLOW', number_status: 'CONNECTED' } })).allow, true, 'YELLOW allowed when threshold=RED');
assert.equal(
  decideCanSend(snap({ pauseQualityThreshold: 'YELLOW', number: { quality_rating: 'YELLOW', number_status: 'CONNECTED' } })).allow,
  false,
  'YELLOW denied when threshold=YELLOW',
);
assert.equal(decideCanSend(snap({ number: null })).allow, true, 'unknown number (never flagged) → allow (cold-start safe)');
assert.equal(decideCanSend(snap({ number: { quality_rating: 'UNKNOWN', number_status: 'CONNECTED' } })).allow, true, 'UNKNOWN quality → allow');
console.log('  ✓ number quality blocks at/above threshold; unknown/GREEN allowed');

// ---- connectivity ----
assert.equal(decideCanSend(snap({ number: { number_status: 'DISCONNECTED' } })).allow, false, 'non-CONNECTED number → deny both paths');
console.log('  ✓ a non-CONNECTED number denies all sends');

// ---- business-initiated restriction (template only) ----
const bizRestr = { number: { quality_rating: 'GREEN', number_status: 'CONNECTED', restrictions: [{ type: 'RESTRICTED_BIZ_INITIATED_MESSAGING' }] } };
assert.equal(decideCanSend(snap(bizRestr)).allow, false, 'biz-initiated restriction → deny template');
assert.equal(decideCanSend(snap({ ...bizRestr, path: 'freeform', windowOpen: true })).allow, true, 'biz-initiated restriction does NOT block a freeform service reply');
console.log('  ✓ business-initiated restriction blocks template but not in-window freeform');

// ---- tier cap (buffer) ----
assert.equal(decideCanSend(snap({ send24hCount: 899 })).allow, true, 'below 90% of 1000 → allow');
assert.equal(decideCanSend(snap({ send24hCount: 900 })).allow, false, 'at 90% of 1000 → deny (tier_cap)');
assert.equal(decideCanSend(snap({ send24hCount: 900 })).reason, 'tier_cap', 'reason is tier_cap');
assert.equal(decideCanSend(snap({ tierLimit: Infinity, send24hCount: 10 ** 9 })).allow, true, 'UNLIMITED tier never caps');
console.log('  ✓ tier cap denies within the configured buffer; UNLIMITED never caps');

// ---- freeform window ----
assert.equal(decideCanSend(snap({ path: 'freeform', windowOpen: true })).allow, true, 'freeform inside window → allow');
assert.equal(decideCanSend(snap({ path: 'freeform', windowOpen: false })).reason, 'window_closed', 'freeform outside window → deny window_closed');
console.log('  ✓ freeform legal only inside the 24h window');

// ---- WABA-level blocks (kill both paths) ----
assert.equal(decideCanSend(snap({ waba: { account_review_status: 'DISABLED' } })).allow, false, 'WABA DISABLED → deny');
assert.equal(decideCanSend(snap({ path: 'freeform', windowOpen: true, waba: { account_review_status: 'DISABLED' } })).allow, false, 'WABA DISABLED denies even freeform');
assert.equal(
  decideCanSend(snap({ waba: { account_review_status: 'APPROVED', restrictions: [{ type: 'ACCOUNT_RESTRICTION' }] } })).allow,
  false,
  'active WABA restriction → deny',
);
// expired restriction should not block
assert.equal(
  decideCanSend(snap({ waba: { account_review_status: 'APPROVED', restrictions: [{ type: 'ACCOUNT_RESTRICTION', expiration: new Date(base.now - 1000) }] } })).allow,
  true,
  'expired WABA restriction is ignored',
);
console.log('  ✓ WABA disabled/restricted kills both paths; expired restrictions ignored');

console.log('\n✅ canSend truth table passed\n');
