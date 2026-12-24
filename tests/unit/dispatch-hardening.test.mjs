/**
 * Smoke test: executeDispatch hardening
 *
 * Section 1 — isNonRetryable for channel_rate_limited (pure)
 * Section 2 — rate_limited reason is retryable (pure)
 * Section 3 — WA opted-out lead returns no_recipient (Mongo)
 * Section 4 — WA opted_in=undefined lead is NOT suppressed (Mongo)
 * Section 5 — WA opted_in=true lead is NOT suppressed (Mongo)
 *
 * Run: node tests/unit/dispatch-hardening.test.mjs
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
// Section 1 — isNonRetryable (pure, no Mongo)
// ============================================================
console.log('\nSection 1 — isNonRetryable checks');

const { isNonRetryable } = await import('../../dist/conversation/orchestrator.js');

ok("isNonRetryable('channel_rate_limited') === false (retryable)", isNonRetryable('channel_rate_limited'), false);
ok("isNonRetryable('channel_adapter_error') === true (no regression)", isNonRetryable('channel_adapter_error'), true);
ok("isNonRetryable('no_recipient') === true (no regression)", isNonRetryable('no_recipient'), true);

// ============================================================
// Section 2 — rate_limited reason is retryable (pure, no Mongo)
// ============================================================
console.log('\nSection 2 — channel_rate_limited is retryable');

ok(
  "channel_rate_limited absent from NON_RETRYABLE set (isNonRetryable returns false)",
  isNonRetryable('channel_rate_limited'),
  false,
);

// ============================================================
// Section 3–5 — WA opt-out suppression (Mongo)
// ============================================================
console.log('\nSection 3–5 — WA dispatch-time opt-out (Mongo)');

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { Types } = await import('mongoose');

const waAccount = await Account.create({
  account_key: 'test-wa-optout',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000000',
  display_name: 'WA Opt-Out Test Account',
  roles: [],
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

// ── Section 3: opted_in === false → no_recipient ──────────────────────────
console.log('\nSection 3 — opted_in === false → no_recipient');

const leadOptedOut = await Lead.create({
  source: 'mock',
  business_name: 'Opted Out Bakes',
  channels: {
    whatsapp: { number: '+910000020000', opted_in: false },
  },
});

const draftOptedOut = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: leadOptedOut._id,
  account_id: waAccount._id,
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Test WA opted-out message',
  approval: { mode: 'auto', status: 'queued' },
});

const resultOptedOut = await executeDispatch(String(draftOptedOut._id));
console.log('  opted_in=false result:', JSON.stringify(resultOptedOut));
ok("opted_in=false → reason is 'no_recipient'", resultOptedOut.reason, 'no_recipient');
ok("opted_in=false → ok is false", resultOptedOut.ok, false);

// ── Section 4: opted_in === undefined → passes through to dry_run ─────────
console.log('\nSection 4 — opted_in === undefined → dry_run (not suppressed)');

const leadOptInUndef = await Lead.create({
  source: 'mock',
  business_name: 'Unknown OptIn Bakes',
  channels: {
    whatsapp: { number: '+910000020001' }, // opted_in omitted
  },
});

const draftOptInUndef = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: leadOptInUndef._id,
  account_id: waAccount._id,
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Test WA opted_in-undefined message',
  approval: { mode: 'auto', status: 'queued' },
});

const resultOptInUndef = await executeDispatch(String(draftOptInUndef._id));
console.log('  opted_in=undefined result:', JSON.stringify(resultOptInUndef));
ok("opted_in=undefined → reason is 'dry_run' (reached guardSend)", resultOptInUndef.reason, 'dry_run');
ok("opted_in=undefined → ok is false (dry-run blocked, not opt-out)", resultOptInUndef.ok, false);

// ── Section 5: opted_in === true → passes through to dry_run ─────────────
console.log('\nSection 5 — opted_in === true → dry_run (not suppressed)');

const leadOptedIn = await Lead.create({
  source: 'mock',
  business_name: 'Opted In Bakes',
  channels: {
    whatsapp: { number: '+910000020002', opted_in: true },
  },
});

const draftOptedIn = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: leadOptedIn._id,
  account_id: waAccount._id,
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Test WA opted_in=true message',
  approval: { mode: 'auto', status: 'queued' },
});

const resultOptedIn = await executeDispatch(String(draftOptedIn._id));
console.log('  opted_in=true result:', JSON.stringify(resultOptedIn));
ok("opted_in=true → reason is 'dry_run' (reached guardSend)", resultOptedIn.reason, 'dry_run');
ok("opted_in=true → ok is false (dry-run blocked, not opt-out)", resultOptedIn.ok, false);

await stopTestMongo();

// ============================================================
// Summary
// ============================================================
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
