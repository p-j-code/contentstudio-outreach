/**
 * tests/unit/stalled-sequence-reconciler.test.mjs — a sequence whose delayed job vanished
 * must be recovered, not silently abandoned.
 *
 * THE BUG: scheduleNextTouch() (touch-runner.ts) hands each subsequent touch to
 * BullMQ as a DELAYED job — `days_after_prev` reaches 5 in the shipped strategies,
 * so it can live in Redis for the better part of a week, and Redis is the only
 * thing holding it. If the enqueue throws (the call site logs and moves on) or the
 * job is lost — flush, restart without persistence, key-prefix change, drain —
 * the sequence sits `status:'active'` with nothing queued. And
 * seedFirstTouchesForBrand() explicitly SKIPS leads that have an active sequence,
 * so the nightly outreach_seed cron never picks the lead back up either. The lead
 * silently stops being contacted, mid-sequence, with no error anywhere.
 *
 * Nothing covered this: stuck_approved_sweep reconciles drafts whose dispatch was
 * ATTEMPTED and blocked — here no dispatch was ever attempted at all.
 *
 * Sections:
 *   1 — an overdue active sequence is detected and a next_touch re-enqueued.
 *   2 — a sequence still inside its cadence window (+grace) is left alone.
 *   3 — re-enqueue is bounded: past the cap it stops and alerts exactly once.
 *   4 — an active sequence with no remaining step is closed as completed.
 *   5 — a sequence on a strategy no longer in config is surfaced, never dropped.
 *   6 — brand scoping: the sweep only touches its own brand's sequences.
 *
 * Run: node tests/unit/stalled-sequence-reconciler.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

// Capture enqueue calls instead of touching Redis.
process.env.DISABLE_QUEUE = '1';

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

await startTestMongo();
await clearTestDb();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { config } = await import('../../dist/config/loader.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { reconcileStalledSequences, DEFAULT_MAX_REENQUEUES_PER_SEQUENCE } = await import(
  '../../dist/outreach/sequence-reconciler.js'
);

const BRAND = defaultBrand();
const NOW = new Date('2026-07-20T12:00:00+05:30');
const DAY = 86400000;

// Use a real shipped strategy so the cadence maths is exercised against real
// config, not a fixture that could drift from it.
const STRATEGY = 'email_first_direct';
const strategyDef = config().agent.outreach.sequences[STRATEGY];
const STEP_2_DAYS = strategyDef.steps[1].days_after_prev; // 4 in the shipped config

async function makeSequence({
  currentStep = 1,
  lastTouchDaysAgo = STEP_2_DAYS + 2, // comfortably past due + grace
  status = 'active',
  strategy = STRATEGY,
  brand = BRAND,
  stallState,
} = {}) {
  return OutreachSequence.create({
    brand,
    lead_id: new (await import('mongoose')).Types.ObjectId(),
    strategy_name: strategy,
    status,
    current_step: currentStep,
    total_steps: 3,
    started_at: new Date(NOW.getTime() - 10 * DAY),
    last_touch_at: new Date(NOW.getTime() - lastTouchDaysAgo * DAY),
    ...(stallState && { stall_reconcile: stallState }),
  });
}

console.log('Section 1 — an overdue sequence is detected and re-enqueued');

const stalled = await makeSequence();
const run1 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('the stalled sequence is detected', () => {
  assert.equal(run1.stalled, 1);
});

await test('a next_touch was re-enqueued for it', () => {
  assert.equal(run1.reenqueued, 1);
  assert.equal(run1.rows[0].action, 're_enqueued');
  assert.equal(run1.rows[0].sequence_id, String(stalled._id));
});

await test('overdue_minutes is reported and positive', () => {
  assert.ok(run1.rows[0].overdue_minutes > 0);
});

await test('the re-enqueue counter was persisted', async () => {
  const fresh = await OutreachSequence.findById(stalled._id).lean();
  assert.equal(fresh.stall_reconcile.reenqueued_count, 1);
  assert.ok(fresh.stall_reconcile.last_reenqueued_at instanceof Date);
});

await test('the sequence stays active — recovery, not abandonment', async () => {
  const fresh = await OutreachSequence.findById(stalled._id).lean();
  assert.equal(fresh.status, 'active');
});

console.log('Section 2 — a sequence still inside its window is left alone');

await clearTestDb();
await makeSequence({ lastTouchDaysAgo: 1 }); // step 2 is due 4 days after step 1
const run2 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('nothing is flagged while the next touch is not yet due', () => {
  assert.equal(run2.stalled, 0);
  assert.equal(run2.reenqueued, 0);
});

await test('it was still examined (checked > 0) — not filtered out by the query', () => {
  assert.equal(run2.checked, 1);
});

await test('a sequence due only minutes ago is protected by the grace window', async () => {
  await clearTestDb();
  // Exactly at the due boundary — inside the 60m grace, so not yet stalled.
  await makeSequence({ lastTouchDaysAgo: STEP_2_DAYS });
  const run = await reconcileStalledSequences({ now: NOW, brand: BRAND });
  assert.equal(run.stalled, 0, 'grace window did not protect a just-due sequence');
});

console.log('Section 3 — re-enqueue is bounded');

await clearTestDb();
const capped = await makeSequence({
  stallState: { reenqueued_count: DEFAULT_MAX_REENQUEUES_PER_SEQUENCE },
});
const run3 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('past the cap it stops re-enqueuing', () => {
  assert.equal(run3.reenqueued, 0);
  assert.equal(run3.capped, 1);
  assert.equal(run3.rows[0].action, 'capped');
});

await test('the capped_alerted flag is set so the alert fires exactly once', async () => {
  const fresh = await OutreachSequence.findById(capped._id).lean();
  assert.equal(fresh.stall_reconcile.capped_alerted, true);
});

await test('a second run does not re-alert', async () => {
  const again = await reconcileStalledSequences({ now: NOW, brand: BRAND });
  assert.equal(again.capped, 1); // still counted...
  const fresh = await OutreachSequence.findById(capped._id).lean();
  assert.equal(fresh.stall_reconcile.capped_alerted, true); // ...but flag unchanged
});

await test('the counter never exceeds the cap', async () => {
  const fresh = await OutreachSequence.findById(capped._id).lean();
  assert.equal(fresh.stall_reconcile.reenqueued_count, DEFAULT_MAX_REENQUEUES_PER_SEQUENCE);
});

console.log('Section 4 — an active sequence with no remaining step is closed out');

await clearTestDb();
const exhausted = await makeSequence({ currentStep: strategyDef.steps.length });
const run4 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('it is completed, not re-enqueued', () => {
  assert.equal(run4.completed, 1);
  assert.equal(run4.reenqueued, 0);
  assert.equal(run4.rows[0].action, 'completed_no_next_step');
});

await test('the terminal write matches scheduleNextTouch’s own', async () => {
  const fresh = await OutreachSequence.findById(exhausted._id).lean();
  assert.equal(fresh.status, 'completed');
  assert.equal(fresh.ended_reason, 'all_steps_completed');
  assert.ok(fresh.ended_at instanceof Date);
});

console.log('Section 5 — an unknown strategy is surfaced, never dropped');

await clearTestDb();
const orphan = await makeSequence({ strategy: 'strategy_deleted_from_config' });
const run5 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('it is reported as unknown_strategy', () => {
  assert.equal(run5.rows.length, 1);
  assert.equal(run5.rows[0].action, 'unknown_strategy');
});

await test('the sequence is NOT parked or completed — a config edit must not drop a live lead', async () => {
  const fresh = await OutreachSequence.findById(orphan._id).lean();
  assert.equal(fresh.status, 'active');
});

console.log('Section 5b — re-enqueue is deduped against a still-pending job');

await test('the reconciler and scheduleNextTouch share one stable job id', async () => {
  // This is what makes the re-enqueue safe. The stall test is TIME-based (due +
  // grace), so a merely-LATE job (worker restart chewing through a delayed
  // backlog) is indistinguishable from a lost one. If the two call sites used
  // different ids — or none — both would run executeStep for the same step and
  // the lead would get the touch twice (outreach worker concurrency is 2).
  const { nextTouchJobId } = await import('../../dist/outreach/touch-runner.js');
  assert.equal(nextTouchJobId('abc123', 2), 'next_touch:abc123:2');
});

await test('both call sites pass that id, and neither hard-codes its own', async () => {
  const { readFile } = await import('node:fs/promises');
  const runner = await readFile(new URL('../../src/outreach/touch-runner.ts', import.meta.url), 'utf8');
  const recon = await readFile(new URL('../../src/outreach/sequence-reconciler.ts', import.meta.url), 'utf8');
  // scheduleNextTouch's forward schedule
  assert.ok(
    /jobId: nextTouchJobId\(String\(seq\._id\), nextStep\.step\)/.test(runner),
    'scheduleNextTouch does not pass the shared job id',
  );
  // the reconciler's recovery enqueue
  assert.ok(
    /jobId: nextTouchJobId\(seqId, nextStep\.step\)/.test(recon),
    'reconciler does not pass the shared job id',
  );
  // No second, drifting definition of the id format anywhere.
  assert.ok(!/`next_touch:\$\{/.test(recon), 'reconciler hard-codes its own job-id format');
});

await test('the bounded dispatch retry deliberately does NOT share the id', async () => {
  const { readFile } = await import('node:fs/promises');
  const runner = await readFile(new URL('../../src/outreach/touch-runner.ts', import.meta.url), 'utf8');
  // That retry is enqueued from inside the job it would collide with (state
  // 'active'), so a shared id would dedupe the retry away and silently drop it.
  const retryBlock = runner.match(/DISPATCH_RETRY_DELAY_MS[\s\S]{0,200}/)?.[0] ?? '';
  assert.ok(!retryBlock.includes('nextTouchJobId'), 'the dispatch retry must not share the job id');
});

console.log('Section 6 — brand scoping');

await clearTestDb();
await makeSequence({ brand: BRAND });
await makeSequence({ brand: 'someotherbrand' });
const run6 = await reconcileStalledSequences({ now: NOW, brand: BRAND });

await test('only this brand’s sequences are examined', () => {
  assert.equal(run6.checked, 1);
});

await test('the other brand’s sequence is untouched', async () => {
  const other = await OutreachSequence.findOne({ brand: 'someotherbrand' }).lean();
  assert.equal(other.stall_reconcile?.reenqueued_count, undefined);
});

await stopTestMongo();
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
