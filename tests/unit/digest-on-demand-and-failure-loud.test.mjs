/**
 * /digest on-demand command + weekly-digest failure made loud.
 *
 * Coverage:
 *   Section 1 — /digest and /digest weekly render on demand through the SAME
 *     renderWeeklyDigest() aggregation the Monday cron uses (no duplicate
 *     render path): output matches a direct renderWeeklyDigest() call, and an
 *     explicit brand token threads through to the aggregation (proven by
 *     brand-scoped Message fixtures producing different counts per brand).
 *   Section 2 — the weekly_digest maintenance job's silent-failure mode:
 *     sendWeeklyDigest() previously always resolved {ok:true, sent:false} on
 *     a failed Telegram send, so the BullMQ job ALWAYS completed and never
 *     tripped the existing failed-job/DLQ-depth alerting. Against a REAL
 *     BullMQ/Redis worker (mirrors test-p7d's precedent), a forced notify()
 *     failure now marks the job FAILED; a successful send still completes
 *     normally with no change to the happy path.
 *
 * Run: tsc && node tests/unit/digest-on-demand-and-failure-loud.test.mjs
 */

import '../helpers/env-preamble.mjs';

process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-p161-${process.pid}:`;
process.env.TELEGRAM_DEFAULT_CHAT_ID = '1';

import assert from 'node:assert/strict';

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

function waitForEvent(worker, eventName, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for worker '${eventName}' event`)), timeoutMs);
    worker.on(eventName, (job, ...rest) => {
      if (predicate(job, ...rest)) {
        clearTimeout(timer);
        resolve({ job, rest });
      }
    });
  });
}

const { startTestMongo, clearTestDb, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { renderWeeklyDigest, __setNotifyForTest } = await import('../../dist/telegram/digest.js');
const { registerDigestCommand } = await import('../../dist/telegram/commands/digest.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Message } = await import('../../dist/db/models/message.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');
const { startMaintenanceWorker } = await import('../../dist/jobs/workers/maintenance.js');
const mongoose = (await import('mongoose')).default;

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      for (const n of Array.isArray(name) ? name : [name]) handlers[n] = handler;
    },
    _handlers: handlers,
  };
}

function fakeCtx(text, fromId = 999) {
  const ctx = { message: { text }, from: { id: fromId }, replies: [] };
  ctx.reply = async (msg, opts) => {
    ctx.replies.push({ msg, opts });
    return { message_id: ctx.replies.length };
  };
  return ctx;
}

try {
  console.log('\n=== Section 1 — /digest on-demand rendering ===');

  const tg = fakeTelegraf();
  registerDigestCommand(tg);
  const digestHandler = tg._handlers.digest;

  await test('/digest replies with the same content renderWeeklyDigest() produces for the default brand', async () => {
    const ctx = fakeCtx('/digest');
    await digestHandler(ctx);
    assert.ok(ctx.replies.length >= 1, 'expected at least one reply');
    const direct = await renderWeeklyDigest(new Date(), defaultBrand());
    const combined = ctx.replies.map((r) => r.msg).join('\n');
    assert.equal(combined, direct, '/digest must reuse renderWeeklyDigest(), not a duplicate render path');
    for (const r of ctx.replies) assert.deepEqual(r.opts, { parse_mode: 'Markdown' });
  });

  await test('/digest weekly renders identically to a bare /digest', async () => {
    const ctx = fakeCtx('/digest weekly');
    await digestHandler(ctx);
    const direct = await renderWeeklyDigest(new Date(), defaultBrand());
    const combined = ctx.replies.map((r) => r.msg).join('\n');
    assert.equal(combined, direct);
  });

  await test('/digest <brand> threads the brand through to the SAME aggregation (matches direct call, differs from default)', async () => {
    const OTHER_BRAND = 'digest-cmd-other-brand';
    // Give the other brand distinct send activity so the two brands' digests
    // are provably different — otherwise a brand-blind bug could pass by
    // accident on an empty DB.
    await Message.create({
      brand: OTHER_BRAND,
      conversation_id: new mongoose.Types.ObjectId(),
      lead_id: new mongoose.Types.ObjectId(),
      account_id: new mongoose.Types.ObjectId(),
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'hi',
      variant_label: 'AI:test',
      sent_at: new Date(),
    });

    const ctxOther = fakeCtx(`/digest ${OTHER_BRAND}`);
    await digestHandler(ctxOther);
    const combinedOther = ctxOther.replies.map((r) => r.msg).join('\n');
    const directOther = await renderWeeklyDigest(new Date(), OTHER_BRAND);
    assert.equal(combinedOther, directOther, '/digest <brand> must render via the same aggregation for that brand');

    const ctxDefault = fakeCtx('/digest');
    await digestHandler(ctxDefault);
    const combinedDefault = ctxDefault.replies.map((r) => r.msg).join('\n');
    assert.notEqual(combinedOther, combinedDefault, 'a brand with its own send activity must render a different digest than the default brand');
  });

  console.log('\n=== Section 2 — weekly_digest job failure made loud (real BullMQ/Redis) ===');

  const maintenanceQueue = getQueueByName('maintenance');
  const worker = startMaintenanceWorker();

  try {
    await test('a failed Telegram send marks the weekly_digest BullMQ job FAILED (not {ok:true})', async () => {
      __setNotifyForTest(async () => false);
      const jobId = `p161-digest-fail-${process.pid}`;
      await maintenanceQueue.add('weekly_digest', { kind: 'weekly_digest' }, { jobId, attempts: 1 });
      const { job: failedJob, rest } = await waitForEvent(worker, 'failed', (job) => job?.id === jobId);
      assert.ok(failedJob, 'expected a failed job matching this jobId');
      const err = rest[0];
      assert.ok(
        /weekly_digest/i.test(String(err?.message ?? err)),
        `expected the job failure reason to mention weekly_digest, got: ${err?.message ?? err}`,
      );
    });

    await test('a successful Telegram send still completes the weekly_digest job normally (no happy-path regression)', async () => {
      __setNotifyForTest(async () => true);
      const jobId = `p161-digest-ok-${process.pid}`;
      await maintenanceQueue.add('weekly_digest', { kind: 'weekly_digest' }, { jobId, attempts: 1 });
      const { job: completedJob } = await waitForEvent(worker, 'completed', (job) => job?.id === jobId);
      assert.ok(completedJob, 'expected a completed job matching this jobId');
      assert.deepEqual(completedJob.returnvalue, { ok: true, sent: true });
    });
  } finally {
    __setNotifyForTest(null);
    await worker.close();
  }
} finally {
  await closeQueues();
  await closeRedis();
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
