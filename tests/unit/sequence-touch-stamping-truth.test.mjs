/**
 * Sequence touch truth: a touch is `sent` only on confirmed
 * provider acceptance, capped/blocked/shadowed/failed dispatches leave the
 * touch `pending` with a bounded retry + a single operator alert on
 * exhaustion, and creditReplyToLastTouch never credits an unsent draft.
 *
 * Section A — an auto-send touch whose dispatch is blocked (DRY_RUN=true,
 *   guardSend's dry_run gate — the same code path capped/whitelist-blocked/
 *   shadowed dispatches take, all resolving through executeDispatch's
 *   revertSendClaim back to 'approved') leaves the sequence's current_step
 *   unchanged and the touch's own approval_status 'pending', not 'sent' —
 *   and schedules a bounded retry instead of silently advancing.
 * Section B — after DISPATCH_RETRY_LIMIT consecutive failures, the touch
 *   stops retrying (approval_status 'failed') and sendToOperatorCritical
 *   fires EXACTLY once for that touch, even though attemptAutoDispatch ran
 *   DISPATCH_RETRY_LIMIT times.
 * Section C — creditReplyToLastTouch only credits a touch whose message
 *   actually has approval.status==='sent'; a reply against a pending/
 *   never-dispatched touch earns the bandit arm nothing.
 *
 * Run: npx tsc && npm run build && node tests/unit/sequence-touch-stamping-truth.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
 */

import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

