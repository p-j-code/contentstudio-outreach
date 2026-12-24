// Unit tests for the Instagram webhook router.
//
// Run with:
//   tsc && node tests/unit/instagram-webhook.test.mjs
//
// Sections:
//   1. GET handshake verification (token match / mismatch)
//   2. POST without app secret → skipped
//   3. POST with bad HMAC signature → skipped
//   4. POST with valid signature → events parsed
//   5. Echo suppression (is_echo: true) — critical to prevent infinite loops
//   6. Story mention / story reply mapping
//   7. Reaction / read / postback → signals (not inbound)
//
// Mongo and Redis are stubbed; enqueue is disabled via DISABLE_QUEUE=1.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

// Env stubs BEFORE any module that calls env()
process.env.MONGODB_URI         ??= 'mongodb://stub/';
process.env.REDIS_URL           ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN  ??= 'test-token';
process.env.AGENT_ENV           ??= 'local';
process.env.AI_PROVIDER_MODE    ??= 'mock';
process.env.DISABLE_QUEUE        = '1';
process.env.INSTAGRAM_APP_SECRET = 'test-secret-32chars-aaaaaaaaaaaaaaaaa';
process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN = 'verify-token-abc';

// This test used to run with NO Mongo connection at all, relying on the POST
// handler swallowing every DB error and returning 200 regardless ("the
// individual Mongo errors aren't the point"). That is no longer true: the
// handler now returns 503 on a processing failure so the provider RETRIES
// instead of the inbound being silently lost. Under the old setup a valid
// message therefore 503'd, and the event-parsing/counting assertions below —
// which are what this file is actually for — failed for a reason unrelated to
// what they test.
//
// So give it a real in-memory Mongo. The handler's dedup lookups now succeed,
// the success path is genuinely exercised, and a future regression in parsing
// shows up as a parsing failure rather than as a swallowed DB error.
const { startTestMongo, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();

const { createInstagramWebhookRouter, __setWebhookRedis } = await import('../../dist/webhooks/instagram.js');

// inject an in-memory Redis via the existing test seam so the
// replay-dedup path is hermetic. Without this, getRedis() falls through to
// bullmqConnection() → a real ioredis at REDIS_URL (redis://stub/ in a bare
// shell); its buffered .set() never resolves, the POST handler's await hangs,
// and the whole test stalls until killed (the BR-3 symptom). The fake mirrors
// Redis SET … NX semantics so dedup behaves correctly and the process exits
// cleanly. A real Redis (operator's REDIS_URL) is NOT consulted.
const _seen = new Set();
__setWebhookRedis({
  async set(key, _val, _exFlag, _ttl, mode) {
    if (mode === 'NX' && _seen.has(key)) return null; // replay → not first-seen
    _seen.add(key);
    return 'OK';
  },
});

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

// Express router invocation helper (same pattern as tests/unit/email-adapter.test.mjs).
function callRouter(router, reqOpts, expectedCode = 200) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code, raw) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code, raw });
      }
    };
    const res = {
      _code: expectedCode,
      _raw: null,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code, null); return this; },
      send(raw) { done(null, this._code, raw); return this; },
      sendStatus(code) { done(null, code, null); return this; },
    };
    const req = {
      method: 'POST',
      url: '/',
      path: '/',
      headers: {},
      query: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done(null, 404, null);
    });
    setTimeout(() => {
      if (!resolved) reject(new Error('Router handler timed out after 8s'));
    }, 8000);
  });
}

function signBody(body, secret) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const hex = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig: `sha256=${hex}` };
}

const router = createInstagramWebhookRouter();

// ============================================================
// Section 1 — GET handshake
// ============================================================
console.log('\nSection 1 — GET handshake verification');

