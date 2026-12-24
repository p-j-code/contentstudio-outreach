/**
 * Smoke test: outreach draft account_id persistence
 *
 * Section 1 — Schema enforcement: Message.create without account_id throws ValidationError
 * Section 2 — dispatchDraft (calls executeDispatch() directly instead
 *   of enqueueing) never re-selects an account — it reuses the account_id already
 *   persisted on the draft, even in DRY_RUN where the guard blocks the send
 * Section 3 — executeDispatch reads account_id from document (dry-run, expects dry_run reason)
 *
 * Run: node tests/unit/outreach-account-id.test.mjs
 */

process.env.MONGODB_URI       ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME   ||= 'acme-test';
process.env.REDIS_URL         ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN||= 'dummy';
process.env.AI_PROVIDER_MODE  ||= 'mock';
process.env.AGENT_ENV         ||= 'local';
process.env.DISABLE_QUEUE     ||= '1';
process.env.DRY_RUN           ||= 'true';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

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
// Section 1 — Schema enforcement: account_id is required
// ============================================================
console.log('\nSection 1 — Schema enforcement: account_id is required');

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Message } = await import('../../dist/db/models/message.js');
const { Types } = await import('mongoose');

let schemaError = null;
try {
  await Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: new Types.ObjectId(),
    // account_id intentionally omitted
    channel: 'email',
    direction: 'outbound',
    body: 'test body',
  });
} catch (err) {
  schemaError = err;
}
ok('Message.create without account_id throws ValidationError', schemaError?.name, 'ValidationError');
ok('Error mentions account_id field', schemaError?.message?.includes('account_id'), true);

// ============================================================
// Section 2 — dispatchDraft persists account_id on the Message document
// ============================================================
console.log('\nSection 2 — dispatchDraft reuses the draft\'s account_id (no re-selection)');

await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const acct = await Account.create({
  account_key: 'test-outreach-email',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'outreach@acme.example',
  display_name: 'Outreach Test Account',
  roles: [],
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const lead = await Lead.create({
  source: 'mock',
  business_name: 'Outreach Test Bakes',
  channels: {
    email: { address: 'buyer@outreach-test.example.com', verified: true, unsubscribed: false },
  },
});

// Draft created with account_id (as executeStep will do after fix).
const draft = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: lead._id,
  account_id: acct._id,
  channel: 'email',
  direction: 'outbound',
  body: 'Hello, we help bakeries grow.',
  variant_label: 'opener:standard/A',
  approval: { mode: 'auto', status: 'approved', original_draft: 'Hello, we help bakeries grow.' },
});

const { dispatchDraft } = await import('../../dist/outreach/touch-runner.js');

const result = await dispatchDraft(
  draft._id,
  lead,
  'email',
);

const reloaded = await Message.findById(draft._id).lean();
// DRY_RUN=true (this file's env default) means executeDispatch's guard blocks the
// send — dispatchDraft correctly reports ok:false with the real block reason
// instead of pretending an enqueue succeeded.
ok('dispatchDraft returns ok:false in DRY_RUN (guard-blocked, not a real send)', result.ok, false);
ok('dispatchDraft reason is dry_run', result.reason, 'dry_run');
ok('Message.account_id is unchanged after dispatchDraft', reloaded?.account_id != null, true);
ok(
  'Message.account_id still matches the ORIGINALLY selected account (no re-selection)',
  String(reloaded?.account_id),
  String(acct._id),
);
ok(
  'Message.approval.status reverted to approved after the guard block (not stuck queued/sending)',
  reloaded?.approval?.status,
  'approved',
);

// ============================================================
// Section 3 — executeDispatch reads account_id from document (dry-run)
// ============================================================
console.log('\nSection 3 — executeDispatch reads account_id from document (dry-run)');

// Reset status to approved so executeDispatch can claim it
await Message.updateOne({ _id: draft._id }, { $set: { 'approval.status': 'approved' } });

const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const dispResult = await executeDispatch(String(draft._id));

ok(
  'executeDispatch reason is dry_run (not daily_cap_reached)',
  dispResult.reason,
  'dry_run',
);
ok('executeDispatch does not crash', dispResult.ok !== undefined, true);

// ============================================================
// Cleanup + summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
