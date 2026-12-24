/**
 * tests/unit/inbound-idempotency.test.mjs
 *
 * inbound processing was non-idempotent under BullMQ
 * retry. handleInbound persisted the inbound then ran the whole paid pipeline; a
 * throw after persist re-ran everything on retry — a duplicate inbound doc, a
 * second planner call, a second draft, and (in an auto stage) a second send.
 * provider_message_id had no unique index, and the final-attempt DLQ path was a
 * silent TODO.
 *
 * The fix:
 *   - message.ts: a SPARSE UNIQUE index on provider_message_id (outbound drafts
 *     without it are exempt; two rows that both carry it are rejected).
 *   - handleInbound: an atomic provider claim plus an explicit processing lease,
 *     durable planner checkpoint, and deterministic reply-draft id. A failure
 *     after planning is parked; an operator resume reuses the checkpoint and can
 *     only recover the same draft.
 *   - inbound-message worker: alertInboundDlqOnFinalAttempt raises a loud,
 *     retried operator alert on the final failed attempt (was a silent TODO).
 *
 * Sections:
 *   TC1 — Sparse unique index: duplicate provider_message_id rejected; multiple
 *         outbound rows WITHOUT provider_message_id coexist (sparse exemption).
 *   TC2 — Idempotency/recovery: a forced post-planner failure is durably parked;
 *         provider replay does not rerun it; operator resume produces exactly
 *         one inbound, one planner call, and one deterministic outbound draft.
 *         A distinct provider_message_id is NOT cross-blocked (control).
 *   TC3 — DLQ alert: alertInboundDlqOnFinalAttempt fires a critical operator
 *         alert on the final attempt, and stays silent on earlier attempts.
 *
 * Run: tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/inbound-idempotency.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://localhost:27017/test-h5';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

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

await startTestMongo();
await clearTestDb();

const { handleInbound, __setPostPlannerHookForTest } = await import('../../dist/conversation/orchestrator.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ParkedInbound } = await import('../../dist/db/models/parked-inbound.js');
const { resumeParkedInbound } = await import('../../dist/conversation/parking.js');
const { alertInboundDlqOnFinalAttempt } = await import('../../dist/jobs/workers/inbound-message.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { Types } = await import('mongoose');

// Ensure the schema indexes (incl. the new sparse-unique provider_message_id)
// are actually built before we assert uniqueness. autoIndex is on in local, but
// the build is async — init() awaits it.
await Message.init();

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — Sparse unique index on provider_message_id
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — sparse unique index on provider_message_id');

const convId = new Types.ObjectId();
const leadId = new Types.ObjectId();
const acctId = new Types.ObjectId();

function inboundRow(pmid) {
  return {
    conversation_id: convId,
    lead_id: leadId,
    account_id: acctId,
    brand: 'acme',
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'hi',
    ...(pmid && { provider_message_id: pmid }),
  };
}

await test('the sparse-unique index on provider_message_id exists', async () => {
  const idx = await Message.collection.indexes();
  const found = idx.find(
    (i) => i.unique && i.sparse && i.key && i.key.provider_message_id === 1,
  );
  assert.ok(found, `expected a { unique, sparse } index on provider_message_id, got ${JSON.stringify(idx.map((i) => i.key))}`);
});

await test('first inbound row with a provider_message_id inserts', async () => {
  await Message.create(inboundRow('wamid.IDX_1'));
  const c = await Message.countDocuments({ provider_message_id: 'wamid.IDX_1' });
  assert.equal(c, 1);
});

await test('a SECOND row with the SAME provider_message_id is rejected (E11000)', async () => {
  let code = null;
  try {
    await Message.create(inboundRow('wamid.IDX_1'));
  } catch (err) {
    code = err.code;
  }
  assert.equal(code, 11000, `expected duplicate-key error 11000, got ${code}`);
});

await test('multiple outbound rows WITHOUT provider_message_id coexist (sparse exemption)', async () => {
  await Message.create({ ...inboundRow(null), direction: 'outbound', variant_label: 'AI:x' });
  await Message.create({ ...inboundRow(null), direction: 'outbound', variant_label: 'AI:y' });
  const c = await Message.countDocuments({ direction: 'outbound', provider_message_id: { $exists: false } });
  assert.ok(c >= 2, `expected ≥2 outbound rows without provider_message_id, got ${c}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — Idempotency: forced mid-pipeline throw + retry
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — post-planner failure → durable park + one-draft resume');

await clearTestDb();
await Message.init();

const WA_PHONE_ID = 'phone-h5-idem-001';
await Account.create({
  account_key: 'wa-h5-idem',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: WA_PHONE_ID,
  display_name: 'Test idem WA',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const WAMID = 'wamid.H5_IDEM_001';
const inboundMsg = {
  from: '+910000010852',
  // Has no KB match, so it reaches the planner. The mock planner picks its reply from the
  // prompt length; this wording avoids its opt-out reply, which would not create a draft.
  body: 'What are the timings for a demo next week please?',
  channel: 'whatsapp',
  account_id: '',
  receiving_id: WA_PHONE_ID,
  provider_message_id: WAMID,
  raw: {},
  received_at: new Date(),
};

// The post-planner hook counts planner invocations 1:1 (it is the line right
// after planTurn returns) and throws ONCE, simulating a crash the BullMQ worker
// would retry.
let plannerCalls = 0;
__setPostPlannerHookForTest(() => {
  plannerCalls++;
  if (plannerCalls === 1) throw new Error('forced mid-pipeline throw (idempotency test)');
});

let firstParkedId = null;
await test('attempt 1 parks the post-planner failure with the planner checkpoint intact', async () => {
  const result = await handleInbound(inboundMsg);
  assert.equal(result.status, 'parked');
  assert.match(result.error, /forced mid-pipeline throw/);
  assert.equal(plannerCalls, 1, 'planner should have been called exactly once on attempt 1');
  const parked = await ParkedInbound.findOne({ inbound_message_id: result.inbound_message_id }).lean();
  assert.ok(parked, 'a durable ParkedInbound recovery row must exist');
  firstParkedId = String(parked._id);
  const inbound = await Message.findById(result.inbound_message_id).lean();
  assert.ok(inbound?.outreach_metadata?.inbound_processing?.planner_result, 'planner result must be checkpointed');
});

await test('provider replay reports the existing park — no second planner call or draft', async () => {
  const replay = await handleInbound(inboundMsg);
  assert.equal(replay.status, 'parked');
  assert.equal(plannerCalls, 1, 'planner must NOT be called again on the retry (still exactly one)');
  assert.equal(await Message.countDocuments({ direction: 'outbound' }), 0);
});

await test('exactly ONE inbound Message exists for the wamid', async () => {
  const c = await Message.countDocuments({ provider_message_id: WAMID, direction: 'inbound' });
  assert.equal(c, 1, `expected exactly one inbound Message, got ${c}`);
});

await test('operator resume reuses the checkpoint and creates exactly ONE deterministic draft', async () => {
  assert.ok(firstParkedId);
  const resumed = await resumeParkedInbound(firstParkedId, 'acme');
  assert.equal(resumed.ok, true);
  assert.equal(plannerCalls, 1, 'resume must reuse the persisted planner output');
  const drafts = await Message.find({ direction: 'outbound' }).lean();
  assert.equal(drafts.length, 1, 'resume creates one and only one outbound draft');
  const inbound = await Message.findOne({ provider_message_id: WAMID }).lean();
  assert.equal(
    inbound?.outreach_metadata?.inbound_processing?.draft_id,
    String(drafts[0]._id),
    'completed inbound records its canonical draft id',
  );
});

await test('replaying the provider delivery after completion is a strict duplicate no-op', async () => {
  const replay = await handleInbound(inboundMsg);
  assert.equal(replay.status, 'duplicate');
  assert.equal(await Message.countDocuments({ direction: 'outbound' }), 1);
  assert.equal(plannerCalls, 1);
});

await test('a DISTINCT provider_message_id is not cross-blocked (control)', async () => {
  __setPostPlannerHookForTest(() => { plannerCalls++; }); // count only, no throw
  // Same body (proven above to reach the planner) but a fresh provider_message_id
  // → a NEW claim, so it must be reprocessed (not short-circuited).
  await handleInbound({ ...inboundMsg, provider_message_id: 'wamid.H5_IDEM_002' });
  assert.equal(plannerCalls, 2, 'a fresh provider_message_id should reach the planner (count → 2)');
  const c = await Message.countDocuments({ provider_message_id: 'wamid.H5_IDEM_002', direction: 'inbound' });
  assert.equal(c, 1);
});

__setPostPlannerHookForTest(null);

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — Final-attempt DLQ alert (was a silent TODO)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — final-attempt DLQ raises a critical operator alert');

const captured = [];
__setCriticalSendFnForTest(async (brand, message) => {
  captured.push({ brand, message });
  return true;
});

const dlqJob = (attemptsMade) => ({
  id: 'job-1',
  attemptsMade,
  opts: { attempts: 3 },
  data: {
    from: '+910000010889',
    channel: 'whatsapp',
    receiving_id: WA_PHONE_ID,
    provider_message_id: 'wamid.DLQ_1',
    body: 'help',
  },
});

await test('non-final attempt does NOT alert', async () => {
  captured.length = 0;
  await alertInboundDlqOnFinalAttempt(dlqJob(1), new Error('transient'));
  assert.equal(captured.length, 0, 'earlier attempts must not alert (they still retry)');
});

await test('final attempt raises exactly one critical alert', async () => {
  captured.length = 0;
  await alertInboundDlqOnFinalAttempt(dlqJob(3), new Error('mongo down'));
  assert.equal(captured.length, 1, 'final attempt must alert');
  assert.ok(/max retries|DLQ/i.test(captured[0].message), 'alert should flag the DLQ/max-retries condition');
  assert.ok(captured[0].message.includes('wamid.DLQ_1'), 'alert should name the lost provider_message_id');
});

await test('undefined job is a safe no-op', async () => {
  captured.length = 0;
  await alertInboundDlqOnFinalAttempt(undefined, new Error('x'));
  assert.equal(captured.length, 0);
});

__setCriticalSendFnForTest(null);

// ── Teardown ─────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
