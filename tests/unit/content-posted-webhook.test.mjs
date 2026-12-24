// Unit tests for the content-posted webhook router.
//
// Run with:
//   tsc && node tests/unit/content-posted-webhook.test.mjs
//
// Proves the security floor of the O4 ingest endpoint:
//   1. Valid HMAC-SHA256 over the RAW body → 200 { ok:true, enqueued } AND the
//      `content-posted` queue gets { posts, delivery_id } (verified via an enqueue
//      spy — the producer path, swapped for a capture in tests).
//   2. RAW-BYTES, NOT RE-SERIALIZED (the load-bearing proof): sign a raw body whose
//      JSON.stringify(JSON.parse(body)) DIFFERS (extra whitespace + reordered keys),
//      send those exact bytes, and assert it STILL verifies → proves the digest is
//      over req.rawBody, not JSON.stringify(req.body). (Hashing the re-serialized
//      object would fail this test.)
//   3. Tampered body / wrong signature / missing header → 200-dropped, NOT enqueued.
//   4. Missing CONTENT_POSTED_WEBHOOK_SECRET → 200-dropped (skipped:'no_secret'),
//      NOT enqueued (fail-closed — never silently accepts).
//
// Mock mode, self-provisioning env, no Mongo/Redis/BullMQ. enqueue is captured via
// the router's __setEnqueue test seam; DISABLE_QUEUE=1 is a belt-and-suspenders
// guard so no real queue is ever touched.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

// Env stubs BEFORE any module that calls env(). The secret is set up-front so the
// first env() call (at request time) sees it; the missing-secret test toggles it
// + clears the env cache.
process.env.MONGODB_URI                   ??= 'mongodb://stub/';
process.env.MONGODB_DB_NAME               ??= 'acme-test';
process.env.REDIS_URL                     ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN            ??= 'test-token';
process.env.AGENT_ENV                     ??= 'local';
process.env.AI_PROVIDER_MODE              ??= 'mock';
process.env.DRY_RUN                       ??= 'true';
process.env.DISABLE_QUEUE                  = '1';
const SECRET = 'cp-secret-32chars-aaaaaaaaaaaaaaaaaa';
process.env.CONTENT_POSTED_WEBHOOK_SECRET  = SECRET;

const { createContentPostedRouter, __setEnqueue } = await import('../../dist/webhooks/content-posted.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

// Capture every enqueue the router makes (instead of hitting BullMQ).
let enqueueCalls = [];
const enqueueSpy = async (name, payload, opts) => {
  enqueueCalls.push({ name, payload, opts });
  return 'spy-job-id';
};
__setEnqueue(enqueueSpy);

let passed = 0;
let failed = 0;

async function test(name, fn) {
  enqueueCalls = []; // reset spy per test
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

// Express router invocation helper (mirrors tests/unit/instagram-webhook.test.mjs).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code, raw) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code, raw });
      }
    };
    const res = {
      _code: 200,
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

// Sign an EXACT raw string (not a re-serialized object) → { raw Buffer, sha256 sig }.
function sign(rawString, secret) {
  const raw = Buffer.from(rawString, 'utf8');
  const hex = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig: `sha256=${hex}` };
}

const router = createContentPostedRouter();

// ============================================================
// Section 1 — valid signature → accept + enqueue { posts, delivery_id }
// ============================================================
console.log('\nSection 1 — valid HMAC over raw body → accept + enqueue');

await test('correct sha256 over raw body → 200 ok:true + enqueued count', async () => {
  const obj = {
    delivery_id: 'del-1',
    posts: [
      { content_id: 'c1', platform: 'instagram', platform_post_id: 'ig_1', cta_token: 'tok_c1' },
      { content_id: 'c2', platform: 'instagram', platform_post_id: 'ig_2' },
    ],
  };
  const rawString = JSON.stringify(obj);
  const { raw, sig } = sign(rawString, SECRET);
  const resp = await callRouter(router, {
    body: obj,                 // what express.json would hand us (parsed)
    rawBody: raw,              // exact bytes the verify hook captured
    headers: { 'x-contentstudio-signature': sig },
  });
  assert.equal(resp.code, 200, `expected 200 got ${resp.code}`);
  assert.equal(resp.body?.ok, true);
  assert.equal(resp.body?.enqueued, 2, 'must report 2 posts enqueued');
});

