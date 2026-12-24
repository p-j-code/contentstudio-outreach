/**
 * End-to-end tests for the ops console API (/api/ops).
 *
 * Boots a REAL Express app on a real port against mongodb-memory-server and
 * drives it over HTTP, rather than calling the router in-process. That matters
 * here: the auth gate, the CSRF header check, the same-origin check and the
 * per-route JSON body parser are all middleware, and an in-process harness that
 * hand-rolls `req`/`res` would silently skip exactly the parts most worth
 * testing on a surface that can put email on the wire.
 *
 * Run: node tests/unit/ops-api.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

// ── Env — MUST precede any project import ────────────────────────────────────
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_api';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_ops_api' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = 'acme';
__setDashboardBrandsForTest([BRAND]);

// ── Fixtures ─────────────────────────────────────────────────────────────────
const account = await Account.create({
  brand: BRAND,
  account_key: 'email-primary',
  channel: 'email',
  persona: 'sdr',
  identifier: 'hello@outreach.acme-mail.example',
  display_name: 'Acme',
  status: 'active',
  daily_cap: 50,
});

const lead = await Lead.create({
  brand: BRAND,
  business_name: 'Wheatleaf Bakes',
  source: 'manual',
  owner_name: 'Rakesh',
  pipeline_stage: 'engaged',
  channels: { email: { address: 'owner@wheatleafbakes.example' } },
});

const blockedLead = await Lead.create({
  brand: BRAND,
  business_name: 'Do Not Touch Bakes',
  source: 'manual',
  pipeline_stage: 'do_not_contact',
  channels: { email: { address: 'nope@example.com' } },
});

const contact = await Contact.create({
  brand: BRAND,
  business_id: lead._id,
  name: 'Rakesh',
  role: 'owner',
  is_primary: true,
  channels: { email: { address: 'owner@wheatleafbakes.example' } },
});

const conversation = await Conversation.create({
  brand: BRAND,
  lead_id: lead._id,
  contact_id: contact._id,
  channel: 'email',
  total_inbound: 1,
  total_outbound: 1,
  last_activity_at: new Date(),
});

// An inbound reply carrying a real RFC message id — the thing a reply threads against.
const inbound = await Message.create({
  brand: BRAND,
  conversation_id: conversation._id,
  lead_id: lead._id,
  account_id: account._id,
  channel: 'email',
  direction: 'inbound',
  body: 'What does this cost?',
  sent_at: new Date(Date.now() - 60000),
  outreach_metadata: {
    email: {
      subject: 'Re: Regarding your bakery',
      message_id: 'their-1@wheatleafbakes.example',
      references: ['ours-0@outreach.acme-mail.example'],
      from: 'owner@wheatleafbakes.example',
      html: '<p>What does this cost?</p>',
    },
  },
});

const draft = await Message.create({
  brand: BRAND,
  conversation_id: conversation._id,
  lead_id: lead._id,
  account_id: account._id,
  channel: 'email',
  direction: 'outbound',
  body: 'Our pricing starts at 15000 per month.',
  variant_label: 'KB:pricing_question/A',
  source: 'kb',
  approval: { mode: 'review', status: 'pending' },
});

// ── Server ───────────────────────────────────────────────────────────────────
const app = express();
app.use('/api/ops', createOpsApiRouter());
const server = await new Promise((resolve) => {
  const s = app.listen(0, () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

// ── Harness ──────────────────────────────────────────────────────────────────
let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg ?? 'mismatch'} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function req(method, path, { body, headers = {}, auth = true } = {}) {
  const url = `${base}${path}${path.includes('?') ? '&' : '?'}brand=${BRAND}`;
  const h = { ...headers };
  if (auth) h['x-dashboard-token'] = TOKEN;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers: h,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* empty body */
  }
  return { status: res.status, body: payload };
}

const MUTATE = { 'x-ops-request': '1' };

// ── 1. Auth is fail-closed ───────────────────────────────────────────────────
await check('unauthenticated read is refused', async () => {
  const r = await req('GET', '/api/ops/inbox', { auth: false });
  eq(r.status, 401, 'no token must be 401');
});

await check('a wrong token is refused', async () => {
  const r = await req('GET', '/api/ops/inbox', { auth: false, headers: { 'x-dashboard-token': 'wrong' } });
  eq(r.status, 401);
});

await check('an unknown brand is refused', async () => {
  const res = await fetch(`${base}/api/ops/inbox?brand=not-a-brand`, {
    headers: { 'x-dashboard-token': TOKEN },
  });
  eq(res.status, 400, 'unknown brand must not be readable');
});

// ── 2. CSRF: the mutation gate ───────────────────────────────────────────────
await check('a mutation without the ops-request header is refused', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/reject`, { body: {} });
  eq(r.status, 403, 'missing x-ops-request must be 403');
  eq(r.body.error, 'missing_ops_request_header');
});

await check('a cross-origin mutation is refused even with the header', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/reject`, {
    body: {},
    headers: { ...MUTATE, origin: 'https://evil.example.com' },
  });
  eq(r.status, 403, 'cross-origin must be 403');
  eq(r.body.error, 'cross_origin_forbidden');
});

