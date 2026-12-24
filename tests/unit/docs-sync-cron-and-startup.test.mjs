/**
 * docs-sync cron registration + auto_pull_on_startup honored
 * + failure alert made loud via sendToOperatorCritical.
 *
 * Coverage:
 *   Section 1 — scheduler.ts registers a 'docs_sync' repeatable job on the
 *     maintenance queue at config/agent.yaml's external_docs.product_docs.sync_cron
 *     pattern (real BullMQ/Redis, AGENT_ENV=staging — mirrors test-p7d's
 *     precedent). A grep-based check proves the job body (maintenance.ts's
 *     'docs_sync' case) imports/calls the SAME syncDocs() the manual
 *     `/docs sync` command uses (docs.ts) — no duplicate sync logic.
 *   Section 2 — startup wiring: a grep-based check proves src/index.ts calls
 *     syncDocs({trigger:'startup', ...}) gated behind
 *     external_docs.product_docs.auto_pull_on_startup, fire-and-forget (chained
 *     with .catch, never awaited directly — does not block server startup).
 *     Runtime proof that syncDocs() itself correctly accepts/handles a
 *     trigger:'startup' call (same function, no special-casing).
 *   Section 3 — a forced git/fetch failure (a real local repo with no
 *     'origin' remote configured) drives syncDocs() through 3 consecutive
 *     failures; the 3rd trips an operator alert via sendToOperatorCritical
 *     (injected via __setCriticalSendFnForTest) whose message text is
 *     distinct from a successful sync's notification text.
 *
 * Run: tsc && node tests/unit/docs-sync-cron-and-startup.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-p164-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
// AGENT_ENV=staging — scheduleRecurringJobs()/reconcileRepeatableJobs() only
// register jobs outside 'local' (mirrors test-p7d's staging bootstrap).
process.env.AGENT_ENV = 'staging';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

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

const { startTestMongo, clearTestDb, stopTestMongo } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { scheduleRecurringJobs } = await import('../../dist/jobs/scheduler.js');
const { getQueueByName, closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');
const { config } = await import('../../dist/config/loader.js');
const { syncDocs } = await import('../../dist/jobs/workers/docs-sync.js');
const { DocsSyncRun } = await import('../../dist/db/models/docs-sync-run.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

const PRODUCT_DOCS_PATH = join(process.cwd(), 'product-docs');

function resetProductDocsDir() {
  if (existsSync(PRODUCT_DOCS_PATH)) rmSync(PRODUCT_DOCS_PATH, { recursive: true, force: true });
}

try {
  console.log('\n=== Section 1: scheduler.ts registers the product-docs sync cron ===');

  const maintenanceQueue = getQueueByName('maintenance');
  // Product-docs sync ships switched off; turn it on for this file.
  const externalDocs = config().agent.external_docs;
  assert.equal(externalDocs.product_docs.enabled, false);
  config().__setAgentOverrideForTest({
    external_docs: { ...externalDocs, product_docs: { ...externalDocs.product_docs, enabled: true } },
  });

  await test('scheduleRecurringJobs() registers a docs_sync repeatable job at external_docs.product_docs.sync_cron', async () => {
    await scheduleRecurringJobs();
    const repeatables = await maintenanceQueue.getJobSchedulers();
    const docsSyncJob = repeatables.find((r) => r.name === 'docs_sync');
    assert.ok(docsSyncJob, 'expected a docs_sync repeatable job on the maintenance queue');
    const cfg = config().agent.external_docs?.product_docs;
    assert.ok(cfg, 'expected external_docs.product_docs config to be present');
    assert.equal(docsSyncJob.pattern, cfg.sync_cron, 'the registered cron pattern must match config/agent.yaml');
  });

  await test('maintenance.ts wires the docs_sync job kind to the SAME syncDocs() /docs sync uses (no duplicate sync logic)', () => {
    const maintenanceSrc = execSync("grep -n -A3 \"case 'docs_sync'\" src/jobs/workers/maintenance.ts", { encoding: 'utf-8' });
    assert.ok(maintenanceSrc.includes('./docs-sync.js'), 'docs_sync case must import from docs-sync.js');
    assert.ok(maintenanceSrc.includes('syncDocs('), 'docs_sync case must call syncDocs()');

    const cmdImport = execSync('grep -n "from .*docs-sync.js" src/telegram/commands/docs.ts', { encoding: 'utf-8' });
    assert.ok(cmdImport.includes('../../jobs/workers/docs-sync.js'), '/docs sync must import the SAME docs-sync.js module');
  });

  console.log('\n=== Section 2: startup auto-pull wiring ===');

  await test('src/index.ts calls syncDocs({trigger:"startup"}) gated behind auto_pull_on_startup, fire-and-forget', () => {
    const src = execSync('grep -n -B2 -A6 "trigger: .startup." src/index.ts', { encoding: 'utf-8' });
    assert.ok(src.includes('auto_pull_on_startup'), 'startup sync must be gated behind auto_pull_on_startup');
    assert.ok(!src.includes('await syncDocs('), 'startup sync must NOT be awaited directly (fire-and-forget, must not block boot)');
    assert.ok(src.includes('.catch('), 'startup sync must handle its own rejection (fire-and-forget with .catch)');
  });

  await test('syncDocs() accepts trigger:"startup" through the SAME function manual sync uses (no product-docs repo present → clean not-found no-op)', async () => {
    resetProductDocsDir(); // ensure no repo present for this assertion
    const before = await DocsSyncRun.countDocuments({});
    const result = await syncDocs({ trigger: 'startup', notify_on_success: false });
    assert.equal(result.ok, false, 'no product-docs checkout present in this test env — clean no-op');
    const after = await DocsSyncRun.countDocuments({});
    assert.equal(after, before, 'the not-found short-circuit must not create a DocsSyncRun row');
  });

  console.log('\n=== Section 3: forced git/fetch failure triggers a sendToOperatorCritical alert ===');

  const alerts = [];
  __setCriticalSendFnForTest(async (brand, message) => {
    alerts.push({ brand, message });
    return true;
  });

  try {
    await test('a repo with no configured origin remote fails 3x consecutively and fires a distinct critical alert on the 3rd', async () => {
      resetProductDocsDir();
      mkdirSync(PRODUCT_DOCS_PATH, { recursive: true });
      execSync('git init -q', { cwd: PRODUCT_DOCS_PATH });
      execSync('git config user.email test@example.com', { cwd: PRODUCT_DOCS_PATH });
      execSync('git config user.name "Test"', { cwd: PRODUCT_DOCS_PATH });
      execSync('git commit -q --allow-empty -m init', { cwd: PRODUCT_DOCS_PATH });
      // Deliberately NO `git remote add origin ...` — `git fetch origin <branch>`
      // will fail with a real git error, forcing syncDocs() through its catch
      // branch (mock git/fetch error, per the acceptance criterion).

      await DocsSyncRun.deleteMany({ source: 'product_docs' });
      alerts.length = 0;

      const r1 = await syncDocs({ trigger: 'scheduled', notify_on_success: false });
      assert.equal(r1.ok, false);
      assert.equal(alerts.length, 0, 'no alert on the 1st consecutive failure');

      const r2 = await syncDocs({ trigger: 'scheduled', notify_on_success: false });
      assert.equal(r2.ok, false);
      assert.equal(alerts.length, 0, 'no alert on the 2nd consecutive failure');

      const r3 = await syncDocs({ trigger: 'scheduled', notify_on_success: false });
      assert.equal(r3.ok, false);
      assert.equal(alerts.length, 1, 'the 3rd consecutive failure fires exactly one critical alert');
      assert.match(alerts[0].message, /product-docs sync failing/i);
      assert.doesNotMatch(alerts[0].message, /synced/i, 'the failure alert text must be distinct from a success notification');

      const runs = await DocsSyncRun.find({ source: 'product_docs' }).sort({ started_at: -1 }).lean();
      assert.ok(runs.length >= 3, 'each failed attempt persists a DocsSyncRun row');
      assert.ok(runs.every((r) => r.succeeded === false));
    });
  } finally {
    __setCriticalSendFnForTest(null);
    resetProductDocsDir();
  }
} finally {
  await closeQueues();
  await closeRedis();
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