await test('enqueue happened ONCE with { posts, delivery_id } on the content-posted queue', async () => {
  const obj = {
    delivery_id: 'del-xyz',
    posts: [{ content_id: 'c9', platform: 'whatsapp', platform_post_id: 'wa_9' }],
  };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  await callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-contentstudio-signature': sig },
  });
  assert.equal(enqueueCalls.length, 1, 'exactly one enqueue');
  assert.equal(enqueueCalls[0].name, 'content-posted', 'enqueued to the content-posted queue');
  assert.equal(enqueueCalls[0].payload.delivery_id, 'del-xyz', 'delivery_id passed through');
  assert.ok(Array.isArray(enqueueCalls[0].payload.posts), 'posts is an array');
  assert.equal(enqueueCalls[0].payload.posts.length, 1);
  assert.equal(enqueueCalls[0].payload.posts[0].content_id, 'c9', 'posts passed through verbatim');
  assert.match(enqueueCalls[0].opts.jobId, /^webhook:[a-f0-9]{64}:job$/, 'stable BullMQ-safe job id');
});

// ============================================================
// Section 2 — RAW-BYTES proof (the load-bearing test)
// ============================================================
console.log('\nSection 2 — digest is over the RAW bytes, NOT JSON.stringify(req.body)');

await test('raw body that differs from its re-serialization STILL verifies', async () => {
  // Insignificant whitespace + reordered keys → re-serialization is NOT byte-equal.
  const rawString =
    '{  "posts" : [ { "platform":"instagram" , "content_id":"cZ" , "platform_post_id":"ig_z" } ] ,  "delivery_id" : "del-raw"  }';
  // Guard: prove the premise — re-serialized form is genuinely different bytes.
  assert.notEqual(
    JSON.stringify(JSON.parse(rawString)),
    rawString,
    'test premise: raw body must differ from its re-serialization',
  );
  const { raw, sig } = sign(rawString, SECRET);
  const resp = await callRouter(router, {
    body: JSON.parse(rawString), // express would parse the raw bytes to this object
    rawBody: raw,                // but the HMAC must be checked against THESE bytes
    headers: { 'x-contentstudio-signature': sig },
  });
  // If the router hashed JSON.stringify(req.body) the digest would be over the
  // re-serialized (different) bytes → mismatch → skipped:'bad_signature'.
  assert.equal(resp.body?.skipped, undefined, 'must NOT be dropped — raw-byte digest matches');
  assert.equal(resp.body?.enqueued, 1, 'verified off raw bytes → enqueued');
  assert.equal(enqueueCalls.length, 1, 'enqueued exactly once');
  assert.equal(enqueueCalls[0].payload.delivery_id, 'del-raw');
});

// ============================================================
// Section 3 — tampered / wrong / missing signature → 200-drop, NOT enqueued
// ============================================================
console.log('\nSection 3 — tampered / bad / missing signature → 200-drop, not enqueued');

