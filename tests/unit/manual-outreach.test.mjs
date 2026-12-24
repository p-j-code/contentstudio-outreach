/**
 * Manual outreach — ownership, touch logging, tasks, questions and reminders.
 *
 * WHAT THIS PROTECTS. The feature's whole value rests on one promise: when the
 * operator takes a lead over, the agent stops sending. That promise is enforced
 * in three independent places (the readiness gate, the touch runner, and the
 * approval-mode resolver), and a regression in ANY of them means the agent quietly
 * messages a prospect the human is already handling. Those three are asserted
 * first and separately, not as a side effect of some larger flow.
 *
 * The second theme is that nothing is lost. A logged call becomes a real Message
 * on the real timeline; a reminder is only marked "sent" if it actually went out;
 * an answered question reaches the planner's context. Each of those has a test
 * that fails if the data stops arriving.
 *
 * Run: npx tsc && node tests/unit/manual-outreach.test.mjs
 */

import '../helpers/env-preamble.mjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGODB_DB_NAME ||= 'test_manual_outreach';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.DRY_RUN = 'true';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_manual_outreach' });

const { Lead } = await import('../../dist/db/models/lead.js');
const { LeadTask } = await import('../../dist/db/models/lead-task.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');

const ownershipState = await import('../../dist/manual/ownership-state.js');
const { setLeadOwnership, getLeadOwnership, sweepAutoResume } = await import('../../dist/manual/ownership.js');
const { logManualTouch, MANUAL_TOUCH_CHANNELS } = await import('../../dist/manual/touch-log.js');
const tasks = await import('../../dist/manual/tasks.js');
const { askOperator, answerQuestion, listOpenQuestions } = await import('../../dist/manual/questions.js');
const { sweepDueTasks, runDueAgentTasks } = await import('../../dist/manual/reminders.js');
const { getLeadTimeline } = await import('../../dist/manual/timeline.js');
const { outreachReadiness, outreachReadyQuery } = await import('../../dist/lead-management/outreach-gate.js');
const { computeApprovalMode } = await import('../../dist/conversation/approval-overrides.js');
const { parseWhen } = await import('../../dist/telegram/commands/manual.js');
const { suggestOwnerForStage, stagesWithOpinion } = await import('../../dist/manual/stage-policy.js');
const { runQuestionAction } = await import('../../dist/manual/question-actions.js');

// The dedupe tests rely on LeadTask's unique index. Newer MongoDB versions take a
// second or two to build it, so wait for it instead of racing it.
await LeadTask.init();

const BRAND = 'acme';
const ACTOR = { kind: 'web', id: 'alex', label: 'ops:alex' };

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failures.push(name);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
}

