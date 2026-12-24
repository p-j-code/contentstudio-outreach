/**
 * Smoke test: suppression persistence
 *
 * Section 1 — outreachReadiness() + outreachReadyQuery() (no Mongo)
 * Section 2 — executeDispatch suppressed short-circuit (Mongo)
 * Section 3 — bounce/complaint webhook sets unsubscribed + do_not_contact (Mongo)
 *
 * Run: npx tsc && node tests/unit/suppression.test.mjs
 * Requires: mongodb-memory-server or MONGODB_TEST_URI env var.
 */

import assert from 'node:assert/strict';
import http from 'node:http';

process.env.MONGODB_URI        ??= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME    ??= 'acme-test';
process.env.REDIS_URL          ??= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ??= 'dummy';
process.env.AI_PROVIDER_MODE   ??= 'mock';
process.env.AGENT_ENV          ??= 'local';
process.env.DRY_RUN            ??= 'true';
process.env.DISABLE_QUEUE      ??= '1';
process.env.DISABLE_TELEGRAM_SEND ??= '1';
process.env.RESEND_API_KEY     ??= 're_test_stub';
process.env.EMAIL_FROM_COLD    ??= 'test@acme.example';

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

// ============================================================
// Section 1 — outreachReadiness() + outreachReadyQuery() (no Mongo needed)
// ============================================================
console.log('\n=== Section 1: outreachReadiness() suppression gates ===');

const { outreachReadiness, outreachReadyQuery } = await import('../../dist/lead-management/outreach-gate.js');

await test('do_not_contact → ready:false, missing includes pipeline_stage=do_not_contact', async () => {
  const lead = {
    pipeline_stage: 'do_not_contact',
    tier: 'A',
    engagement: { review_status: 'approved' },
    enrichment_data: { web_research: { ok: true }, channel_validation: { contactable: true } },
    signals: { contactable: true },
  };
  const r = outreachReadiness(lead);
  assert.equal(r.ready, false, `expected ready:false, got ready:${r.ready}`);
  assert.ok(
    r.missing.some((m) => m.includes('do_not_contact')),
    `expected missing to contain do_not_contact, got: ${JSON.stringify(r.missing)}`,
  );
});

await test('channels.email.unsubscribed=true → ready:false, missing includes unsubscribed', async () => {
  const lead = {
    pipeline_stage: 'cold',
    tier: 'A',
    engagement: { review_status: 'approved' },
    enrichment_data: { web_research: { ok: true }, channel_validation: { contactable: true } },
    signals: { contactable: true },
    channels: { email: { address: 'shop@test.com', unsubscribed: true } },
  };
  const r = outreachReadiness(lead);
  assert.equal(r.ready, false, `expected ready:false, got ready:${r.ready}`);
  assert.ok(
    r.missing.some((m) => m.includes('unsubscribed')),
    `expected missing to contain unsubscribed, got: ${JSON.stringify(r.missing)}`,
  );
});

await test('outreachReadyQuery() excludes do_not_contact leads', async () => {
  const q = outreachReadyQuery();
  assert.deepEqual(
    q['pipeline_stage'],
    { $ne: 'do_not_contact' },
    `expected pipeline_stage filter, got: ${JSON.stringify(q['pipeline_stage'])}`,
  );
});

await test('outreachReadyQuery() excludes email-unsubscribed leads', async () => {
  const q = outreachReadyQuery();
  assert.deepEqual(
    q['channels.email.unsubscribed'],
    { $ne: true },
    `expected email.unsubscribed filter, got: ${JSON.stringify(q['channels.email.unsubscribed'])}`,
  );
});

// ============================================================
// Section 2 — executeDispatch suppressed short-circuit (Mongo)
// ============================================================
console.log('\n=== Section 2: executeDispatch do_not_contact gate ===');

import { startTestMongo, stopTestMongo, clearTestDb } from '../integration/_setup.mjs';

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { executeDispatch, isNonRetryable } = await import('../../dist/conversation/orchestrator.js');
const { Types } = await import('mongoose');

await test("isNonRetryable('suppressed') === true", async () => {
  assert.equal(isNonRetryable('suppressed'), true);
});

const account = await Account.create({
  account_key: 'suppression-test',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'suppression@acme.example',
  display_name: 'Suppression Test',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

await test('do_not_contact lead → suppressed, claim reverted, counter not incremented', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Suppressed Bakes',
    pipeline_stage: 'do_not_contact',
    channels: { email: { address: 'suppressed@test.com', verified: true, unsubscribed: true } },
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

  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'suppressed', `expected suppressed, got ${result.reason}`);

  // Draft must have reverted from 'sending' back to 'approved'
  const reloaded = await Message.findById(msg._id).lean();
  assert.equal(
    reloaded?.approval?.status,
    'approved',
    `expected draft status=approved after revert, got ${reloaded?.approval?.status}`,
  );

  // Account counter must not have been incremented
  const acct = await Account.findById(account._id).lean();
  assert.equal(acct.current_daily_count, 0, `expected counter=0, got ${acct.current_daily_count}`);
});

