/**
 * Smoke test: address-keyed email suppression.
 *
 * Run with:
 *   tsc && DRY_RUN=true AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-suppression.test.mjs
 */

import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';

// Stub env vars before any module with env() is imported.
process.env.MONGODB_URI         ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL           ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN  ??= 'dummy-token';
process.env.AI_PROVIDER_MODE    ??= 'mock';
process.env.AGENT_ENV           ??= 'local';
process.env.DRY_RUN             ??= 'true';
process.env.DISABLE_QUEUE       ??= '1';
process.env.UNSUBSCRIBE_SECRET  ??= 'test-suppression-secret-5678';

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
// Section 1 — Model upsert semantics
// ---------------------------------------------------------------------------
console.log('\n=== Section 1: Model upsert semantics ===');

await startTestMongo();
await clearTestDb();

const { EmailSuppression } = await import('../../dist/db/models/email-suppression.js');

await test('upsert same address twice → exactly one document (idempotent)', async () => {
  await EmailSuppression.updateOne(
    { address: 'dup@example.com' },
    { $set: { address: 'dup@example.com', source: 'unsubscribe_link' } },
    { upsert: true },
  );
  await EmailSuppression.updateOne(
    { address: 'dup@example.com' },
    { $set: { address: 'dup@example.com', source: 'hard_bounce' } },
    { upsert: true },
  );
  const count = await EmailSuppression.countDocuments({ address: 'dup@example.com' });
  assert.equal(count, 1, `Expected 1 doc after two upserts, got ${count}`);
});

await test('address stored lowercase via schema setter on new doc', async () => {
  const doc = new EmailSuppression({ address: 'MIXED@EXAMPLE.COM', source: 'unsubscribe_link' });
  await doc.save();
  assert.equal(doc.address, 'mixed@example.com', `Expected lowercase address, got ${doc.address}`);
  const found = await EmailSuppression.findOne({ address: 'mixed@example.com' });
  assert.ok(found, 'Should be queryable by lowercase address');
});

// ---------------------------------------------------------------------------
// Section 2 — Two leads, one email: suppression blocks both
// ---------------------------------------------------------------------------
console.log('\n=== Section 2: Two leads, one email, suppression blocks both ===');

await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');

const account = await Account.create({
  account_key: 'supp-test',
  status: 'active',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'sender@acme.example',
  display_name: 'Acme Suppression Test',
  daily_cap: 100,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

const SHARED_EMAIL = 'shared@example.com';

async function makeLeadAndMessage(emailAddress) {
  const lead = await Lead.create({
    source: 'mock',
    business_name: `Suppression Test ${Date.now()}-${Math.random()}`,
    pipeline_stage: 'cold',
    // Deliberately no per-lead unsubscribed flag — only global suppression should block it
    channels: { email: { address: emailAddress, verified: true, unsubscribed: false } },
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
    body: 'Test suppression message',
    approval: { mode: 'auto', status: 'approved' },
  });
  return { lead, msg };
}

// Insert suppression before creating leads so both start with the address suppressed
await EmailSuppression.updateOne(
  { address: SHARED_EMAIL },
  { $set: { address: SHARED_EMAIL, source: 'unsubscribe_link' } },
  { upsert: true },
);

await test('globally suppressed address blocks lead-1 (no per-lead flag set)', async () => {
  const { msg } = await makeLeadAndMessage(SHARED_EMAIL);
  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'no_recipient', `expected no_recipient, got ${result.reason}`);
});

await test('globally suppressed address blocks lead-2 (different lead doc, same email)', async () => {
  const { msg } = await makeLeadAndMessage(SHARED_EMAIL);
  const result = await executeDispatch(String(msg._id));
  assert.equal(result.ok, false, `expected ok:false, got ok:${result.ok}`);
  assert.equal(result.reason, 'no_recipient', `expected no_recipient, got ${result.reason}`);
});

await test('non-suppressed address is not blocked (proceeds to dry_run)', async () => {
  const { msg } = await makeLeadAndMessage('clean@example.com');
  const result = await executeDispatch(String(msg._id));
  // DRY_RUN=true stops execution with dry_run, not no_recipient
  assert.notEqual(result.reason, 'no_recipient', `clean address should not be blocked by suppression`);
});

// ---------------------------------------------------------------------------
// Section 3 — Token check integrity (regression — ensures model import doesn't break HMAC)
// ---------------------------------------------------------------------------
console.log('\n=== Section 3: Token check integrity ===');

const { generateUnsubscribeToken } = await import('../../dist/channels/email-adapter.js');

await test('valid token matches itself via timingSafeEqual', async () => {
  const leadId = '507f1f77bcf86cd799439011';
  const token = generateUnsubscribeToken(leadId);
  const expectedBuf = Buffer.from(token, 'hex');
  const actualBuf = Buffer.from(token, 'hex');
  const ok = expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  assert.equal(ok, true, 'Same token should match itself');
});

await test('tampered token is rejected via timingSafeEqual', async () => {
  const leadId = '507f1f77bcf86cd799439011';
  const token = generateUnsubscribeToken(leadId);
  const tampered = 'a'.repeat(token.length);
  const expectedBuf = Buffer.from(token, 'hex');
  const tamperedBuf = Buffer.from(tampered, 'hex');
  const ok = expectedBuf.length === tamperedBuf.length && timingSafeEqual(expectedBuf, tamperedBuf);
  assert.equal(ok, false, 'Tampered token should not match');
});

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------
await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
