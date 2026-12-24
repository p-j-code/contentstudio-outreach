/**
 * tests/unit/resend-dedup.test.mjs
 * Fix: resend-events webhook — dedup on svix-id before the
 * event-type branch.
 *
 * Svix (Resend's webhook signer) redelivers at-least-once. The hard-bounce/
 * complaint paths are already idempotent ($set/upsert), but the soft-bounce
 * path uses `$inc: {soft_bounce_count: 1}` — atomic (safe under concurrent
 * calls) but NOT idempotent (safe under repeated/redelivered calls). Without
 * a dedup gate, a redelivered soft-bounce event inflates the counter and can
 * hit SOFT_BOUNCE_SUPPRESS_THRESHOLD (3) on fewer than 3 real distinct
 * bounces.
 *
 * Run:
 *   tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/resend-dedup.test.mjs
 *
 * Tests:
 *   TC1 — Identical signed payload+headers POSTed twice (soft bounce) →
 *         soft_bounce_count increments exactly once, not twice
 *   TC2 — Hard-bounce redelivery is a clean no-op: second delivery
 *         short-circuits with skipped=duplicate before the event-type
 *         branch, and exactly one EmailSuppression row is written
 *   TC3 — Different svix-id values are not cross-blocked
 *   TC4 — Redis error fails open (event still processed, not dropped)
 */

import assert from 'node:assert/strict';

// Env stubs — must be set BEFORE any module that calls env() is imported.
process.env.MONGODB_URI            ??= 'mongodb://localhost:27017/test-resend-dedup';
process.env.REDIS_URL              ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN     ??= 'test-token';
process.env.AI_PROVIDER_MODE        = 'mock';
process.env.AGENT_ENV               = 'local';
process.env.DISABLE_QUEUE           = '1';
process.env.DISABLE_TELEGRAM_SEND  ??= '1';
process.env.REDIS_KEY_PREFIX       ??= 'contentstudio:agent:';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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
 * Drive an Express Router without a real HTTP server.
 * Mirrors the helper in tests/unit/email-inbound-dedup.test.mjs / tests/unit/inbound-dedup.test.mjs.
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

/**
 * In-memory Redis stub. Supports both the GET (peek) + SET (mark)
 * pair the handler now uses, and the legacy SET-NX shape for any other caller.
 */
function makeMockRedis() {
  const store = new Map();
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, val, _ex, _ttl, nx) {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, val);
      return 'OK';
    },
    async del(key) { return store.delete(key) ? 1 : 0; },
    clear() { store.clear(); },
  };
}

/** Redis stub that always throws. */
function makeThrowingRedis() {
  return {
    async get() { throw new Error('Redis connection refused'); },
    async set() { throw new Error('Redis connection refused'); },
    async del() { throw new Error('Redis connection refused'); },
  };
}

const WEBHOOK_SECRET = 'whsec_' + Buffer.from('resend-dedup-secret').toString('base64');
process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;

// ── Boot MongoDB ─────────────────────────────────────────────────────────
await startTestMongo();
await clearTestDb();