await check('a same-origin mutation passes the gate', async () => {
  // Hits validation, not the CSRF gate — proves the gate let it through.
  const r = await req('POST', '/api/ops/compose', {
    body: {},
    headers: { ...MUTATE, origin: base },
  });
  eq(r.status, 400, 'should reach body validation');
  eq(r.body.error, 'invalid');
});

// ── 3. Reads ─────────────────────────────────────────────────────────────────
await check('inbox lists the pending draft with lead context', async () => {
  const r = await req('GET', '/api/ops/inbox');
  eq(r.status, 200);
  const item = r.body.items.find((i) => i.draft_id === String(draft._id));
  assert(item, 'draft missing from inbox');
  eq(item.business_name, 'Wheatleaf Bakes');
  eq(item.approval_status, 'pending');
  eq(item.variant_label, 'KB:pricing_question/A');
  assert(item.body.includes('15000'), 'full body must be present for inline editing');
});

await check('counts reflect the queue', async () => {
  const r = await req('GET', '/api/ops/counts');
  eq(r.status, 200);
  assert(r.body.awaiting >= 1, `expected awaiting >= 1, got ${r.body.awaiting}`);
});

await check('lead search matches on business name', async () => {
  const r = await req('GET', '/api/ops/leads?q=Wheatleaf');
  eq(r.status, 200);
  eq(r.body.leads.length, 1);
  eq(r.body.leads[0].business_name, 'Wheatleaf Bakes');
  eq(r.body.leads[0].pending_drafts, 1, 'pending draft count must be joined in');
});

await check('lead search escapes regex metacharacters', async () => {
  // A paste like "Wheatleaf (Pvt)" must be a literal search, not a regex error.
  const r = await req('GET', '/api/ops/leads?q=' + encodeURIComponent('Wheatleaf (Pvt)*'));
  eq(r.status, 200, 'metacharacters must not 500');
  eq(r.body.leads.length, 0);
});

await check('threads are listed per contact', async () => {
  const r = await req('GET', `/api/ops/leads/${lead._id}/threads`);
  eq(r.status, 200);
  eq(r.body.threads.length, 1);
  eq(r.body.threads[0].contact.name, 'Rakesh');
  eq(r.body.threads[0].contact.address, 'owner@wheatleafbakes.example');
  eq(r.body.threads[0].pending_drafts, 1);
});

await check('the thread returns the full chain with envelope fields', async () => {
  const r = await req('GET', `/api/ops/threads/${conversation._id}`);
  eq(r.status, 200);
  eq(r.body.messages.length, 2);

  const got = r.body.messages.find((m) => m.id === String(inbound._id));
  eq(got.direction, 'inbound');
  eq(got.subject, 'Re: Regarding your bakery', 'stored subject must surface');
  eq(got.rfc_message_id, 'their-1@wheatleafbakes.example');
  eq(got.html, '<p>What does this cost?</p>', 'HTML part must surface for the iframe');

  const draftRow = r.body.messages.find((m) => m.id === String(draft._id));
  eq(draftRow.is_draft, true, 'an un-sent outbound must be flagged as an editable draft');
});

await check('a bad ObjectId is a 400, not a 500', async () => {
  const r = await req('GET', '/api/ops/threads/not-an-id');
  eq(r.status, 400);
});

await check('a missing thread is a 404', async () => {
  const r = await req('GET', '/api/ops/threads/507f1f77bcf86cd799439011');
  eq(r.status, 404);
});

// ── 4. Edit semantics ────────────────────────────────────────────────────────
await check('the first edit preserves the agent original and flips to edited', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/edit`, {
    body: { body: 'Our pricing starts at INR 15,000/month — happy to walk you through it.' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.status, 'edited');
  eq(
    r.body.original_draft,
    'Our pricing starts at 15000 per month.',
    'original_draft is what recordTrace uses to tell verbatim from edited — it must capture the PRE-edit text',
  );
});

await check('a second edit does NOT overwrite the preserved original', async () => {
  const before = await Message.findById(draft._id).lean();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/edit`, {
    body: { body: 'Second revision.', expected_updated_at: before.updatedAt.toISOString() },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(
    r.body.original_draft,
    'Our pricing starts at 15000 per month.',
    'the agent original must survive every subsequent edit',
  );
  eq(r.body.body, 'Second revision.');
});

