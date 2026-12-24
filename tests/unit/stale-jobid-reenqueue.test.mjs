/**
 * stale-jobId dedup.
 *
 * BullMQ's `queue.add(name, payload, { jobId })` silently returns the SAME
 * job when a job with that id already exists, even after it reached a
 * terminal state (completed/failed). Every stable-jobId caller in this repo
 * (`enrich:<leadId>:job`, `dw:<leadId>:job`) relied on
 * this for in-flight dedup, but it also meant a lead could NEVER be
 * re-enriched (or re-scored, or re-generated) once its first attempt
 * finished — no error, no alert, just permanently stuck.
 *
 * `enqueueChecked()` (src/jobs/queue.ts) fixes this: a completed/failed
 * remnant under the same jobId is removed before adding, so fresh work is
 * actually queued (`added:true`); a genuinely in-flight job (waiting/active/
 * delayed/paused) is left untouched (`added:false`) — the original dedup
 * behavior every caller still needs.
 *
 * This needs REAL BullMQ/Redis state transitions (Job.fromId + getState()) —
 * DISABLE_QUEUE=1 short-circuits before touching BullMQ at all, so it cannot
 * verify this. Needs Redis; set TEST_REDIS_URL to choose one.
 *
 * NOTE on jobId shape: BullMQ rejects a custom jobId that contains a colon
 * unless it has exactly two (three segments). That is why the app's own ids end
 * in a constant marker (`enrich:<leadId>:job`), and why the ids here do too.
 *
 * Run: tsc && node tests/unit/stale-jobid-reenqueue.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-c4-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DRY_RUN ||= 'true';
// This test needs the real enqueueChecked() Redis path, so clear DISABLE_QUEUE
// in case the environment sets it, as CI does.
delete process.env.DISABLE_QUEUE;

const { enqueueChecked, getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');
const { Worker, Job } = await import('bullmq');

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
        resolve(job);
      }
    });
  });
}

const enrichmentQueue = getQueueByName('enrichment');
const workerOpts = { connection: enrichmentQueue.opts.connection, prefix: enrichmentQueue.opts.prefix };

try {
  console.log('\n=== Section 1: COMPLETED remnant no longer blocks re-enqueue ===');
  await test('a job that ran to completion is removed and fresh work is queued on re-enqueue', async () => {
    const jobId = 'enrich:c4:1';

    const r1 = await enqueueChecked('enrichment', { lead_id: 'test-lead-c4-1' }, { jobId });
    assert.equal(r1.added, true, 'first enqueue under a fresh jobId must add fresh work');

    const worker = new Worker('enrichment', async () => 'done', workerOpts);
    try {
      await waitForEvent(worker, 'completed', (job) => job.id === r1.job_id);
    } finally {
      await worker.close();
    }

    const r2 = await enqueueChecked('enrichment', { lead_id: 'test-lead-c4-1' }, { jobId });
    assert.equal(r2.added, true, 'a completed remnant must not block re-enqueue — this is the C4 fix');
    const fresh = await Job.fromId(enrichmentQueue, r2.job_id);
    assert.ok(fresh, 'the returned job_id must resolve to a real, freshly-added job');
  });

  console.log('\n=== Section 2: FAILED remnant no longer blocks re-enqueue ===');
  await test('a job that failed is removed and fresh work is queued on re-enqueue', async () => {
    const jobId = 'enrich:c4:2';

    // Add directly (not via enqueueChecked) so we can force attempts:1 —
    // avoids the app's default attempts:3 + 5s exponential backoff, which
    // would make waiting for 'failed' slow/flaky.
    await enrichmentQueue.add('enrichment', { lead_id: 'test-lead-c4-2' }, { jobId, attempts: 1 });

    const worker = new Worker(
      'enrichment',
      async () => {
        throw new Error('forced test failure');
      },
      workerOpts,
    );
    try {
      await waitForEvent(worker, 'failed', (job) => job?.id === jobId);
    } finally {
      await worker.close();
    }

    const r = await enqueueChecked('enrichment', { lead_id: 'test-lead-c4-2' }, { jobId });
    assert.equal(r.added, true, 'a failed remnant must not block re-enqueue — this is the C4 fix');
  });

  console.log('\n=== Section 3: genuinely IN-FLIGHT job is still deduped ===');
  await test('a waiting job under the same jobId is NOT double-enqueued', async () => {
    const jobId = 'enrich:c4:3';

    const r1 = await enqueueChecked('enrichment', { lead_id: 'test-lead-c4-3' }, { jobId });
    assert.equal(r1.added, true);
    // No worker attached — the job sits 'waiting'.

    const r2 = await enqueueChecked('enrichment', { lead_id: 'test-lead-c4-3' }, { jobId });
    assert.equal(r2.added, false, 'an in-flight job must still be deduped — pre-existing behavior must be unchanged');
    assert.equal(r2.job_id, r1.job_id, 'dedup must return the SAME job, not a new one');
  });
} finally {
  await closeQueues();
  await closeRedis();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
