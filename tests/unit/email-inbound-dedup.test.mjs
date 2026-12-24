/**
 * tests/unit/email-inbound-dedup.test.mjs
 * Fix: Email inbound webhook idempotency dedup (parity with WA/IG).
 *
 * Run:
 *   tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local DISABLE_QUEUE=1 node tests/unit/email-inbound-dedup.test.mjs
 *
 * Tests:
 *   TC1 — Duplicate message_id is deduped via Redis
 *   TC2 — Different message_id values both processed (not cross-blocked)
 *   TC3 — Fallback hash deduplication (no message_id in payload)
 *   TC4 — DB backstop fires when Redis says "new" but Message doc exists
 *   TC5 — Redis error fails open (event processed, not dropped)
 *   TC6 — emailDedupKey normalization (uppercase + angle brackets → same key)
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// ── Env stubs — must be set BEFORE any module that calls env() is imported ──
process.env.MONGODB_URI             ??= 'mongodb://localhost:27017/test-email-dedup';
process.env.REDIS_URL               ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN      ??= 'test-token';
process.env.AI_PROVIDER_MODE         = 'mock';
process.env.AGENT_ENV                = 'local';
process.env.DISABLE_QUEUE            = '1';
process.env.DISABLE_TELEGRAM_SEND   ??= '1';
// No EMAIL_INBOUND_SECRET set → webhook skips sig check (returns no_secret).
// Set it here so the test exercises the full path including dedup.
process.env.EMAIL_INBOUND_SECRET     = 'test-secret-email-dedup';
process.env.REDIS_KEY_PREFIX        ??= 'contentstudio:agent:';

import { createHmac } from 'node:crypto';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

// ── Test state ───────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    if (process.env.VERBOSE) console.error(err.stack);
    failed++;
  }
}

/**
 * Drive an Express router without a real HTTP server.
 * Mirrors the helper in tests/unit/inbound-dedup.test.mjs.
 */
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (body, code) => {
      if (!settled) { settled = true; resolve({ body, code }); }
    };
    const res = {
      _code: 200,
      status(c) { this._code = c; return this; },
      json(b)   { settle(b, this._code); return this; },
      send(b)   { settle(b, this._code); return this; },
      sendStatus(c) { settle(null, c); },
    };
    const req = {
      method: 'POST',
      url: '/',
      path: '/',
      query: {},
      headers: {},
      header(n) { return this.headers[n.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err); else settle(null, 404);
    });
    setTimeout(() => {
      if (!settled) reject(new Error('Router timed out after 8s'));
    }, 8000);
  });
}

/** Compute the x-inbound-secret HMAC header for a JSON payload. */
function hmacSign(bodyObj) {
  const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const hex = createHmac('sha256', process.env.EMAIL_INBOUND_SECRET).update(raw).digest('hex');
  return { raw, sig: `sha256=${hex}` };
}

/**
 * In-memory Redis stub.
 * SET NX: first call on a key → 'OK', subsequent → null.
 * Supports `clear()` to reset between test sections.
 */
function makeMockRedis() {
  const store = new Map();
  return {
    async set(key, _val, _ex, _ttl, nx) {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, '1');
      return 'OK';
    },
    clear() { store.clear(); },
  };
}

/** Redis stub that always returns 'OK' (acts as if every key is new). */
function makeAlwaysNewRedis() {
  return { async set() { return 'OK'; } };
}

/** Redis stub that always throws. */
function makeThrowingRedis() {
  return { async set() { throw new Error('Redis connection refused'); } };
}

const BASE_PAYLOAD = {
  from: 'buyer@bakery.example.com',
  to:   'sales@acme.example',
  subject: 'Interested in your collection',
  body_text: 'Hi, I would like to know more about your sourdough loaves.',
  received_at: '2026-05-31T10:00:00.000Z',
};

// ── Boot MongoDB ─────────────────────────────────────────────────────────────
await startTestMongo();
await clearTestDb();

// Import module under test AFTER Mongo is connected.
const {
  createEmailInboundRouter,
  __setEmailWebhookRedis,
  emailDedupKey,
} = await import('../../dist/webhooks/email-inbound.js');

// ═══════════════════════════════════════════════════════════════════════════════
// TC1 — Duplicate message_id is deduped via Redis
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — Duplicate message_id deduped by Redis');

const mockRedis = makeMockRedis();
__setEmailWebhookRedis(mockRedis);
const emailRouter = createEmailInboundRouter();

await test('TC1a: first delivery with message_id → queued=true', async () => {
  const payload = { ...BASE_PAYLOAD, message_id: '<abc123@mail.gmail.com>' };
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(resp.body?.ok, true, `expected ok=true, got ${JSON.stringify(resp.body)}`);
  assert.equal(resp.body?.queued, true, `expected queued=true, got ${JSON.stringify(resp.body)}`);
});