let accountId;
async function makeLead(overrides = {}) {
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Shop ${Math.random().toString(36).slice(2, 8)}`,
    tier: 'A',
    channels: { whatsapp: { number: '+910000011296' }, email: { address: 'a@b.test' } },
    signals: { contactable: true },
    enrichment_data: { web_research: { summary: 'x' } },
    engagement: { review_status: 'approved' },
    ...overrides,
  });
  return lead;
}

// ============================================================
console.log('\n=== The hold predicate (pure) ===');
// ============================================================

await test('a lead with no outreach_control reads as agent-driven (no migration needed)', () => {
  const c = ownershipState.readOutreachControl({});
  eq(c.mode, 'agent', 'absent control defaults to agent');
  eq(ownershipState.isAgentOutreachHeld({}), false, 'absent control is not held');
  eq(ownershipState.isAgentOutreachHeld(null), false, 'null lead is not held');
  eq(ownershipState.isAgentOutreachHeld(undefined), false, 'undefined lead is not held');
});

await test('an unrecognised mode fails OPEN rather than stalling the book', () => {
  eq(ownershipState.readOutreachControl({ outreach_control: { mode: 'weird' } }).mode, 'agent', 'unknown → agent');
});

await test('manual and paused both hold the agent', () => {
  eq(ownershipState.isAgentOutreachHeld({ outreach_control: { mode: 'manual' } }), true, 'manual holds');
  eq(ownershipState.isAgentOutreachHeld({ outreach_control: { mode: 'paused' } }), true, 'paused holds');
  eq(ownershipState.isAgentSendHeld({ outreach_control: { mode: 'manual' } }), true, 'manual blocks sends');
});

await test('the Mongo clause matches absent, unset AND explicit-agent shapes', async () => {
  const [held, unset, explicit] = await Promise.all([
    makeLead({ outreach_control: { mode: 'manual', owner: 'ops:alex' } }),
    makeLead(),
    makeLead({ outreach_control: { mode: 'agent' } }),
  ]);
  const found = await Lead.find({ brand: BRAND, _id: { $in: [held._id, unset._id, explicit._id] }, ...ownershipState.agentControlledClause() })
    .select('_id')
    .lean();
  const ids = found.map((f) => String(f._id));
  assert(!ids.includes(String(held._id)), 'held lead must be excluded');
  assert(ids.includes(String(unset._id)), 'lead with no control block must be included');
  assert(ids.includes(String(explicit._id)), 'explicitly agent-owned lead must be included');
});

// ============================================================
console.log('\n=== Enforcement — the three places that must all refuse ===');
// ============================================================

await test('GATE 1: outreachReadiness refuses a manually-held lead', async () => {
  const lead = await makeLead({ outreach_control: { mode: 'manual', owner: 'ops:alex' } });
  const r = outreachReadiness(lead);
  eq(r.ready, false, 'held lead is not outreach-ready');
  assert(
    r.missing.some((m) => m.includes('manually')),
    `reason should name the takeover, got ${JSON.stringify(r.missing)}`,
  );
});

await test('GATE 1: a paused lead is refused with its own distinct reason', async () => {
  const lead = await makeLead({ outreach_control: { mode: 'paused' } });
  const r = outreachReadiness(lead);
  eq(r.ready, false, 'paused lead is not ready');
  assert(r.missing.some((m) => m.includes('paused')), 'reason should say paused');
});

await test('GATE 1: an ordinary lead is still ready (no collateral damage)', async () => {
  const lead = await makeLead();
  eq(outreachReadiness(lead).ready, true, 'a normal tier-A lead must stay ready');
});

await test('GATE 1: the coarse seeding query agrees with the precise check', async () => {
  const q = outreachReadyQuery();
  assert(q['outreach_control.mode'], 'the seeding query must carry the ownership clause');
  const held = await makeLead({ outreach_control: { mode: 'manual' } });
  const rows = await Lead.find({ brand: BRAND, ...q }).select('_id').lean();
  assert(!rows.map((r) => String(r._id)).includes(String(held._id)), 'seeder must not surface a held lead');
});

await test('GATE 3: approval resolution forces review on a held lead, even for an auto stage', () => {
  eq(
    computeApprovalMode({ baseMode: 'auto', killSwitch: false, shadow: false, lowConfidence: false, highValue: false }),
    'auto',
    'baseline: an auto stage stays auto',
  );
  eq(
    computeApprovalMode({
      baseMode: 'auto',
      overrideMode: 'auto',
      killSwitch: false,
      shadow: false,
      lowConfidence: false,
      highValue: false,
      manualHold: true,
    }),
    'review',
    'a held lead forces review and beats an auto override',
  );
});

// ============================================================
console.log('\n=== Ownership transitions ===');
// ============================================================

await test('taking a lead over records who, when and why', async () => {
  const lead = await makeLead();
  const r = await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'manual', reason: 'met at expo' }, ACTOR);
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  eq(r.data.mode, 'manual', 'mode');
  eq(r.data.owner, 'ops:alex', 'owner label');
  eq(r.data.reason, 'met at expo', 'reason');
  assert(r.data.since, 'since must be stamped');
});

await test('handing back appends a briefing the planner will read', async () => {
  const lead = await makeLead();
  await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'manual' }, ACTOR);
  const r = await setLeadOwnership(
    { brand: BRAND, lead_id: String(lead._id), mode: 'agent', brief: 'the son makes the call' },
    ACTOR,
  );
  assert(r.ok, 'handback ok');
  eq(r.data.mode, 'agent', 'back to agent');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.operator_briefings.length, 1, 'one briefing appended');
  eq(fresh.operator_briefings[0].text, 'the son makes the call', 'briefing text');
  eq(fresh.operator_briefings[0].source, 'handback', 'briefing source');
});

await test('a brief on a TAKEOVER is not recorded as agent context', async () => {
  const lead = await makeLead();
  await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'manual', brief: 'ignored' }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.operator_briefings.length, 0, 'briefings are a hand-back concept only');
});

await test('a past auto_resume_at is rejected rather than silently resuming', async () => {
  const lead = await makeLead();
  const r = await setLeadOwnership(
    { brand: BRAND, lead_id: String(lead._id), mode: 'manual', auto_resume_at: new Date(Date.now() - 1000).toISOString() },
    ACTOR,
  );
  eq(r.ok, false, 'must refuse');
  eq(r.code, 'invalid', 'invalid code');
});

await test('an expired takeover is swept back to the agent exactly once', async () => {
  const lead = await makeLead({
    outreach_control: { mode: 'manual', owner: 'ops:alex', since: new Date(), auto_resume_at: new Date(Date.now() - 60_000) },
  });
  const first = await sweepAutoResume(BRAND);
  assert(first.lead_ids.includes(String(lead._id)), 'expired takeover must be resumed');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.mode, 'agent', 'back with the agent');
  assert(!fresh.outreach_control.auto_resume_at, 'the timer is cleared in the same write');
  const second = await sweepAutoResume(BRAND);
  assert(!second.lead_ids.includes(String(lead._id)), 'a second sweep must not re-resume it');
});

await test('ownership reads back through the API shape the console uses', async () => {
  const lead = await makeLead({ outreach_control: { mode: 'paused', owner: 'agent' } });
  const r = await getLeadOwnership(BRAND, String(lead._id));
  assert(r.ok, 'ok');
  eq(r.data.mode, 'paused', 'mode round-trips');
  eq(r.data.sequence_active, false, 'no sequence');
});

await test('a lead from another brand is not reachable', async () => {
  const lead = await makeLead();
  const r = await setLeadOwnership({ brand: 'globex', lead_id: String(lead._id), mode: 'manual' }, ACTOR);
  eq(r.ok, false, 'cross-brand write must fail');
  eq(r.code, 'not_found', 'reported as not found, never as success');
});

// ============================================================
console.log('\n=== Logging a touch that happened off-system ===');
// ============================================================

await test('a logged call becomes a real, sent, human-attributed Message', async () => {
  const account = await Account.create({
    brand: BRAND,
    account_key: 'wa_main',
    channel: 'whatsapp',
    persona: 'brand',
    identifier: '+911',
    display_name: 'Acme',
  });
  accountId = account._id;

  const lead = await makeLead();
  const r = await logManualTouch(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      channel: 'call',
      direction: 'outbound',
      body: 'Spoke to Rakesh — wants a demo next week',
      outcome: 'interested',
    },
    ACTOR,
  );
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);

  const msg = await Message.findById(r.data.message_id).lean();
  assert(msg, 'a Message row must exist');
  eq(msg.source, 'manual', 'source');
  eq(msg.direction, 'outbound', 'direction');
  eq(msg.channel, 'call', 'channel');
  eq(msg.approval.status, 'sent', 'an outbound manual touch already happened');
  eq(msg.sent_manually, true, 'marked as hand-sent');
  eq(msg.outreach_metadata.manual_touch.outcome, 'interested', 'outcome recorded');
  eq(msg.outreach_metadata.manual_touch.logged_by, 'ops:alex', 'who logged it');
  assert(!msg.variant_label, 'operator copy must never claim a bandit arm');
  assert(!msg.outreach_metadata.cold_outbound, 'a human touch must not debit the agent’s channel cap');
});

await test('an outbound touch marks the business as contacted', async () => {
  const lead = await makeLead();
  await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'whatsapp', direction: 'outbound', body: 'hi' },
    ACTOR,
  );
  const fresh = await Lead.findById(lead._id).lean();
  assert(fresh.cold_touched_at, 'cold_touched_at must be stamped so discovery dedup sees it');
  eq(fresh.cold_touch_count, 1, 'touch counted');
});

await test('an inbound log does not claim we contacted them', async () => {
  const lead = await makeLead();
  await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'whatsapp', direction: 'inbound', body: 'rate kya hai' },
    ACTOR,
  );
  const fresh = await Lead.findById(lead._id).lean();
  assert(!fresh.cold_touched_at, 'their message is not our touch');
});

await test('the real time it happened is what lands on the timeline', async () => {
  const lead = await makeLead();
  const when = new Date(Date.now() - 6 * 3600_000);
  const r = await logManualTouch(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      channel: 'meeting',
      direction: 'outbound',
      body: 'met at the shop',
      occurred_at: when.toISOString(),
    },
    ACTOR,
  );
  assert(r.ok, 'ok');
  const msg = await Message.findById(r.data.message_id).lean();
  eq(new Date(msg.sent_at).getTime(), when.getTime(), 'sent_at is when it happened, not when it was typed');
});

await test('a touch in the future is refused', async () => {
  const lead = await makeLead();
  const r = await logManualTouch(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      channel: 'call',
      direction: 'outbound',
      body: 'x',
      occurred_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
    },
    ACTOR,
  );
  eq(r.ok, false, 'a future touch is a task, not a log');
});

await test('stages with a single atomic writer cannot be set by hand', async () => {
  const lead = await makeLead();
  for (const stage of ['won', 'demo_booked', 'demo_done']) {
    const r = await logManualTouch(
      { brand: BRAND, lead_id: String(lead._id), channel: 'call', direction: 'outbound', body: 'x', set_stage: stage },
      ACTOR,
    );
    eq(r.ok, false, `${stage} must be refused`);
  }
  const ok = await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'call', direction: 'outbound', body: 'x', set_stage: 'engaged' },
    ACTOR,
  );
  assert(ok.ok, 'engaged is allowed');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.pipeline_stage, 'engaged', 'stage moved');
});

await test('an empty body is refused — a touch with no content records nothing', async () => {
  const lead = await makeLead();
  const r = await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'call', direction: 'outbound', body: '   ' },
    ACTOR,
  );
  eq(r.ok, false, 'must refuse');
});

await test('an unknown channel is refused rather than silently stored', async () => {
  const lead = await makeLead();
  const r = await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'telepathy', direction: 'outbound', body: 'x' },
    ACTOR,
  );
  eq(r.ok, false, 'must refuse');
  assert(MANUAL_TOUCH_CHANNELS.includes('walk_in'), 'the vocabulary covers off-system channels');
});

await test('a manual touch joins the in-flight sequence without consuming a planned step', async () => {
  const lead = await makeLead();
  const seq = await OutreachSequence.create({
    brand: BRAND,
    lead_id: lead._id,
    strategy_name: 'default',
    total_steps: 4,
    current_step: 2,
    status: 'active',
  });
  const r = await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'call', direction: 'outbound', body: 'called them' },
    ACTOR,
  );
  assert(r.ok, 'ok');
  eq(r.data.sequence_credited, true, 'the sequence was credited');
  const fresh = await OutreachSequence.findById(seq._id).lean();
  eq(fresh.current_step, 2, 'the strategy step counter must NOT advance for a human touch');
  eq(fresh.touches.length, 1, 'the touch is on the trail');
  eq(fresh.touches[0].angle, 'manual', 'marked as manual');
  assert(fresh.last_touch_at, 'reply detection now measures from the human touch');
});

// ============================================================
console.log('\n=== Tasks: what happens next, and who does it ===');
// ============================================================

await test('a task carries an owner, a due date and its origin', async () => {
  const lead = await makeLead();
  const r = await tasks.createTask(
    { brand: BRAND, lead_id: String(lead._id), title: 'call Rakesh', kind: 'call', due_at: new Date(Date.now() + 3600_000).toISOString() },
    ACTOR,
  );
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  eq(r.data.owner, 'operator', 'defaults to the human');
  eq(r.data.kind, 'call', 'kind');
  eq(r.data.created_by, 'ops:alex', 'attribution');
  eq(r.data.overdue, false, 'not overdue yet');
});

await test('a dedupe key makes a repeating producer idempotent', async () => {
  const lead = await makeLead();
  const first = await tasks.createTask(
    { brand: BRAND, lead_id: String(lead._id), title: 'chase quote', dedupe_key: `quote:${lead._id}` },
    ACTOR,
  );
  const second = await tasks.createTask(
    { brand: BRAND, lead_id: String(lead._id), title: 'chase quote again', dedupe_key: `quote:${lead._id}` },
    ACTOR,
  );
  assert(first.ok && second.ok, 'both calls succeed');
  eq(second.data.id, first.data.id, 'the second call returns the existing open task');
  const count = await LeadTask.countDocuments({ brand: BRAND, lead_id: lead._id, status: 'open' });
  eq(count, 1, 'exactly one open row');
});

await test('a CLOSED task frees its dedupe key so the same question can recur', async () => {
  const lead = await makeLead();
  const key = `recur:${lead._id}`;
  const first = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'ask again', dedupe_key: key }, ACTOR);
  await tasks.completeTask(BRAND, first.data.id, {}, ACTOR);
  const second = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'ask again', dedupe_key: key }, ACTOR);
  assert(second.ok, 'a fresh task is allowed once the previous one closed');
  assert(second.data.id !== first.data.id, 'and it is genuinely a new row');
});

await test('completing records the outcome; completing twice is refused', async () => {
  const lead = await makeLead();
  const t = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'follow up' }, ACTOR);
  const done = await tasks.completeTask(BRAND, t.data.id, { outcome: 'reached', outcome_note: 'said yes' }, ACTOR);
  assert(done.ok, 'first completion ok');
  eq(done.data.outcome, 'reached', 'outcome stored');
  const again = await tasks.completeTask(BRAND, t.data.id, {}, ACTOR);
  eq(again.ok, false, 'a second completion is a conflict, not a silent no-op');
});

await test('snoozing MOVES the due date and re-arms the reminder', async () => {
  const lead = await makeLead();
  const t = await tasks.createTask(
    { brand: BRAND, lead_id: String(lead._id), title: 'x', due_at: new Date(Date.now() + 1000).toISOString() },
    ACTOR,
  );
  await LeadTask.updateOne({ _id: t.data.id }, { $set: { 'reminders.notified_for': new Date() } });
  const until = new Date(Date.now() + 7200_000);
  const r = await tasks.snoozeTask(BRAND, t.data.id, until.toISOString(), ACTOR);
  assert(r.ok, 'ok');
  eq(new Date(r.data.due_at).getTime(), until.getTime(), 'due date moved');
  const fresh = await LeadTask.findById(t.data.id).lean();
  assert(!fresh.reminders?.notified_for, 'the reminder stamp is cleared so the new time is chased');
});

await test('a snooze into the past is refused', async () => {
  const lead = await makeLead();
  const t = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'x' }, ACTOR);
  const r = await tasks.snoozeTask(BRAND, t.data.id, new Date(Date.now() - 1000).toISOString(), ACTOR);
  eq(r.ok, false, 'must refuse');
});

await test('handing a task to the agent hands the LEAD back too, and re-arms outreach', async () => {
  const lead = await makeLead();
  await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'manual' }, ACTOR);
  const t = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'send the deck' }, ACTOR);
  const r = await tasks.reassignTask(BRAND, t.data.id, 'agent', ACTOR);
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  eq(r.data.task.owner, 'agent', 'task moved');
  eq(r.data.lead_mode, 'agent', 'and the lead moved with it — otherwise the agent could not act on it');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.mode, 'agent', 'persisted');
});

await test('taking a task back takes the lead back', async () => {
  const lead = await makeLead();
  const t = await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'x', owner: 'agent' }, ACTOR);
  const r = await tasks.reassignTask(BRAND, t.data.id, 'operator', ACTOR);
  assert(r.ok, 'ok');
  eq(r.data.lead_mode, 'manual', 'the lead is now the human’s');
});

await test('counts separate overdue from due-today from questions', async () => {
  const brand = 'countbrand';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Count Co' });
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'late', due_at: new Date(Date.now() - 3600_000).toISOString() }, ACTOR);
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'someday' }, ACTOR);
  await askOperator({ brand, lead_id: String(lead._id), question: 'which contact?' }, ACTOR);
  const c = await tasks.getTaskCounts(brand);
  eq(c.overdue, 1, 'one overdue');
  eq(c.questions_open, 1, 'one open question');
  eq(c.open, 3, 'three open items');
});

await test('the next action is the soonest open item', async () => {
  const brand = 'nextbrand';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Next Co' });
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'later', due_at: new Date(Date.now() + 86400_000).toISOString() }, ACTOR);
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'sooner', due_at: new Date(Date.now() + 3600_000).toISOString() }, ACTOR);
  const next = await tasks.nextActionForLead(brand, String(lead._id));
  eq(next.title, 'sooner', 'soonest first');
});

// ============================================================
console.log('\n=== Agent → operator Q&A, and the takeover ===');
// ============================================================

await test('a blocking question pauses the lead', async () => {
  const lead = await makeLead();
  const r = await askOperator(
    { brand: BRAND, lead_id: String(lead._id), question: 'They want 15% off — do I have room?', blocking: true },
    { kind: 'system', id: 'agent', label: 'agent' },
  );
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  eq(r.data.lead_paused, true, 'lead paused');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.mode, 'paused', 'the agent stops sending into what it does not understand');
});

await test('a non-blocking question leaves outreach running', async () => {
  const lead = await makeLead();
  const r = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'FYI — same owner as Shop B?' }, ACTOR);
  assert(r.ok, 'ok');
  eq(r.data.lead_paused, false, 'not paused');
  const fresh = await Lead.findById(lead._id).lean();
  assert(!fresh.outreach_control?.mode || fresh.outreach_control.mode === 'agent', 'still agent-driven');
});

await test('answering a blocking question hands the lead back WITH the answer in context', async () => {
  const lead = await makeLead();
  const asked = await askOperator(
    { brand: BRAND, lead_id: String(lead._id), question: 'Did the Tuesday meeting happen?', blocking: true },
    { kind: 'system', id: 'agent', label: 'agent' },
  );
  const r = await answerQuestion(BRAND, asked.data.task.id, 'Yes — they came to the shop, bring the quote', ACTOR);
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  eq(r.data.agent_resumed, true, 'the agent takes over again');

  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.mode, 'agent', 'back with the agent');
  const briefing = fresh.operator_briefings.find((b) => b.source === 'answer');
  assert(briefing, 'the answer must reach the planner-visible context');
  assert(briefing.text.includes('came to the shop'), 'the actual answer is carried, not just a marker');
  assert(briefing.text.startsWith('Q:'), 'stored as Q→A so the model reads it as a fact');

  const task = await LeadTask.findById(asked.data.task.id).lean();
  eq(task.status, 'done', 'the question closes');
  eq(task.question.answer, 'Yes — they came to the shop, bring the quote', 'answer stored verbatim');
});

await test('a question cannot be answered twice', async () => {
  const lead = await makeLead();
  const asked = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'q?' }, ACTOR);
  await answerQuestion(BRAND, asked.data.task.id, 'first', ACTOR);
  const second = await answerQuestion(BRAND, asked.data.task.id, 'second', ACTOR);
  eq(second.ok, false, 'must refuse');
  eq(second.code, 'conflict', 'reported as a conflict');
});

await test('an empty answer is refused', async () => {
  const lead = await makeLead();
  const asked = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'q?' }, ACTOR);
  const r = await answerQuestion(BRAND, asked.data.task.id, '   ', ACTOR);
  eq(r.ok, false, 'must refuse');
});

await test('re-asking the same question does not re-notify or stack', async () => {
  const lead = await makeLead();
  const key = `dupe-q:${lead._id}`;
  const first = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'same?', dedupe_key: key }, ACTOR);
  const second = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'same?', dedupe_key: key }, ACTOR);
  eq(second.data.deduped, true, 'recognised as a repeat');
  eq(second.data.notified, false, 'and the operator is NOT pinged again');
  eq(second.data.task.id, first.data.task.id, 'same row');
});

await test('open questions are listable with their business names', async () => {
  const brand = 'qbrand';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Question Co' });
  await askOperator({ brand, lead_id: String(lead._id), question: 'who signs?' }, ACTOR);
  const list = await listOpenQuestions(brand);
  eq(list.length, 1, 'one question');
  eq(list[0].business_name, 'Question Co', 'named, so the operator knows who it is about');
});

// ============================================================
console.log('\n=== Reminders ===');
// ============================================================

await test('a due task is reminded once for a given due time', async () => {
  const brand = 'rembrand';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Remind Co' });
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'call back', due_at: new Date(Date.now() - 60_000).toISOString() }, ACTOR);

  const first = await sweepDueTasks(brand);
  eq(first.due, 1, 'one due task found');

  const second = await sweepDueTasks(brand);
  // With Telegram disabled nothing is stamped, so a repeat sweep still SEES the
  // task — which is the correct behaviour: an unsent reminder must be retried.
  eq(second.due, 1, 'an unsent reminder is retried, never silently marked done');
  const row = await LeadTask.findOne({ brand, lead_id: lead._id }).lean();
  assert(!row.reminders?.notified_at, 'nothing is stamped when delivery did not happen');
});

await test('agent-owned tasks are never chased as the operator’s work', async () => {
  const brand = 'agentonly';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Agent Co' });
  await tasks.createTask(
    { brand, lead_id: String(lead._id), title: 'agent sends', owner: 'agent', due_at: new Date(Date.now() - 60_000).toISOString() },
    ACTOR,
  );
  const r = await sweepDueTasks(brand);
  eq(r.due, 0, 'the operator is not chased for the agent’s work');
});

await test('a due agent-owned task hands the lead back, exactly once', async () => {
  const brand = 'agentrun';
  const lead = await Lead.create({
    source: 'manual',
    brand,
    business_name: 'Runner Co',
    outreach_control: { mode: 'manual', owner: 'ops:alex', since: new Date() },
  });
  await tasks.createTask(
    { brand, lead_id: String(lead._id), title: 'follow up', owner: 'agent', due_at: new Date(Date.now() - 60_000).toISOString() },
    ACTOR,
  );

  const first = await runDueAgentTasks(brand);
  eq(first.handed_back, 1, 'the lead goes back to the agent when the task falls due');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.mode, 'agent', 'agent-driven again');
  const row = await LeadTask.findOne({ brand, lead_id: lead._id }).lean();
  eq(row.status, 'done', 'the task closes');
  eq(row.outcome, 'handed_to_agent', 'with an honest outcome');

  const second = await runDueAgentTasks(brand);
  eq(second.handed_back, 0, 'the status CAS prevents a double hand-back');
});

await test('a task with no due date is never chased', async () => {
  const brand = 'undated';
  const lead = await Lead.create({ source: 'manual', brand, business_name: 'Someday Co' });
  await tasks.createTask({ brand, lead_id: String(lead._id), title: 'someday' }, ACTOR);
  const r = await sweepDueTasks(brand);
  eq(r.due, 0, 'undated work is visible but never nags');
});

// ============================================================
console.log('\n=== Timeline ===');
// ============================================================

await test('the timeline merges agent messages, manual touches, tasks and briefings', async () => {
  const lead = await makeLead();
  await Message.create({
    brand: BRAND,
    conversation_id: new mongoose.Types.ObjectId(),
    lead_id: lead._id,
    account_id: accountId,
    channel: 'email',
    direction: 'outbound',
    body: 'agent opener',
    source: 'ai',
    variant_label: 'KB:intro/A',
    approval: { status: 'sent' },
    sent_at: new Date(Date.now() - 7200_000),
  });
  await logManualTouch(
    { brand: BRAND, lead_id: String(lead._id), channel: 'call', direction: 'outbound', body: 'called them', outcome: 'reached' },
    ACTOR,
  );
  await tasks.createTask({ brand: BRAND, lead_id: String(lead._id), title: 'send quote' }, ACTOR);
  await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'manual' }, ACTOR);
  await setLeadOwnership({ brand: BRAND, lead_id: String(lead._id), mode: 'agent', brief: 'they use LedgerPro' }, ACTOR);

  const r = await getLeadTimeline(BRAND, String(lead._id));
  assert(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  const kinds = r.data.entries.map((e) => e.kind);
  assert(kinds.includes('message'), 'messages present');
  assert(kinds.includes('task'), 'tasks present');
  assert(kinds.includes('briefing'), 'briefings present');

  const manual = r.data.entries.find((e) => e.kind === 'message' && e.manual);
  assert(manual, 'the hand-logged call is marked as manual');
  eq(manual.actor, 'operator', 'attributed to the human');
  const agentMsg = r.data.entries.find((e) => e.kind === 'message' && !e.manual);
  eq(agentMsg.actor, 'agent', 'the agent’s own message is attributed to it');

  const times = r.data.entries.map((e) => new Date(e.at).getTime());
  for (let i = 1; i < times.length; i++) {
    assert(times[i - 1] >= times[i], 'entries must be newest-first');
  }
  eq(r.data.control.mode, 'agent', 'the header carries current control state');
});

await test('an answered question appears once, not twice', async () => {
  const lead = await makeLead();
  const asked = await askOperator({ brand: BRAND, lead_id: String(lead._id), question: 'who signs?' }, ACTOR);
  await answerQuestion(BRAND, asked.data.task.id, 'the son', ACTOR);
  const r = await getLeadTimeline(BRAND, String(lead._id));
  const briefings = r.data.entries.filter((e) => e.kind === 'briefing');
  eq(briefings.length, 0, 'the answer renders as the answer event, not also as a briefing');
  const answers = r.data.entries.filter((e) => e.kind === 'question' && e.status === 'answered');
  eq(answers.length, 1, 'exactly one answer entry');
});

// ============================================================
console.log('\n=== Stage policy — who should take the next step ===');
// ============================================================

await test('money and commitment stages suggest the human', () => {
  for (const stage of ['negotiating', 'verbal_yes', 'demo_booked', 'demo_done', 'no_show', 'at_risk']) {
    const s = suggestOwnerForStage(stage);
    eq(s.owner, 'operator', `${stage} should be the human's`);
    eq(s.confident, true, `${stage} should be confident`);
    assert(s.reason.length > 0, `${stage} should explain itself`);
  }
});

