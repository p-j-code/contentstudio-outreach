/**
 * backup worker honest job-failure + business-cron
 * timezone key split.
 *
 * Coverage:
 *   Section 1 — runNightlyBackup()/runWeeklyRestoreDrill() now return
 *     `{ succeeded: boolean }` instead of void. A successful run (mock script
 *     exit 0) still persists BackupRun.succeeded=true and returns
 *     `{ succeeded: true }` — unchanged behavior.
 *   Section 2 — a forced failure (mock script exit 1, injected via the new
 *     `__setRunScriptForTest` seam) still persists BackupRun.succeeded=false
 *     and fires sendToOperatorCritical (both pre-existing, unchanged), AND
 *     now returns `{ succeeded: false }`.
 *   Section 3 — real BullMQ: startBackupWorker() + a forced script failure
 *     results in the job landing in the queue's FAILED set (getFailedCount())
 *     — proving the worker case rethrows instead of always resolving
 *     `{ ok: true }`. A subsequent successful run still completes normally.
 *   Section 4 — scheduler.ts's business crons (e.g. daily_conversation_scoring)
 *     read agent.yaml's NEW `scheduling.timezone` key, independent of
 *     backup.yaml's `backup.schedule.timezone` — changing one moves only its
 *     own crons (verified via each repeatable job's `tz` + `next` fields).
 *   Section 5 — the config validator (schemas.ts's
 *     `warnIfSchedulingTimezoneDiverges`) logs a non-fatal warning when the
 *     two timezone keys diverge without `acknowledge_timezone_divergence`,
 *     and stays silent when they match or are acknowledged.
 *
 * Run: tsc && node tests/unit/backup-honest-failure-and-cron-tz-split.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-p165-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
// AGENT_ENV=staging — scheduleRecurringJobs() only registers jobs outside
// 'local' (mirrors test-p7d/test-p164's staging bootstrap).
process.env.AGENT_ENV = 'staging';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
process.env.BACKUP_GPG_RECIPIENT = 'test-gpg-recipient';
process.env.RCLONE_REMOTE_NAME = 'test-r2';
process.env.RCLONE_R2_BUCKET = 'test-backup-bucket';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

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

function waitForEvent(worker, eventName, predicate, timeoutMs = 15000) {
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
clearEnvCache();

const {
  runNightlyBackup,
  runWeeklyRestoreDrill,
  startBackupWorker,
  __setRunScriptForTest,
  parseBackupManifest,
  parseRestoreValidation,
} = await import('../../dist/jobs/workers/backup.js');
const { BackupRun } = await import('../../dist/db/models/backup-run.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { scheduleRecurringJobs, reconcileRepeatableJobs } = await import('../../dist/jobs/scheduler.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');
const { config } = await import('../../dist/config/loader.js');

const MOCK_SUCCESS_STDOUT = `some script output
MANIFEST: ${JSON.stringify({
  date: '2026-07-29',
  artifacts: {
    mongo_dump_path: '/backup/mongo',
    mongo_dump_size_bytes: 4096,
    redis_dump_path: '/backup/redis.rdb',
    redis_dump_size_bytes: 1024,
    config_tarball_path: '/backup/config.tar.gz',
    config_tarball_size_bytes: 512,
    checksum_manifest_path: '/backup/checksums.sha256',
    checksum_manifest_size_bytes: 256,
  },
  encrypted: true,
  integrity_verified: true,
  offsite_upload: {
    provider: 'cloudflare_r2',
    uploaded_objects: [
      'mongo.tar.gz.gpg',
      'redis.rdb.gpg',
      'config.tar.gz.gpg',
      'checksums.sha256',
      'artifact-manifest.json',
    ],
    total_uploaded_bytes: 8192,
    r2_bucket: 'test-backup-bucket',
    r2_prefix: '2026-07-29/',
    verified: true,
  },
})}
`;

const MOCK_RESTORE_SUCCESS_STDOUT = `VALIDATION: ${JSON.stringify({
  passed: true,
  leads_count: 2,
  messages_count: 3,
  conversations_count: 1,
  approvals_count: 1,
  latest_message_timestamp: new Date().toISOString(),
  latest_message_within_48h: true,
  criteria: {
    leads_count_at_least_1: true,
    latest_message_timestamp_within_48h: true,
    approvals_count_at_least_1: true,
  },
  spot_check_results: [{ collection: 'leads', sample_id: 'lead-1', match_status: 'ok' }],
  integrity_verified: true,
  source: 'offsite',
  restored_to_db: 'acme-test_restore_drill',
  drill_db_cleaned_up: true,
})}\n`;

try {
  console.log('\n=== Section 1: successful backup/restore-drill runs are unchanged ===');

  await test('runNightlyBackup() with a clean mock script returns {succeeded:true} and persists BackupRun.succeeded=true', async () => {
    __setRunScriptForTest(async () => ({ stdout: MOCK_SUCCESS_STDOUT, stderr: '' }));
    const result = await runNightlyBackup();
    assert.deepEqual(result, { succeeded: true });

    const run = await BackupRun.findOne({ kind: 'nightly_backup' }).sort({ started_at: -1 });
    assert.equal(run.succeeded, true);
  });

  await test('runWeeklyRestoreDrill() with a passing mock validation returns {succeeded:true}', async () => {
    __setRunScriptForTest(async () => ({
      stdout: MOCK_RESTORE_SUCCESS_STDOUT,
      stderr: '',
    }));
    const result = await runWeeklyRestoreDrill();
    assert.deepEqual(result, { succeeded: true });

    const run = await BackupRun.findOne({ kind: 'restore_drill' }).sort({ started_at: -1 });
    assert.equal(run.succeeded, true);
    assert.equal(run.restore_drill.drill_db_cleaned_up, true);
    assert.equal(run.restore_drill.restored_to_db, 'acme-test_restore_drill');
  });

  await test('manifest/validation parsers reject empty evidence instead of synthesizing success', () => {
    assert.throws(() => parseBackupManifest('MANIFEST: {"artifacts":{},"offsite_upload":{}}\n'));
    assert.throws(() => parseRestoreValidation('VALIDATION: {"passed":true,"spot_check_results":[]}\n'));
  });

  console.log('\n=== Section 2: forced failure (mock script exit-1) is honest end-to-end ===');

  const alerts = [];
  __setCriticalSendFnForTest(async (brand, message) => {
    alerts.push({ brand, message });
    return true;
  });

  await test('runNightlyBackup() with a mock script exit-1 persists BackupRun.succeeded=false, alerts, and returns {succeeded:false}', async () => {
    alerts.length = 0;
    __setRunScriptForTest(async () => {
      throw Object.assign(new Error('mock script exit 1'), { stdout: '', stderr: 'boom' });
    });
    const result = await runNightlyBackup();
    assert.deepEqual(result, { succeeded: false });

    const run = await BackupRun.findOne({ kind: 'nightly_backup' }).sort({ started_at: -1 });
    assert.equal(run.succeeded, false);
    assert.match(run.error_message, /mock script exit 1/);
    assert.equal(alerts.length, 1, 'expected exactly one critical alert on the forced failure');
    assert.match(alerts[0].message, /NIGHTLY BACKUP FAILED/);
  });

  await test('runWeeklyRestoreDrill() with a mock script exit-1 persists BackupRun.succeeded=false and returns {succeeded:false}', async () => {
    __setRunScriptForTest(async () => {
      throw Object.assign(new Error('mock restore-drill script exit 1'), { stdout: '', stderr: 'boom' });
    });
    const result = await runWeeklyRestoreDrill();
    assert.deepEqual(result, { succeeded: false });

    const run = await BackupRun.findOne({ kind: 'restore_drill' }).sort({ started_at: -1 });
    assert.equal(run.succeeded, false);
  });

  __setCriticalSendFnForTest(null);

  console.log('\n=== Section 3: real BullMQ — a forced failure marks the JOB failed, not just the BackupRun ===');

  const backupQueue = getQueueByName('backup');
  const worker = startBackupWorker();

  try {
    await test('a forced nightly-backup failure lands in the queue failed set (BullMQ job-failure bookkeeping is honest)', async () => {
      const before = await backupQueue.getFailedCount();
      __setRunScriptForTest(async () => {
        throw Object.assign(new Error('mock script exit 1 (bullmq path)'), { stdout: '', stderr: '' });
      });

      const jobId = `p165-nightly-fail-${process.pid}`;
      await backupQueue.add('nightly_backup', { kind: 'nightly_backup' }, { jobId, attempts: 1 });
      const failedJob = await waitForEvent(worker, 'failed', (job) => job?.id === jobId);
      assert.ok(failedJob, 'expected a failed event for the forced-failure job');

      const after = await backupQueue.getFailedCount();
      assert.ok(after >= before + 1, `expected failed count to increase (before=${before}, after=${after})`);
    });

    await test('a subsequent successful nightly backup still completes normally (COMPLETED, not FAILED)', async () => {
      __setRunScriptForTest(async () => ({ stdout: MOCK_SUCCESS_STDOUT, stderr: '' }));

      const jobId = `p165-nightly-ok-${process.pid}`;
      await backupQueue.add('nightly_backup', { kind: 'nightly_backup' }, { jobId, attempts: 1 });
      let completedResult;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for worker 'completed' event")), 15000);
        worker.on('completed', (job, result) => {
          if (job?.id === jobId) {
            clearTimeout(timer);
            completedResult = result;
            resolve();
          }
        });
      });
      assert.deepEqual(completedResult, { ok: true, kind: 'nightly_backup' });
    });
  } finally {
    await worker.close();
    __setRunScriptForTest(null);
  }

  console.log('\n=== Section 4: business crons read scheduling.timezone independent of backup.schedule.timezone ===');

  await test("business cron (daily_conversation_scoring) uses agent.yaml's scheduling.timezone, distinct from backup's own tz", async () => {
    // Default (no override): both keys resolve to Asia/Kolkata — no divergence.
    await scheduleRecurringJobs();
    const analyticsQueue = getQueueByName('analytics');
    const backupRepeatables = await backupQueue.getJobSchedulers();
    const nightlyBefore = backupRepeatables.find((r) => r.name === 'nightly_backup');
    assert.ok(nightlyBefore, 'expected nightly_backup repeatable to exist');
    assert.equal(nightlyBefore.tz, 'Asia/Kolkata');

    const scoringBefore = (await analyticsQueue.getJobSchedulers()).find((r) => r.name === 'daily_conversation_scoring');
    assert.ok(scoringBefore, 'expected daily_conversation_scoring repeatable to exist');
    assert.equal(scoringBefore.tz, 'Asia/Kolkata');

    // Now diverge: scheduling.timezone -> UTC. backup.schedule.timezone is untouched
    // (config/backup.yaml on disk has no timezone key, so it keeps defaulting to
    // Asia/Kolkata) — only the business cron's tz/next should move.
    // Reconcile, then register, exactly as a restart does (src/index.ts).
    config().__setAgentOverrideForTest({ scheduling: { timezone: 'UTC', acknowledge_timezone_divergence: true } });
    await reconcileRepeatableJobs();
    await scheduleRecurringJobs();

    const nightlyAfter = (await backupQueue.getJobSchedulers()).find((r) => r.name === 'nightly_backup');
    assert.equal(nightlyAfter.tz, 'Asia/Kolkata', "backup's own cron must NOT move when scheduling.timezone changes");
    assert.equal(nightlyAfter.next, nightlyBefore.next, "backup's own next-run time must be unaffected");

    const scoringAfter = (await analyticsQueue.getJobSchedulers()).find((r) => r.name === 'daily_conversation_scoring');
    assert.equal(scoringAfter.tz, 'UTC', 'business cron must pick up the new scheduling.timezone');
    assert.notEqual(
      scoringAfter.next,
      scoringBefore.next,
      'business cron\'s computed next-run time must move when scheduling.timezone changes',
    );
  });

  console.log('\n=== Section 5: boot-time divergence warning (non-fatal) ===');

  await test('warnIfSchedulingTimezoneDiverges logs a level=40 warning when the two timezone keys diverge, unacknowledged', () => {
    const probeScript = `
      import('./dist/config/schemas.js').then(({ warnIfSchedulingTimezoneDiverges }) => {
        warnIfSchedulingTimezoneDiverges({ schedulingTimezone: 'UTC', backupTimezone: 'Asia/Kolkata' });
      });
    `;
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      // NODE_ENV must not be 'development' — that is the sole condition under
      // which logger.ts attaches the pino-pretty transport, and these sections
      // parse the child's stdout as JSON. The committed `.env` sets
      // NODE_ENV=development, which made the level=40 assertions below
      // unsatisfiable on any dev box regardless of correct behaviour.
      env: { ...process.env, NODE_ENV: 'test' },
    });
    assert.equal(probe.status, 0, 'warning must be non-fatal');
    const out = `${probe.stdout}${probe.stderr}`;
    let saw = false;
    for (const line of out.split('\n').filter(Boolean)) {
      try {
        const rec = JSON.parse(line);
        if (rec.level === 40 && rec.scheduling_timezone === 'UTC' && rec.backup_timezone === 'Asia/Kolkata') saw = true;
      } catch {
        /* non-JSON line — ignore */
      }
    }
    assert.ok(saw, 'expected a level=40 (warn) log line naming both timezones');
  });

  await test('warnIfSchedulingTimezoneDiverges stays silent when acknowledged or matching', () => {
    const probeScript = `
      import('./dist/config/schemas.js').then(({ warnIfSchedulingTimezoneDiverges }) => {
        warnIfSchedulingTimezoneDiverges({ schedulingTimezone: 'UTC', backupTimezone: 'Asia/Kolkata', acknowledged: true });
        warnIfSchedulingTimezoneDiverges({ schedulingTimezone: 'Asia/Kolkata', backupTimezone: 'Asia/Kolkata' });
      });
    `;
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      // NODE_ENV must not be 'development' — that is the sole condition under
      // which logger.ts attaches the pino-pretty transport, and these sections
      // parse the child's stdout as JSON. The committed `.env` sets
      // NODE_ENV=development, which made the level=40 assertions below
      // unsatisfiable on any dev box regardless of correct behaviour.
      env: { ...process.env, NODE_ENV: 'test' },
    });
    assert.equal(probe.status, 0);
    const out = `${probe.stdout}${probe.stderr}`;
    let saw = false;
    for (const line of out.split('\n').filter(Boolean)) {
      try {
        const rec = JSON.parse(line);
        if (rec.level === 40 && 'scheduling_timezone' in rec) saw = true;
      } catch {
        /* ignore */
      }
    }
    assert.equal(saw, false, 'expected NO warning when acknowledged or when the two timezones match');
  });
} finally {
  await closeQueues();
  await closeRedis();
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
