/**
 * HTTP-level tests for the manual-outreach ops routes.
 *
 * tests/unit/manual-outreach.test.mjs proves the RULES (a held lead is not touched, an
 * answer reaches the planner). This proves the WIRING, which is a different
 * failure mode entirely: a route that forgets its CSRF gate, drops a body field
 * on the floor, maps an error to the wrong status, or resolves the brand from
 * the wrong place is invisible to a service-layer test and fully exploitable
 * from a browser.
 *
 * The two properties every route here must hold — the same ones
 * tests/unit/ops-parity.test.mjs asserts for the pre-existing surface:
 *   1. it refuses without the non-simple `x-ops-request` header, and
 *   2. it cannot reach across a brand boundary.
 *
 * Run: npx tsc && node tests/unit/manual-outreach-api.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_manual_api';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-manual-api-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;
const BRAND = 'acme';
const OTHER = 'globex';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_manual_api' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { LeadTask } = await import('../../dist/db/models/lead-task.js');

__setDashboardBrandsForTest([BRAND, OTHER]);

const app = express();
app.use('/api/ops', createOpsApiRouter());
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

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
function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}

function url(path, brand = BRAND) {
  return `${base}/api/ops${path}${path.includes('?') ? '&' : '?'}brand=${brand}`;
}

async function get(path, brand = BRAND) {
  const res = await fetch(url(path, brand), { headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function post(path, body, { brand = BRAND, csrf = true, auth = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${TOKEN}`;
  if (csrf) headers['x-ops-request'] = '1';
  headers['x-ops-operator'] = 'alex';
  const res = await fetch(url(path, brand), { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

await Account.create({
  brand: BRAND, account_key: 'wa', channel: 'whatsapp', persona: 'brand',
  identifier: '+911', display_name: 'A',
});

async function makeLead(brand = BRAND, extra = {}) {
  return Lead.create({
    source: 'manual', brand, business_name: `Shop ${Math.random().toString(36).slice(2, 8)}`,
    tier: 'A', channels: { whatsapp: { number: '+910000011296' } },
    signals: { contactable: true }, enrichment_data: { web_research: { s: 1 } },
    engagement: { review_status: 'approved' }, ...extra,
  });
}

// ============================================================
console.log('\n=== Auth and CSRF ===');
// ============================================================

const MUTATIONS = [
  ['/leads/LEAD/ownership', { mode: 'manual' }],
  ['/leads/LEAD/touch', { channel: 'call', direction: 'outbound', body: 'x' }],
  ['/leads/LEAD/tasks', { title: 'x' }],
  ['/manual/tasks/TASK/complete', {}],
  ['/manual/tasks/TASK/snooze', { until: new Date(Date.now() + 3600e3).toISOString() }],
  ['/manual/tasks/TASK/reschedule', { due_at: null }],
  ['/manual/tasks/TASK/cancel', {}],
  ['/manual/tasks/TASK/reassign', { owner: 'agent' }],
  ['/manual/questions/TASK/answer', { answer: 'x' }],
  ['/manual/ask', { lead_id: 'LEAD', question: 'x' }],
];

const csrfLead = await makeLead();
const csrfTask = await LeadTask.create({ brand: BRAND, lead_id: csrfLead._id, title: 'csrf probe' });

function fill(path) {
  return path.replace('LEAD', String(csrfLead._id)).replace('TASK', String(csrfTask._id));
}

await test('every mutating route refuses without the x-ops-request header', async () => {
  for (const [path, body] of MUTATIONS) {
    const r = await post(fill(path), JSON.parse(JSON.stringify(body).replace('LEAD', String(csrfLead._id))), {
      csrf: false,
    });
    eq(r.status, 403, `${path} must 403 without the CSRF header`);
    eq(r.body?.error, 'missing_ops_request_header', `${path} must name the missing header`);
  }
});

await test('every mutating route refuses without the dashboard token', async () => {
  for (const [path, body] of MUTATIONS) {
    const r = await post(fill(path), body, { auth: false });
    assert(r.status === 401 || r.status === 403, `${path} must reject unauthenticated (got ${r.status})`);
  }
});

await test('reads refuse without the dashboard token', async () => {
  const res = await fetch(url('/manual/tasks'));
  assert(res.status === 401 || res.status === 403, `unauthenticated read must be rejected (got ${res.status})`);
});

// ============================================================
console.log('\n=== Brand isolation ===');
// ============================================================

await test('a lead from another brand is not reachable on any lead route', async () => {
  const foreign = await makeLead(OTHER);
  const id = String(foreign._id);

  const own = await post(`/leads/${id}/ownership`, { mode: 'manual' });
  eq(own.status, 404, 'ownership must 404 across the brand boundary');

  const touch = await post(`/leads/${id}/touch`, { channel: 'call', direction: 'outbound', body: 'x' });
  eq(touch.status, 404, 'touch must 404');

  const task = await post(`/leads/${id}/tasks`, { title: 'x' });
  eq(task.status, 404, 'task creation must 404');

  const timeline = await get(`/leads/${id}/timeline`);
  eq(timeline.status, 404, 'timeline must 404');

  const manual = await get(`/leads/${id}/manual`);
  eq(manual.status, 404, 'manual panel must 404');
});

await test("another brand's task cannot be completed, answered or reassigned", async () => {
  const foreign = await makeLead(OTHER);
  const foreignTask = await LeadTask.create({ brand: OTHER, lead_id: foreign._id, title: 'theirs' });
  const id = String(foreignTask._id);

  eq((await post(`/manual/tasks/${id}/complete`, {})).status, 404, 'complete must 404');
  eq((await post(`/manual/tasks/${id}/cancel`, {})).status, 404, 'cancel must 404');
  eq((await post(`/manual/tasks/${id}/reassign`, { owner: 'agent' })).status, 404, 'reassign must 404');
  eq((await post(`/manual/questions/${id}/answer`, { answer: 'x' })).status, 404, 'answer must 404');

  const still = await LeadTask.findById(id).lean();
  eq(still.status, 'open', "the other brand's task is untouched");
});

await test('the task list never leaks across brands', async () => {
  const foreign = await makeLead(OTHER);
  await LeadTask.create({ brand: OTHER, lead_id: foreign._id, title: 'globex secret' });
  const r = await get('/manual/tasks');
  eq(r.status, 200, 'ok');
  assert(
    !r.body.tasks.some((t) => t.title === 'globex secret'),
    "another brand's task must not appear in this brand's queue",
  );
});

// ============================================================
console.log('\n=== Round trips through HTTP ===');
// ============================================================

await test('ownership can be taken and handed back over HTTP', async () => {
  const lead = await makeLead();
  const id = String(lead._id);

  const taken = await post(`/leads/${id}/ownership`, { mode: 'manual', reason: 'expo' });
  eq(taken.status, 200, 'take ok');
  eq(taken.body.mode, 'manual', 'mode');
  eq(taken.body.owner, 'ops:alex', 'the x-ops-operator header reaches the audit trail');
  eq(taken.body.reason, 'expo', 'reason round-trips');

  const back = await post(`/leads/${id}/ownership`, { mode: 'agent', brief: 'uses LedgerPro' });
  eq(back.status, 200, 'handback ok');
  eq(back.body.mode, 'agent', 'agent again');

  const fresh = await Lead.findById(id).lean();
  eq(fresh.operator_briefings.length, 1, 'the brief was persisted');
});

await test('a touch logged over HTTP lands on the timeline with every field', async () => {
  const lead = await makeLead();
  const id = String(lead._id);
  const when = new Date(Date.now() - 7200e3).toISOString();

  const r = await post(`/leads/${id}/touch`, {
    channel: 'meeting',
    direction: 'outbound',
    body: 'met at the shop',
    outcome: 'interested',
    occurred_at: when,
    set_stage: 'engaged',
  });
  eq(r.status, 200, `touch ok (got ${JSON.stringify(r.body)})`);
  eq(r.body.outcome, 'interested', 'outcome survived the round trip');
  eq(r.body.occurred_at, when, 'occurred_at survived');
  eq(r.body.stage_set, 'engaged', 'stage reported');

  const tl = await get(`/leads/${id}/timeline`);
  eq(tl.status, 200, 'timeline ok');
  const entry = tl.body.entries.find((e) => e.kind === 'message');
  assert(entry, 'the touch is on the timeline');
  eq(entry.manual, true, 'marked as done by hand');
  eq(entry.actor, 'operator', 'attributed to the human');
});

await test('the manual panel reports the vocabularies and the stage suggestion', async () => {
  const lead = await makeLead(BRAND, { pipeline_stage: 'negotiating' });
  const r = await get(`/leads/${String(lead._id)}/manual`);
  eq(r.status, 200, 'ok');
  assert(r.body.channels.includes('walk_in'), 'channel vocabulary served to the UI');
  assert(r.body.outcomes.includes('callback_requested'), 'outcome vocabulary served');
  assert(!r.body.settable_stages.includes('won'), 'won is not offered as a hand-settable stage');
  eq(r.body.suggested_owner.owner, 'operator', 'negotiating suggests the human');
  eq(r.body.suggested_owner.confident, true, 'and says so confidently');
});

await test('a task can be created, snoozed, reassigned and completed over HTTP', async () => {
  const lead = await makeLead();
  const created = await post(`/leads/${String(lead._id)}/tasks`, {
    title: 'call them',
    kind: 'call',
    due_at: new Date(Date.now() + 3600e3).toISOString(),
  });
  eq(created.status, 200, 'create ok');
  const taskId = created.body.id;

  const snoozed = await post(`/manual/tasks/${taskId}/snooze`, {
    until: new Date(Date.now() + 7200e3).toISOString(),
  });
  eq(snoozed.status, 200, 'snooze ok');

  const reassigned = await post(`/manual/tasks/${taskId}/reassign`, { owner: 'agent' });
  eq(reassigned.status, 200, 'reassign ok');
  eq(reassigned.body.task.owner, 'agent', 'owner moved');
  eq(reassigned.body.lead_mode, 'agent', 'and the lead moved with it');

  const done = await post(`/manual/tasks/${taskId}/complete`, { outcome: 'reached' });
  eq(done.status, 200, 'complete ok');
  eq(done.body.outcome, 'reached', 'outcome recorded');
});

await test('a question asked and answered over HTTP hands the lead back', async () => {
  const lead = await makeLead();
  const id = String(lead._id);

  const asked = await post('/manual/ask', {
    lead_id: id,
    question: 'do I have room?',
    options: ['yes', 'no'],
    blocking: true,
  });
  eq(asked.status, 200, `ask ok (got ${JSON.stringify(asked.body)})`);
  eq(asked.body.lead_paused, true, 'a blocking question pauses the lead');

  const answered = await post(`/manual/questions/${asked.body.task.id}/answer`, { answer: 'yes, up to 10%' });
  eq(answered.status, 200, 'answer ok');
  eq(answered.body.agent_resumed, true, 'the agent takes over again');

  const fresh = await Lead.findById(id).lean();
  eq(fresh.outreach_control.mode, 'agent', 'persisted');
});

await test('counts and questions endpoints serve the console header', async () => {
  const counts = await get('/manual/counts');
  eq(counts.status, 200, 'counts ok');
  assert(typeof counts.body.overdue === 'number', 'overdue is a number');
  assert(typeof counts.body.questions_open === 'number', 'questions_open is a number');

  const qs = await get('/manual/questions');
  eq(qs.status, 200, 'questions ok');
  assert(Array.isArray(qs.body.questions), 'questions is a list');
});

// ============================================================
console.log('\n=== Error mapping ===');
// ============================================================

await test('a malformed id is a 400, not a 500', async () => {
  eq((await post('/leads/not-an-id/tasks', { title: 'x' })).status, 400, 'task create');
  eq((await get('/leads/not-an-id/timeline')).status, 400, 'timeline');
});

await test('a missing id is a 404', async () => {
  const ghost = new mongoose.Types.ObjectId();
  eq((await post(`/manual/tasks/${ghost}/complete`, {})).status, 404, 'complete');
  eq((await post(`/manual/questions/${ghost}/answer`, { answer: 'x' })).status, 404, 'answer');
});

await test('invalid input is refused with a readable reason', async () => {
  const lead = await makeLead();
  const id = String(lead._id);

  const badChannel = await post(`/leads/${id}/touch`, { channel: 'telepathy', direction: 'outbound', body: 'x' });
  eq(badChannel.status, 400, 'unknown channel');
  assert(badChannel.body.reason.includes('channel must be one of'), 'reason names the allowed set');

  const badStage = await post(`/leads/${id}/touch`, {
    channel: 'call', direction: 'outbound', body: 'x', set_stage: 'won',
  });
  eq(badStage.status, 400, 'protected stage refused');

  const empty = await post(`/leads/${id}/tasks`, { title: '   ' });
  eq(empty.status, 400, 'empty title refused');

  const badMode = await post(`/leads/${id}/ownership`, { mode: 'chaos' });
  eq(badMode.status, 400, 'unknown mode refused');
});

await test('a second completion is a 409, not a silent success', async () => {
  const lead = await makeLead();
  const created = await post(`/leads/${String(lead._id)}/tasks`, { title: 'once' });
  await post(`/manual/tasks/${created.body.id}/complete`, {});
  const again = await post(`/manual/tasks/${created.body.id}/complete`, {});
  eq(again.status, 409, 'conflict');
});

// ============================================================

server.close();
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${passed + failures.length} assertions: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('FAILED:', failures.join(', '));
  process.exit(1);
}