const { createResendEventsRouter, __setResendWebhookRedis } = await import('../../dist/webhooks/resend-events.js');
const { Webhook } = await import('../../node_modules/svix/dist/webhook.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { EmailSuppression } = await import('../../dist/db/models/email-suppression.js');

function signAndBuild(svixId, payloadObj) {
  const payload = JSON.stringify(payloadObj);
  const wh = new Webhook(WEBHOOK_SECRET);
  const ts = new Date();
  const sig = wh.sign(svixId, ts, payload);
  return {
    body: payloadObj,
    rawBody: Buffer.from(payload, 'utf8'),
    headers: {
      'svix-id': svixId,
      'svix-timestamp': String(Math.floor(ts.getTime() / 1000)),
      'svix-signature': sig,
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — Identical soft-bounce redelivery (same svix-id) deduped
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — Redelivered soft-bounce (same svix-id) increments counter exactly once');

const mockRedis = makeMockRedis();
__setResendWebhookRedis(mockRedis);
const router = createResendEventsRouter();

const SOFT_EMAIL = 'soft-dedup-test@smoke.test';
const softLead = await Lead.create({
  source: 'mock',
  business_name: 'Soft Dedup Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: SOFT_EMAIL, verified: true, unsubscribed: false } },
});

const SOFT_SVIX_ID = 'msg_soft_bounce_redelivery_001';
const softPayload = { type: 'email.bounced', data: { to: [SOFT_EMAIL], email_id: 'soft-1', bounce: { type: 'soft' } } };

await test('TC1a: first delivery → 200, ok:true, soft_bounce_count=1', async () => {
  const resp = await callRouter(router, signAndBuild(SOFT_SVIX_ID, softPayload));
  assert.equal(resp.code, 200, `expected 200, got ${resp.code}`);
  assert.equal(resp.body?.ok, true, `expected ok:true, got ${JSON.stringify(resp.body)}`);
  const updated = await Lead.findById(softLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 1, `expected 1, got ${updated.channels?.email?.soft_bounce_count}`);
});

await test('TC1b: SAME svix-id redelivered → skipped=duplicate, counter STILL 1 (not 2)', async () => {
  const resp = await callRouter(router, signAndBuild(SOFT_SVIX_ID, softPayload));
  assert.equal(resp.code, 200, `expected 200, got ${resp.code}`);
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
  const updated = await Lead.findById(softLead._id).lean();
  assert.equal(
    updated.channels?.email?.soft_bounce_count, 1,
    `redelivery must NOT inflate the counter — expected 1, got ${updated.channels?.email?.soft_bounce_count}`,
  );
});

await test('TC1c: a THIRD redelivery of the same svix-id is also a no-op', async () => {
  const resp = await callRouter(router, signAndBuild(SOFT_SVIX_ID, softPayload));
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
  const updated = await Lead.findById(softLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 1, `expected 1, got ${updated.channels?.email?.soft_bounce_count}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — Hard-bounce redelivery is a clean no-op
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — Hard-bounce redelivery short-circuits before the event-type branch');
mockRedis.clear();

const HARD_EMAIL = 'hard-dedup-test@smoke.test';
const hardLead = await Lead.create({
  source: 'mock',
  business_name: 'Hard Dedup Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: HARD_EMAIL, verified: true, unsubscribed: false } },
});
const HARD_SVIX_ID = 'msg_hard_bounce_redelivery_001';
const hardPayload = { type: 'email.bounced', data: { to: [HARD_EMAIL], email_id: 'hard-1' } };

await test('TC2a: first delivery → verified=false, unsubscribed=true, do_not_contact', async () => {
  const resp = await callRouter(router, signAndBuild(HARD_SVIX_ID, hardPayload));
  assert.equal(resp.body?.ok, true, `expected ok:true, got ${JSON.stringify(resp.body)}`);
  const updated = await Lead.findById(hardLead._id).lean();
  assert.equal(updated.channels?.email?.verified, false);
  assert.equal(updated.pipeline_stage, 'do_not_contact');
});

await test('TC2b: redelivery of same svix-id → skipped=duplicate (no-op)', async () => {
  const resp = await callRouter(router, signAndBuild(HARD_SVIX_ID, hardPayload));
  assert.equal(resp.body?.skipped, 'duplicate', `expected skipped=duplicate, got ${JSON.stringify(resp.body)}`);
  const updated = await Lead.findById(hardLead._id).lean();
  assert.equal(updated.channels?.email?.verified, false);
  assert.equal(updated.pipeline_stage, 'do_not_contact');
});

await test('TC2c: exactly one EmailSuppression row exists for the hard-bounced address', async () => {
  const count = await EmailSuppression.countDocuments({ address: HARD_EMAIL });
  assert.equal(count, 1, `expected exactly 1 suppression row, got ${count}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — Different svix-id values are NOT cross-blocked
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — Distinct svix-id events both process (not cross-blocked)');
mockRedis.clear();

const MULTI_EMAIL = 'multi-svix-test@smoke.test';
const multiLead = await Lead.create({
  source: 'mock',
  business_name: 'Multi Svix Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: MULTI_EMAIL, verified: true, unsubscribed: false } },
});
const multiPayload = { type: 'email.bounced', data: { to: [MULTI_EMAIL], email_id: 'multi', bounce: { type: 'soft' } } };

await test('TC3a: event A (distinct svix-id) processes → soft_bounce_count=1', async () => {
  const resp = await callRouter(router, signAndBuild('msg_multi_svix_A', multiPayload));
  assert.equal(resp.body?.ok, true);
  assert.notEqual(resp.body?.skipped, 'duplicate');
  const updated = await Lead.findById(multiLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 1);
});

await test('TC3b: event B (another distinct svix-id) also processes → soft_bounce_count=2', async () => {
  const resp = await callRouter(router, signAndBuild('msg_multi_svix_B', multiPayload));
  assert.equal(resp.body?.ok, true);
  assert.notEqual(resp.body?.skipped, 'duplicate');
  const updated = await Lead.findById(multiLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 2, `expected 2, got ${updated.channels?.email?.soft_bounce_count}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC4 — Redis error fails closed with retryable status (no unsafe double $inc)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC4 — Redis lease error requests redelivery without mutating state');

__setResendWebhookRedis(makeThrowingRedis());
const throwingRouter = createResendEventsRouter();

const FAILOPEN_EMAIL = 'failopen-dedup-test@smoke.test';
const failopenLead = await Lead.create({
  source: 'mock',
  business_name: 'Fail Open Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: FAILOPEN_EMAIL, verified: true, unsubscribed: false } },
});
const failopenPayload = { type: 'email.bounced', data: { to: [FAILOPEN_EMAIL], email_id: 'failopen', bounce: { type: 'soft' } } };

await test('TC4: Redis lease unavailable → 503 and counter remains unchanged', async () => {
  const resp = await callRouter(throwingRouter, signAndBuild('msg_failopen_001', failopenPayload));
  assert.equal(resp.code, 503, `expected 503, got ${resp.code}`);
  assert.equal(resp.body?.error, 'dedup_unavailable');
  const updated = await Lead.findById(failopenLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count ?? 0, 0);
});

// ── Teardown ──────────────────────────────────────────────────────────────
__setResendWebhookRedis(null);
delete process.env.RESEND_WEBHOOK_SECRET;
await stopTestMongo();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
