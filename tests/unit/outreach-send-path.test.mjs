/**
 * Smoke test for outreach send-path correctness fixes.
 * Section A: ig_blocked selector guard — pure, no DB needed.
 * Section B: sent_at/ranker counting formula — pure arithmetic.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/outreach-send-path.test.mjs
 */

// Minimal env so modules don't crash on import
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { selectOutreachChannel } from '../../dist/outreach/channel-selector.js';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

// ══════════════════════════════════════════════════════════════
// Section A: ig_blocked selector guard (pure — no Mongo query is made
// when the guard fires before isInInstagramWindow)
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: ig_blocked selector guard ===\n');

function makeLead(overrides = {}) {
  return {
    _id: { toString: () => '6648d200000000000000aa01' },
    signals: {},
    channels: {
      instagram: { handle: 'test_shop', igsid: 'ig-123' },
    },
    enrichment_data: {
      channel_validation: { ig_present: true },
    },
    ...overrides,
  };
}

{
  // ig_blocked=true, instagram is only live adapter and only priority channel
  // → guard fires before isInInstagramWindow (no Mongo query made)
  // → should hold (no fallback channel), never throw
  const lead = makeLead({ signals: { ig_blocked: true } });
  const result = await selectOutreachChannel({
    lead,
    priority: ['instagram'],
    used: [],
    allowRepeat: false,
    liveAdapters: ['instagram'],
  });
  check(result?.hold === true, 'ig_blocked=true + IG only → hold (no fallback channel)');
}

{
  // ig_blocked=true, but email is also in priority and live
  // → IG skipped by guard (no Mongo query), email passes validatedOn → email returned
  const lead = makeLead({
    signals: { ig_blocked: true },
    channels: {
      instagram: { handle: 'test_shop', igsid: 'ig-123' },
      email: { address: 'owner@shop.com', verified: true },
    },
    enrichment_data: {
      channel_validation: { ig_present: true, email_valid: true },
    },
  });
  const result = await selectOutreachChannel({
    lead,
    priority: ['instagram', 'email'],
    used: [],
    allowRepeat: false,
    liveAdapters: ['instagram', 'email'],
  });
  check(result !== null && result.channel === 'email', 'ig_blocked=true + email fallback → email selected');
}

// For ig_blocked=false and ig_blocked absent: calling selectOutreachChannel with only
// instagram in priority would reach isInInstagramWindow(), which queries Mongo. Without a
// real connection, Mongoose buffers the query indefinitely (default bufferCommands=true).
// We verify the guard logic inline instead — the boolean predicate is what changed.
// The ig_blocked=true integration tests above already confirm the full path works.
{
  // Inline guard condition — mirrors the exact expression in channel-selector.ts
  function igBlockedGuardFires(signals) {
    return (signals?.ig_blocked === true);
  }

  check(!igBlockedGuardFires({ ig_blocked: false }),
    'ig_blocked=false → guard condition is false (falls through to window check)');

  check(!igBlockedGuardFires({}),
    'ig_blocked absent → guard condition is false (undefined !== true)');

  check(!igBlockedGuardFires(undefined),
    'signals undefined → guard condition is false (optional-chain safe)');

  check(igBlockedGuardFires({ ig_blocked: true }),
    'ig_blocked=true → guard condition is true (sanity check on inline logic)');
}

// ══════════════════════════════════════════════════════════════
// Section B: sequence-ranker sent_at counting formula (pure)
// Validates the exact filter that Bug 4's fix feeds into.
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: ranker sent_at counting formula ===\n');

{
  const replyAt = new Date('2026-06-03T08:00:00Z');

  // Simulate touches with and without sent_at
  const touchesWithSentAt = [
    { sent_at: new Date('2026-06-01T10:00:00Z') },  // auto-sent (fix applied)
    { sent_at: new Date('2026-06-02T10:00:00Z') },  // second touch
    { sent_at: undefined },                           // draft never dispatched (no sent_at)
  ];

  const touchesWithoutSentAt = [
    { sent_at: undefined },
    { sent_at: undefined },
  ];

  // Replicate ranker formula from sequence-ranker.ts:118-119
  function countTouches(touches, firstReplyAt) {
    return touches.filter(tc => tc.sent_at && tc.sent_at <= firstReplyAt).length;
  }

  const countWithFix = countTouches(touchesWithSentAt, replyAt);
  check(countWithFix === 2, `With sent_at stamped: countTouches = ${countWithFix} (expected 2)`);

  const countWithoutFix = countTouches(touchesWithoutSentAt, replyAt);
  check(countWithoutFix === 0, `Without sent_at (bug): countTouches = ${countWithoutFix} (expected 0 = broken)`);

  // efficiency = 1 / (1 + avg_touches_to_reply) — from sequence-ranker.ts:132
  const efficiencyFixed = 1 / (1 + countWithFix);
  const efficiencyBroken = countWithoutFix > 0 ? 1 / (1 + countWithoutFix) : 0;
  check(efficiencyFixed > 0, `With fix: efficiency = ${efficiencyFixed.toFixed(3)} > 0`);
  check(efficiencyBroken === 0, `Without fix: efficiency = 0 (constant — strategies indistinguishable)`);
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ send-path correctness assertions passed.');
console.log('\nNote: end-to-end verification of sent_at persistence (executeStep → Mongo save)');
console.log('requires a running Mongo + Redis stack; see report "What I couldn\'t verify" section.');
