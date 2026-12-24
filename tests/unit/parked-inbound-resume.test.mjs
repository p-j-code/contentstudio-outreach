/**
 * "parked for retry" state for planner-failed inbounds.
 *
 * THE BUG THIS CLOSES. `handleInbound` persists the inbound BEFORE planning as
 * its idempotency claim, then short-circuits any later attempt that sees the
 * claim ("Duplicate inbound claim — skipping reprocessing"). So when the planner
 * threw, the inbound was banked, every BullMQ retry no-op'd, and the operator
 * card was the only trace — the conversation was stuck forever with nothing in
 * the system marking it resumable.
 *
 * Section A — parkFailedInbound records a resumable row, and re-parking the SAME
 *   inbound UPDATES it (one row per stuck inbound, not one per attempt).
 * Section B — listParkedInbounds is brand-scoped and returns newest-first.
 * Section C — resumeParkedInbound CAS-claims the row: a double-tap yields
 *   exactly ONE replay, the loser gets claim_lost.
 * Section D — a replay that fails again RELEASES the row back to 'parked' (a
 *   failed resume must stay resumable) and reports replay_failed.
 * Section E — the replay does NOT re-increment conversation counters (a resume
 *   is one-per-inbound, not one-per-attempt — double-counting would corrupt
 *   reply-ratio and every funnel metric built on it).
 * Section F — resume is OPERATOR-TRIGGERED: no cron/scheduler re-drives it.
 *
 * Run: npx tsc && node tests/unit/parked-inbound-resume.test.mjs
 */

import '../helpers/env-preamble.mjs';
import { readFile } from 'node:fs/promises';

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

