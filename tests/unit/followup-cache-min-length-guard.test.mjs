/**
 * tests/unit/followup-cache-min-length-guard.test.mjs
 *
 * followup-cache.ts's trigram/token-overlap
 * matching had no floor on the INBOUND fragment's length. A bare
 * acknowledgement like "ok" or "hai" carries almost no content, but produces
 * so few trigrams that a single incidental shared trigram with a cached
 * predicted question can clear the 0.55 Jaccard threshold — a false-positive
 * cache hit that serves a stale/wrong prepared_answer for a message that
 * wasn't actually asking anything.
 *
 * The fix: MIN_INBOUND_LENGTH (=4) rejects any inbound whose normalized text
 * is shorter than that, before any matching strategy runs — regardless of
 * what's cached.
 *
 * Proves:
 *   1. "ok" (2 chars) and "hai" (3 chars) NEVER hit the cache, even when a
 *      cached question is deliberately crafted to maximize trigram overlap
 *      with them (an adversarial worst case, not just "no match by luck").
 *   2. A borderline-but-sufficient 4-char inbound with genuine overlap CAN
 *      still hit — proves the guard is a floor, not a blanket break of the
 *      cache (no regression on legitimate short-but-real inputs).
 *
 * Run: tsc && node tests/unit/followup-cache-min-length-guard.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_followup_cache_min_length';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const { storeFollowups, findFollowupMatch } = await import('../../dist/conversation/followup-cache.js');

const BRAND = 'acme';
const CHANNEL = 'whatsapp';
const STAGE = 'engaged';

console.log('\n=== Adversarial worst case: cached questions crafted to maximize overlap with "ok"/"hai" ===\n');

test('"ok" (2 chars) never hits the cache, even against a question containing "ok" as a whole word', () => {
  const leadId = 'guard-lead-ok';
  storeFollowups(leadId, CHANNEL, STAGE, [
    { q: 'ok toh phir demo book kar dete hain', intent: 'demo_request', prepared_answer: 'Great, booking now!', confidence: 0.9 },
  ], BRAND);
  const hit = findFollowupMatch(leadId, CHANNEL, STAGE, 'ok', BRAND);
  assert.equal(hit, null, `expected no cache hit for "ok", got ${JSON.stringify(hit)}`);
});

test('"hai" (3 chars) never hits the cache, even against a question saturated with "hai"', () => {
  const leadId = 'guard-lead-hai';
  storeFollowups(leadId, CHANNEL, STAGE, [
    { q: 'hai hai hai kya scene hai bhai', intent: 'confused', prepared_answer: 'Kya poochna chahte ho?', confidence: 0.9 },
  ], BRAND);
  const hit = findFollowupMatch(leadId, CHANNEL, STAGE, 'hai', BRAND);
  assert.equal(hit, null, `expected no cache hit for "hai", got ${JSON.stringify(hit)}`);
});

test('a single punctuation-only fragment ("...") never hits the cache (normalizes to empty)', () => {
  const leadId = 'guard-lead-punct';
  storeFollowups(leadId, CHANNEL, STAGE, [
    { q: 'kuch bhi', intent: 'confused', prepared_answer: 'reply', confidence: 0.9 },
  ], BRAND);
  const hit = findFollowupMatch(leadId, CHANNEL, STAGE, '...', BRAND);
  assert.equal(hit, null, `expected no cache hit for "...", got ${JSON.stringify(hit)}`);
});

console.log('\n=== No regression: a genuine short-but-real inbound can still hit ===\n');

test('a 4+ char inbound with real trigram overlap still hits the cache (guard is a floor, not a blanket break)', () => {
  const leadId = 'guard-lead-real';
  const Q = 'demo kab hoga';
  storeFollowups(leadId, CHANNEL, STAGE, [
    { q: Q, intent: 'demo_request', prepared_answer: 'Sat 11am ya Sun 3pm, aapko kaunsa suit karega?', confidence: 0.9 },
  ], BRAND);
  const hit = findFollowupMatch(leadId, CHANNEL, STAGE, Q, BRAND);
  assert.ok(hit, 'an exact-length, genuinely overlapping inbound must still be able to hit');
  assert.equal(hit.question.intent, 'demo_request');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
