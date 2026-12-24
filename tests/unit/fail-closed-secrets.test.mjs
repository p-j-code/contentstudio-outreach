/**
 * Smoke test: fail-closed secrets in prod (unsubscribe token + webhook signatures + replay dedup)
 *
 * Section 1 — generateUnsubscribeToken: dev-secret fallback only reachable in `local`
 *   (UNSUBSCRIBE_SECRET is now required by env.ts's superRefine in every
 *   non-local env, so the old canary/prod in-function throw is unreachable in
 *   practice — that scenario is now covered at the schema level in Section 4/5).
 * Section 2 — WA delivery status replay dedup via mock Redis
 * Section 3 — deduplicateEvent fails open on Redis error
 *
 * Run with: tsc && AGENT_ENV=local AI_PROVIDER_MODE=mock DRY_RUN=true node tests/unit/fail-closed-secrets.test.mjs
 */

import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { createHmac } from 'node:crypto';

// Stub env vars before any module with env() is imported.
process.env.MONGODB_URI         ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL           ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN  ??= 'dummy-token';
process.env.AI_PROVIDER_MODE    ??= 'mock';
process.env.AGENT_ENV           ??= 'local';
process.env.DRY_RUN             ??= 'true';
process.env.DISABLE_QUEUE       ??= '1';
process.env.DISABLE_TELEGRAM_SEND ??= '1';
// this test flips AGENT_ENV to staging/canary, which re-runs
// env() with the canary-required secret set. Self-provision PLACEHOLDERS so the
// chain runs hermetically (a real .env still wins via ??=).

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
// Section 1 — generateUnsubscribeToken: dev-secret fallback is local-only
// ---------------------------------------------------------------------------
// staging/canary/prod + missing UNSUBSCRIBE_SECRET is no longer a
// scenario generateUnsubscribeToken() can ever see live — env.ts's superRefine
// now requires the secret in every non-local env, so env() itself fails to
// parse (and process.exit(1)s) at boot before this function could run there.
// That schema-level rejection is exercised safely (via EnvSchema.safeParse,
// not env()) in Section 4/5 below. Here we only exercise the two reachable
// paths: local without a secret (dev-secret fallback), and any env WITH a
// real secret set (real token).
console.log('\n=== Section 1: generateUnsubscribeToken — dev-secret fallback is local-only ===');

const { clearEnvCache } = await import('../../dist/utils/env.js');
const { generateUnsubscribeToken } = await import('../../dist/channels/email-adapter.js');

await test('local + no UNSUBSCRIBE_SECRET: returns hex token (uses dev-secret)', async () => {
  delete process.env.UNSUBSCRIBE_SECRET;
  process.env.AGENT_ENV = 'local';
  clearEnvCache();
  const token = generateUnsubscribeToken('test-lead-id');
  assert(typeof token === 'string' && token.length === 64, `expected 64-char hex token, got: ${token}`);
});

await test('prod + UNSUBSCRIBE_SECRET set: returns real hex token (not dev-secret)', async () => {
  process.env.UNSUBSCRIBE_SECRET = 'test-secret-value-xyz';
  process.env.AGENT_ENV = 'prod';
  // superRefine requires these in canary/prod — set them so env() passes schema validation
  process.env.EMAIL_INBOUND_SECRET = 'test-email-secret';
  process.env.RESEND_WEBHOOK_SECRET = 'test-resend-secret';
  process.env.CONTENT_POSTED_WEBHOOK_SECRET = 'test-cp-secret';
  clearEnvCache();
  const token = generateUnsubscribeToken('test-lead-id');
  const expected = createHmac('sha256', 'test-secret-value-xyz').update('test-lead-id').digest('hex');
  assert.equal(token, expected, `expected token derived from real UNSUBSCRIBE_SECRET, got: ${token}`);
});

// Restore env for subsequent sections
delete process.env.UNSUBSCRIBE_SECRET;
delete process.env.EMAIL_INBOUND_SECRET;
delete process.env.RESEND_WEBHOOK_SECRET;
delete process.env.CONTENT_POSTED_WEBHOOK_SECRET;
process.env.AGENT_ENV = 'local';
clearEnvCache();

// ---------------------------------------------------------------------------
// Section 2 — WA delivery status replay dedup
// ---------------------------------------------------------------------------
console.log('\n=== Section 2: WA delivery status replay dedup ===');

await startTestMongo();
await clearTestDb();