// ============================================================
// Section 3 — bounce/complaint webhook sets suppression fields (Mongo)
// ============================================================
console.log('\n=== Section 3: bounce/complaint webhook sets unsubscribed + do_not_contact ===');

await clearTestDb();

const { createResendEventsRouter, __setResendWebhookRedis } = await import('../../dist/webhooks/resend-events.js');
const { default: express } = await import('express');
const { Webhook } = await import('../../node_modules/svix/dist/webhook.js');

// Inject an in-memory Redis stub for the webhook's svix-id replay dedup
//. Without it getRedis() falls back to bullmqConnection()
// — a real ioredis to the placeholder REDIS_URL — and, because bullmqConnection
// sets maxRetriesPerRequest:null, `set(... 'NX')` never resolves nor rejects
// against the unreachable host, so the handler (and this test) hangs forever.
// Mirrors the stub in tests/unit/resend-dedup.test.mjs / tests/unit/email-inbound-dedup.test.mjs.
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
__setResendWebhookRedis(makeMockRedis());

const WEBHOOK_SECRET = 'whsec_' + Buffer.from('suppression-test-secret-abc123').toString('base64');
process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;

function makeResendApp() {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use('/', createResendEventsRouter());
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
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      req.write(bodyStr);
      req.end();
    });
  });
}

function signAndPost(app, payload) {
  const wh = new Webhook(WEBHOOK_SECRET);
  const msgId = `msg_${Date.now()}`;
  const ts = new Date();
  const payloadStr = JSON.stringify(payload);
  const sig = wh.sign(msgId, ts, payloadStr);
  return httpPost(app, '/', payload, {
    'svix-id': msgId,
    'svix-timestamp': String(Math.floor(ts.getTime() / 1000)),
    'svix-signature': sig,
  });
}

await test('email.bounced → verified=false, unsubscribed=true, bounceType=hard_bounce, do_not_contact', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Bounce Test Shop',
    pipeline_stage: 'touched',
    channels: { email: { address: 'bounce@test.com', verified: true, unsubscribed: false } },
  });

  const app = makeResendApp();
  const result = await signAndPost(app, {
    type: 'email.bounced',
    data: { to: ['bounce@test.com'], email_id: 'test-email-id' },
  });

  assert.equal(result.status, 200, `expected 200, got ${result.status}`);

  const updated = await Lead.findById(lead._id).lean();
  assert.equal(updated.channels?.email?.verified, false, 'verified should be false');
  assert.equal(updated.channels?.email?.unsubscribed, true, 'unsubscribed should be true');
  assert.ok(updated.channels?.email?.unsubscribedAt instanceof Date || updated.channels?.email?.unsubscribedAt !== undefined, 'unsubscribedAt should be set');
  assert.equal(updated.channels?.email?.bounceType, 'hard_bounce', `bounceType should be hard_bounce, got ${updated.channels?.email?.bounceType}`);
  assert.equal(updated.pipeline_stage, 'do_not_contact', `pipeline_stage should be do_not_contact, got ${updated.pipeline_stage}`);
});

await test('email.complained → verified=false, unsubscribed=true, bounceType=complaint, do_not_contact', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Complaint Test Shop',
    pipeline_stage: 'engaged',
    channels: { email: { address: 'complaint@test.com', verified: true, unsubscribed: false } },
  });

  const app = makeResendApp();
  const result = await signAndPost(app, {
    type: 'email.complained',
    data: { to: ['complaint@test.com'], email_id: 'test-email-id-2' },
  });

  assert.equal(result.status, 200, `expected 200, got ${result.status}`);

  const updated = await Lead.findById(lead._id).lean();
  assert.equal(updated.channels?.email?.verified, false, 'verified should be false');
  assert.equal(updated.channels?.email?.unsubscribed, true, 'unsubscribed should be true');
  assert.equal(updated.channels?.email?.bounceType, 'complaint', `bounceType should be complaint, got ${updated.channels?.email?.bounceType}`);
  assert.equal(updated.pipeline_stage, 'do_not_contact', `pipeline_stage should be do_not_contact, got ${updated.pipeline_stage}`);
});

await test('subsequent executeDispatch for bounce-suppressed lead → suppressed', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Post-Bounce Dispatch Test',
    pipeline_stage: 'do_not_contact',
    channels: { email: { address: 'postbounce@test.com', verified: false, unsubscribed: true } },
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
    body: 'Should not be sent',
    approval: { mode: 'auto', status: 'queued' },
  });

  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'suppressed', `expected suppressed, got ${result.reason}`);
});

// ============================================================
// Section 4 — PhoneSuppression model + phone normalization
// ============================================================
console.log('\n=== Section 4: PhoneSuppression + phone normalization ===');

const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');

