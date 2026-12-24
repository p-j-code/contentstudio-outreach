/**
 * Tests for CSV bulk import (preview → commit) and draft regeneration.
 *
 * The two properties that matter most here:
 *   1. PREVIEW WRITES NOTHING. The whole reason this flow exists is that a
 *      500-row import fires 500 paid enrichment runs; a preview that quietly
 *      created leads would be worse than no preview at all.
 *   2. IMPORT RESPECTS BRAND. The shared `importLeadsFromCsv` calls
 *      `addManualLead(input)` with no brand and writes everything into
 *      defaultBrand(). The console must not inherit that.
 *
 * Run: node tests/unit/ops-import-regen.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_import';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-import-token-0123456789';
// The console's brand must NOT be the default, so a brand-ignoring import
// writes somewhere visibly wrong instead of accidentally landing correctly.
process.env.BRAND = 'acme';

const TOKEN = process.env.DASHBOARD_TOKEN;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_ops_import' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');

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

// ── CSV import ───────────────────────────────────────────────────────────────
const GOOD_CSV = [
  'business_name,email,city',
  'Alpha Bakes,alpha@example.com,Pune',
  'Beta Bakes,beta@example.com,Jaipur',
].join('\n');

await check('preview reports what would happen and writes NOTHING', async () => {
  const before = await Lead.countDocuments({});
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: GOOD_CSV }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.total_rows, 2);
  eq(r.body.will_create, 2);
  eq(r.body.duplicates, 0);
  eq(r.body.invalid, 0);

  const after = await Lead.countDocuments({});
  eq(after, before, 'preview must not create any lead');
});

await check('preview needs no confirmation — it is free and safe', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: GOOD_CSV }, headers: MUTATE });
  eq(r.status, 200, 'preview must not demand confirm:true');
});

await check('commit DOES require confirmation', async () => {
  const r = await req('POST', '/api/ops/leads/import/commit', { body: { csv: GOOD_CSV }, headers: MUTATE });
  eq(r.status, 400);
  eq(r.body.error, 'confirmation_required');
});

await check('a missing business_name header is a fatal error, not a partial import', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', {
    body: { csv: 'email,city\na@b.com,Pune' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  assert(r.body.fatal_errors.length > 0, 'expected a fatal header error');
  eq(r.body.rows, []);
});

await check('rows over the 500 cap are refused before anything is written', async () => {
  const big = ['business_name', ...Array.from({ length: 501 }, (_, i) => `Shop ${i}`)].join('\n');
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: big }, headers: MUTATE });
  eq(r.status, 200);
  assert(/Too many rows/.test(r.body.fatal_errors[0] ?? ''), 'expected a row-cap error');
});

await check('invalid rows are classified without blocking the good ones', async () => {
  const csv = [
    'business_name,email',
    'Valid Bakes,valid@example.com',
    ',orphan@example.com',
    'Bad Email Bakes,not-an-email',
  ].join('\n');
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.will_create, 1);
  eq(r.body.invalid, 2);
  const missingName = r.body.rows.find((x) => x.row_number === 3);
  eq(missingName.outcome, 'invalid');
  assert(/business_name/.test(missingName.detail), 'the reason must name the missing column');
});

await check('an intra-file duplicate is caught — the DB check alone cannot see it', async () => {
  const csv = [
    'business_name,email',
    'First Bakes,same@example.com',
    'Second Bakes,same@example.com',
  ].join('\n');
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.will_create, 1, 'only the first row may create');
  eq(r.body.duplicates, 1);
  const second = r.body.rows.find((x) => x.row_number === 3);
  assert(/earlier row/.test(second.detail), `expected an intra-file explanation, got ${second.detail}`);
});

await check('unknown columns are reported as ignored, not rejected', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', {
    body: { csv: 'business_name,favourite_colour\nColour Bakes,blue' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.headers.ignored, ['favourite_colour']);
  eq(r.body.will_create, 1, 'an unknown column must not block the row');
});

await check('commit creates the leads IN THE CALLER’S BRAND', async () => {
  const r = await req('POST', '/api/ops/leads/import/commit', {
    body: { csv: GOOD_CSV, confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.created, 2);
  eq(r.body.created_lead_ids.length, 2);

  const alpha = await Lead.findOne({ business_name: 'Alpha Bakes' }).lean();
  assert(alpha, 'the lead must exist');
  eq(alpha.brand, BRAND, 'the shared importer ignores brand — the console must not');
  eq(alpha.source, 'manual');
});

await check('re-committing the same file creates nothing and reports duplicates', async () => {
  const r = await req('POST', '/api/ops/leads/import/commit', {
    body: { csv: GOOD_CSV, confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.created, 0, 'a re-import must not duplicate leads');
  eq(r.body.duplicates, 2);
});

await check('preview now reflects the committed rows as duplicates', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: GOOD_CSV }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.will_create, 0);
  eq(r.body.duplicates, 2);
  assert(r.body.rows[0].existing_lead_id, 'the existing lead must be identified');
});

await check('import is CSRF-gated', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: GOOD_CSV } });
  eq(r.status, 403);
});

await check('an empty csv is rejected', async () => {
  const r = await req('POST', '/api/ops/leads/import/preview', { body: { csv: '' }, headers: MUTATE });
  eq(r.status, 400);
});

// ── Draft regeneration ───────────────────────────────────────────────────────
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

const regenLead = await Lead.create({
  brand: BRAND,
  source: 'manual',
  business_name: 'Regen Bakes',
  pipeline_stage: 'engaged',
});

const conversation = await Conversation.create({
  brand: BRAND,
  lead_id: regenLead._id,
  channel: 'email',
});

async function makeDraft(overrides = {}) {
  return Message.create({
    brand: BRAND,
    conversation_id: conversation._id,
    lead_id: regenLead._id,
    account_id: account._id,
    channel: 'email',
    direction: 'outbound',
    body: 'Original draft body about pricing.',
    variant_label: 'AI:pricing_question',
    source: 'ai',
    approval: { mode: 'review', status: 'pending' },
    ...overrides,
  });
}

await check('personas are listed for the UI', async () => {
  const r = await req('GET', '/api/ops/personas');
  eq(r.status, 200);
  assert(Array.isArray(r.body.personas) && r.body.personas.length > 0, 'expected persona presets');
  assert(r.body.personas[0].key, 'each persona needs a key');
});

await check('a redraft rewrites the body and reports its cost', async () => {
  const draft = await makeDraft();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'redraft' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  assert(typeof r.body.body === 'string' && r.body.body.length > 0, 'a new body is expected');
  eq(typeof r.body.ai_cost_inr, 'number', 'the real cost must be reported, not assumed');

  const row = await Message.findById(draft._id).lean();
  eq(row.approval.status, 'edited');
  eq(
    row.approval.original_draft,
    'Original draft body about pricing.',
    'the agent original must be preserved so recordTrace can still tell verbatim from edited',
  );
});

await check('a persona rewrite requires confirmation — it always bills', async () => {
  const draft = await makeDraft();
  const personas = await req('GET', '/api/ops/personas');
  const key = personas.body.personas[0].key;

  const res = await fetch(`${base}/api/ops/drafts/${draft._id}/regenerate?brand=${BRAND}`, {
    method: 'POST',
    headers: { 'x-dashboard-token': TOKEN, 'content-type': 'application/json', ...MUTATE },
    body: JSON.stringify({ mode: 'persona', persona_key: key }),
  });
  eq(res.status, 400);
  eq((await res.json()).error, 'confirmation_required');
});

await check('a confirmed persona rewrite succeeds', async () => {
  const draft = await makeDraft();
  const personas = await req('GET', '/api/ops/personas');
  const key = personas.body.personas[0].key;

  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'persona', persona_key: key, confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 200);
  assert(r.body.body, 'a rewritten body is expected');
});

await check('an unknown persona is rejected and names the valid keys', async () => {
  const draft = await makeDraft();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'persona', persona_key: 'shakespearean', confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 400);
  assert(/valid keys/.test(r.body.reason), `expected the valid keys listed, got ${r.body.reason}`);
});

await check('an invalid mode is rejected', async () => {
  const draft = await makeDraft();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'translate', confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('a sent draft cannot be regenerated', async () => {
  const draft = await makeDraft({ approval: { mode: 'review', status: 'sent' } });
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'redraft' },
    headers: MUTATE,
  });
  eq(r.status, 409, 'regenerating a sent message would spend money on something nobody can send');
});

await check('a voice note cannot be regenerated', async () => {
  const draft = await makeDraft({
    outreach_metadata: { voice_note: { audio_base64: 'x', mime_type: 'audio/mpeg' } },
  });
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'redraft' },
    headers: MUTATE,
  });
  eq(r.status, 400, 'its audio was synthesised at generation — text and audio would disagree');
});

await check('a stale expected_updated_at blocks regeneration', async () => {
  const draft = await makeDraft();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, {
    body: { mode: 'redraft', expected_updated_at: new Date(Date.now() - 86400000).toISOString() },
    headers: MUTATE,
  });
  eq(r.status, 409);
});

await check('regeneration is CSRF-gated', async () => {
  const draft = await makeDraft();
  const r = await req('POST', `/api/ops/drafts/${draft._id}/regenerate`, { body: { mode: 'redraft' } });
  eq(r.status, 403);
});

server.close();
await mongoose.disconnect();
await mongod.stop();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-import-regen: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-import-regen: all ${passed} checks passed`);
