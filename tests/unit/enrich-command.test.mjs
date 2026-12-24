/**
 * Integration test — /enrich Telegram command
 * (src/telegram/commands/enrich.ts)
 *
 * Coverage:
 *   Section 1 — registerEnrichCommand() registers a handler; usage / invalid
 *       id / not-found id branches.
 *   Section 2 — happy path: enqueues onto the REAL `enrichment` BullMQ queue
 *       helper (enqueueEnrichment(), src/jobs/queue.ts) — proven via
 *       DISABLE_QUEUE=1's `disabled-*` jobId convention (same seam
 *       tests/unit/trigger-artifact-gen.test.mjs / tests/unit/lead-budget.test.mjs rely on) so the
 *       test never touches real Redis.
 *   Section 3 — static check: enrich.ts never imports an enrichment PROVIDER
 *       module directly (must go through the queue/worker only).
 *
 * Run: npx tsc && node tests/unit/enrich-command.test.mjs
 */

import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

let pass = 0;
let fail = 0;

function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { registerEnrichCommand } = await import('../../dist/telegram/commands/enrich.js');

function oid() {
  return new mongoose.Types.ObjectId();
}

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      const names = Array.isArray(name) ? name : [name];
      for (const n of names) handlers[n] = handler;
    },
    catch() {},
    _handlers: handlers,
  };
}

const tg = fakeTelegraf();
registerEnrichCommand(tg);
const handler = tg._handlers.enrich;
okTrue('registerEnrichCommand registered an "enrich" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = { message: { text } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

// ============================================================
// Section 1 — usage / invalid / not-found
// ============================================================
console.log('\n=== Section 1 — usage / invalid / not-found ===');

{
  const reply = await invoke('/enrich');
  okTrue('/enrich (no args) → usage text', reply.msg.includes('Usage'));
}

{
  const reply = await invoke('/enrich not-an-object-id');
  okTrue('/enrich <invalid id> reports invalid', reply.msg.includes('Invalid lead ID'));
}

{
  const missingId = oid();
  const reply = await invoke(`/enrich ${String(missingId)}`);
  okTrue('/enrich <unknown id> reports not found', reply.msg.includes('No lead with id'));
}

// ============================================================
// Section 2 — happy path enqueues via enqueueEnrichment()
// ============================================================
console.log('\n=== Section 2 — happy path ===');

const ENRICH_BRAND = 'enrich-brand-a';
const lead = await Lead.create({ brand: ENRICH_BRAND, source: 'mock', business_name: 'Needs Enrichment Co' });

{
  const reply = await invoke(`/enrich ${String(lead._id)}`);
  okTrue('reply confirms enrichment queued', reply.msg.includes('Enrichment queued'));
  okTrue('reply shows the business name', reply.msg.includes('Needs Enrichment Co'));
  okTrue('reply shows a job id', reply.msg.includes('Job `'));
  // DISABLE_QUEUE=1 makes enqueue() return a synthetic `disabled-*` id instead
  // of touching real BullMQ/Redis — proves the real enqueue() call fired
  // (a bypassed/fake enqueue would never produce this exact prefix).
  okTrue('job id carries the DISABLE_QUEUE synthetic-id convention (real enqueue() call fired)', reply.msg.includes('disabled-'));
}

// ============================================================
// Section 3 — static check: never imports a provider directly
// ============================================================
console.log('\n=== Section 3 — provider-bypass guard ===');

{
  const src = readFileSync('./src/telegram/commands/enrich.ts', 'utf8');
  okTrue('enrich.ts imports enqueueEnrichment from jobs/queue.js', src.includes("enqueueEnrichment") && src.includes('jobs/queue.js'));
  okTrue('enrich.ts does not import any enrichment provider module', !src.includes('../../enrichment/'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
