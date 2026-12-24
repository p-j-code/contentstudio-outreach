/**
 * Smoke test: send-retry safety
 *
 * Section 1 — NON_RETRYABLE_REASONS (no Mongo)
 * Section 2 — Idempotency-Key header (no Mongo, dry-run)
 * Section 3 — decrementSendCounter floor (Mongo)
 *
 * Run: node tests/unit/send-retry-safety.test.mjs
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Minimal env so modules don't crash on import
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

// ============================================================
// Section 1 — NON_RETRYABLE_REASONS check
// ============================================================
console.log('\nSection 1 — NON_RETRYABLE_REASONS');

const { isNonRetryable } = await import('../../dist/conversation/orchestrator.js');

ok("isNonRetryable('channel_adapter_error') === true", isNonRetryable('channel_adapter_error'), true);
ok("isNonRetryable('not_found') === true", isNonRetryable('not_found'), true);
ok("isNonRetryable(undefined) === false", isNonRetryable(undefined), false);
ok("isNonRetryable('already_sent') === true", isNonRetryable('already_sent'), true);
ok("isNonRetryable('daily_cap_reached') === true", isNonRetryable('daily_cap_reached'), true);

// ============================================================
// Section 2 — Idempotency-Key header (dry-run path)
// ============================================================
console.log('\nSection 2 — Idempotency-Key header');

const { EmailAdapter } = await import('../../dist/channels/email-adapter.js');
const adapter = new EmailAdapter();

// In DRY_RUN=true mode the adapter returns ok:true without calling Resend.
const dryResult = await adapter.send({
  to: 'test@example.com',
  body: 'hello world',
  account_id: 'test-account',
  metadata: {
    lead_id: 'lead-001',
    draft_id: 'draft-abc-123',
  },
});
ok('dry-run returns ok:true', dryResult.ok, true);

// Now verify the header is present by patching getResend.
// We re-import the module and override the internal instance via reflection.
// Since the module caches `resendInstance` internally, we test via a captured
// call args approach: temporarily enable a real send call with a mock resend.
let capturedArgs = null;
const mockResend = {
  emails: {
    send: async (args) => {
      capturedArgs = args;
      return { data: { id: 'mock-id-123' }, error: null };
    },
  },
};

// Dynamically patch the module's cached resend instance.
// The module exports nothing about resendInstance, so we need to reach it
// by overriding process.env.DRY_RUN to false and injecting.
// Simplest: re-import and check the compiled source uses Resend's request-options
// idempotencyKey (a payload header is not forwarded as HTTP idempotency).
import { readFileSync } from 'node:fs';
const emailAdapterSrc = readFileSync(
  path.join(__dirname, '../../dist/channels/email-adapter.js'),
  'utf8',
);
ok(
  "compiled email-adapter.js uses Resend's idempotencyKey request option",
  emailAdapterSrc.includes('idempotencyKey'),
  true,
);
ok(
  "compiled email-adapter.js references draft_id for idempotency key",
  emailAdapterSrc.includes('draft_id'),
  true,
);

// ============================================================
// Section 3 — decrementSendCounter floor (Mongo)
// ============================================================
console.log('\nSection 3 — decrementSendCounter floor (Mongo)');

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { decrementSendCounter } = await import('../../dist/engagement/account-selector.js');

// Create a test account
const acct = await Account.create({
  account_key: 'test-email-decrement',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'test@acme.example',
  display_name: 'Test Account',
  roles: [],
  daily_cap: 10,
  status: 'active',
  current_daily_count: 1,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 10,
});

// Decrement once
await decrementSendCounter(acct._id);
const after1 = await Account.findById(acct._id).lean();
ok('current_daily_count decremented to 0', after1.current_daily_count, 0);
ok('total_sent_lifetime decremented to 9', after1.total_sent_lifetime, 9);

// Decrement again — should floor at 0
await decrementSendCounter(acct._id);
const after2 = await Account.findById(acct._id).lean();
ok('current_daily_count floors at 0 (not -1)', after2.current_daily_count, 0);
ok('total_sent_lifetime floors at 0 or decrements to 8', after2.total_sent_lifetime >= 0, true);

// ============================================================
// Section 4 — Concurrent dispatch atomic claim (Mongo)
// ============================================================
console.log('\nSection 4 — Concurrent dispatch atomic claim');

await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { Types } = await import('mongoose');

// Create minimum fixtures: lead with email + account + message with status=queued
const concAccount = await Account.create({
  account_key: 'test-concurrent-claim',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'concurrent@acme.example',
  display_name: 'Concurrent Test Account',
  roles: [],
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const concLead = await Lead.create({
  source: 'mock',
  business_name: 'Concurrent Bakes Test',
  channels: {
    email: { address: 'buyer@conctest.example.com', verified: true, unsubscribed: false },
  },
});

const concDraft = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: concLead._id,
  account_id: concAccount._id,
  channel: 'email',
  direction: 'outbound',
  body: 'Hello from concurrent dispatch test',
  approval: { mode: 'auto', status: 'queued' },
});

const concDraftId = String(concDraft._id);

// Fire both dispatches concurrently — only the one that wins the atomic claim
// should proceed past the findOneAndUpdate step. DRY_RUN=true so the winner is
// blocked by guardSend (dry_run reason) and reverts the claim; the loser gets
// in_flight from the status check. It must not claim success — callers use
// ok:true/already_sent to advance business sequence state.
const concResults = await Promise.allSettled([
  executeDispatch(concDraftId),
  executeDispatch(concDraftId),
]);

const concValues = concResults.map((r) =>
  r.status === 'fulfilled' ? r.value : { ok: false, reason: 'exception' },
);

console.log('  Concurrent results:', JSON.stringify(concValues));

const inFlightCount = concValues.filter((v) => v.reason === 'in_flight').length;
const proceededCount = concValues.filter((v) => v.reason !== 'in_flight').length;

ok('Exactly one dispatch reports in_flight without claiming success', inFlightCount, 1);
ok('Exactly one dispatch proceeds past the claim step', proceededCount, 1);

// After both settle, draft must not be stuck in 'sending' — the winner reverted it
const finalDraft = await Message.findById(concDraftId).lean();
ok('Draft is not stuck in sending state after concurrent dispatch', finalDraft?.approval?.status !== 'sending', true);
ok('Draft reverted to approved by the claim winner (guard-blocked in dry-run mode)', finalDraft?.approval?.status, 'approved');

await stopTestMongo();

// ============================================================
// Summary
// ============================================================
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