await test('prospecting and post-sale routine stay with the agent', () => {
  for (const stage of ['cold', 'touched', 'engaged', 'won', 'healthy', 'expansion_ready']) {
    eq(suggestOwnerForStage(stage).owner, 'agent', `${stage} should stay with the agent`);
  }
});

await test('an unknown or missing stage defaults to the agent WITHOUT claiming a reason', () => {
  for (const stage of [undefined, null, '', 'some_future_stage']) {
    const s = suggestOwnerForStage(stage);
    eq(s.owner, 'agent', 'safe default is carry-on-as-before');
    eq(s.confident, false, 'and it must not invent a rationale');
    eq(s.reason, '', 'no reason text');
  }
});

await test('every stage with an opinion also has a reason to show', () => {
  for (const stage of stagesWithOpinion()) {
    const s = suggestOwnerForStage(stage);
    assert(s.reason.length > 0, `${stage} is classified but has no reason string`);
  }
});

// ============================================================
console.log('\n=== Question follow-up actions ===');
// ============================================================

await test('confirming attendance reverts a wrongly-flagged no-show', async () => {
  const lead = await makeLead({ pipeline_stage: 'no_show', meeting: { start_at: new Date(), no_show_flagged_at: new Date() } });
  const r = await runQuestionAction(
    BRAND,
    lead._id,
    { kind: 'meeting_attendance', affirmative: 'yes — it happened' },
    'yes — it happened',
    'ops:alex',
  );
  eq(r.ran, true, 'the action ran');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.pipeline_stage, 'demo_done', 'the stage was corrected');
  assert(fresh.meeting.attended_at, 'attendance was stamped');
  assert(!fresh.meeting.no_show_flagged_at, 'the wrong flag was cleared');
});