const { Message } = await import('../../dist/db/models/message.js');
const { handleStatus, __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');

// Create a test outbound message with a known wamid
const wamid = 'test-wamid-dedup';
const testConvId = new Types.ObjectId();
const testLeadId = new Types.ObjectId();
const testAccountId = new Types.ObjectId();

await Message.create({
  conversation_id: testConvId,
  lead_id: testLeadId,
  account_id: testAccountId,
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Hello from Acme (dedup test)',
  provider_message_id: wamid,
  approval: { mode: 'auto', status: 'sent' },
});

// Mock Redis: first set for a key returns 'OK'; subsequent sets return null.
const seenKeys = new Set();
const mockRedis = {
  async set(key) {
    if (seenKeys.has(key)) return null;
    seenKeys.add(key);
    return 'OK';
  },
};
__setWebhookRedis(mockRedis);

await test('first delivery status call: processed (returns true)', async () => {
  const result = await handleStatus({ id: wamid, status: 'delivered' });
  assert.equal(result, true, `expected true (new event processed), got ${result}`);
});

await test('second delivery status call with same wamid+status: replay-skipped (returns false)', async () => {
  const result = await handleStatus({ id: wamid, status: 'delivered' });
  assert.equal(result, false, `expected false (replay skip), got ${result}`);
});

await test('delivery status with different status type for same wamid: processed (returns true)', async () => {
  const result = await handleStatus({ id: wamid, status: 'read' });
  assert.equal(result, true, `expected true (different event key), got ${result}`);
});

// ---------------------------------------------------------------------------
// Section 3 — deduplicateEvent fails open on Redis error
// ---------------------------------------------------------------------------
console.log('\n=== Section 3: deduplicateEvent fails open on Redis error ===');

const { deduplicateEvent } = await import('../../dist/webhooks/whatsapp.js');

const throwingRedis = {
  async set() { throw new Error('Redis timeout'); },
};
__setWebhookRedis(throwingRedis);

await test('Redis error: deduplicateEvent returns true (fail open — event should NOT be dropped)', async () => {
  const result = await deduplicateEvent('test:replay:key', 300);
  assert.equal(result, true, `expected true (fail open on Redis error), got ${result}`);
});

// Restore
__setWebhookRedis(null);

// ---------------------------------------------------------------------------
// Section 4 — env.ts superRefine: EMAIL_INBOUND_SECRET + RESEND_WEBHOOK_SECRET
// ---------------------------------------------------------------------------
console.log('\n=== Section 4: env.ts superRefine — boot-time secret enforcement ===');

// Import EnvSchema directly (now exported) — test via safeParse, not env(),
// so process.exit is never called.
const { EnvSchema } = await import('../../dist/utils/env.js');

// Helper: build a minimal valid process.env snapshot.
function envBase(overrides = {}) {
  return {
    MONGODB_URI: 'mongodb://localhost:27017/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'dummy-token',
    AI_PROVIDER_MODE: 'mock',
    DRY_RUN: 'true',
    DISABLE_QUEUE: '1',
    DISABLE_TELEGRAM_SEND: '1',
    EMAIL_INBOUND_SECRET: 'test-email-secret',
    RESEND_WEBHOOK_SECRET: 'test-resend-secret',
    CONTENT_POSTED_WEBHOOK_SECRET: 'test-cp-secret',
    // UNSUBSCRIBE_SECRET is now required in all non-local envs too.
    UNSUBSCRIBE_SECRET: 'test-unsub-secret',
    // Required in canary/prod.
    RAZORPAY_WEBHOOK_SECRET: 'placeholder-razorpay-webhook-secret',
    ...overrides,
  };
}

await test('local + no EMAIL_INBOUND_SECRET: schema parses OK (no enforcement in local)', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'local', EMAIL_INBOUND_SECRET: undefined }));
  assert(result.success, `expected parse success in local, got: ${JSON.stringify(result.error?.format())}`);
});

await test('staging + no RESEND_WEBHOOK_SECRET: schema fails with RESEND_WEBHOOK_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging', RESEND_WEBHOOK_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for staging without RESEND_WEBHOOK_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('RESEND_WEBHOOK_SECRET'), `expected 'RESEND_WEBHOOK_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('canary + no EMAIL_INBOUND_SECRET: schema fails with EMAIL_INBOUND_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'canary', EMAIL_INBOUND_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for canary without EMAIL_INBOUND_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('EMAIL_INBOUND_SECRET'), `expected 'EMAIL_INBOUND_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('staging + no CONTENT_POSTED_WEBHOOK_SECRET: schema fails with CONTENT_POSTED_WEBHOOK_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging', CONTENT_POSTED_WEBHOOK_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for staging without CONTENT_POSTED_WEBHOOK_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('CONTENT_POSTED_WEBHOOK_SECRET'), `expected 'CONTENT_POSTED_WEBHOOK_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('prod + no RESEND_WEBHOOK_SECRET: schema fails with RESEND_WEBHOOK_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'prod', RESEND_WEBHOOK_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for prod without RESEND_WEBHOOK_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('RESEND_WEBHOOK_SECRET'), `expected 'RESEND_WEBHOOK_SECRET' in paths, got: ${JSON.stringify(paths)}`);
});

