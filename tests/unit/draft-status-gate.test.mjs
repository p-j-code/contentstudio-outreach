// tests/unit/draft-status-gate.test.mjs
//
// C3 + C1 hardening:
//
//   T1-T5 — dispatchApprovedDraft() status gate: only pending / approved /
//   queued / edited / dispatch_failed may be (re-)queued. Pre-fix, ANY status
//   was flipped to 'queued' (which the worker CAS accepts), so a stale approval
//   card's ✅ Send or `/draft retry` could resurrect a REJECTED draft, and a
//   dispatch during an in-flight 'sending' claim reset another worker's claim.
//
//   T6 — executeDispatch() safety net: an unexpected throw between the
//   'sending' claim and delivery (here: a Redis outage inside isHalted, via
//   the __setHaltConnectionForTest seam) must revert the claim to 'approved'
//   and rethrow. Pre-fix, the draft was stranded in 'sending' and the BullMQ
//   retry reported ok:true/already_sent — the draft silently vanished.
//
// Runs against mongodb-memory-server; queue + Telegram short-circuited.
//
// Run: node tests/unit/draft-status-gate.test.mjs

import '../helpers/env-preamble.mjs';
// The safety-net test needs guardSend to get PAST the dry-run gate (gate 1) so
// it reaches the halt check (gate 2) that we make throw. Set before any dist
// import — env() parses lazily on first dist module load.
process.env.DRY_RUN = 'false';
import assert from 'node:assert/strict';

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Types } = (await import('mongoose')).default;
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { dispatchApprovedDraft, executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

async function makeDraft(status) {
  return Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: new Types.ObjectId(),
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'status-gate test draft',
    variant_label: 'AI:test_intent',
    approval: { mode: 'review', status },
  });
}

// ── T1: rejected draft is refused and stays rejected ─────────────────────────
{
  const draft = await makeDraft('rejected');
  const result = await dispatchApprovedDraft(String(draft._id));
  assert.equal(result.ok, false, 'rejected draft must not dispatch');
  assert.equal(result.reason, 'rejected', 'reason names the blocking status');
  const reloaded = await Message.findById(draft._id);
  assert.equal(reloaded.approval.status, 'rejected', 'status untouched — not laundered to queued');
  console.log('T1: rejected draft refused, status untouched');
}

// ── T2: in-flight 'sending' claim is not reset ───────────────────────────────
{
  const draft = await makeDraft('sending');
  const result = await dispatchApprovedDraft(String(draft._id));
  assert.equal(result.ok, false, 'sending draft must not be re-queued');
  assert.equal(result.reason, 'in_flight');
  const reloaded = await Message.findById(draft._id);
  assert.equal(reloaded.approval.status, 'sending', 'in-flight claim preserved');
  console.log('T2: in-flight sending claim preserved');
}

// ── T3: sent draft short-circuits (pre-existing behavior preserved) ──────────
{
  const draft = await makeDraft('sent');
  const result = await dispatchApprovedDraft(String(draft._id));
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'already_sent');
  console.log('T3: sent draft still short-circuits as already_sent');
}

// ── T4: every dispatchable status still queues ───────────────────────────────
for (const status of ['pending', 'approved', 'queued', 'edited', 'dispatch_failed']) {
  const draft = await makeDraft(status);
  const result = await dispatchApprovedDraft(String(draft._id));
  assert.equal(result.ok, true, `${status} draft must dispatch`);
  assert.equal(result.queued, true, `${status} draft must be queued`);
  const reloaded = await Message.findById(draft._id);
  assert.equal(reloaded.approval.status, 'queued', `${status} → queued`);
}
console.log('T4: pending/approved/queued/edited/dispatch_failed all still dispatch');

// ── T5: missing draft unchanged ──────────────────────────────────────────────
{
  const result = await dispatchApprovedDraft(String(new Types.ObjectId()));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_found');
  console.log('T5: missing draft → not_found (unchanged)');
}

// ── T6: safety net — a guard-layer throw reverts the claim, not strands it ───
{
  const lead = await Lead.create({
    source: 'manual',
    business_name: 'Safety Net Bakers',
    channels: { whatsapp: { number: '+910000010001' } },
  });
  const draft = await Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: lead._id,
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'safety-net test draft',
    variant_label: 'AI:test_intent',
    approval: { mode: 'review', status: 'approved' },
  });

  // Halt store whose reads blow up — simulates a Redis outage inside
  // guardSend's isHalted() check, mid-window between claim and send.
  __setHaltConnectionForTest({
    get: async () => {
      throw new Error('simulated redis outage');
    },
    set: async () => {},
    del: async () => {},
  });

  await assert.rejects(
    () => executeDispatch(String(draft._id)),
    /simulated redis outage/,
    'the throw must propagate so BullMQ retries with backoff',
  );

  const reloaded = await Message.findById(draft._id);
  assert.equal(
    reloaded.approval.status,
    'approved',
    'claim reverted — draft must NOT be stranded in sending (pre-fix bug)',
  );

  // With the outage healed, the retry can re-claim cleanly. It re-enters the
  // real guard chain: halted? no → whitelist (contacts.local.yaml placeholders
  // don't list this number) → whitelist_block, claim reverted again. That
  // reason proves the retry ran the guard pipeline instead of being swallowed
  // as already_sent (the pre-fix failure mode).
  __setHaltConnectionForTest({
    get: async () => null,
    set: async () => {},
    del: async () => {},
  });

  const retry = await executeDispatch(String(draft._id));
  assert.equal(retry.ok, false, 'retry re-runs the guard chain (blocked in local env)');
  assert.equal(retry.reason, 'whitelist_block', 'retry blocked by the real whitelist gate');
  const afterRetry = await Message.findById(draft._id);
  assert.equal(afterRetry.approval.status, 'approved', 'claim reverted again on guard block');

  __setHaltConnectionForTest(null);
  console.log('T6: guard-layer throw reverts claim to approved; retry re-enters guard chain');
}

console.log('\ndraft-status-gate: all checks passed');
await stopTestMongo();
process.exit(0);