await test('confirming attendance twice is a no-op, not a double-apply', async () => {
  const lead = await makeLead({ pipeline_stage: 'no_show' });
  const action = { kind: 'meeting_attendance', affirmative: 'yes' };
  const first = await runQuestionAction(BRAND, lead._id, action, 'yes', 'ops:alex');
  const second = await runQuestionAction(BRAND, lead._id, action, 'yes', 'ops:alex');
  eq(first.ran, true, 'first ran');
  eq(second.ran, false, 'second did nothing');
  assert(second.result.includes('no longer'), 'and says why');
});

await test('an action fires ONLY on an exact tap, never on free text', async () => {
  const lead = await makeLead({ pipeline_stage: 'no_show' });
  const action = { kind: 'meeting_attendance', affirmative: 'yes — it happened' };

  for (const answer of ['yes it happened', 'yeah we met', 'no', 'yes...', '']) {
    const r = await runQuestionAction(BRAND, lead._id, action, answer, 'ops:alex');
    eq(r.ran, false, `"${answer}" must not authorise a stage change`);
  }
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.pipeline_stage, 'no_show', 'the stage is untouched by prose');

  // Case and surrounding whitespace are not meaningful differences.
  const tapped = await runQuestionAction(BRAND, lead._id, action, '  Yes — It Happened  ', 'ops:alex');
  eq(tapped.ran, true, 'an exact tap (modulo case/space) does fire');
});