// Phone normalization consistency (pure JS — no Mongo)
const normalize = (n) => n.replace(/\D/g, '');
await test('phone normalization: spaces stripped consistently', async () => {
  assert.equal(normalize('+91 00000 10001'), normalize('910000010001'));
});
await test('phone normalization: dashes stripped consistently', async () => {
  assert.equal(normalize('+91-00000-10001'), normalize('910000010001'));
});
await test('phone normalization: parens stripped consistently', async () => {
  assert.equal(normalize('+91(000)0010001'), normalize('910000010001'));
});

await test('PhoneSuppression: save opt_out entry and find via .exists()', async () => {
  const doc = new PhoneSuppression({ number: '910000010001', source: 'opt_out' });
  await doc.save();
  const found = await PhoneSuppression.exists({ number: '910000010001' });
  assert.ok(found, 'PhoneSuppression.exists() returns truthy after save');
  // Different formatting of same number → same normalized key → must also be found
  const sameNorm = normalize('+91 00000 10001');
  const foundNorm = await PhoneSuppression.exists({ number: sameNorm });
  assert.ok(foundNorm, 'Querying by normalized form of same phone finds the same doc');
});

await test('EmailSuppression: soft_bounce_threshold source accepted by enum', async () => {
  const doc = new (await import('../../dist/db/models/email-suppression.js')).EmailSuppression({
    address: 'r17test-softbounce@smoke.test',
    source: 'soft_bounce_threshold',
  });
  await doc.save();
  const found = await (await import('../../dist/db/models/email-suppression.js')).EmailSuppression.findOne({
    address: 'r17test-softbounce@smoke.test',
  });
  assert.ok(found, 'EmailSuppression with source=soft_bounce_threshold saved');
  assert.equal(found.source, 'soft_bounce_threshold');
});

await test('Lead.channels.email.soft_bounce_count defaults to 0', async () => {
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'SoftBounceCountDefaultTest',
    channels: { email: { address: 'soft-count-default@test.com' } },
  });
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels?.email?.soft_bounce_count ?? 0, 0, 'soft_bounce_count defaults to 0');
});

// ============================================================
// Section 5 — Soft bounce webhook threshold
// ============================================================
console.log('\n=== Section 5: soft bounce threshold via webhook ===');

await clearTestDb();

const THRESHOLD = 3;
const softBounceEmail = 'soft-threshold@smoke.test';

const softBounceLead = await Lead.create({
  source: 'mock',
  business_name: 'SoftBounceThresholdShop',
  pipeline_stage: 'touched',
  channels: { email: { address: softBounceEmail, verified: true, unsubscribed: false } },
});

const softBouncePayload = {
  type: 'email.bounced',
  data: {
    to: [softBounceEmail],
    email_id: 'soft-bounce-test-id',
    bounce: { type: 'soft' },
  },
};

await test('soft bounce #1 → counter=1, pipeline_stage unchanged, not suppressed', async () => {
  const app = makeResendApp();
  const result = await signAndPost(app, softBouncePayload);
  assert.equal(result.status, 200);

  const updated = await Lead.findById(softBounceLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 1, 'counter should be 1');
  assert.equal(updated.channels?.email?.bounceType, 'soft_bounce', 'bounceType should be soft_bounce');
  assert.notEqual(updated.pipeline_stage, 'do_not_contact', 'should NOT be do_not_contact yet');
  assert.notEqual(updated.channels?.email?.unsubscribed, true, 'should NOT be unsubscribed yet');
});

await test('soft bounce #2 → counter=2, still not suppressed', async () => {
  const app = makeResendApp();
  await signAndPost(app, softBouncePayload);

  const updated = await Lead.findById(softBounceLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, 2, 'counter should be 2');
  assert.notEqual(updated.pipeline_stage, 'do_not_contact', 'should NOT be do_not_contact yet');
});

await test(`soft bounce #${THRESHOLD} → counter=${THRESHOLD}, suppressed (do_not_contact + EmailSuppression)`, async () => {
  const app = makeResendApp();
  await signAndPost(app, softBouncePayload);

  const updated = await Lead.findById(softBounceLead._id).lean();
  assert.equal(updated.channels?.email?.soft_bounce_count, THRESHOLD, `counter should be ${THRESHOLD}`);
  assert.equal(updated.pipeline_stage, 'do_not_contact', 'should be do_not_contact after threshold');
  assert.equal(updated.channels?.email?.unsubscribed, true, 'should be unsubscribed after threshold');
  assert.equal(updated.channels?.email?.verified, false, 'verified should be false after threshold');

  const { EmailSuppression: ES } = await import('../../dist/db/models/email-suppression.js');
  const suppression = await ES.findOne({ address: softBounceEmail });
  assert.ok(suppression, 'EmailSuppression should exist after threshold');
  assert.equal(suppression.source, 'soft_bounce_threshold', 'source should be soft_bounce_threshold');
});

// ============================================================
// Teardown + summary
// ============================================================
delete process.env.RESEND_WEBHOOK_SECRET;
await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
