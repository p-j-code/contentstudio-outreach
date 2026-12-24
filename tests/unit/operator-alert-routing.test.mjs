// tests/unit/operator-alert-routing.test.mjs
//
// Operator alert routing:
//
//   seven sites read `config().agent.telegram.operator_chat_ids` (plural),
//   a key defined NOWHERE (types define singular operator_chat_id), so the
//   "CRITICAL secret missing" webhook alerts and the discovery lead-stuck
//   alerts were dead code in every env. All seven now route through the
//   resolving sendToOperatorCritical seam.
//
//   alerts where the Telegram message IS the recovery path were
//   fire-and-forget. sendToOperatorCritical retries with backoff and logs a
//   grep-able [ALERT DELIVERY FAILED] marker on final failure; the health
//   monitor retries an undelivered down-alert on every failing tick.
//
// Run: node tests/unit/operator-alert-routing.test.mjs

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// ── T1: the dead `operator_chat_ids` key is gone from src/ ───────────────────
{
  // Match CODE usage only (`?.operator_chat_ids` access / `operator_chat_ids?:`
  // cast) — comments explaining the removed key are fine.
  const hits = execSync("grep -rnE '\\.operator_chat_ids|operator_chat_ids\\?:' src/ --include='*.ts' || true", {
    encoding: 'utf8',
  }).trim();
  assert.equal(hits, '', `no src file may read the never-defined plural key:\n${hits}`);
  console.log('T1: operator_chat_ids (never-defined key) eliminated from src/');
}

// ── T2: sendToOperatorCritical retries and reports honestly ──────────────────
{
  const { sendToOperatorCritical, __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

  // Fails twice, succeeds on the 3rd attempt → true, exactly 3 calls.
  let calls = 0;
  __setCriticalSendFnForTest(async () => {
    calls += 1;
    return calls >= 3;
  });
  assert.equal(await sendToOperatorCritical('acme', 'flaky-telegram test'), true);
  assert.equal(calls, 3, 'retried until the send landed');

  // Never succeeds → false after exactly 3 attempts (then the loud log fires).
  calls = 0;
  __setCriticalSendFnForTest(async () => {
    calls += 1;
    return false;
  });
  assert.equal(await sendToOperatorCritical('acme', 'dead-telegram test'), false);
  assert.equal(calls, 3, 'gave up after the attempt budget');

  // Seam restored + DISABLE_TELEGRAM_SEND=1 (the test bootstrap) → quiet no-op.
  __setCriticalSendFnForTest(null);
  assert.equal(await sendToOperatorCritical('acme', 'disabled-env test'), false);
  console.log('T2: sendToOperatorCritical retries with backoff, honest boolean, quiet under test bootstrap');
}

// ── T3: the recovery-path sites use the critical seam ─────────────────────
{
  const expectations = [
    // [file, minimum sendToOperatorCritical call sites]
    ['src/engagement/whitelist-guard.ts', 2], // whitelist block + shadow-mode card
    ['src/jobs/workers/outbound-send.ts', 1], // dispatch_failed alert
    ['src/jobs/workers/backup.ts', 3], // nightly failed + drill failed + forced halt
    ['src/monitoring/health-checks.ts', 2], // down + recovery alerts
    ['src/conversation/orchestrator.ts', 1], // escalateToManual
    ['src/webhooks/whatsapp.ts', 1],
    ['src/webhooks/instagram.ts', 1],
    ['src/webhooks/content-posted.ts', 1],
    ['src/webhooks/resend-events.ts', 1],
    ['src/webhooks/razorpay.ts', 1],
    ['src/jobs/workers/discovery.ts', 2],
  ];
  for (const [file, min] of expectations) {
    const count = (readFileSync(file, 'utf8').match(/sendToOperatorCritical\(/g) ?? []).length;
    assert.ok(count >= min, `${file}: expected >= ${min} sendToOperatorCritical sites, found ${count}`);
  }
  console.log('T3: all recovery-path sites route through sendToOperatorCritical');
}

// ── T4: health monitor retries an undelivered down-alert ─────────────────────
{
  const src = readFileSync('src/monitoring/health-checks.ts', 'utf8');
  assert.ok(
    src.includes('consecutive_failures >= 3 && !state.down_alert_delivered'),
    'down-alert gate must be >= 3 with a delivered flag',
  );
  assert.ok(!src.includes('consecutive_failures === 3'), 'the one-shot === 3 gate must be gone');
  assert.ok(src.includes('state.down_alert_delivered = false'), 'delivered flag resets on recovery');
  console.log('T4: health monitor re-attempts the down alert until it actually lands');
}

console.log('\noperator-alert-routing: all checks passed');
process.exit(0);
