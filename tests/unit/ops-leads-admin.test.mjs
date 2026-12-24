/**
 * Tests for the ops console's lead-administration surface.
 *
 * The important assertions here are the two places this deliberately behaves
 * BETTER than the Telegram handler it mirrors:
 *   1. review approve/reject is a CAS, so two operators cannot both admit the
 *      same lead to automated outreach;
 *   2. 'clear' is not a magic word, so a persona note can literally say "clear".
 *
 * Run: node tests/unit/ops-leads-admin.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_leads_admin';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-leads-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_ops_leads_admin' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = 'acme';
__setDashboardBrandsForTest([BRAND]);

const app = express();
app.use('/api/ops', createOpsApiRouter());
const server = await new Promise((resolve) => {
  const s = app.listen(0, () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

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
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg ?? 'mismatch'} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
}

async function req(method, path, { body, headers = {} } = {}) {
  const h = { 'x-dashboard-token': TOKEN, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}?brand=${BRAND}`, {
    method,
    headers: h,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* empty */
  }
  return { status: res.status, body: payload };
}

const MUTATE = { 'x-ops-request': '1' };

async function makeLead(overrides = {}) {
  return Lead.create({
    brand: BRAND,
    source: 'manual',
    business_name: 'Test Bakes',
    pipeline_stage: 'cold',
    tier: 'A',
    engagement: { review_status: 'pending_review' },
    ...overrides,
  });
}

// ── creation ─────────────────────────────────────────────────────────────────
await check('a lead can be created', async () => {
  const r = await req('POST', '/api/ops/leads', {
    body: { business_name: 'Console Created Bakes', city: 'Jaipur', email: 'a@b.com' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.outcome, 'created');
  assert(r.body.lead_id, 'lead_id must be returned');
});

await check('creating the same business twice reports duplicate, not an error', async () => {
  const r = await req('POST', '/api/ops/leads', {
    body: { business_name: 'Console Created Bakes', city: 'Jaipur', email: 'a@b.com' },
    headers: MUTATE,
  });
  eq(r.status, 200, 'a duplicate is a satisfied intent, not a failure');
  eq(r.body.outcome, 'duplicate');
  assert(r.body.existing_lead_id, 'the existing id must be returned so the UI can navigate');
});

await check('creation requires a business name', async () => {
  const r = await req('POST', '/api/ops/leads', { body: { city: 'Jaipur' }, headers: MUTATE });
  eq(r.status, 400);
});

await check('creation is CSRF-gated', async () => {
  const r = await req('POST', '/api/ops/leads', { body: { business_name: 'X' } });
  eq(r.status, 403);
});

// ── profile editing ─────────────────────────────────────────────────────────
await check('a lead profile can be edited and geo.city is surfaced', async () => {
  const lead = await makeLead({ geo: { city: 'Jaipur' }, channels: { email: { address: 'old@example.com' } } });
  const before = await req('GET', `/api/ops/leads/${lead._id}`);
  eq(before.body.lead.city, 'Jaipur', 'detail must read the schema-backed geo.city path');

  const r = await req('POST', `/api/ops/leads/${lead._id}/profile`, {
    body: { business_name: 'Updated Bakes', city: 'Pune', email: 'new@example.com', expected_updated_at: before.body.lead.updated_at },
    headers: MUTATE,
  });
  eq(r.status, 200);
  const row = await Lead.findById(lead._id).lean();
  eq(row.business_name, 'Updated Bakes');
  eq(row.geo.city, 'Pune');
  eq(row.channels.email.address, 'new@example.com');
});

await check('profile editing can explicitly clear optional fields', async () => {
  const lead = await makeLead({ owner_name: 'Old Owner', geo: { city: 'Surat', area: 'Adajan' } });
  const r = await req('POST', `/api/ops/leads/${lead._id}/profile`, {
    body: { owner_name: '', area: '' }, headers: MUTATE,
  });
  eq(r.status, 200);
  const row = await Lead.findById(lead._id).lean();
  assert(row.owner_name === undefined && row.geo.area === undefined, 'optional fields must be unset');
});

await check('profile editing detects stale operator data', async () => {
  const lead = await makeLead();
  const stale = new Date(Date.now() - 60_000).toISOString();
  const r = await req('POST', `/api/ops/leads/${lead._id}/profile`, {
    body: { business_name: 'Stale Update', expected_updated_at: stale }, headers: MUTATE,
  });
  eq(r.status, 409);
});

// ── persona notes ────────────────────────────────────────────────────────────
await check('a persona note can be set and read back', async () => {
  const lead = await makeLead();
  const r = await req('POST', `/api/ops/leads/${lead._id}/note`, {
    body: { note: 'Speaks Hinglish, price sensitive' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.persona_notes, 'Speaks Hinglish, price sensitive');

  const detail = await req('GET', `/api/ops/leads/${lead._id}`);
  eq(detail.body.lead.persona_notes, 'Speaks Hinglish, price sensitive', 'the note must surface on the lead');
});

await check("a note whose text is literally 'clear' is saved, not treated as a command", async () => {
  // Telegram's `/lead note <id> clear` makes this impossible; the console has a
  // separate clear action precisely so this works.
  const lead = await makeLead();
  const r = await req('POST', `/api/ops/leads/${lead._id}/note`, { body: { note: 'clear' }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.persona_notes, 'clear');

  const row = await Lead.findById(lead._id).lean();
  eq(row.persona_notes, 'clear', 'the literal word must persist');
});

await check('the explicit clear action removes the note', async () => {
  const lead = await makeLead({ persona_notes: 'something' });
  const r = await req('POST', `/api/ops/leads/${lead._id}/note/clear`, { body: {}, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.persona_notes, null);
  const row = await Lead.findById(lead._id).lean();
  assert(row.persona_notes === undefined, 'the field must be unset');
});

await check('an empty note is rejected rather than silently clearing', async () => {
  const lead = await makeLead();
  const r = await req('POST', `/api/ops/leads/${lead._id}/note`, { body: { note: '   ' }, headers: MUTATE });
  eq(r.status, 400);
});

// ── review queue ─────────────────────────────────────────────────────────────
await check('the review queue lists pending tier-A/B leads', async () => {
  const r = await req('GET', '/api/ops/review-queue');
  eq(r.status, 200);
  assert(r.body.leads.length > 0, 'expected pending leads');
  assert(
    r.body.leads.every((l) => ['A', 'B'].includes(l.tier)),
    'only tier A/B leads belong in the review queue',
  );
});

await check('approving admits the lead to outreach', async () => {
  const lead = await makeLead();
  const r = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'approve' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.review_status, 'approved');

  const row = await Lead.findById(lead._id).lean();
  eq(row.engagement.review_status, 'approved');
  assert(row.engagement.reviewed_by, 'the acting operator must be recorded');
});

await check('rejecting a cold lead also marks it lost', async () => {
  const lead = await makeLead({ pipeline_stage: 'cold' });
  const r = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'reject' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.review_status, 'rejected');
  eq(r.body.pipeline_stage, 'lost', 'a rejected cold lead must stop counting as live pipeline');
});

await check('rejecting a further-along lead does NOT rewrite its stage', async () => {
  const lead = await makeLead({ pipeline_stage: 'negotiating' });
  const r = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'reject' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.pipeline_stage, 'negotiating', 'only cold/touched leads are moved to lost');
});

await check('a second decision on the same lead is a conflict', async () => {
  const lead = await makeLead();
  const first = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'approve' },
    headers: MUTATE,
  });
  eq(first.status, 200);

  const second = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'reject' },
    headers: MUTATE,
  });
  eq(second.status, 409, 'the CAS must reject a second decision, not silently flip the lead');
});

