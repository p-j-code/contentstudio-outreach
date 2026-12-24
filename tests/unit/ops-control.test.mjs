/**
 * Tests for the ops console's operational-control surface (/api/ops/status,
 * /control/halt, /parked/*).
 *
 * The behaviour most worth pinning down here is the GLOBAL-vs-BRAND halt
 * distinction. `isHalted(brand)` is true if EITHER key is set, so "I cleared
 * the pause and it still won't send" (global still armed) and "I paused it and
 * the other brand kept sending" (brand-only pause) are both real, confusing
 * outcomes. The API must report the two separately, and these tests assert it.
 *
 * Uses halt-flag's in-memory test seam, so no Redis is required.
 *
 * Run: node tests/unit/ops-control.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_control';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-control-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_ops_control' });

const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

const BRAND = 'acme';
__setDashboardBrandsForTest([BRAND, 'globex']);

// In-memory stand-in for Redis, matching halt-flag's HaltConnection shape.
const store = new Map();
__setHaltConnectionForTest({
  get: async (k) => store.get(k) ?? null,
  set: async (k, v) => store.set(k, v),
  del: async (k) => store.delete(k),
});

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
  const res = await fetch(`${base}${path}?brand=${brand}`, {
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

// ── status ───────────────────────────────────────────────────────────────────
await check('status reports a running agent', async () => {
  const r = await req('GET', '/api/ops/status');
  eq(r.status, 200);
  eq(r.body.halted, false);
  eq(r.body.halt_reasons, []);
  eq(r.body.brand, BRAND);
  eq(r.body.dry_run, true, 'DRY_RUN is on in this env and must be reported');
  assert(Array.isArray(r.body.accounts), 'accounts must be present');
});

// ── the halt gate ────────────────────────────────────────────────────────────
await check('halt requires an explicit scope', async () => {
  // Defaulting scope is exactly how someone pauses one brand believing they
  // stopped everything.
  const r = await req('POST', '/api/ops/control/halt', { body: { active: true }, headers: MUTATE });
  eq(r.status, 400);
  assert(/scope/.test(r.body.reason), `expected a scope complaint, got ${r.body.reason}`);
});

await check('halt requires a boolean active', async () => {
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: 'yes', scope: 'global' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

await check('halt is CSRF-gated like every other mutation', async () => {
  const r = await req('POST', '/api/ops/control/halt', { body: { active: true, scope: 'global' } });
  eq(r.status, 403, 'the kill switch must not be reachable cross-origin');
});

// ── global pause ─────────────────────────────────────────────────────────────
await check('a global pause halts the brand and is reported as global', async () => {
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: true, scope: 'global', reason: 'paused' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.halted, true);
  eq(r.body.halt_reasons, ['paused']);
  eq(r.body.global_halt_reasons, ['paused'], 'a global pause must be visible AS global');
});

await check('a global pause halts every other brand too', async () => {
  const r = await req('GET', '/api/ops/status', { brand: 'globex' });
  eq(r.status, 200);
  eq(r.body.halted, true, 'the global kill switch must stop all brands');
  eq(r.body.global_halt_reasons, ['paused']);
});

await check('clearing the global pause resumes', async () => {
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: false, scope: 'global', reason: 'paused' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.halted, false);
  eq(r.body.global_halt_reasons, []);
});

// ── brand pause ──────────────────────────────────────────────────────────────
await check('a brand pause halts only that brand', async () => {
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: true, scope: 'brand', reason: 'paused' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.halted, true);
  eq(r.body.halt_reasons, ['paused']);
  eq(r.body.global_halt_reasons, [], 'a brand pause must NOT read as a global halt');

  const other = await req('GET', '/api/ops/status', { brand: 'globex' });
  eq(other.body.halted, false, 'the other brand must keep running');
});

await check('a global pause on top of a brand pause survives clearing the brand one', async () => {
  // The trap: clear the brand pause, assume you resumed, but global is armed.
  await req('POST', '/api/ops/control/halt', {
    body: { active: true, scope: 'global', reason: 'paused' },
    headers: MUTATE,
  });
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: false, scope: 'brand', reason: 'paused' },
    headers: MUTATE,
  });
  eq(r.status, 200);
  eq(r.body.halted, true, 'still halted — the GLOBAL pause is what remains armed');
  eq(r.body.global_halt_reasons, ['paused']);

  // Clean up.
  await req('POST', '/api/ops/control/halt', {
    body: { active: false, scope: 'global', reason: 'paused' },
    headers: MUTATE,
  });
});

// ── forced shadow is independent of pause ────────────────────────────────────
await check('forced_shadow is a separate reason from paused', async () => {
  await req('POST', '/api/ops/control/halt', {
    body: { active: true, scope: 'global', reason: 'forced_shadow' },
    headers: MUTATE,
  });
  const r = await req('GET', '/api/ops/status');
  eq(r.body.halted, true);
  eq(r.body.halt_reasons, ['forced_shadow']);

  // Clearing 'paused' must not clear 'forced_shadow'.
  await req('POST', '/api/ops/control/halt', {
    body: { active: false, scope: 'global', reason: 'paused' },
    headers: MUTATE,
  });
  const after = await req('GET', '/api/ops/status');
  eq(after.body.halt_reasons, ['forced_shadow'], 'reasons are independent');

  await req('POST', '/api/ops/control/halt', {
    body: { active: false, scope: 'global', reason: 'forced_shadow' },
    headers: MUTATE,
  });
});

await check('an unknown halt reason is rejected', async () => {
  const r = await req('POST', '/api/ops/control/halt', {
    body: { active: true, scope: 'global', reason: 'whatever' },
    headers: MUTATE,
  });
  eq(r.status, 400);
});

// ── parked ───────────────────────────────────────────────────────────────────
await check('parked list is empty and well-shaped', async () => {
  const r = await req('GET', '/api/ops/parked');
  eq(r.status, 200);
  eq(r.body.parked, []);
  eq(r.body.total, 0);
});

await check('resuming a nonexistent parked inbound is a 404', async () => {
  const r = await req('POST', '/api/ops/parked/507f1f77bcf86cd799439011/resume', { body: {}, headers: MUTATE });
  eq(r.status, 404);
});

await check('a malformed parked id is a 400, not a 500', async () => {
  const r = await req('POST', '/api/ops/parked/not-an-id/resume', { body: {}, headers: MUTATE });
  eq(r.status, 400);
});

await check('parked mutations are CSRF-gated', async () => {
  const r = await req('POST', '/api/ops/parked/507f1f77bcf86cd799439011/resume', { body: {} });
  eq(r.status, 403);
});

server.close();
__setHaltConnectionForTest(null);
await mongoose.disconnect();
await mongod.stop();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-control: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-control: all ${passed} checks passed`);