await check('a stale expected_updated_at is rejected as a conflict', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/edit`, {
    body: { body: 'From a stale tab.', expected_updated_at: new Date(Date.now() - 86400000).toISOString() },
    headers: MUTATE,
  });
  eq(r.status, 409, 'a stale tab must not silently overwrite a newer edit');
  const current = await Message.findById(draft._id).lean();
  eq(current.body, 'Second revision.', 'the losing write must not have landed');
});

await check('an empty body is rejected', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/edit`, {
    body: { body: '   ' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('editing a nonexistent draft is a 404', async () => {
  const r = await req('POST', '/api/ops/drafts/507f1f77bcf86cd799439011/edit', {
    body: { body: 'hello' },
    headers: MUTATE,
  });
  eq(r.status, 404);
});

// ── 5. Compose ───────────────────────────────────────────────────────────────
await check('a reply inherits the parent subject and threading chain', async () => {
  const r = await req('POST', '/api/ops/compose', {
    body: { lead_id: String(lead._id), body: 'Happy to explain our pricing.', in_reply_to_message_id: String(inbound._id) },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.threaded, true, 'a reply must be threaded');
  eq(r.body.subject, 'Re: Regarding your bakery', 'subject must be inherited, not re-derived');

  const created = await Message.findById(r.body.draft_id).lean();
  eq(created.outreach_metadata.email.in_reply_to, 'their-1@wheatleafbakes.example');
  eq(
    created.outreach_metadata.email.references,
    ['ours-0@outreach.acme-mail.example', 'their-1@wheatleafbakes.example'],
    'the reference chain must extend the parent chain, parent last',
  );
  eq(created.approval.status, 'pending', 'a composed draft must await an explicit send');
  eq(created.source, 'manual');
  assert(!created.variant_label, 'operator copy must not be credited to a bandit arm');
  assert(!created.outreach_metadata.cold_outbound, 'an operator reply must not consume the cold-outreach cap');
});

await check('a fresh compose is a thread root with the operator subject', async () => {
  const r = await req('POST', '/api/ops/compose', {
    body: { lead_id: String(lead._id), body: 'Checking in.', subject: 'Quick question' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.threaded, false);
  eq(r.body.subject, 'Quick question');
  const created = await Message.findById(r.body.draft_id).lean();
  assert(!created.outreach_metadata.email.in_reply_to, 'a root must carry no In-Reply-To');
});

await check('composing to a do_not_contact lead is refused', async () => {
  const r = await req('POST', '/api/ops/compose', {
    body: { lead_id: String(blockedLead._id), body: 'Hello?', subject: 'Hi' },
    headers: MUTATE,
  });
  eq(r.status, 409, 'the console must not be an escape hatch around consent');
  eq(r.body.error, 'suppressed');
});

await check('composing to an unsubscribed lead is refused', async () => {
  const unsub = await Lead.create({
    brand: BRAND,
    business_name: 'Unsubbed Bakes',
  source: 'manual',
    pipeline_stage: 'engaged',
    channels: { email: { address: 'x@y.com', unsubscribed: true } },
  });
  const r = await req('POST', '/api/ops/compose', {
    body: { lead_id: String(unsub._id), body: 'Hello?', subject: 'Hi' },
    headers: MUTATE,
  });
  eq(r.status, 409);
  eq(r.body.error, 'suppressed');
});

await check('replying across leads is refused', async () => {
  const r = await req('POST', '/api/ops/compose', {
    body: { lead_id: String(blockedLead._id), body: 'x', in_reply_to_message_id: String(inbound._id) },
    headers: MUTATE,
  });
  assert(r.status >= 400, 'a cross-lead reply must never be accepted');
});

// ── 6. Brand isolation ───────────────────────────────────────────────────────
await check('another brand cannot read this brand’s thread', async () => {
  __setDashboardBrandsForTest([BRAND, 'globex']);
  const res = await fetch(`${base}/api/ops/threads/${conversation._id}?brand=globex`, {
    headers: { 'x-dashboard-token': TOKEN },
  });
  eq(res.status, 404, 'a cross-brand read must not resolve');
  __setDashboardBrandsForTest([BRAND]);
});

// ── 7. Reject ────────────────────────────────────────────────────────────────
await check('reject moves the draft to rejected', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/reject`, {
    body: { reason: 'off tone' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.status, 'rejected');
  const row = await Message.findById(draft._id).lean();
  eq(row.approval.status, 'rejected');
  eq(row.outreach_metadata.ops_reject_reason, 'off tone');
});

await check('rejecting twice is a conflict, not a silent success', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/reject`, { body: {}, headers: MUTATE });
  eq(r.status, 409);
});

await check('a rejected draft can no longer be edited', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/edit`, {
    body: { body: 'resurrect me' },
    headers: MUTATE,
  });
  eq(r.status, 409, 'a rejected draft must be terminal for edits');
});

await check('a rejected draft cannot be sent', async () => {
  const r = await req('POST', `/api/ops/drafts/${draft._id}/send`, { body: {}, headers: MUTATE });
  eq(r.status, 409, 'a rejected draft must never reach the dispatch spine');
});

// ── Teardown ─────────────────────────────────────────────────────────────────
server.close();
await mongoose.disconnect();
await mongod.stop();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-api: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-api: all ${passed} checks passed`);