await test('GET with correct token echoes challenge', async () => {
  const resp = await callRouter(router, {
    method: 'GET',
    url: '/',
    query: {
      'hub.mode': 'subscribe',
      'hub.verify_token': 'verify-token-abc',
      'hub.challenge': '1234567890',
    },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.raw, '1234567890', 'must echo challenge string');
});

await test('GET with wrong token returns 403', async () => {
  const resp = await callRouter(router, {
    method: 'GET',
    url: '/',
    query: {
      'hub.mode': 'subscribe',
      'hub.verify_token': 'wrong-token',
      'hub.challenge': '1234',
    },
  });
  assert.equal(resp.code, 403);
});

await test('GET with no mode returns 403', async () => {
  const resp = await callRouter(router, {
    method: 'GET',
    url: '/',
    query: { 'hub.verify_token': 'verify-token-abc' },
  });
  assert.equal(resp.code, 403);
});

// ============================================================
// Section 2 — POST without app secret → skipped
// ============================================================
console.log('\nSection 2 — POST guard rails');

await test('POST with no app secret in env → skipped:no_app_secret', async () => {
  // Temporarily unset the secret and re-create a fresh router to pick it up.
  const saved = process.env.INSTAGRAM_APP_SECRET;
  delete process.env.INSTAGRAM_APP_SECRET;
  try {
    const r2 = createInstagramWebhookRouter();
    const resp = await callRouter(r2, {
      body: { object: 'instagram', entry: [] },
      headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
    });
    assert.equal(resp.code, 200);
    assert.equal(resp.body?.skipped, 'no_app_secret');
  } finally {
    process.env.INSTAGRAM_APP_SECRET = saved;
  }
});

await test('POST with bad signature → skipped:bad_signature', async () => {
  const resp = await callRouter(router, {
    body: { object: 'instagram', entry: [] },
    rawBody: Buffer.from(JSON.stringify({ object: 'instagram', entry: [] })),
    headers: { 'x-hub-signature-256': 'sha256=0000000000000000' },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature');
});

await test('POST with non-instagram object → skipped:wrong_object', async () => {
  const body = { object: 'whatsapp_business_account', entry: [] };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'wrong_object');
});

// ============================================================
// Section 3 — POST with valid HMAC + valid IG payload
// We cannot exercise the full Mongo path here (stubbed), but we CAN confirm
// the router returns 200 and counts events without throwing. The handler
// uses Lead.findOne / Message.findOne / enqueue — with DISABLE_QUEUE=1
// enqueue is a no-op, and Lead/Message lookups against a stubbed Mongo
// throw. The webhook catches those errors and continues.
// ============================================================
console.log('\nSection 3 — POST with valid HMAC');

await test('valid IG message → handler returns 200 ok:true', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',  // our IG account
      time: Date.now(),
      messaging: [{
        sender: { id: '0000010149' },
        recipient: { id: '17841400000000000' },
        timestamp: Date.now(),
        message: { mid: 'mid.MSG_A', text: 'Hi from a real lead' },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200, `expected 200 got ${resp.code}`);
  assert.equal(resp.body?.ok, true);
  // With Mongo stubbed, Lead.findOne throws; the handler catches and
  // increments inbound count to 0. We at least confirm the handler didn't
  // 500. ok:true is the contract.
});

await test('payload with entry[].messaging[] (NOT changes[]) is parsed', async () => {
  // This test confirms we picked the right field name. If the handler reads
  // `entry[].changes[]` (WhatsApp's shape) it'll see no events and skip.
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      time: Date.now(),
      // Deliberately use 'changes' instead of 'messaging' — handler should
      // ignore this entirely (changes is not the right field for IG DMs).
      changes: [{
        field: 'messages',
        value: { messages: [{ id: 'wrong', text: { body: 'no' } }] },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.inbound, 0, 'entry.changes[] must not be parsed as IG inbound');
});

// ============================================================
// Section 4 — Echo suppression (critical)
// ============================================================
console.log('\nSection 4 — echo suppression');

await test('is_echo:true is NOT enqueued (loop prevention)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      time: Date.now(),
      messaging: [{
        sender: { id: '17841400000000000' },   // we sent it
        recipient: { id: '0000010149' },        // to the lead
        timestamp: Date.now(),
        message: {
          mid: 'mid.ECHO_A',
          text: 'A message we sent',
          is_echo: true,                         // ← THE flag
        },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.inbound, 0, 'echoes must never count as inbound');
  assert.equal(resp.body?.signals, 0);
});

await test('event without sender.id is skipped silently', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      messaging: [{
        recipient: { id: '17841400000000000' },
        timestamp: Date.now(),
        message: { mid: 'mid.NO_SENDER', text: 'orphan' },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.inbound, 0);
});

// ============================================================
// Section 5 — Engagement signals (not inbound)
// ============================================================
console.log('\nSection 5 — reactions / postbacks / reads');

await test('reaction event is parsed and counted (not inbound)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      messaging: [{
        sender: { id: '0000010149' },
        recipient: { id: '17841400000000000' },
        timestamp: Date.now(),
        reaction: { mid: 'mid.OUR_OUTBOUND', action: 'react', emoji: '❤️' },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  // Lead.findOne against stub Mongo throws → handler catches, signal count
  // stays at 0. The important assertion is: it never gets classified as
  // an inbound message.
  assert.equal(resp.body?.inbound, 0, 'reactions must never be inbound');
});

await test('postback event is parsed and counted (not inbound)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      messaging: [{
        sender: { id: '0000010149' },
        recipient: { id: '17841400000000000' },
        timestamp: Date.now(),
        postback: { mid: 'mid.X', payload: 'BOOK_DEMO', title: 'Book a demo' },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.inbound, 0);
});

await test('read receipt is parsed and counted (not inbound)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: '17841400000000000',
      messaging: [{
        sender: { id: '0000010149' },
        recipient: { id: '17841400000000000' },
        timestamp: Date.now(),
        read: { mid: 'mid.X' },
      }],
    }],
  };
  const { raw, sig } = signBody(body, 'test-secret-32chars-aaaaaaaaaaaaaaaaa');
  const resp = await callRouter(router, {
    body,
    rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.inbound, 0);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
