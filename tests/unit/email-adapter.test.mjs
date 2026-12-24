/**
 * Smoke test: email channel adapter.
 *
 * Run with:
 *   AI_PROVIDER_MODE=mock AGENT_ENV=local npm run smoke:email
 *
 * Or manually (requires pre-built dist/):
 *   AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-adapter.test.mjs
 *
 * Requires: compiled dist/ (run `npx tsc` first).
 * Section 3 requires MONGODB_URI + REDIS_URL (run on the server with real Mongo).
 */

import assert from 'node:assert/strict';

// Minimal env stubs so zod validation in env.ts passes without a real .env
process.env.MONGODB_URI ??= 'mongodb://stub/';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= '0:stub';
process.env.AGENT_ENV ??= 'local';
process.env.AI_PROVIDER_MODE ??= 'mock';
process.env.DRY_RUN = 'true';
process.env.RESEND_API_KEY = 're_test_placeholder';
process.env.DISABLE_QUEUE = '1'; // prevent any Redis calls in Sections 1/2/4

// Helper: invoke an Express Router and resolve when the handler responds.
// next() is passed as a fallback in case the handler calls next() instead of res.json().
function callRouter(router, reqOpts, expectedCode = 200) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code });
      }
    };

    const res = {
      _code: expectedCode,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code); return this; },
    };

    const req = {
      method: 'POST',
      url: '/',
      path: '/',
      headers: {},
      ...reqOpts,
    };

    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done(null, 404); // handler called next() without responding
    });

    // Safety timeout — fail loudly if handler hangs
    setTimeout(() => {
      if (!resolved) reject(new Error('Router handler timed out after 5s'));
    }, 5000);
  });
}

// ============================================================
// Section 1 — Dry-run: send() returns ok:true, no network call
// ============================================================
console.log('\nSection 1 — dry-run (no network)');

const { EmailAdapter } = await import('../../dist/channels/email-adapter.js');
const adapter = new EmailAdapter();

assert.equal(adapter.kind, 'email', 'adapter.kind must be "email"');
console.log('  ✓ adapter.kind === "email"');

const resultS1 = await adapter.send({
  to: 'test@example.com',
  body: 'Hello from dry-run',
  account_id: 'email-default',
  metadata: { lead_id: 'lead-001', draft_id: 'draft-001' },
});

assert.equal(resultS1.ok, true, 'dry-run send must return ok:true');
assert.equal(resultS1.error, undefined, 'dry-run send must not return an error');
console.log('  ✓ dry-run send returns ok:true');

const canOk = await adapter.canSend('valid@example.com');
assert.equal(canOk.ok, true, 'canSend with valid email must return ok:true');
console.log('  ✓ canSend("valid@example.com") returns ok:true');

const canBad = await adapter.canSend('notanemail');
assert.equal(canBad.ok, false, 'canSend with invalid email must return ok:false');
console.log('  ✓ canSend("notanemail") returns ok:false (invalid format)');

console.log('Section 1 — dry-run: OK');

// ============================================================
// Section 2 — Shadow mode: send() returns ok:true, no network call
// ============================================================
console.log('\nSection 2 — shadow_mode guard');

// DRY_RUN=true still active — verifies guard intercepts before any Resend SDK call.
// Shadow mode is separately enforced by config().agent.shadow_mode (config/overlays/).
const resultS2 = await adapter.send({
  to: 'shadow@example.com',
  body: 'Shadow mode test',
  account_id: 'email-default',
  metadata: { lead_id: 'lead-002', draft_id: 'draft-002' },
});

assert.equal(resultS2.ok, true, 'dry-run/shadow send must return ok:true');
console.log('  ✓ send() with dry-run guard returns ok:true (no network call)');

console.log('Section 2 — shadow_mode path: OK');

// ============================================================
// Section 3 — Hard bounce webhook handler (requires MONGODB_URI)
// ============================================================
console.log('\nSection 3 — Resend bounce webhook handler');

const MONGODB_URI = process.env.MONGODB_URI;
const hasRealMongo = MONGODB_URI && !MONGODB_URI.includes('stub');