// isHalted() reads Redis via bullmqConnection() unless a test connection is
// injected — provide an in-memory stub reporting "not halted" (no Redis here).
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest({ get: async () => null, set: async () => {}, del: async () => {} });

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { executeStep, detectReplyOrAdvance } = await import('../../dist/outreach/touch-runner.js');
const { getSequenceStrategy, DISPATCH_RETRY_LIMIT } = await import('../../dist/outreach/sequences.js');
const { config } = await import('../../dist/config/loader.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

async function seedEmailAccount(key) {
  return Account.create({
    account_key: key,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'outreach@acme.example',
    display_name: 'Test Test Account',
    roles: [],
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

// ══════════════════════════════════════════════════════════════
// Section A — blocked dispatch leaves current_step unchanged + touch pending
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: blocked dispatch does not advance the sequence ===\n');

await seedEmailAccount('p3a-blocked');
config().agent.outreach.auto_send = true; // exercise the auto-send path

const strategy = getSequenceStrategy('email_first_direct');
ok('email_first_direct strategy is configured', Boolean(strategy), true);

const lead = await Lead.create({
  source: 'mock',
  business_name: 'Blocked Dispatch Bakes',
  channels: { email: { address: 'owner@blocked-dispatch.example.com', verified: true, unsubscribed: false } },
});

let seq = await OutreachSequence.create({
  lead_id: lead._id,
  strategy_name: 'email_first_direct',
  status: 'active',
  current_step: 0,
  total_steps: strategy.steps.length,
  started_at: new Date(),
});

// process.env.DRY_RUN is 'true' from the preamble — guardSend's FIRST gate
// (checked before halted/whitelist/shadow) blocks every send with reason
// 'dry_run'; executeDispatch's revertSendClaim resets the draft back to
// 'approved', exactly like a capped/whitelist-blocked/shadowed dispatch.
const stepResult = await executeStep(seq, lead, 1);
ok('executeStep still reports ok:true (a retry was queued, not a hard failure)', stepResult.ok, true);
ok('executeStep reports auto_sent:false', stepResult.auto_sent, false);
ok('executeStep surfaces the real block reason', stepResult.reason, 'dry_run');

seq = await OutreachSequence.findById(seq._id);
ok('sequence current_step is UNCHANGED (still 0)', seq.current_step, 0);
ok('sequence recorded exactly one touch', seq.touches.length, 1);
const touchA = seq.touches[0];
ok("touch approval_status is 'pending', not 'sent'", touchA.approval_status, 'pending');
ok('touch sent_at is not set', touchA.sent_at == null, true);
ok('touch dispatch_attempts is 1', touchA.dispatch_attempts, 1);
ok('touch dispatch_alerted is false', touchA.dispatch_alerted, false);

const draftA = await Message.findById(touchA.message_id).lean();
ok("underlying Message.approval.status is 'approved' (reverted claim), not 'sent'", draftA.approval.status, 'approved');

// ══════════════════════════════════════════════════════════════
// Section B — bounded retry exhaustion: stop retrying + alert exactly once
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: retry exhaustion stops retrying and alerts exactly once ===\n');

let criticalAlertCalls = 0;
__setCriticalSendFnForTest(async () => {
  criticalAlertCalls++;
  return true;
});

// Attempt 1 already ran in Section A (dispatch_attempts=1). Drive the SAME
// touch (step 1, retry re-entry path) through the remaining attempts up to
// DISPATCH_RETRY_LIMIT, reloading the sequence between calls exactly like a
// fresh 'next_touch' BullMQ job would.
let lastResult;
for (let attempt = touchA.dispatch_attempts; attempt < DISPATCH_RETRY_LIMIT; attempt++) {
  lastResult = await executeStep(seq, lead, 1);
  seq = await OutreachSequence.findById(seq._id);
}

ok(`sequence recorded exactly DISPATCH_RETRY_LIMIT=${DISPATCH_RETRY_LIMIT} attempts total`, seq.touches[0].dispatch_attempts, DISPATCH_RETRY_LIMIT);
ok('final attempt reports ok:false (retries exhausted)', lastResult.ok, false);
ok('final attempt reason names retries_exhausted', String(lastResult.reason).startsWith('dispatch_retries_exhausted'), true);
ok("touch approval_status is 'failed' after exhaustion", seq.touches[0].approval_status, 'failed');
ok('touch dispatch_alerted is true', seq.touches[0].dispatch_alerted, true);
ok('sequence current_step is STILL unchanged (still 0) — never silently advanced', seq.current_step, 0);
ok('sendToOperatorCritical fired EXACTLY once for this touch', criticalAlertCalls, 1);

__setCriticalSendFnForTest(null); // restore

// ══════════════════════════════════════════════════════════════
// Section C — creditReplyToLastTouch only credits a message that actually sent
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: creditReplyToLastTouch gates on approval.status===sent ===\n');

await OpenerVariant.deleteMany({});
await OpenerVariant.create({
  template_family: 'standard',
  variant_letter: 'A',
  persona: 'brand_team',
  language: 'hinglish',
  channel: 'email',
  replies_7d: 0,
});

async function buildReplyScenario(approvalStatus) {
  const scenarioLead = await Lead.create({
    source: 'mock',
    business_name: `Credit Scenario (${approvalStatus})`,
    channels: { email: { address: `credit-${approvalStatus}@example.com`, verified: true } },
  });
  const acct = await seedEmailAccount(`p3a-credit-${approvalStatus}`);
  const conv = await Conversation.create({
    lead_id: scenarioLead._id,
    channel: 'email',
    started_at: new Date(),
  });
  const outboundMsg = await Message.create({
    conversation_id: conv._id,
    lead_id: scenarioLead._id,
    account_id: acct._id,
    channel: 'email',
    direction: 'outbound',
    body: 'Hello from the credit-gating test.',
    variant_label: 'opener:standard/A',
    approval: { mode: 'auto', status: approvalStatus, original_draft: 'Hello from the credit-gating test.' },
  });
  const now = new Date();
  const scenarioSeq = await OutreachSequence.create({
    lead_id: scenarioLead._id,
    strategy_name: 'email_first_direct',
    status: 'active',
    current_step: 1,
    total_steps: 3,
    started_at: new Date(now.getTime() - 60 * 60 * 1000),
    last_touch_at: now,
    touches: [
      {
        step: 1,
        channel: 'email',
        message_id: outboundMsg._id,
        approval_status: approvalStatus === 'sent' ? 'sent' : 'pending',
        sent_at: approvalStatus === 'sent' ? now : undefined,
        body_preview: 'Hello',
        angle: 'soft_intro',
      },
    ],
  });
  await Message.create({
    conversation_id: outboundMsg.conversation_id,
    lead_id: scenarioLead._id,
    account_id: acct._id,
    channel: 'email',
    direction: 'inbound',
    body: 'Reply text',
    createdAt: new Date(now.getTime() + 5 * 60 * 1000),
  });
  await detectReplyOrAdvance(scenarioSeq, scenarioLead);
  const arm = await OpenerVariant.findOne({ template_family: 'standard', variant_letter: 'A', channel: 'email' }).lean();
  return arm?.replies_7d ?? 0;
}

const repliesAfterPending = await buildReplyScenario('pending');
ok('a reply against a PENDING (never-sent) touch credits NOTHING', repliesAfterPending, 0);

const repliesAfterSent = await buildReplyScenario('sent');
ok('a reply against a SENT touch credits the arm (+1)', repliesAfterSent, 1);

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ a touch is sent only on confirmed provider acceptance; blocked ' +
      'dispatches retry with a bounded budget and alert exactly once on exhaustion; ' +
      'creditReplyToLastTouch never credits a ghost send.',
  );
}
