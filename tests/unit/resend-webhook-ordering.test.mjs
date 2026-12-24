/**
 * tests/unit/resend-webhook-ordering.test.mjs
 * resend-events.ts ordering + config-keyed threshold + brand scope.
 *
 * Before this phase, the svix-id dedup marker was written BEFORE the event
 * was processed, and the processing try/catch ALWAYS returned 200 ("Always
 * 200 so Resend doesn't retry") even on an internal error — so a Mongo write
 * failure mid-processing was silently swallowed: the event counted as
 * "consumed" and Svix never redelivered it, permanently losing it.
 *
 * This file proves the fix:
 *   TC1 — signature/header verification is unchanged (no regression)
 *   TC2 — a processing failure returns non-2xx AND does NOT mark the svix-id
 *         consumed; a redelivery of the same event reprocesses (not skipped
 *         as a duplicate) and succeeds once the simulated failure is removed
 *   TC3 — a genuinely successful event is marked consumed only once
 *         processing has fully completed
 *   TC4 — the soft-bounce suppression threshold is read from config, not a
 *         hardcoded constant
 *   TC5 — the bounce-event lead lookup is scoped to the event's brand
 *
 * Run:
 *   tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/resend-webhook-ordering.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI            ??= 'mongodb://localhost:27017/test-resend-webhook-ordering';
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

/** Drive an Express Router without a real HTTP server (mirrors tests/unit/resend-dedup.test.mjs). */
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

/** In-memory Redis stub supporting the GET (peek) + SET (mark) pair the new ordering uses. */
function makeMockRedis() {
  const store = new Map();
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, val, _ex, _ttl, mode) {
      if (mode === 'NX' && store.has(key)) return null;
      store.set(key, val);
      return 'OK';
    },
    async del(key) { return store.delete(key) ? 1 : 0; },
    has(key) { return store.has(key); },
    clear() { store.clear(); },
  };
}

const WEBHOOK_SECRET = 'whsec_' + Buffer.from('r152-resend-ordering-secret').toString('base64');
process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;

await startTestMongo();
await clearTestDb();

