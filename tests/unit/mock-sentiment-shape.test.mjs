/**
 * tests/unit/mock-sentiment-shape.test.mjs
 *
 * mockSentimentOutput previously returned
 * `{sentiment, score, language}`, a shape sentiment-classifier.ts's
 * parseSentimentJson() cannot read at all (it looks for `label`/`confidence`).
 * Every mock-mode sentiment call therefore silently degraded to the
 * 'neutral'/0.3/'parse_failed' fallback, regardless of the actual inbound text
 * — a green mock-mode test suite never actually exercised a real sentiment
 * classification.
 *
 * Proves:
 *   1. mockCall({task:'sentiment', ...}) now returns `{label, confidence,
 *      reason}` JSON.
 *   2. classifySentiment() — the REAL production entry point, not a
 *      hand-rolled re-parse — reads that mock output end-to-end (through
 *      aiClient() → mockCall) and returns a non-degraded result: a label from
 *      the canonical set, NOT the 'neutral'/'parse_failed' fallback.
 *   3. Distinct inputs (clearly positive vs. clearly negative) classify to
 *      DIFFERENT labels — proves the shape fix is non-vacuous, not just
 *      "parses without throwing".
 *
 * Run: tsc && node tests/unit/mock-sentiment-shape.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_mock_sentiment_shape';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');
const { classifySentiment } = await import('../../dist/conversation/sentiment-classifier.js');

const CANONICAL_LABELS = ['positive', 'neutral', 'negative', 'confused'];

console.log('\n=== mockCall({task:"sentiment"}) returns {label, confidence} shape ===\n');

await test('mock sentiment output is valid JSON with a label + confidence (not {sentiment, score, language})', () => {
  const result = mockCall({ task: 'sentiment', system: 'sys', user: 'haan bhai batao kya plan hai', lead_id: 'test-lead' });
  const parsed = JSON.parse(result.text);
  assert.ok(CANONICAL_LABELS.includes(parsed.label), `expected a canonical label, got ${JSON.stringify(parsed)}`);
  assert.equal(typeof parsed.confidence, 'number', 'confidence must be a number');
  assert.ok(parsed.confidence >= 0 && parsed.confidence <= 1, 'confidence must be in [0,1]');
  assert.equal(parsed.sentiment, undefined, 'must NOT carry the old dead "sentiment" key');
  assert.equal(parsed.score, undefined, 'must NOT carry the old dead "score" key');
});

console.log('\n=== classifySentiment() (real production entry point) parses the mock output cleanly ===\n');

await test("a clearly positive Hinglish message classifies as 'positive' with real confidence (NOT the 'neutral'/'parse_failed' fallback)", async () => {
  const res = await classifySentiment('haan bhai batao kya plan hai, bahut badhiya lag raha hai', 'lead-1', 'acme');
  assert.ok(res, 'classifySentiment must not return null');
  assert.equal(res.label, 'positive', `expected 'positive', got '${res.label}'`);
  assert.notEqual(res.reason, 'parse_failed', 'must not have hit the JSON-parse-failure fallback');
  assert.ok(res.confidence > 0.3, `expected a real (non-fallback) confidence, got ${res.confidence}`);
});

await test("a clearly negative Hinglish message classifies as 'negative' — DIFFERENT from the positive case (non-vacuous)", async () => {
  const res = await classifySentiment('nahi nahi mujhe abhi nahi chahiye, cancel karo', 'lead-2', 'acme');
  assert.ok(res, 'classifySentiment must not return null');
  assert.equal(res.label, 'negative', `expected 'negative', got '${res.label}'`);
  assert.notEqual(res.reason, 'parse_failed', 'must not have hit the JSON-parse-failure fallback');
});

await test("a confused message classifies as 'confused'", async () => {
  const res = await classifySentiment('matlab kya hai iska, samajh nahi aaya', 'lead-3', 'acme');
  assert.ok(res, 'classifySentiment must not return null');
  assert.equal(res.label, 'confused', `expected 'confused', got '${res.label}'`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
