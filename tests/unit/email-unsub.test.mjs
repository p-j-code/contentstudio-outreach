/**
 * Smoke test:.5 +.6 — email unsubscribe enforcement + Svix verification.
 * Section 3/3b extended: GET /unsub is now a read-only
 * confirm page (no mutation, protects against scanner prefetch), POST /unsub
 * performs the mutation, and outbound emails carry RFC 8058 List-Unsubscribe /
 * List-Unsubscribe-Post headers.
 *
 * Run with:
 *   tsc && DRY_RUN=true AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-unsub.test.mjs
 *
 * Requires: compiled dist/, mongodb-memory-server (or MONGODB_TEST_URI env var).
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';

// Stub env vars before any module with env() is imported.
process.env.MONGODB_URI         ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL           ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN  ??= 'dummy-token';
process.env.AI_PROVIDER_MODE    ??= 'mock';
process.env.AGENT_ENV           ??= 'local';
process.env.DRY_RUN             ??= 'true';
process.env.DISABLE_QUEUE       ??= '1';
// Use a known secret so we can reproduce tokens in the test
process.env.UNSUBSCRIBE_SECRET  ??= 'test-unsub-secret-1234';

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
    failed++;
  }
}

// ---------------------------------------------------------------------------
// Section 1 — recipientForChannel enforcement via executeDispatch
// ---------------------------------------------------------------------------
console.log('\n=== Section 1: recipientForChannel enforcement ===');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');

// Shared account and conversation for all section-1 tests
const account = await Account.create({
  account_key: 'email-test',
  status: 'active',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'test@acme.example',
  display_name: 'Acme Team (test)',
  daily_cap: 100,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

async function makeLeadAndMessage(emailOpts) {
  const lead = await Lead.create({
    source: 'mock',
    business_name: `Test Shop ${Date.now()}`,
    pipeline_stage: 'cold',
    channels: { email: emailOpts },
    engagement: { review_status: 'approved' },
  });
  const conv = await Conversation.create({
    lead_id: lead._id,
    channel: 'email',
    started_at: new Date(),
  });
  const msg = await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: account._id,
    channel: 'email',
    direction: 'outbound',
    body: 'Hello from Acme',
    approval: { mode: 'auto', status: 'approved' },
  });
  return { lead, msg };
}

await test('verified=false → no_recipient', async () => {
  const { msg } = await makeLeadAndMessage({ address: 'bounced@example.com', verified: false });
  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'no_recipient', `expected no_recipient, got ${result.reason}`);
});

await test('unsubscribed=true → no_recipient', async () => {
  const { msg } = await makeLeadAndMessage({ address: 'unsub@example.com', unsubscribed: true });
  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'no_recipient', `expected no_recipient, got ${result.reason}`);
});

await test('verified=true, unsubscribed=false → proceeds past recipient check (dry_run)', async () => {
  const { msg } = await makeLeadAndMessage({ address: 'valid@example.com', verified: true, unsubscribed: false });
  const result = await executeDispatch(String(msg._id));
  // In DRY_RUN=true mode, guardSend stops execution with reason 'dry_run'.
  // What matters here is that no_recipient is NOT returned — the recipient was found.
  assert.notEqual(result.reason, 'no_recipient', `should have found a recipient but got no_recipient`);
});

// ---------------------------------------------------------------------------
// Section 2 — Svix signature verification
// ---------------------------------------------------------------------------
console.log('\n=== Section 2: Svix signature verification ===');

const { createResendEventsRouter, __setResendWebhookRedis } = await import('../../dist/webhooks/resend-events.js');
const { default: express } = await import('express');

// The valid-signature test below reaches the svix-id replay dedup,
// which calls getRedis().set(... 'NX'). Inject an in-memory stub so it doesn't
// fall back to bullmqConnection() (a real ioredis at the placeholder REDIS_URL);
// with maxRetriesPerRequest:null that call would hang forever against the
// unreachable host. The module-level _redis is shared across every router
// instance created in this file, so one injection covers them all.
__setResendWebhookRedis({
  async set(_key, _val, _ex, _ttl, _nx) { return 'OK'; },
});

function makeTestApp(secret) {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  // Override the secret for this test app by patching env
  const originalSecret = process.env.RESEND_WEBHOOK_SECRET;
  process.env.RESEND_WEBHOOK_SECRET = secret ?? '';
  const router = createResendEventsRouter();
  // Restore after router creation (it reads from process.env at request time anyway)
  if (secret === undefined) {
    delete process.env.RESEND_WEBHOOK_SECRET;
  } else {
    process.env.RESEND_WEBHOOK_SECRET = secret;
  }
  app.use('/', router);
  return app;
}

function httpPost(app, path, body, headers) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const port = server.address().port;
      const bodyStr = JSON.stringify(body);
      const options = {
        hostname: 'localhost',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          ...headers,
        },
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          server.close();
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      req.write(bodyStr);
      req.end();
    });
  });
}

await test('no secret configured → 200 + verified:false + secret_not_configured', async () => {
  // Ensure secret is unset
  delete process.env.RESEND_WEBHOOK_SECRET;
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/', createResendEventsRouter());

  const result = await httpPost(app, '/', { type: 'email.bounced', data: { to: ['x@y.com'] } }, {});
  assert.equal(result.status, 200, `expected 200, got ${result.status}`);
  assert.equal(result.body.verified, false);
  assert.equal(result.body.reason, 'secret_not_configured');
});

await test('secret set, missing svix headers → 400 + missing_svix_headers', async () => {
  process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('testsecret1234567890abcdef').toString('base64');
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/', createResendEventsRouter());

  const result = await httpPost(app, '/', { type: 'email.bounced', data: { to: ['x@y.com'] } }, {});
  assert.equal(result.status, 400, `expected 400, got ${result.status}`);
  assert.equal(result.body.error, 'missing_svix_headers');
});

await test('secret set, invalid signature → 400 + invalid_signature', async () => {
  const secret = 'whsec_' + Buffer.from('testsecret1234567890abcdef').toString('base64');
  process.env.RESEND_WEBHOOK_SECRET = secret;
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/', createResendEventsRouter());

  const result = await httpPost(app, '/', { type: 'email.bounced', data: { to: ['x@y.com'] } }, {
    'svix-id': 'msg_test',
    'svix-timestamp': String(Math.floor(Date.now() / 1000)),
    'svix-signature': 'v1,invalidsignature==',
  });
  assert.equal(result.status, 400, `expected 400, got ${result.status}`);
  assert.equal(result.body.error, 'invalid_signature');
});

await test('valid Svix signature → 200 + ok:true (event processed)', async () => {
  const { Webhook } = await import('../../node_modules/svix/dist/webhook.js');
  const secret = 'whsec_' + Buffer.from('testsecret1234567890abcdef').toString('base64');
  process.env.RESEND_WEBHOOK_SECRET = secret;
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/', createResendEventsRouter());

  const payload = JSON.stringify({ type: 'email.delivered', data: { to: ['nobody@example.com'] } });
  const wh = new Webhook(secret);
  const msgId = 'msg_valid_test';
  const ts = new Date();
  const sig = wh.sign(msgId, ts, payload);
  const result = await httpPost(app, '/', JSON.parse(payload), {
    'svix-id': msgId,
    'svix-timestamp': String(Math.floor(ts.getTime() / 1000)),
    'svix-signature': sig,
  });
  assert.equal(result.status, 200, `expected 200, got ${result.status}`);
  assert.equal(result.body.ok, true);
});

// Restore env
delete process.env.RESEND_WEBHOOK_SECRET;

// ---------------------------------------------------------------------------
// Section 3 — /unsub route: GET is a read-only confirm page, POST mutates
// ---------------------------------------------------------------------------
// GET must never mutate — email security scanners (SafeLinks/
// Proofpoint) prefetch footer links, and a mutating GET would auto-unsubscribe
// real leads on scanner prefetch alone. Only POST (the RFC 8058
// List-Unsubscribe-Post target, or a human clicking the GET-rendered confirm
// button) performs the actual unsubscribe.
console.log('\n=== Section 3: /unsub route — GET (confirm, no mutation) vs POST (mutate) ===');

const { createEmailUnsubRouter } = await import('../../dist/webhooks/email-unsub.js');

function unsubRequest(app, method, path) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const port = server.address().port;
      const options = {
        hostname: 'localhost',
        port,
        path,
        method,
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, body: data });
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      req.end();
    });
  });
}

function unsubGet(app, path) {
  return unsubRequest(app, 'GET', path);
}

function unsubPost(app, path) {
  return unsubRequest(app, 'POST', path);
}

function makeUnsubApp() {
  const app = express();
  app.use('/', createEmailUnsubRouter());
  return app;
}

function computeToken(leadId) {
  const secret = process.env.UNSUBSCRIBE_SECRET ?? 'dev-secret';
  return createHmac('sha256', secret).update(String(leadId)).digest('hex');
}

await test('GET valid token (scanner prefetch simulation): 200 confirm page + lead NOT mutated', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Prefetch Test Shop',
    pipeline_stage: 'cold',
    channels: { email: { address: 'prefetch@test.com', unsubscribed: false } },
    engagement: { review_status: 'approved' },
  });
  const token = computeToken(String(lead._id));
  const app = makeUnsubApp();
  const result = await unsubGet(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=${token}`);
  assert.equal(result.status, 200, `expected 200, got ${result.status}`);
  assert.ok(result.body.includes('<form') && result.body.includes('method="POST"'), `expected a POST confirm form, got: ${result.body.slice(0, 200)}`);

  // No POST follow-up — bare GET prefetch must leave the lead untouched.
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels?.email?.unsubscribed, false, 'GET must never mutate — lead should still be subscribed');
});

await test('GET valid token, lead already unsubscribed: 200 "already unsubscribed" page, still no mutation attempted', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Already Unsub Shop (GET)',
    pipeline_stage: 'cold',
    channels: { email: { address: 'already-get@test.com', unsubscribed: true } },
    engagement: { review_status: 'approved' },
  });
  const token = computeToken(String(lead._id));
  const app = makeUnsubApp();
  const result = await unsubGet(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=${token}`);
  assert.equal(result.status, 200);
  assert.ok(result.body.includes('already unsubscribed'), `expected already-unsubscribed message, got: ${result.body.slice(0, 200)}`);
});

await test('POST valid token: 200 HTML + lead.unsubscribed=true (mutation performed)', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Unsub Test Shop',
    pipeline_stage: 'cold',
    channels: { email: { address: 'shop@test.com', unsubscribed: false } },
    engagement: { review_status: 'approved' },
  });
  const token = computeToken(String(lead._id));
  const app = makeUnsubApp();
  const result = await unsubPost(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=${token}`);
  assert.equal(result.status, 200, `expected 200, got ${result.status}`);
  assert.ok(result.body.includes('successfully unsubscribed'), `expected success message, got: ${result.body.slice(0, 200)}`);

  // Reload from Mongo and verify flag
  const updated = await Lead.findById(lead._id).lean();
  assert.equal(updated.channels?.email?.unsubscribed, true, 'lead.channels.email.unsubscribed should be true');
});

await test('POST valid token, second request → 200 HTML + idempotent (still unsubscribed)', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Idempotent Unsub Shop',
    pipeline_stage: 'cold',
    channels: { email: { address: 'idempotent@test.com', unsubscribed: true } },
    engagement: { review_status: 'approved' },
  });
  const token = computeToken(String(lead._id));
  const app = makeUnsubApp();
  const result = await unsubPost(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=${token}`);
  assert.equal(result.status, 200);
  assert.ok(result.body.includes('already unsubscribed') || result.body.includes('unsubscribed'), 'expected unsubscribed message');

  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels?.email?.unsubscribed, true);
});

await test('POST invalid token → 400 HTML + lead NOT mutated', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Not-Yet-Unsubscribed Shop',
    pipeline_stage: 'cold',
    channels: { email: { address: 'intact@test.com', unsubscribed: false } },
    engagement: { review_status: 'approved' },
  });
  const app = makeUnsubApp();
  const result = await unsubPost(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=badinvalidtoken`);
  assert.equal(result.status, 400, `expected 400, got ${result.status}`);

  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels?.email?.unsubscribed, false, 'lead should NOT be unsubscribed on bad token');
});

await test('GET invalid token → 400 HTML + lead NOT mutated', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Not-Yet-Unsubscribed Shop (GET)',
    pipeline_stage: 'cold',
    channels: { email: { address: 'intact-get@test.com', unsubscribed: false } },
    engagement: { review_status: 'approved' },
  });
  const app = makeUnsubApp();
  const result = await unsubGet(app, `/?lead=${encodeURIComponent(String(lead._id))}&token=badinvalidtoken`);
  assert.equal(result.status, 400, `expected 400, got ${result.status}`);

  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels?.email?.unsubscribed, false, 'lead should NOT be unsubscribed on bad token');
});

await test('GET missing params → 400', async () => {
  const app = makeUnsubApp();
  const result = await unsubGet(app, '/');
  assert.equal(result.status, 400);
});

await test('POST missing params → 400', async () => {
  const app = makeUnsubApp();
  const result = await unsubPost(app, '/');
  assert.equal(result.status, 400);
});

// ---------------------------------------------------------------------------
// Section 3b — List-Unsubscribe / List-Unsubscribe-Post headers (RFC 8058)
// ---------------------------------------------------------------------------
console.log('\n=== Section 3b: unsubscribeHeaders() — RFC 8058 one-click headers ===');

const { unsubscribeHeaders } = await import('../../dist/channels/email-adapter.js');

await test('unsubscribeHeaders() returns List-Unsubscribe + List-Unsubscribe-Post pointing at /unsub', async () => {
  const url = 'https://outreach.acme.example/unsub?lead=abc123&token=deadbeef';
  const headers = unsubscribeHeaders(url);
  assert.equal(headers['List-Unsubscribe'], `<${url}>`, `expected List-Unsubscribe to wrap the unsub URL, got: ${headers['List-Unsubscribe']}`);
  assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click', `expected RFC 8058 one-click value, got: ${headers['List-Unsubscribe-Post']}`);
});

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------
await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