await test('TC1b: second delivery with same message_id → skipped=duplicate, HTTP 200', async () => {
  const payload = { ...BASE_PAYLOAD, message_id: '<abc123@mail.gmail.com>' };
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200 on duplicate, got ${resp.code}`);
  assert.equal(resp.body?.ok, true, `expected ok=true, got ${JSON.stringify(resp.body)}`);
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC2 — Different message_id values are not cross-blocked
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — Different message_ids are not cross-blocked');
mockRedis.clear(); // fresh store for independence

await test('TC2a: payload with message_id=<msg1@...> → queued=true', async () => {
  const payload = { ...BASE_PAYLOAD, message_id: '<msg1@mail.gmail.com>' };
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.body?.queued, true, `expected queued=true for msg1, got ${JSON.stringify(resp.body)}`);
});

await test('TC2b: payload with message_id=<msg2@...> → queued=true (not blocked by msg1)', async () => {
  const payload = { ...BASE_PAYLOAD, message_id: '<msg2@mail.gmail.com>' };
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.body?.queued, true, `expected queued=true for msg2, got ${JSON.stringify(resp.body)}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC3 — Fallback hash deduplication (no message_id)
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — Fallback hash dedup (no message_id field)');
mockRedis.clear();

await test('TC3a: payload without message_id → queued=true (fallback hash computed)', async () => {
  const payload = { ...BASE_PAYLOAD }; // no message_id
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.body?.queued, true, `expected queued=true, got ${JSON.stringify(resp.body)}`);
});

await test('TC3b: same payload again (no message_id) → skipped=duplicate (fallback dedup)', async () => {
  const payload = { ...BASE_PAYLOAD }; // same from/to/subject/received_at
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(emailRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC4 — DB backstop fires when Redis says "new" but Message doc exists
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC4 — DB backstop catches replay after Redis TTL expiry');

// Use a fresh router backed by an "always-new" Redis (simulates TTL expiry).
__setEmailWebhookRedis(makeAlwaysNewRedis());
const alwaysNewRouter = createEmailInboundRouter();

// Pre-insert a Message doc with provider_message_id = the dedup key.
const { Message: MessageModel } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Types } = await import('mongoose');

// Need valid ObjectId references for the Message doc (Mongoose requires them).
const fakeConvId = new Types.ObjectId();
const fakeLeadId = new Types.ObjectId();
const fakeAcctId = new Types.ObjectId();

const tc4Payload = {
  ...BASE_PAYLOAD,
  message_id: '<backstop-test@mail.gmail.com>',
  received_at: '2026-05-31T11:00:00.000Z',
};
const { key: tc4DedupKey } = emailDedupKey(
  tc4Payload.message_id,
  tc4Payload.from,
  tc4Payload.to,
  tc4Payload.subject,
  new Date(tc4Payload.received_at),
);

await MessageModel.create({
  conversation_id: fakeConvId,
  lead_id:         fakeLeadId,
  account_id:      fakeAcctId,
  channel:         'email',
  direction:       'inbound',
  body:            'Pre-existing message doc',
  provider_message_id: tc4DedupKey,
});

await test('TC4: Redis says "new" but Message doc exists → DB backstop returns skipped=duplicate', async () => {
  const { raw, sig } = hmacSign(tc4Payload);
  const resp = await callRouter(alwaysNewRouter, {
    body: tc4Payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC5 — Redis error fails open (event must not be dropped)
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC5 — Redis error fails open');

__setEmailWebhookRedis(makeThrowingRedis());
const throwingRedisRouter = createEmailInboundRouter();

await test('TC5: Redis throws on SET → handler proceeds, queued=true (fail-open)', async () => {
  const payload = { ...BASE_PAYLOAD, message_id: '<failopen@mail.gmail.com>' };
  const { raw, sig } = hmacSign(payload);
  const resp = await callRouter(throwingRedisRouter, {
    body: payload,
    rawBody: raw,
    headers: { 'x-inbound-secret': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(resp.body?.queued, true, `Redis error must not drop the message (queued=true), got ${JSON.stringify(resp.body)}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC6 — emailDedupKey normalization
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC6 — emailDedupKey normalization');

await test('TC6a: "<ABC123@MAIL.COM>" and "abc123@mail.com" produce the same dedup key', () => {
  const ts = new Date('2026-05-31T10:00:00.000Z');
  const r1 = emailDedupKey('<ABC123@MAIL.COM>', 'f@e.com', 't@e.com', 'sub', ts);
  const r2 = emailDedupKey('abc123@mail.com',   'f@e.com', 't@e.com', 'sub', ts);
  assert.equal(r1.key, r2.key, `Expected same key but got:\n  ${r1.key}\n  ${r2.key}`);
  assert.equal(r1.isFallback, false, 'should not be fallback');
  assert.equal(r2.isFallback, false, 'should not be fallback');
});

await test('TC6b: payload without message_id produces a key with "inbound-fallback:" prefix', () => {
  const ts = new Date('2026-05-31T10:00:00.000Z');
  const r = emailDedupKey(undefined, 'f@e.com', 't@e.com', 'sub', ts);
  assert.ok(r.key.includes('inbound-fallback:'), `expected "inbound-fallback:" in key, got: ${r.key}`);
  assert.equal(r.isFallback, true, 'should be fallback');
});

await test('TC6c: angle brackets stripped — "<id@domain>" matches "id@domain"', () => {
  const ts = new Date('2026-05-31T10:00:00.000Z');
  const withBrackets    = emailDedupKey('<unique-id@domain.com>', 'f@e.com', 't@e.com', 'sub', ts);
  const withoutBrackets = emailDedupKey('unique-id@domain.com',  'f@e.com', 't@e.com', 'sub', ts);
  assert.equal(withBrackets.key, withoutBrackets.key, 'angle brackets must be stripped for key stability');
});

await test('TC6d: primary key contains "replay:email:inbound-msg:" prefix', () => {
  const ts = new Date('2026-05-31T10:00:00.000Z');
  const r = emailDedupKey('<someid@mail.com>', 'f@e.com', 't@e.com', 'sub', ts);
  assert.ok(r.key.includes('replay:email:inbound-msg:'), `expected "replay:email:inbound-msg:" in key, got: ${r.key}`);
});

// ── Teardown ──────────────────────────────────────────────────────────────────
__setEmailWebhookRedis(null);
await stopTestMongo();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
