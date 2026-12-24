/**
 * Tests for the full-parity ops routes: founder state, approval modes, shadow
 * sent, lead merge, close motion, discovery, learning and config.
 *
 * The theme here is CONFIRMATION AND SCOPE. Every route that spends money,
 * contacts a customer, or cannot be undone must refuse without `confirm: true`,
 * and must not reach across a brand boundary. Those two properties are what
 * stop a web console being more dangerous than the chat bot it replaces.
 *
 * Run: node tests/unit/ops-parity.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_parity';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-parity-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_ops_parity' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { PendingDecision } = await import('../../dist/db/models/pending-decision.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');

const BRAND = 'acme';
__setDashboardBrandsForTest([BRAND, 'globex']);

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

async function req(method, path, { body, headers = {}, brand = BRAND } = {}) {
  const h = { 'x-dashboard-token': TOKEN, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}${path.includes('?') ? '&' : '?'}brand=${brand}`, {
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

const lead = await Lead.create({
  brand: BRAND,
  source: 'manual',
  business_name: 'Parity Bakes',
  pipeline_stage: 'engaged',
  deal_weight: 40,
  icp_score: 70,
  channels: { email: { address: 'p@parity.example' } },
});

// ── 1. Every dangerous route demands confirmation ────────────────────────────
await check('money/customer-facing routes refuse without confirm:true', async () => {
  const dangerous = [
    ['/api/ops/discovery/run', { source: 'mock' }],
    [`/api/ops/leads/${lead._id}/propose`, {}],
    [`/api/ops/leads/${lead._id}/call`, {}],
    ['/api/ops/kb/reload', {}],
    ['/api/ops/platform/resume-whatsapp', {}],
    ['/api/ops/traces/refresh', {}],
    ['/api/ops/conversations/507f1f77bcf86cd799439011/score', {}],
    ['/api/ops/messages/507f1f77bcf86cd799439011/reclassify-sentiment', {}],
  ];
  for (const [path, body] of dangerous) {
    const r = await req('POST', path, { body, headers: MUTATE });
    eq(r.status, 400, `${path} must refuse without confirm`);
    eq(r.body.error, 'confirmation_required', `${path} wrong error`);
  }
});

await check('every dangerous route is also CSRF-gated', async () => {
  const r = await req('POST', '/api/ops/discovery/run', { body: { source: 'mock', confirm: true } });
  eq(r.status, 403);
});

// ── 2. Founder state ─────────────────────────────────────────────────────────
await check('founder status reports a computed state and its presets', async () => {
  const r = await req('GET', '/api/ops/founder');
  eq(r.status, 200);
  assert(typeof r.body.value === 'string', 'a state value is required');
  eq(r.body.volatile, true, 'the in-memory caveat must be surfaced');
  assert(Array.isArray(r.body.presets) && r.body.presets.length > 0, 'presets must be listed');
});

await check('focus sets deep_work, which is the state that defers alerts', async () => {
  const r = await req('POST', '/api/ops/founder', {
    body: { preset: 'focus', duration: { amount: 2, unit: 'h' } },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.value, 'deep_work');
  eq(r.body.overridden, true);
});

await check('back clears the override', async () => {
  const r = await req('POST', '/api/ops/founder', { body: { preset: 'back' }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.overridden, false, 'clearing must drop back to the computed state');
});

await check('afk defaults to 2h when no duration is given', async () => {
  const r = await req('POST', '/api/ops/founder', { body: { preset: 'afk' }, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.value, 'available_approve');
  assert(r.body.expires_at, 'a default expiry must be set');
  await req('POST', '/api/ops/founder', { body: { preset: 'back' }, headers: MUTATE });
});

await check('focus without a duration is rejected', async () => {
  const r = await req('POST', '/api/ops/founder', { body: { preset: 'focus' }, headers: MUTATE });
  eq(r.status, 400);
});

await check('a past holiday date is rejected rather than silently expiring', async () => {
  const r = await req('POST', '/api/ops/founder', {
    body: { preset: 'holiday', until: '2020-01-01' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('an unknown preset is rejected', async () => {
  const r = await req('POST', '/api/ops/founder', { body: { preset: 'vacationing' }, headers: MUTATE });
  eq(r.status, 400);
});

// ── 3. Approval modes ────────────────────────────────────────────────────────
await check('approval modes list every configured stage', async () => {
  const r = await req('GET', '/api/ops/approval-modes');
  eq(r.status, 200);
  assert(r.body.stages.length > 0, 'expected stages from approval_matrix');
  const s = r.body.stages[0];
  assert('configured' in s && 'effective' in s, 'both configured and effective must be reported');
});

await check('flipping a stage to auto requires confirmation', async () => {
  const list = await req('GET', '/api/ops/approval-modes');
  const stage = list.body.stages[0].stage;
  const r = await req('POST', `/api/ops/approval-modes/${stage}`, { body: { mode: 'auto' }, headers: MUTATE });
  eq(r.status, 400, 'removing the human from a stage must be confirmed');
  eq(r.body.error, 'confirmation_required');
});

await check('setting a stage to review needs no confirmation, and takes effect', async () => {
  const list = await req('GET', '/api/ops/approval-modes');
  const stage = list.body.stages[0].stage;
  const r = await req('POST', `/api/ops/approval-modes/${stage}`, { body: { mode: 'review' }, headers: MUTATE });
  eq(r.status, 200, 'tightening the gate is always safe');

  const after = await req('GET', '/api/ops/approval-modes');
  const row = after.body.stages.find((s) => s.stage === stage);
  eq(row.effective, 'review');
  assert(row.override, 'an override must be recorded');
});

await check('revert drops the override back to the configured mode', async () => {
  const list = await req('GET', '/api/ops/approval-modes');
  const stage = list.body.stages[0].stage;
  const r = await req('POST', `/api/ops/approval-modes/${stage}/revert`, { body: {}, headers: MUTATE });
  eq(r.status, 200);
  eq(r.body.existed, true);

  const after = await req('GET', '/api/ops/approval-modes');
  const row = after.body.stages.find((s) => s.stage === stage);
  eq(row.override, null, 'the override must be gone');
  eq(row.effective, row.configured, 'effective must fall back to configured');
});

await check('an unknown stage is rejected', async () => {
  const r = await req('POST', '/api/ops/approval-modes/not_a_stage', {
    body: { mode: 'review' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

// ── 4. Discovery ─────────────────────────────────────────────────────────────
await check('a real provider is refused in the local environment', async () => {
  // AGENT_ENV=local: only 'mock' has usable credentials, so dispatching gmaps
  // would burn a job that can only fail.
  const r = await req('POST', '/api/ops/discovery/run', {
    body: { source: 'gmaps', confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 409);
  assert(/local/.test(r.body.reason), `expected a local-env explanation, got ${r.body.reason}`);
});

await check('an unknown source is rejected', async () => {
  const r = await req('POST', '/api/ops/discovery/run', {
    body: { source: 'linkedin', confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('strategies and auto-preview are readable without spending anything', async () => {
  const s = await req('GET', '/api/ops/discovery/strategies');
  eq(s.status, 200);
  assert(Array.isArray(s.body.valid_sources), 'valid sources must be listed for the UI');

  const a = await req('GET', '/api/ops/discovery/auto-preview');
  eq(a.status, 200, 'previewing the auto pick must not require confirmation');
  assert('picked' in a.body, 'a pick (or null) must be reported');
});

// ── 5. Learning ──────────────────────────────────────────────────────────────
await check('bandit arms are brand-scoped and carry a mean', async () => {
  await VariantStats.create({ brand: BRAND, intent_key: 'pricing_question', variant_letter: 'A', alpha: 6, beta: 2 });
  await VariantStats.create({ brand: 'globex', intent_key: 'pricing_question', variant_letter: 'A', alpha: 9, beta: 1 });

  const r = await req('GET', '/api/ops/bandit');
  eq(r.status, 200);
  eq(r.body.arms.length, 1, 'another brand’s arms must not leak — Telegram’s /bandit does not scope this');
  eq(r.body.arms[0].mean, 0.75);
});

await check('the decision queue lists open items and resolves them once', async () => {
  const d = await PendingDecision.create({ brand: BRAND, kind: 'strategy', summary: 'Try a new geo', status: 'open' });

  const list = await req('GET', '/api/ops/decisions');
  eq(list.status, 200);
  assert(
    list.body.decisions.some((x) => x.id === String(d._id)),
    'the open decision must be listed',
  );

  const first = await req('POST', `/api/ops/decisions/${d._id}/resolve`, {
    body: { resolution: 'approved' },
    headers: MUTATE,
  });
  eq(first.status, 200);

  const second = await req('POST', `/api/ops/decisions/${d._id}/resolve`, {
    body: { resolution: 'dismissed' },
    headers: MUTATE,
  });
  eq(second.status, 409, 'a resolved decision must not be re-resolved');
});

await check('an invalid resolution is rejected', async () => {
  const d = await PendingDecision.create({ brand: BRAND, kind: 'strategy', summary: 'x', status: 'open' });
  const r = await req('POST', `/api/ops/decisions/${d._id}/resolve`, {
    body: { resolution: 'maybe' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('trace stats and scores read cleanly when empty', async () => {
  const t = await req('GET', '/api/ops/traces');
  eq(t.status, 200);
  eq(t.body.total, 0);

  const s = await req('GET', '/api/ops/scores');
  eq(s.status, 200);
  eq(s.body.scores, []);
});

await check('the per-lead audit stitches the collections together', async () => {
  const r = await req('GET', `/api/ops/leads/${lead._id}/audit`);
  eq(r.status, 200);
  eq(r.body.lead.business_name, 'Parity Bakes');
  assert(Array.isArray(r.body.messages), 'messages must be present');
  eq(typeof r.body.total_ai_cost_inr, 'number');
});

// ── 6. Config ────────────────────────────────────────────────────────────────
await check('config read surfaces all serve', async () => {
  for (const path of ['/api/ops/kb', '/api/ops/docs', '/api/ops/platform', '/api/ops/sendtime', '/api/ops/sequences', '/api/ops/sequences/strategies', '/api/ops/channel-limits', '/api/ops/digest', '/api/ops/eval-runs']) {
    const r = await req('GET', path);
    eq(r.status, 200, `${path} did not serve`);
    eq(r.body.ok, true, `${path} returned not-ok`);
  }
});

await check('the digest renders without pushing a Telegram message', async () => {
  const r = await req('GET', '/api/ops/digest');
  eq(r.status, 200);
  assert(typeof r.body.digest === 'string' && r.body.digest.length > 0, 'a rendered digest is expected');
});

// ── 7. Close motion ──────────────────────────────────────────────────────────
await check('proposal tier preview costs nothing and names a tier', async () => {
  const r = await req('GET', `/api/ops/leads/${lead._id}/proposal-preview`);
  eq(r.status, 200);
  assert(r.body.tiers.includes(r.body.tier), `recommended tier ${r.body.tier} must be a known tier`);
});

await check('proposals list serves', async () => {
  const r = await req('GET', '/api/ops/proposals');
  eq(r.status, 200);
  eq(r.body.proposals, []);
});

await check('a payment link cannot be created for a nonexistent proposal', async () => {
  const r = await req('POST', '/api/ops/proposals/507f1f77bcf86cd799439011/payment-link', {
    body: { confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 404);
});

await check('calling a do_not_contact lead is refused', async () => {
  const blocked = await Lead.create({
    brand: BRAND,
    source: 'manual',
    business_name: 'No Call Bakes',
    pipeline_stage: 'do_not_contact',
  });
  const r = await req('POST', `/api/ops/leads/${blocked._id}/call`, { body: { confirm: true }, headers: MUTATE });
  eq(r.status, 409);
  eq(r.body.error, 'suppressed');
});

await check('proposing to a do_not_contact lead is refused', async () => {
  const blocked = await Lead.create({
    brand: BRAND,
    source: 'manual',
    business_name: 'No Propose Bakes',
    pipeline_stage: 'do_not_contact',
  });
  const r = await req('POST', `/api/ops/leads/${blocked._id}/propose`, {
    body: { confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 409);
});

await check('an invalid proposal tier is rejected', async () => {
  const r = await req('POST', `/api/ops/leads/${lead._id}/propose`, {
    body: { tier: 'platinum', confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

// ── 8. Lead merge ────────────────────────────────────────────────────────────
await check('merging requires confirmation and refuses self-merge', async () => {
  const unconfirmed = await req('POST', `/api/ops/leads/${lead._id}/merge-into/${lead._id}`, {
    body: {},
    headers: MUTATE,
  });
  eq(unconfirmed.status, 400);
  eq(unconfirmed.body.error, 'confirmation_required');

  const self = await req('POST', `/api/ops/leads/${lead._id}/merge-into/${lead._id}`, {
    body: { confirm: true },
    headers: MUTATE,
  });
  eq(self.status, 400, 'merging a lead into itself must be refused');
});

await check('merging across brands does not resolve', async () => {
  const other = await Lead.create({ brand: 'globex', source: 'manual', business_name: 'Other Brand Bakes' });
  const r = await req('POST', `/api/ops/leads/${other._id}/merge-into/${lead._id}`, {
    body: { confirm: true },
    headers: MUTATE,
  });
  eq(r.status, 404, 'a lead in another tenant must not be reachable');
});

server.close();
await mongoose.disconnect();
await mongod.stop();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-parity: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-parity: all ${passed} checks passed`);