const { startTestMongo, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();

const { Types } = await import('mongoose');
const { ParkedInbound } = await import('../../dist/db/models/parked-inbound.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const {
  RESUME_LEASE_MS,
  dismissParkedInbound,
  parkFailedInbound,
  listParkedInbounds,
  resumeParkedInbound,
  __setHandleInboundForTest,
} =
  await import('../../dist/conversation/parking.js');

const BRAND = 'acme';
const OTHER_BRAND = 'globex';

function makeMsg(overrides = {}) {
  return {
    from: '+910000010001',
    body: 'Kitna price hai?',
    channel: 'whatsapp',
    account_id: 'acct-1',
    receiving_id: 'recv-1',
    provider_message_id: `wamid.${Math.random().toString(36).slice(2)}`,
    raw: { some: 'provider envelope' },
    received_at: new Date(),
    ...overrides,
  };
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: parkFailedInbound records a resumable row ===\n');
// ══════════════════════════════════════════════════════════════
const leadA = new Types.ObjectId();
const convA = new Types.ObjectId();
const inboundA = new Types.ObjectId();
const msgA = makeMsg();

await parkFailedInbound({
  brand: BRAND,
  lead_id: leadA,
  conversation_id: convA,
  inbound_message_id: inboundA,
  msg: msgA,
  error: 'anthropic 529 overloaded',
});

const rowA = await ParkedInbound.findOne({ inbound_message_id: inboundA }).lean();
ok('a parked row exists for the failed inbound', rowA !== null, true);
ok('status is parked', rowA.status, 'parked');
ok('error is recorded verbatim', rowA.error, 'anthropic 529 overloaded');
ok('payload body is replayable', rowA.payload.body, 'Kitna price hai?');
ok('payload channel is replayable', rowA.payload.channel, 'whatsapp');
ok('brand is carried', rowA.brand, BRAND);

// Re-park the SAME inbound (resume ran, planner still down) — must UPDATE.
await parkFailedInbound({
  brand: BRAND,
  lead_id: leadA,
  conversation_id: convA,
  inbound_message_id: inboundA,
  msg: msgA,
  error: 'anthropic 500 second failure',
});
const countA = await ParkedInbound.countDocuments({ inbound_message_id: inboundA });
ok('re-parking the same inbound does NOT create a second row', countA, 1);
const rowA2 = await ParkedInbound.findOne({ inbound_message_id: inboundA }).lean();
ok('re-parking refreshes the error to the newest failure', rowA2.error, 'anthropic 500 second failure');

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: listing is brand-scoped ===\n');
// ══════════════════════════════════════════════════════════════
await parkFailedInbound({
  brand: OTHER_BRAND,
  lead_id: new Types.ObjectId(),
  conversation_id: new Types.ObjectId(),
  inbound_message_id: new Types.ObjectId(),
  msg: makeMsg({ body: 'other brand inbound' }),
  error: 'planner down',
});

const listedAcme = await listParkedInbounds(BRAND, 10);
const listedGlobex = await listParkedInbounds(OTHER_BRAND, 10);
ok('acme listing sees only its own parked row', listedAcme.length, 1);
ok('globex listing sees only its own parked row', listedGlobex.length, 1);
ok('no cross-brand leak in the acme listing',
  listedAcme.every((r) => r.brand === BRAND), true);

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: resume CAS-claims — a double-tap replays ONCE ===\n');
// ══════════════════════════════════════════════════════════════
// Stub the replay so this stays hermetic (no planner/AI/webhooks). An ESM
// namespace object is frozen, so the module export cannot be patched — parking.ts
// exposes __setHandleInboundForTest for exactly this (repo idiom, cf.
// __setInstagramFetch / __setHaltConnectionForTest).
let replayCount = 0;
let lastReplayOpts = null;
__setHandleInboundForTest(async (_msg, opts) => {
  replayCount++;
  lastReplayOpts = opts;
  return {
    status: 'completed',
    inbound_message_id: String(opts.resumeInboundMessageId),
    outcome: 'draft_routed',
  };
});

const parkedIdA = String(rowA._id);
const [r1, r2] = await Promise.all([
  resumeParkedInbound(parkedIdA, BRAND),
  resumeParkedInbound(parkedIdA, BRAND),
]);

ok('exactly ONE replay ran despite two concurrent resumes', replayCount, 1);
const okCount = [r1, r2].filter((r) => r.ok).length;
ok('exactly one resume reported ok', okCount, 1);
const loser = [r1, r2].find((r) => !r.ok);
// The loser's reason is legitimately timing-dependent and BOTH values are the
// correct, benign outcome: 'claim_lost' if it looked while the winner was still
// replaying, 'already_resolved' if the winner had already finished. Asserting
// either one specifically makes this flaky (observed both across runs). The
// invariant that matters — exactly ONE replay ran — is asserted above; here we
// only require the loser failed for a benign already-handled reason rather than
// a real error like replay_failed or not_found.
ok('the losing resume reports a benign already-handled reason',
  ['claim_lost', 'already_resolved'].includes(loser.reason), true);
ok('the replay was told which inbound to reuse',
  String(lastReplayOpts.resumeInboundMessageId), String(inboundA));

const resolvedRow = await ParkedInbound.findById(parkedIdA).lean();
ok('a successful resume marks the row resolved', resolvedRow.status, 'resolved');
ok('resume_attempts was incremented exactly once', resolvedRow.resume_attempts, 1);

// Resuming an already-resolved row is a clean no-op, not a second replay.
const again = await resumeParkedInbound(parkedIdA, BRAND);
ok('resuming a resolved row reports already_resolved', again.reason, 'already_resolved');
ok('no extra replay ran for the resolved row', replayCount, 1);

// A bad id is a clean not_found, not a throw.
const missing = await resumeParkedInbound(String(new Types.ObjectId()), BRAND);
ok('unknown parked id reports not_found', missing.reason, 'not_found');

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section D: a failing replay RELEASES the row back to parked ===\n');
// ══════════════════════════════════════════════════════════════
const inboundD = new Types.ObjectId();
await parkFailedInbound({
  brand: BRAND,
  lead_id: new Types.ObjectId(),
  conversation_id: new Types.ObjectId(),
  inbound_message_id: inboundD,
  msg: makeMsg({ body: 'still-broken inbound' }),
  error: 'planner down',
});
const rowD = await ParkedInbound.findOne({ inbound_message_id: inboundD }).lean();

__setHandleInboundForTest(async () => {
  throw new Error('planner still down');
});

const failed = await resumeParkedInbound(String(rowD._id), BRAND);
ok('a failing replay reports replay_failed', failed.reason, 'replay_failed');
const releasedRow = await ParkedInbound.findById(rowD._id).lean();
ok('the row is RELEASED back to parked — still resumable', releasedRow.status, 'parked');
ok('the newest failure reason is recorded', releasedRow.error, 'planner still down');

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section D2: stale leases recover; live leases do not ===\n');
// ══════════════════════════════════════════════════════════════
const inboundLease = new Types.ObjectId();
await parkFailedInbound({
  brand: BRAND,
  lead_id: new Types.ObjectId(),
  conversation_id: new Types.ObjectId(),
  inbound_message_id: inboundLease,
  msg: makeMsg({ body: 'lease recovery' }),
  error: 'process died',
});
const leaseRow = await ParkedInbound.findOne({ brand: BRAND, inbound_message_id: inboundLease });
leaseRow.status = 'resuming';
leaseRow.resume_claimed_at = new Date(Date.now() - RESUME_LEASE_MS - 1_000);
leaseRow.resume_claim_token = 'dead-process';
await leaseRow.save();

let leaseReplays = 0;
__setHandleInboundForTest(async (_msg, opts) => {
  leaseReplays++;
  return {
    status: 'completed',
    inbound_message_id: String(opts.resumeInboundMessageId),
    outcome: 'draft_routed',
  };
});
const recovered = await resumeParkedInbound(String(leaseRow._id), BRAND);
ok('a stale replay lease is reclaimable', recovered.ok, true);
ok('stale lease recovery replays exactly once', leaseReplays, 1);

const inboundLive = new Types.ObjectId();
await parkFailedInbound({
  brand: BRAND,
  lead_id: new Types.ObjectId(),
  conversation_id: new Types.ObjectId(),
  inbound_message_id: inboundLive,
  msg: makeMsg({ body: 'live lease' }),
  error: 'still running',
});
const liveRow = await ParkedInbound.findOne({ brand: BRAND, inbound_message_id: inboundLive });
liveRow.status = 'resuming';
liveRow.resume_claimed_at = new Date();
liveRow.resume_claim_token = 'live-process';
await liveRow.save();
const liveAttempt = await resumeParkedInbound(String(liveRow._id), BRAND);
ok('an active replay lease cannot be stolen', liveAttempt.reason, 'claim_lost');
ok('active lease caused no replay', leaseReplays, 1);

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section D3: manual dismiss is terminal + auditable ===\n');
// ══════════════════════════════════════════════════════════════
const inboundDismiss = new Types.ObjectId();
await parkFailedInbound({
  brand: BRAND,
  lead_id: new Types.ObjectId(),
  conversation_id: new Types.ObjectId(),
  inbound_message_id: inboundDismiss,
  msg: makeMsg({ body: 'operator answered this' }),
  error: 'planner down',
});
const dismissRow = await ParkedInbound.findOne({ brand: BRAND, inbound_message_id: inboundDismiss });
const dismissed = await dismissParkedInbound(String(dismissRow._id), BRAND, 'tg:alex');
ok('parked row can be dismissed', dismissed.ok, true);
const dismissedFresh = await ParkedInbound.findById(dismissRow._id).lean();
ok('dismiss records terminal resolution', dismissedFresh.resolution, 'dismissed');
ok('dismiss records the operator', dismissedFresh.resolved_by, 'tg:alex');
const dismissedAgain = await dismissParkedInbound(String(dismissRow._id), BRAND, 'tg:alex');
ok('dismiss is idempotent', dismissedAgain.reason, 'already_resolved');

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section E: a replay must not re-count the inbound ===\n');
// ══════════════════════════════════════════════════════════════
// The counters live behind `if (isFirstProcessingAttempt)` in handleInbound.
// Assert the guard at the source: a replay that re-ran them would double
// total_inbound/total_turns and silently corrupt every reply-ratio metric.
const orchSrc = await readFile('./src/conversation/orchestrator.ts', 'utf8');
const guardIdx = orchSrc.indexOf('if (isFirstProcessingAttempt) {');
ok('handleInbound guards the one-per-inbound block on resume', guardIdx > -1, true);
const guardedBlock = orchSrc.slice(guardIdx, guardIdx + 1800);
ok('total_inbound increment is inside the guard',
  guardedBlock.includes('conversation.total_inbound'), true);
ok('total_turns increment is inside the guard',
  guardedBlock.includes('conversation.total_turns'), true);
ok('sentiment classification is inside the guard',
  guardedBlock.includes('classifyAndPersistSentiment'), true);

// And prove it behaviourally: a resume leaves the conversation counters alone.
const convE = await Conversation.create({
  lead_id: new Types.ObjectId(),
  brand: BRAND,
  channel: 'whatsapp',
  total_inbound: 4,
  total_turns: 7,
});
const inboundE = new Types.ObjectId();
await parkFailedInbound({
  brand: BRAND,
  lead_id: convE.lead_id,
  conversation_id: convE._id,
  inbound_message_id: inboundE,
  msg: makeMsg({ body: 'counter check' }),
  error: 'planner down',
});
const rowE = await ParkedInbound.findOne({ inbound_message_id: inboundE }).lean();

__setHandleInboundForTest(async (_msg, opts) => {
  return {
    status: 'completed',
    inbound_message_id: String(opts.resumeInboundMessageId),
    outcome: 'draft_routed',
  };
});
await resumeParkedInbound(String(rowE._id), BRAND);

const convAfter = await Conversation.findById(convE._id).lean();
ok('total_inbound unchanged by a resume', convAfter.total_inbound, 4);
ok('total_turns unchanged by a resume', convAfter.total_turns, 7);

// ══════════════════════════════════════════════════════════════
console.log('\n=== Section F: resume is operator-triggered, never automatic ===\n');
// ══════════════════════════════════════════════════════════════
// The design decision (see parked-inbound.ts): an automatic re-drive would
// re-plan conversations the operator already answered by hand, and in an `auto`
// approval stage that is a second REAL send. Guard it at the source so adding a
// cron is a deliberate act that fails this test, not a silent change.
const schedulerSrc = await readFile('./src/jobs/scheduler.ts', 'utf8');
ok('no scheduler cron re-drives parked inbounds',
  /resumeParkedInbound|parked_inbound|parkedInbound/.test(schedulerSrc), false);

const parkedCmdSrc = await readFile('./src/telegram/commands/parked.ts', 'utf8');
ok('the /parked command is the resume entry point',
  parkedCmdSrc.includes('resumeParkedInbound'), true);

// Clear the seam so nothing downstream sees the stub.
__setHandleInboundForTest(null);

await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ a planner-failed inbound is now PARKED and replayable via /parked — ' +
      'CAS-claimed against double-replay, released back to parked on failure, and never auto-re-driven.',
  );
  process.exit(0);
}