await check('concurrent approvals cannot both win', async () => {
  // The exact race the Telegram read-then-write handler is open to.
  const lead = await makeLead();
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      req('POST', `/api/ops/leads/${lead._id}/review`, { body: { decision: 'approve' }, headers: MUTATE }),
    ),
  );
  const wins = results.filter((r) => r.status === 200).length;
  eq(wins, 1, `exactly one caller may win the CAS, got ${wins}`);
});

await check('an invalid decision is rejected', async () => {
  const lead = await makeLead();
  const r = await req('POST', `/api/ops/leads/${lead._id}/review`, {
    body: { decision: 'maybe' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

// ── delete ───────────────────────────────────────────────────────────────────
await check('a lead can be soft-deleted and reports its retained messages', async () => {
  const lead = await makeLead({ business_name: 'Doomed Bakes' });
  const r = await req('POST', `/api/ops/leads/${lead._id}/remove`, { body: {}, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.already_deleted, false);
  eq(typeof r.body.message_count, 'number');

  const row = await Lead.findById(lead._id).lean();
  assert(row.deleted_at, 'deleted_at must be stamped');
  eq(row.pipeline_stage, 'lost', 'a deleted cold lead is also marked lost');
});

await check('deleting twice is idempotent, not an error', async () => {
  const lead = await makeLead({ business_name: 'Twice Doomed' });
  await req('POST', `/api/ops/leads/${lead._id}/remove`, { body: {}, headers: MUTATE });
  const r = await req('POST', `/api/ops/leads/${lead._id}/remove`, { body: {}, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.already_deleted, true);
});

await check('a missing lead is a 404 across every lead route', async () => {
  const missing = '507f1f77bcf86cd799439011';
  for (const [path, body] of [
    [`/api/ops/leads/${missing}/remove`, {}],
    [`/api/ops/leads/${missing}/note`, { note: 'x' }],
    [`/api/ops/leads/${missing}/note/clear`, {}],
    [`/api/ops/leads/${missing}/review`, { decision: 'approve' }],
    [`/api/ops/leads/${missing}/enrich`, {}],
  ]) {
    const r = await req('POST', path, { body, headers: MUTATE });
    eq(r.status, 404, `${path} should 404`);
  }
});

await check('a malformed id is a 400, not a 500', async () => {
  const r = await req('POST', '/api/ops/leads/not-an-id/note', { body: { note: 'x' }, headers: MUTATE });
  eq(r.status, 400);
});

// ── contacts ─────────────────────────────────────────────────────────────────
await check('contact details serve for a lead with no contacts', async () => {
  const lead = await makeLead();
  const r = await req('GET', `/api/ops/leads/${lead._id}/contact-details`);
  eq(r.status, 200);
  eq(r.body.contacts, []);
});

server.close();
await mongoose.disconnect();
await mongod.stop();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-leads-admin: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-leads-admin: all ${passed} checks passed`);