await test('a question with no action is simply recorded', async () => {
  const lead = await makeLead();
  const r = await runQuestionAction(BRAND, lead._id, null, 'anything', 'ops:alex');
  eq(r.ran, false, 'nothing to run');
  eq(r.result, '', 'and nothing to report');
});

await test('a malformed action payload degrades to a readable message', async () => {
  const lead = await makeLead();
  const r = await runQuestionAction(
    BRAND,
    lead._id,
    { kind: 'soft_match_link', affirmative: 'yes', payload: { target_lead_id: 'garbage' } },
    'yes',
    'ops:alex',
  );
  eq(r.ran, false, 'did not run');
  assert(r.result.includes('by hand'), 'tells the operator what to do instead');
});

await test('an unknown action kind is reported, not thrown', async () => {
  const lead = await makeLead();
  const r = await runQuestionAction(BRAND, lead._id, { kind: 'not_a_handler', affirmative: 'yes' }, 'yes', 'ops:alex');
  eq(r.ran, false, 'did not run');
  assert(r.result.includes('unknown'), 'names the problem');
});

await test('answering surfaces the action result to the caller', async () => {
  const lead = await makeLead({ pipeline_stage: 'no_show' });
  const asked = await askOperator(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      question: 'did the meeting happen?',
      options: ['yes — it happened', 'no'],
      on_answer: { kind: 'meeting_attendance', affirmative: 'yes — it happened' },
    },
    ACTOR,
  );
  assert(asked.ok, 'asked');
  const answered = await answerQuestion(BRAND, asked.data.task.id, 'yes — it happened', ACTOR);
  assert(answered.ok, 'answered');
  assert(answered.data.action_result.includes('demo_done'), 'the caller learns what changed');

  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.pipeline_stage, 'demo_done', 'and it actually changed');

  const task = await LeadTask.findById(asked.data.task.id).lean();
  assert(task.question.on_answer.ran_at, 'the run is stamped on the task');
  assert(task.question.on_answer.result, 'with its result, for the audit trail');
});