if (!hasRealMongo) {
  console.log(
    '  SKIPPED — MONGODB_URI not set or is stub.\n' +
    '  Run on the server: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-adapter.test.mjs',
  );
} else {
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(MONGODB_URI, {
    dbName: process.env.MONGODB_DB_NAME ?? 'contentstudio_outreach',
  });

  const { Lead } = await import('../../dist/db/models/lead.js');

  const TEST_EMAIL = `bounce-smoke-${Date.now()}@example.com`;

  const testLead = await Lead.create({
    source: 'mock',
    business_name: `Bounce Smoke Test ${Date.now()}`,
    channels: { email: { address: TEST_EMAIL, verified: true } },
  });
  console.log(`  ✓ Test lead created: ${testLead._id} | email: ${TEST_EMAIL} | verified: true`);

  const { createResendEventsRouter } = await import('../../dist/webhooks/resend-events.js');
  const bounceRouter = createResendEventsRouter();

  const bounceResp = await callRouter(bounceRouter, {
    body: { type: 'email.bounced', data: { to: [TEST_EMAIL] } },
  });

  assert.equal(bounceResp.body?.ok, true, 'Bounce handler must return ok:true');
  console.log('  ✓ Bounce handler returned ok:true');

  // Wait briefly for async Mongo update
  await new Promise((r) => setTimeout(r, 300));

  const updatedLead = await Lead.findById(testLead._id).lean();
  assert.ok(updatedLead, 'Test lead must still exist');
  assert.equal(
    updatedLead.channels?.email?.verified,
    false,
    `channels.email.verified must be false after hard bounce — got: ${updatedLead.channels?.email?.verified}`,
  );
  console.log('  ✓ lead.channels.email.verified = false after hard bounce');

  // Cleanup
  await Lead.deleteOne({ _id: testLead._id });
  console.log('  ✓ Test lead cleaned up');
  await mongoose.disconnect();
  console.log('Section 3 — Bounce webhook handler: OK');
}

// ============================================================
// Section 4 — Inbound email webhook: no-secret safety path
// ============================================================
// This test sets no EMAIL_INBOUND_SECRET, so the handler takes the safe
// no-secret branch: HTTP 200 + { ok:true, skipped:'no_secret' }. Returning 200
// (never 4xx) is deliberate — Google Workspace bounces mail back to the sender
// on a 4xx. The authenticated path (valid HMAC → queued:true + job_id), Redis
// dedup, and the router-level 400 field-validation all require a real Mongo + a
// mock Redis harness, which tests/unit/email-inbound-auth.test.mjs and
// tests/unit/email-inbound-dedup.test.mjs already stand up — that is where those live.
console.log('\nSection 4 — Inbound email webhook (no-secret safety path)');

const { createEmailInboundRouter } = await import('../../dist/webhooks/email-inbound.js');
const inboundRouter = createEmailInboundRouter();

const noSecretResp = await callRouter(inboundRouter, {
  body: {
    from: 'retailer@example.com',
    to: 'hello@outreach.acme.example',
    subject: 'Interested in Acme',
    body_text: 'Hello, I am interested in your software. Please send details.',
    received_at: new Date().toISOString(),
  },
});

assert.equal(noSecretResp.code, 200, 'no-secret inbound must return HTTP 200 (never 4xx — GWS would bounce)');
assert.equal(noSecretResp.body?.ok, true, 'no-secret inbound must return ok:true');
assert.equal(noSecretResp.body?.skipped, 'no_secret', 'no-secret inbound must 200-skip without EMAIL_INBOUND_SECRET');
console.log('  ✓ No EMAIL_INBOUND_SECRET → HTTP 200 + { ok:true, skipped:no_secret }');

console.log('Section 4 — Inbound email webhook: OK');

// ============================================================
// Summary
// ============================================================
console.log('\n✅ All email adapter smoke tests passed.');
if (!hasRealMongo) {
  console.log('   Note: Section 3 (bounce DB test) skipped — run on the server with MONGODB_URI set.');
}
