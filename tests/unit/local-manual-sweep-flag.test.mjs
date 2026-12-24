/**
 * ENABLE_LOCAL_MANUAL_SWEEP — the one cron `AGENT_ENV=local` may opt into.
 *
 * `local` registers no repeatables at all, which is right for backups and for
 * anything that spends money, but it also left the manual-outreach layer inert
 * on a dev box: a follow-up you schedule never reminds you, an expired takeover
 * never hands back, and an agent-owned task never runs. This flag turns that one
 * sweep back on WITHOUT lifting the guard for anything else.
 *
 * Proves:
 *   Section 1 — local with the flag OFF still registers nothing (the default is
 *     unchanged; this is the regression that would mean the guard was removed
 *     rather than narrowed).
 *   Section 2 — local with the flag ON registers EXACTLY ONE repeatable, on the
 *     maintenance queue, named manual_outreach_sweep at the same cron pattern
 *     its sibling in scheduleRecurringJobs uses.
 *
 * NON-VACUOUS by construction: Section 2 asserts the backup, discovery and
 * analytics queues are STILL empty. An implementation that "fixed" this by
 * deleting the local early-return would pass a naive "is the sweep registered?"
 * check and fail here — which is the whole point, because that version would
 * start paid discovery runs on a laptop.
 *
 * Uses the local Redis with a per-pid REDIS_KEY_PREFIX (mirrors
 * tests/unit/repeatable-reconciliation.test.mjs's precedent — scheduler.ts calls
 * Queue.add() directly, so DISABLE_QUEUE has no effect on the path under test).
 *
 * Run: tsc && node tests/unit/local-manual-sweep-flag.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-localsweep-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
process.env.AGENT_ENV = 'local';

const { clearEnvCache } = await import('../../dist/utils/env.js');
const { scheduleRecurringJobs } = await import('../../dist/jobs/scheduler.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');

let pass = 0;
let fail = 0;

async function test(label, fn) {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${label}: ${err.message}`);
    fail++;
  }
}

const QUEUES = ['maintenance', 'backup', 'discovery', 'analytics'];

async function repeatableNames(queueName) {
  const jobs = await getQueueByName(queueName).getJobSchedulers();
  return jobs.map((j) => j.name).sort();
}

/** Leave Redis exactly as we found it — a leaked repeatable under a per-pid
 *  prefix is invisible to the next run but still real state on a shared box. */
async function clearAll() {
  for (const name of QUEUES) {
    const q = getQueueByName(name);
    for (const j of await q.getJobSchedulers()) await q.removeJobScheduler(j.key);
  }
}

try {
  await clearAll();

  console.log('\n=== Section 1: local + flag OFF registers nothing (unchanged default) ===');
  delete process.env.ENABLE_LOCAL_MANUAL_SWEEP;
  clearEnvCache();
  await scheduleRecurringJobs();

  for (const name of QUEUES) {
    await test(`${name} queue has no repeatables`, async () => {
      assert.deepEqual(await repeatableNames(name), []);
    });
  }

  console.log('\n=== Section 2: local + flag ON registers the sweep, and ONLY the sweep ===');
  process.env.ENABLE_LOCAL_MANUAL_SWEEP = 'true';
  clearEnvCache();
  await scheduleRecurringJobs();

  await test('maintenance queue has exactly one repeatable', async () => {
    assert.deepEqual(await repeatableNames('maintenance'), ['manual_outreach_sweep']);
  });

  await test('it is registered at the hourly-on-the-5 pattern', async () => {
    const [job] = await getQueueByName('maintenance').getJobSchedulers();
    assert.equal(job.pattern, '5 * * * *');
  });

  // The non-vacuous half: these are the crons that cost money or reach
  // customers, and they must stay off no matter what the flag says.
  for (const name of ['backup', 'discovery', 'analytics']) {
    await test(`${name} queue is STILL empty — the flag did not lift the guard`, async () => {
      assert.deepEqual(await repeatableNames(name), []);
    });
  }

  await test('re-running is idempotent — no duplicate sweep', async () => {
    await scheduleRecurringJobs();
    assert.deepEqual(await repeatableNames('maintenance'), ['manual_outreach_sweep']);
  });
} finally {
  await clearAll();
  await closeQueues();
  await closeRedis();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
