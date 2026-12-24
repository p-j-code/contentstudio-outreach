/**
 * Outreach worker crash safety: if executeStep THROWS
 * (as opposed to resolving ok:false with a reason) immediately after
 * OutreachSequence.create() has already persisted the new sequence row,
 * the sequence must not be left stranded 'active' at step 0 forever.
 * handleFirstTouch's try/catch around the post-create executeStep call must:
 *   1. mark the sequence status='errored' (not stuck 'active'),
 *   2. fire exactly one operator alert (sendToOperatorCritical) for it.
 *
 * Section A — executeStep throws → sequence errored + alert fires.
 * Section B — control: executeStep resolving ok:false (no throw) still takes
 *   the pre-existing 'failed'/'parked' path, unaffected by the new catch.
 *
 * Run: npx tsc && npm run build && node tests/unit/outreach-crash-safety.test.mjs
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

const { Lead } = await import('../../dist/db/models/lead.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { config } = await import('../../dist/config/loader.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { handleFirstTouch, __setExecuteStepForTest } = await import('../../dist/jobs/workers/outreach.js');

// Bypass the outreach-readiness gate entirely (tier/research/pains checks are
// out of scope for this test — we're exercising the crash path, not the gate).
config().agent.outreach_readiness = { enabled: false };

// ══════════════════════════════════════════════════════════════
// Section A — executeStep throws right after create → errored + alerted
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: executeStep throw → sequence errored, operator alerted ===\n');

const leadA = await Lead.create({
  source: 'mock',
  business_name: 'Crash Safety Bakes',
  tier: 'A',
  channels: { email: { address: 'owner@crash-safety.example.com', verified: true, unsubscribed: false } },
});

let alertCalls = 0;
let lastAlertMessage = '';
__setCriticalSendFnForTest(async (_brand, message) => {
  alertCalls++;
  lastAlertMessage = message;
  return true;
});

__setExecuteStepForTest(async () => {
  throw new Error('simulated executeStep crash (e.g. an unhandled adapter exception)');
});

const resultA = await handleFirstTouch({
  kind: 'first_touch',
  lead_id: String(leadA._id),
  strategy_name: 'email_first_direct',
});

__setExecuteStepForTest(null); // restore real executeStep
__setCriticalSendFnForTest(null); // restore

ok('handleFirstTouch reports ok:false (execute_step_threw)', resultA.ok, false);
ok('handleFirstTouch surfaces reason execute_step_threw', resultA.reason, 'execute_step_threw');
ok('handleFirstTouch returns the sequence_id it created', typeof resultA.sequence_id, 'string');

const seqA = await OutreachSequence.findById(resultA.sequence_id).lean();
ok('sequence exists (was persisted before the throw)', seqA !== null, true);
ok("sequence status is 'errored', NOT stuck 'active'", seqA.status, 'errored');
ok('sequence current_step is still 0 (never advanced)', seqA.current_step, 0);
ok('sequence ended_at is set', seqA.ended_at != null, true);
ok('sequence ended_reason records the throw', String(seqA.ended_reason).startsWith('execute_step_threw:'), true);
ok('operator alert fired EXACTLY once', alertCalls, 1);
ok('alert message names the sequence id', lastAlertMessage.includes(String(seqA._id)), true);

// A second first_touch job for the SAME lead must be able to proceed (the
// active-sequence guard only blocks on status==='active'; 'errored' is off
// that partial-unique index, so the lead is re-seedable per the).
const noLongerActive = await OutreachSequence.findOne({ lead_id: leadA._id, status: 'active' }).lean();
ok('no active sequence remains for the lead (re-seedable)', noLongerActive, null);

// ══════════════════════════════════════════════════════════════
// Section B — control: a clean ok:false (no throw) is unaffected
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: control — ok:false without a throw still takes the pre-existing path ===\n');

const leadB = await Lead.create({
  source: 'mock',
  business_name: 'Clean Failure Bakes',
  tier: 'A',
  channels: { email: { address: 'owner@clean-failure.example.com', verified: true, unsubscribed: false } },
});

let alertCallsB = 0;
__setCriticalSendFnForTest(async () => {
  alertCallsB++;
  return true;
});

__setExecuteStepForTest(async () => ({ ok: false, reason: 'no_wa_template_for_angle:soft_intro' }));

const resultB = await handleFirstTouch({
  kind: 'first_touch',
  lead_id: String(leadB._id),
  strategy_name: 'email_first_direct',
});

__setExecuteStepForTest(null);
__setCriticalSendFnForTest(null);

ok('control: handleFirstTouch reports ok:false', resultB.ok, false);
ok('control: reason is the real executeStep reason, not execute_step_threw', resultB.reason, 'no_wa_template_for_angle:soft_intro');

const seqB = await OutreachSequence.findById(resultB.sequence_id).lean();
ok("control: sequence status is 'failed' (pre-existing path), not 'errored'", seqB.status, 'failed');
ok('control: no operator alert fires on a clean ok:false (no crash)', alertCallsB, 0);

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ a create-then-throw first_touch is marked errored (not stuck active) ' +
      'and alerts the operator exactly once; a clean ok:false result is unaffected.',
  );
}