await test('canary + no EMAIL_INBOUND_SECRET + no RESEND_WEBHOOK_SECRET: both paths in error', async () => {
  const result = EnvSchema.safeParse(
    envBase({ AGENT_ENV: 'canary', EMAIL_INBOUND_SECRET: undefined, RESEND_WEBHOOK_SECRET: undefined }),
  );
  assert(!result.success, 'expected parse failure for canary missing both secrets');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('EMAIL_INBOUND_SECRET'), `expected 'EMAIL_INBOUND_SECRET' in paths, got: ${JSON.stringify(paths)}`);
  assert(paths.includes('RESEND_WEBHOOK_SECRET'), `expected 'RESEND_WEBHOOK_SECRET' in paths, got: ${JSON.stringify(paths)}`);
});

await test('prod + both secrets set: schema parses OK', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'prod' }));
  assert(result.success, `expected parse success in prod with both secrets set, got: ${JSON.stringify(result.error?.format())}`);
});

await test('canary + no UNSUBSCRIBE_SECRET: schema fails with UNSUBSCRIBE_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'canary', UNSUBSCRIBE_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for canary without UNSUBSCRIBE_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('UNSUBSCRIBE_SECRET'), `expected 'UNSUBSCRIBE_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('prod + no UNSUBSCRIBE_SECRET: schema fails with UNSUBSCRIBE_SECRET path', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'prod', UNSUBSCRIBE_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for prod without UNSUBSCRIBE_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('UNSUBSCRIBE_SECRET'), `expected 'UNSUBSCRIBE_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

// ---------------------------------------------------------------------------
// Section 5 — staging/beta env validation: email/resend secrets required
// ---------------------------------------------------------------------------
console.log('\n=== Section 5: staging/beta boot-guard — email/resend secrets required ===');

await test('staging + EMAIL_INBOUND_SECRET unset → parse fails, path includes EMAIL_INBOUND_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging', EMAIL_INBOUND_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for staging without EMAIL_INBOUND_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('EMAIL_INBOUND_SECRET'), `expected 'EMAIL_INBOUND_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('staging + RESEND_WEBHOOK_SECRET unset → parse fails, path includes RESEND_WEBHOOK_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging', RESEND_WEBHOOK_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for staging without RESEND_WEBHOOK_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('RESEND_WEBHOOK_SECRET'), `expected 'RESEND_WEBHOOK_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('beta + EMAIL_INBOUND_SECRET unset → parse fails, path includes EMAIL_INBOUND_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'beta', EMAIL_INBOUND_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for beta without EMAIL_INBOUND_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('EMAIL_INBOUND_SECRET'), `expected 'EMAIL_INBOUND_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('beta + RESEND_WEBHOOK_SECRET unset → parse fails, path includes RESEND_WEBHOOK_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'beta', RESEND_WEBHOOK_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for beta without RESEND_WEBHOOK_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('RESEND_WEBHOOK_SECRET'), `expected 'RESEND_WEBHOOK_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('staging + both secrets set → parse succeeds', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging' }));
  assert(result.success, `expected parse success for staging with both secrets set, got: ${JSON.stringify(result.error?.format())}`);
});

await test('staging + UNSUBSCRIBE_SECRET unset → parse fails, path includes UNSUBSCRIBE_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'staging', UNSUBSCRIBE_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for staging without UNSUBSCRIBE_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('UNSUBSCRIBE_SECRET'), `expected 'UNSUBSCRIBE_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('beta + UNSUBSCRIBE_SECRET unset → parse fails, path includes UNSUBSCRIBE_SECRET', async () => {
  const result = EnvSchema.safeParse(envBase({ AGENT_ENV: 'beta', UNSUBSCRIBE_SECRET: undefined }));
  assert(!result.success, 'expected parse failure for beta without UNSUBSCRIBE_SECRET');
  const paths = result.error.issues.map(i => i.path.join('.'));
  assert(paths.includes('UNSUBSCRIBE_SECRET'), `expected 'UNSUBSCRIBE_SECRET' in error paths, got: ${JSON.stringify(paths)}`);
});

await test('local + all five webhook/unsub secrets unset → parse succeeds (local dev convenience preserved)', async () => {
  const result = EnvSchema.safeParse(envBase({
    AGENT_ENV: 'local',
    EMAIL_INBOUND_SECRET: undefined,
    RESEND_WEBHOOK_SECRET: undefined,
    INSTAGRAM_APP_SECRET: undefined,
    WHATSAPP_APP_SECRET: undefined,
    UNSUBSCRIBE_SECRET: undefined,
  }));
  assert(result.success, `expected parse success in local with all webhook secrets unset, got: ${JSON.stringify(result.error?.format())}`);
});

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------
await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
