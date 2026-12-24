/**
 * Boot-time reconciliation of repeatable jobs, and queue coverage of the DLQ
 * depth monitor.
 *
 *   Section 1 — reconcileRepeatableJobs() does nothing under AGENT_ENV=local.
 *   Section 2 — against a real Redis: another service's repeatable on a shared
 *     queue survives; our own is cleared and registered again; an entry with an
 *     outdated cron pattern is replaced, not duplicated.
 *   Section 3 — checkDlqDepth() covers content-posted and voice, and reports a
 *     failed-job count that crosses the threshold.
 *
 * Needs a Redis server it may write to. Set TEST_REDIS_URL to choose one
 * (default redis://127.0.0.1:6379). Keys use a prefix unique to the process.
 * MongoDB is in memory.
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-repeat-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
// scheduler.ts calls Queue.upsertJobScheduler() directly (not the enqueue()/enqueueChecked()
// wrapper), so DISABLE_QUEUE has no effect on the paths under test here.
// AGENT_ENV starts 'local' for Section 1; Section 2 flips to 'staging' (the
// env under which scheduleRecurringJobs()/reconcileRepeatableJobs() actually
// register jobs) — 'staging' requires these secrets (mirrors
// tests/unit/whatsapp-voice-note-dispatch.test.mjs's staging bootstrap).
process.env.AGENT_ENV ||= 'local';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';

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

const seedSchedule = (queue, name, pattern, data, id = name) =>
  queue.upsertJobScheduler(id, { pattern }, { name, data });

function waitForEvent(worker, eventName, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for worker '${eventName}' event`)), timeoutMs);
    worker.on(eventName, (job, ...rest) => {
      if (predicate(job, ...rest)) {
        clearTimeout(timer);
        resolve(job);
      }
    });
  });
}

const { startTestMongo, clearTestDb, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
const { reconcileRepeatableJobs, scheduleRecurringJobs, isAgentOwnedRepeatable } = await import('../../dist/jobs/scheduler.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');
const { checkDlqDepth } = await import('../../dist/jobs/workers/maintenance.js');
const { Worker } = await import('bullmq');

try {
  console.log('\n=== Section 1: reconcileRepeatableJobs() no-ops under AGENT_ENV=local ===');
  await test('AGENT_ENV=local skips reconciliation entirely (mirrors scheduleRecurringJobs)', async () => {
    const result = await reconcileRepeatableJobs();
    assert.deepEqual(result, { removed: 0, queues: [] });
  });

  await test('ownership classifier is narrow and explicit', async () => {
    assert.equal(isAgentOwnedRepeatable('backup', 'nightly_backup'), true);
    assert.equal(isAgentOwnedRepeatable('discovery', 'nightly_discovery_pune_kothrud'), true);
    assert.equal(isAgentOwnedRepeatable('maintenance', 'shared_foreign_job'), false);
    assert.equal(isAgentOwnedRepeatable('analytics', 'nightly_discovery_pune_kothrud'), false);
  });

  console.log('\n=== Section 2: reconciliation against real BullMQ/Redis (AGENT_ENV=staging) ===');
  process.env.AGENT_ENV = 'staging';
  clearEnvCache();

  const backupQueue = getQueueByName('backup');
  const maintenanceQueue = getQueueByName('maintenance');

  await test('foreign repeatables survive while agent-owned repeatables are refreshed', async () => {
    await seedSchedule(maintenanceQueue, 'shared_foreign_job', '0 0 1 1 *', { kind: 'owned_by_another_service' });
    await seedSchedule(maintenanceQueue, 'dlq_depth_check', '5 5 5 5 *', { kind: 'dlq_depth_check' });
    const before = await maintenanceQueue.getJobSchedulers();
    assert.ok(before.some((r) => r.name === 'shared_foreign_job'), 'foreign job should be present before reconciliation');
    assert.ok(before.some((r) => r.name === 'dlq_depth_check'), 'agent job should be present before reconciliation');

    const reconciled = await reconcileRepeatableJobs();
    assert.ok(reconciled.removed >= 1, 'expected at least the seeded agent job to be removed');
    assert.deepEqual(new Set(reconciled.queues), new Set(['backup', 'analytics', 'discovery', 'maintenance']));

    const afterReconcile = await maintenanceQueue.getJobSchedulers();
    assert.ok(afterReconcile.some((r) => r.name === 'shared_foreign_job'), 'foreign repeatable must be preserved');
    assert.ok(!afterReconcile.some((r) => r.name === 'dlq_depth_check'), 'agent-owned repeatable must be cleared');

    await scheduleRecurringJobs();
    const afterSchedule = await maintenanceQueue.getJobSchedulers();
    assert.ok(afterSchedule.some((r) => r.name === 'shared_foreign_job'), 'foreign repeatable must still survive re-registration');
    assert.ok(afterSchedule.some((r) => r.name === 'dlq_depth_check'), 'a currently-registered job (dlq_depth_check) must be re-added fresh');
  });

  await test('a stale cron PATTERN under a still-live name is replaced, not duplicated', async () => {
    // Simulate "baked-in old data" that survived from an earlier deploy under
    // a config that has since changed: nightly_backup registered at the WRONG
    // pattern, and under an id this version does not use, so registering the
    // current job would not overwrite it.
    await seedSchedule(backupQueue, 'nightly_backup', '0 0 1 1 *', { kind: 'nightly_backup' }, 'old-id'); // real default is '0 2 * * *'
    const seeded = await backupQueue.getJobSchedulers();
    assert.ok(seeded.some((r) => r.name === 'nightly_backup' && r.pattern === '0 0 1 1 *'), 'stale-patterned nightly_backup should be present');

    await reconcileRepeatableJobs();
    const cleared = await backupQueue.getJobSchedulers();
    assert.equal(cleared.length, 0, 'reconciliation clears backup queue entirely before re-registration');

    await scheduleRecurringJobs();
    const fresh = await backupQueue.getJobSchedulers();
    const nightlyBackups = fresh.filter((r) => r.name === 'nightly_backup');
    assert.equal(nightlyBackups.length, 1, 'exactly one nightly_backup repeatable must survive — no stale duplicate');
    assert.equal(nightlyBackups[0].pattern, '0 2 * * *', 'the surviving repeatable must carry the CURRENT correct pattern, not the stale one');
  });

  console.log('\n=== Section 3: DLQ depth monitor covers content-posted/voice ===');
  await test('checkDlqDepth() reports on content-posted and voice (previously uncovered)', async () => {
    const { results } = await checkDlqDepth();
    const queueNames = results.map((r) => r.queue);
    for (const q of ['content-posted', 'voice']) {
      assert.ok(queueNames.includes(q), `expected ${q} in the DLQ monitor's coverage`);
    }
    // Pre-existing coverage must remain intact.
    assert.ok(queueNames.includes('backup'));
    assert.ok(queueNames.includes('outbound-sends'));
  });

  await test('checkDlqDepth() detects a real failed-job count crossing the threshold on a new queue', async () => {
    const voiceQueue = getQueueByName('voice');
    const worker = new Worker(
      'voice',
      async () => { throw new Error('forced test failure'); },
      { connection: voiceQueue.opts.connection, prefix: voiceQueue.opts.prefix },
    );
    try {
      for (let i = 0; i < 3; i++) {
        const jobId = `voice-fail-${i}`;
        await voiceQueue.add('callback_reattempt', { kind: 'callback_reattempt', lead_id: 'x', account_id: 'y' }, { jobId, attempts: 1 });
        await waitForEvent(worker, 'failed', (job) => job?.id === jobId);
      }
    } finally {
      await worker.close();
    }

    const { results } = await checkDlqDepth();
    const voiceResult = results.find((r) => r.queue === 'voice');
    assert.ok(voiceResult, 'expected a voice queue result');
    assert.ok(voiceResult.failed >= 3, `expected >=3 failed voice jobs, got ${voiceResult.failed}`);
  });
} finally {
  await closeQueues();
  await closeRedis();
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