await test('body bytes altered after signing → skipped:bad_signature, not enqueued', async () => {
  const original = { posts: [{ content_id: 'c3', platform: 'instagram', platform_post_id: 'ig_3' }] };
  const { sig } = sign(JSON.stringify(original), SECRET);
  // Attacker swaps the body AFTER we signed the original.
  const tampered = { posts: [{ content_id: 'EVIL', platform: 'instagram', platform_post_id: 'ig_evil' }] };
  const tamperedRaw = Buffer.from(JSON.stringify(tampered), 'utf8');
  const resp = await callRouter(router, {
    body: tampered,
    rawBody: tamperedRaw,        // bytes ≠ what `sig` covers
    headers: { 'x-contentstudio-signature': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature');
  assert.equal(enqueueCalls.length, 0, 'tampered body must NOT be enqueued');
});

await test('wrong signature value → skipped:bad_signature, not enqueued', async () => {
  const obj = { posts: [{ content_id: 'c4', platform: 'instagram', platform_post_id: 'ig_4' }] };
  const resp = await callRouter(router, {
    body: obj,
    rawBody: Buffer.from(JSON.stringify(obj), 'utf8'),
    headers: { 'x-contentstudio-signature': 'sha256=0000000000000000' },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature');
  assert.equal(enqueueCalls.length, 0);
});

await test('missing signature header → skipped:bad_signature, not enqueued', async () => {
  const obj = { posts: [{ content_id: 'c5', platform: 'instagram', platform_post_id: 'ig_5' }] };
  const resp = await callRouter(router, {
    body: obj,
    rawBody: Buffer.from(JSON.stringify(obj), 'utf8'),
    headers: {}, // no signature header at all
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature');
  assert.equal(enqueueCalls.length, 0);
});

await test('wrong algo prefix (md5=) → skipped:bad_signature, not enqueued', async () => {
  const obj = { posts: [{ content_id: 'c6', platform: 'instagram', platform_post_id: 'ig_6' }] };
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const hex = createHmac('sha256', SECRET).update(raw).digest('hex');
  const resp = await callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-contentstudio-signature': `md5=${hex}` }, // right digest, wrong algo label
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature', 'algo must be sha256');
  assert.equal(enqueueCalls.length, 0);
});

// ============================================================
// Section 4 — malformed verified deliveries enter the retained BullMQ DLQ path
// ============================================================
console.log('\nSection 4 — light validation (posts must be a non-empty array)');

await test('valid sig but empty posts[] → durably enqueued as a rejected delivery', async () => {
  const obj = { delivery_id: 'del-empty', posts: [] };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-contentstudio-signature': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.rejected, true);
  assert.equal(enqueueCalls.length, 1);
  assert.equal(enqueueCalls[0].payload.rejection_reason, 'posts_missing_or_empty');
});

await test('valid sig but posts not an array → durably enqueued as a rejected delivery', async () => {
  const obj = { posts: 'not-an-array' };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-contentstudio-signature': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.rejected, true);
  assert.equal(enqueueCalls.length, 1);
});

await test('queue acceptance failure → 503 so the social poster can retry', async () => {
  __setEnqueue(async () => { throw new Error('redis unavailable'); });
  try {
    const obj = { delivery_id: 'del-retry', posts: [{ content_id: 'c-retry', platform: 'instagram' }] };
    const { raw, sig } = sign(JSON.stringify(obj), SECRET);
    const resp = await callRouter(router, {
      body: obj,
      rawBody: raw,
      headers: { 'x-contentstudio-signature': sig },
    });
    assert.equal(resp.code, 503);
    assert.equal(resp.body?.error, 'durable_acceptance_failed');
  } finally {
    __setEnqueue(enqueueSpy);
  }
});

// ============================================================
// Section 5 — fail-closed: missing secret → 200-drop, not enqueued
// ============================================================
console.log('\nSection 5 — fail-closed on missing secret');

await test('no CONTENT_POSTED_WEBHOOK_SECRET → skipped:no_secret, not enqueued', async () => {
  const saved = process.env.CONTENT_POSTED_WEBHOOK_SECRET;
  delete process.env.CONTENT_POSTED_WEBHOOK_SECRET;
  clearEnvCache(); // force env() to re-read process.env without the secret
  try {
    const obj = { posts: [{ content_id: 'c7', platform: 'instagram', platform_post_id: 'ig_7' }] };
    // Sign with the (now-unset) secret value — irrelevant, the router never reaches
    // verification because the secret is missing (fail-closed BEFORE the HMAC check).
    const { raw, sig } = sign(JSON.stringify(obj), saved);
    const resp = await callRouter(router, {
      body: obj,
      rawBody: raw,
      headers: { 'x-contentstudio-signature': sig },
    });
    assert.equal(resp.code, 200);
    assert.equal(resp.body?.skipped, 'no_secret', 'missing secret must 200-drop, never accept');
    assert.equal(enqueueCalls.length, 0, 'missing secret must NOT enqueue');
  } finally {
    process.env.CONTENT_POSTED_WEBHOOK_SECRET = saved;
    clearEnvCache();
  }
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