const { createResendEventsRouter, __setResendWebhookRedis } = await import('../../dist/webhooks/resend-events.js');
const { Webhook } = await import('../../node_modules/svix/dist/webhook.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { EmailSuppression } = await import('../../dist/db/models/email-suppression.js');
const { config } = await import('../../dist/config/loader.js');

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
// TC1 — signature/header verification unchanged (no regression)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — Signature/header checks reject bad/missing signatures with the same status codes as today');

const mockRedis = makeMockRedis();
__setResendWebhookRedis(mockRedis);
const router = createResendEventsRouter();

await test('TC1a: missing svix headers → 400 missing_svix_headers', async () => {
  const resp = await callRouter(router, {
    body: { type: 'email.bounced', data: { to: ['x@y.com'] } },
    rawBody: Buffer.from('{}'),
    headers: {},
  });
  assert.equal(resp.code, 400, `expected 400, got ${resp.code}`);
  assert.equal(resp.body?.error, 'missing_svix_headers');
});

await test('TC1b: invalid signature → 400 invalid_signature', async () => {
  const resp = await callRouter(router, {
    body: { type: 'email.bounced', data: { to: ['x@y.com'] } },
    rawBody: Buffer.from(JSON.stringify({ type: 'email.bounced', data: { to: ['x@y.com'] } })),
    headers: {
      'svix-id': 'msg_bad_sig',
      'svix-timestamp': String(Math.floor(Date.now() / 1000)),
      'svix-signature': 'v1,not-a-real-signature==',
    },
  });
  assert.equal(resp.code, 400, `expected 400, got ${resp.code}`);
  assert.equal(resp.body?.error, 'invalid_signature');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — processing failure → non-2xx, svix-id NOT marked consumed, redelivery
// reprocesses and succeeds once the failure is removed
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — A processing throw is not silently swallowed into 200');

const FAIL_EMAIL = 'processing-fail-test@smoke.test';
const FAIL_SVIX_ID = 'msg_processing_fail_001';
const failPayload = { type: 'email.bounced', data: { to: [FAIL_EMAIL], email_id: 'fail-1' } };
const failDedupKey = `${process.env.REDIS_KEY_PREFIX}replay:resend:event:${FAIL_SVIX_ID}`;

// Simulate a Mongo write failure inside the hard-bounce "no lead found" branch
// (the first DB write the handler makes) by monkeypatching EmailSuppression.updateOne.
const originalUpdateOne = EmailSuppression.updateOne.bind(EmailSuppression);
let throwOnNextUpdate = true;
EmailSuppression.updateOne = function patchedUpdateOne(...args) {
  if (throwOnNextUpdate) {
    throwOnNextUpdate = false;
    return Promise.reject(new Error('Simulated Mongo write failure'));
  }
  return originalUpdateOne(...args);
};

await test('TC2a: simulated processing failure → non-2xx response', async () => {
  const resp = await callRouter(router, signAndBuild(FAIL_SVIX_ID, failPayload));
  assert.ok(resp.code >= 500, `expected a non-2xx (5xx) response, got ${resp.code}`);
  assert.equal(resp.body?.ok, false);
});

await test('TC2b: after the failure, svix-id is NOT marked consumed', async () => {
  assert.equal(mockRedis.has(failDedupKey), false, 'dedup key must not exist after a failed processing attempt');
});

await test('TC2c: no EmailSuppression row was written by the failed attempt', async () => {
  const count = await EmailSuppression.countDocuments({ address: FAIL_EMAIL });
  assert.equal(count, 0, 'a failed processing attempt must not have partially written state');
});

await test('TC2d: redelivery of the SAME svix-id reprocesses (not skipped as duplicate) and succeeds', async () => {
  // The simulated failure only fires once (throwOnNextUpdate is now false) — this
  // redelivery hits the real EmailSuppression.updateOne and succeeds.
  const resp = await callRouter(router, signAndBuild(FAIL_SVIX_ID, failPayload));
  assert.equal(resp.code, 200, `expected 200, got ${resp.code}`);
  assert.notEqual(resp.body?.skipped, 'duplicate', 'a redelivery after a failed attempt must be reprocessed, not skipped');
  const count = await EmailSuppression.countDocuments({ address: FAIL_EMAIL });
  assert.equal(count, 1, 'the successful redelivery must have written the suppression row');
});

EmailSuppression.updateOne = originalUpdateOne;

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — a genuinely successful event is marked consumed only AFTER processing
// completes (no window where a failed/slow process still counts as deduped)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — Success marks consumed only after processing completes');

const SUCCESS_EMAIL = 'success-mark-test@smoke.test';
const SUCCESS_SVIX_ID = 'msg_success_mark_001';
const successPayload = { type: 'email.bounced', data: { to: [SUCCESS_EMAIL], email_id: 'success-1' } };
const successDedupKey = `${process.env.REDIS_KEY_PREFIX}replay:resend:event:${SUCCESS_SVIX_ID}`;

await test('TC3a: dedup key absent before the event is delivered', async () => {
  assert.equal(mockRedis.has(successDedupKey), false);
});

await test('TC3b: first delivery succeeds and marks the key consumed', async () => {
  const resp = await callRouter(router, signAndBuild(SUCCESS_SVIX_ID, successPayload));
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.ok, true);
  assert.equal(mockRedis.has(successDedupKey), true, 'dedup key must be set once processing succeeds');
});

await test('TC3c: a redelivery of the now-consumed svix-id is skipped as duplicate', async () => {
  const resp = await callRouter(router, signAndBuild(SUCCESS_SVIX_ID, successPayload));
  assert.equal(resp.body?.skipped, 'duplicate');
});

// A second failure proves the "mark only after full completion" property directly:
// re-fail the SAME already-processed-once scenario on a FRESH svix-id and confirm
// the marker is still absent post-failure (mirrors TC2b, different code path —
// the soft-bounce branch this time, exercised via Lead.findOneAndUpdate).
console.log('\nTC3(soft-bounce path) — failure in the soft-bounce branch also leaves no marker');

const SOFT_FAIL_EMAIL = 'soft-fail-mark-test@smoke.test';
await Lead.create({
  source: 'mock',
  business_name: 'Soft Fail Mark Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: SOFT_FAIL_EMAIL, verified: true, unsubscribed: false } },
});
const SOFT_FAIL_SVIX_ID = 'msg_soft_fail_mark_001';
const softFailPayload = { type: 'email.bounced', data: { to: [SOFT_FAIL_EMAIL], email_id: 'soft-fail-1', bounce: { type: 'soft' } } };
const softFailDedupKey = `${process.env.REDIS_KEY_PREFIX}replay:resend:event:${SOFT_FAIL_SVIX_ID}`;

const originalFindOneAndUpdate = Lead.findOneAndUpdate.bind(Lead);
let throwOnSoftUpdate = true;
Lead.findOneAndUpdate = function patchedFindOneAndUpdate(...args) {
  if (throwOnSoftUpdate) {
    throwOnSoftUpdate = false;
    return Promise.reject(new Error('Simulated Mongo write failure (soft bounce)'));
  }
  return originalFindOneAndUpdate(...args);
};

await test('TC3d: soft-bounce processing failure → non-2xx, not marked consumed', async () => {
  const resp = await callRouter(router, signAndBuild(SOFT_FAIL_SVIX_ID, softFailPayload));
  assert.ok(resp.code >= 500, `expected 5xx, got ${resp.code}`);
  assert.equal(mockRedis.has(softFailDedupKey), false);
});

Lead.findOneAndUpdate = originalFindOneAndUpdate;

await test('TC3e: redelivery after removing the failure succeeds and increments the real counter', async () => {
  const resp = await callRouter(router, signAndBuild(SOFT_FAIL_SVIX_ID, softFailPayload));
  assert.equal(resp.code, 200);
  const lead = await Lead.findOne({ 'channels.email.address': SOFT_FAIL_EMAIL }).lean();
  assert.equal(lead.channels?.email?.soft_bounce_count, 1, 'the failed first attempt must not have partially incremented the counter');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC4 — soft-bounce suppression threshold is config-keyed, not hardcoded
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC4 — Soft-bounce suppression threshold reads from config');

const THRESHOLD_EMAIL = 'threshold-config-test@smoke.test';
const thresholdLead = await Lead.create({
  source: 'mock',
  business_name: 'Threshold Config Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: THRESHOLD_EMAIL, verified: true, unsubscribed: false } },
});

// Lower the configured threshold to 2 (default is 3) — a lead should now be
// suppressed after its 2nd soft bounce instead of its 3rd.
config().__setAgentOverrideForTest({ outreach: { email: { soft_bounce_suppress_threshold: 2 } } });

const thresholdPayload = { type: 'email.bounced', data: { to: [THRESHOLD_EMAIL], email_id: 'threshold', bounce: { type: 'soft' } } };

await test('TC4a: 1st soft bounce (threshold=2) → not yet suppressed', async () => {
  const resp = await callRouter(router, signAndBuild('msg_threshold_1', thresholdPayload));
  assert.equal(resp.body?.ok, true);
  const updated = await Lead.findById(thresholdLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 1);
  assert.equal(updated.channels?.email?.unsubscribed, false);
});

await test('TC4b: 2nd soft bounce (threshold=2) → suppressed (unlike the default threshold=3)', async () => {
  const resp = await callRouter(router, signAndBuild('msg_threshold_2', thresholdPayload));
  assert.equal(resp.body?.ok, true);
  const updated = await Lead.findById(thresholdLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 2);
  assert.equal(updated.channels?.email?.unsubscribed, true, 'expected suppression at count=2 with the configured threshold of 2');
  assert.equal(updated.pipeline_stage, 'do_not_contact');
  const suppressionCount = await EmailSuppression.countDocuments({ address: THRESHOLD_EMAIL, source: 'soft_bounce_threshold' });
  assert.equal(suppressionCount, 1);
});

// Reset the override back to the default (3) for the remaining tests in this file.
config().__setAgentOverrideForTest({ outreach: { email: { soft_bounce_suppress_threshold: 3 } } });

const THRESHOLD_DEFAULT_EMAIL = 'threshold-default-test@smoke.test';
const defaultThresholdLead = await Lead.create({
  source: 'mock',
  business_name: 'Threshold Default Test Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: THRESHOLD_DEFAULT_EMAIL, verified: true, unsubscribed: false } },
});
const defaultThresholdPayload = { type: 'email.bounced', data: { to: [THRESHOLD_DEFAULT_EMAIL], email_id: 'threshold-default', bounce: { type: 'soft' } } };

await test('TC4c: with threshold restored to 3, a 2nd soft bounce does NOT suppress', async () => {
  await callRouter(router, signAndBuild('msg_threshold_default_1', defaultThresholdPayload));
  const resp = await callRouter(router, signAndBuild('msg_threshold_default_2', defaultThresholdPayload));
  assert.equal(resp.body?.ok, true);
  const updated = await Lead.findById(defaultThresholdLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 2);
  assert.equal(updated.channels?.email?.unsubscribed, false, 'threshold=3 must require a 3rd bounce to suppress');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC5 — bounce-event lead lookup is scoped to the event's brand
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC5 — Bounce lead lookup is brand-scoped');

const SHARED_EMAIL = 'shared-address-cross-brand@smoke.test';
const leadBrandA = await Lead.create({
  source: 'mock',
  brand: 'acme',
  business_name: 'Brand A Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: SHARED_EMAIL, verified: true, unsubscribed: false } },
});
const leadBrandB = await Lead.create({
  source: 'mock',
  brand: 'globex',
  business_name: 'Brand B Shop',
  pipeline_stage: 'touched',
  channels: { email: { address: SHARED_EMAIL, verified: true, unsubscribed: false } },
});

const brandScopedPayload = {
  type: 'email.bounced',
  data: {
    to: [SHARED_EMAIL],
    email_id: 'brand-scope-1',
    tags: [{ name: 'brand', value: 'globex' }],
  },
};

await test('TC5a: a hard bounce tagged brand=globex suppresses ONLY the globex lead', async () => {
  const resp = await callRouter(router, signAndBuild('msg_brand_scope_1', brandScopedPayload));
  assert.equal(resp.body?.ok, true);

  const updatedA = await Lead.findById(leadBrandA._id).lean();
  const updatedB = await Lead.findById(leadBrandB._id).lean();

  assert.equal(updatedB.channels?.email?.verified, false, 'the globex (targeted brand) lead must be suppressed');
  assert.equal(updatedB.pipeline_stage, 'do_not_contact');

  assert.equal(updatedA.channels?.email?.verified, true, 'the acme (different brand) lead must NOT be affected');
  assert.notEqual(updatedA.pipeline_stage, 'do_not_contact');
});

// ── Teardown ──────────────────────────────────────────────────────────────
__setResendWebhookRedis(null);
delete process.env.RESEND_WEBHOOK_SECRET;
await stopTestMongo();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