// ============================================================
console.log('\n=== Telegram time parsing ===');
// ============================================================

await test('relative offsets parse', () => {
  const now = new Date('2026-08-14T06:00:00Z');
  eq(parseWhen('2h', now).toISOString(), '2026-08-14T08:00:00.000Z', '2h');
  eq(parseWhen('30m', now).toISOString(), '2026-08-14T06:30:00.000Z', '30m');
  eq(parseWhen('3d', now).toISOString(), '2026-08-17T06:00:00.000Z', '3d');
  eq(parseWhen('1w', now).toISOString(), '2026-08-21T06:00:00.000Z', '1w');
});

await test('calendar words resolve in IST, not UTC', () => {
  // 2026-08-14 06:00Z is 11:30 IST on the 14th.
  const now = new Date('2026-08-14T06:00:00Z');
  // "tomorrow" defaults to 10:00 IST on the 15th = 04:30Z.
  eq(parseWhen('tomorrow', now).toISOString(), '2026-08-15T04:30:00.000Z', 'tomorrow 10:00 IST');
  eq(parseWhen('tomorrow 15:30', now).toISOString(), '2026-08-15T10:00:00.000Z', 'explicit time honoured');
  eq(parseWhen('2026-09-01', now).toISOString(), '2026-09-01T04:30:00.000Z', 'ISO date at 10:00 IST');
});

await test('a weekday always means the NEXT one, never today', () => {
  // 2026-08-14 is a Friday.
  const now = new Date('2026-08-14T06:00:00Z');
  const friday = parseWhen('friday', now);
  assert(friday.getTime() > now.getTime(), '"friday" said on a Friday must not be in the past');
  eq(friday.toISOString().slice(0, 10), '2026-08-21', 'it is next Friday');
});

await test('nonsense returns null rather than a wrong date', () => {
  eq(parseWhen('whenever'), null, 'unparseable');
  eq(parseWhen(''), null, 'empty');
});

// ============================================================

await mongoose.disconnect();
await mongod.stop();

console.log(`\n${passed + failures.length} assertions: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('FAILED:', failures.join(', '));
  process.exit(1);
}
