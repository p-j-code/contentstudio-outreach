/**
 * tests/unit/approval-timeout-sweep.test.mjs — approval_matrix.yaml's timeout_hours /
 * on_timeout must actually do something.
 *
 * THE BUG: both keys were parsed by config/schemas.ts and typed in
 * config/types.ts, but read by NOTHING in src/. So
 * `first_touch_cold: {timeout_hours: 4, on_timeout: skip}` described behaviour
 * that did not exist — a draft awaiting approval pended forever, with no expiry
 * and no aging signal (`/draft pending` is pull-only, so a backlog was invisible).
 *
 * THE POLICY: `escalate` for first_touch_cold — re-alert, never drop. With one
 * operator, a 4h no-tap window is routine, and honouring the
 * previously-declared `skip` would have silently binned most cold outreach the
 * moment this shipped.
 *
 * Sections:
 *   1 — a draft inside its timeout window is untouched.
 *   2 — past the window, `escalate` alerts and LEAVES THE DRAFT PENDING.
 *   3 — escalation is bounded, then goes quiet after one final notice.
 *   4 — `skip` marks the draft rejected (and deliberately does not penalize the
 *       bandit — a timeout is capacity, not copy quality).
 *   5 — an unresolvable stage falls back to escalate, never to a destructive mode.
 *   6 — the shipped config no longer declares the unimplemented `skip` for
 *       first_touch_cold.
 *
 * Run: node tests/unit/approval-timeout-sweep.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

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

const mongoose = await import('mongoose');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { runApprovalTimeoutSweep, MAX_ESCALATIONS_PER_DRAFT } = await import(
  '../../dist/conversation/approval-timeout.js'
);

const BRAND = defaultBrand();
const NOW = new Date('2026-07-20T12:00:00+05:30');
const HOUR = 3600_000;

async function ensureAccount() {
  const existing = await Account.findOne({ brand: BRAND, channel: 'email' });
  if (existing) return existing;
  return Account.create({
    account_key: `email-timeout-${Date.now()}`,
    brand: BRAND,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'hello@outreach.acme.example',
    display_name: 'Email Timeout Test Account',
    roles: [],
    daily_cap: 100,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
  });
}

/** A pending outbound draft aged `hoursAgo`. `variantLabel` drives stage
 *  resolution the same way approval-autoflip.ts recovers it. */
async function makePendingDraft({ hoursAgo, variantLabel = 'KB:greeting/A', stage = 'cold' }) {
  const account = await ensureAccount();
  const lead = await Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: 'Timeout Bakers',
    pipeline_stage: stage,
    deal_weight: 30,
  });
  const conv = await Conversation.create({ brand: BRAND, lead_id: lead._id, channel: 'email' });
  return Message.create({
    brand: BRAND,
    lead_id: lead._id,
    conversation_id: conv._id,
    account_id: account._id,
    channel: 'email',
    direction: 'outbound',
    body: 'hello there',
    source: 'kb',
    ...(variantLabel && { variant_label: variantLabel }),
    approval: { mode: 'review', status: 'pending', original_draft: 'hello there' },
    createdAt: new Date(NOW.getTime() - hoursAgo * HOUR),
  });
}

console.log('Section 1 — a draft inside its window is untouched');

await makePendingDraft({ hoursAgo: 1 });
const run1 = await runApprovalTimeoutSweep({ now: NOW });

await test('a 1h-old draft is examined but not timed out', () => {
  assert.equal(run1.checked, 1);
  assert.equal(run1.timed_out, 0);
});

await test('it stays pending', async () => {
  const d = await Message.findOne({ brand: BRAND }).lean();
  assert.equal(d.approval.status, 'pending');
});

console.log('Section 2 — past the window, escalate alerts but never drops');

await clearTestDb();
const aged = await makePendingDraft({ hoursAgo: 30 });
const run2 = await runApprovalTimeoutSweep({ now: NOW });

await test('the aged draft is timed out', () => {
  assert.equal(run2.timed_out, 1);
});

await test('the action is escalate, not skip', () => {
  assert.equal(run2.escalated, 1);
  assert.equal(run2.skipped, 0);
  assert.equal(run2.rows[0].action, 'escalated');
});

await test('THE DRAFT IS STILL PENDING — nothing was dropped', async () => {
  const d = await Message.findById(aged._id).lean();
  assert.equal(d.approval.status, 'pending');
});

await test('pending_hours is reported', () => {
  assert.equal(run2.rows[0].pending_hours, 30);
});

await test('the escalation counter was persisted', async () => {
  const d = await Message.findById(aged._id).lean();
  assert.equal(d.outreach_metadata.approval_timeout_sweep.escalations, 1);
});

console.log('Section 3 — escalation is bounded');

await test(`stops escalating after ${MAX_ESCALATIONS_PER_DRAFT} reminders`, async () => {
  for (let i = 1; i < MAX_ESCALATIONS_PER_DRAFT; i++) {
    await runApprovalTimeoutSweep({ now: NOW });
  }
  const beforeCap = await Message.findById(aged._id).lean();
  assert.equal(beforeCap.outreach_metadata.approval_timeout_sweep.escalations, MAX_ESCALATIONS_PER_DRAFT);

  const capRun = await runApprovalTimeoutSweep({ now: NOW });
  assert.equal(capRun.capped, 1);
  assert.equal(capRun.escalated, 0);
});

await test('the final notice is sent exactly once', async () => {
  const d = await Message.findById(aged._id).lean();
  assert.equal(d.outreach_metadata.approval_timeout_sweep.capped_alerted, true);
  const again = await runApprovalTimeoutSweep({ now: NOW });
  assert.equal(again.capped, 1);
  assert.equal(again.escalated, 0);
});

await test('even when capped, the draft is STILL pending', async () => {
  const d = await Message.findById(aged._id).lean();
  assert.equal(d.approval.status, 'pending');
});

console.log('Section 4 — skip is implemented and terminal');

await test('a stage configured on_timeout=skip marks the draft rejected', async () => {
  await clearTestDb();
  // Derive the stage the fixture ACTUALLY resolves to rather than assuming one —
  // 'KB:greeting/A' on a cold lead maps to reply_engagement, not first_touch_cold,
  // and hard-coding the wrong stage would silently test nothing.
  const { intentToApprovalStage } = await import('../../dist/conversation/orchestrator.js');
  const { parseVariantLabelForStage } = await import('../../dist/conversation/approval-autoflip.js');
  const parsed = parseVariantLabelForStage('KB:greeting/A');
  const stageKey = intentToApprovalStage(parsed.intent, 'cold', parsed.source, BRAND);

  const { config } = await import('../../dist/config/loader.js');
  const matrix = config().approvalMatrix.approval_matrix;
  const original = matrix[stageKey];
  matrix[stageKey] = { ...original, timeout_hours: 4, on_timeout: 'skip' };
  try {
    const draft = await makePendingDraft({ hoursAgo: 10 });
    const run = await runApprovalTimeoutSweep({ now: NOW });
    assert.equal(run.skipped, 1, `skip mode did not fire for stage ${stageKey}`);
    const fresh = await Message.findById(draft._id).lean();
    assert.equal(fresh.approval.status, 'rejected');
    // The skip path writes its audit stamp through doc.set() + save() on a Mixed
    // field, NOT the updateOne() the escalate path uses. Mongoose does not always
    // track Mixed subpaths without markModified(), so assert it round-trips
    // rather than assuming — this is the only place that mechanism is exercised.
    assert.ok(
      fresh.outreach_metadata?.approval_timeout_sweep?.skipped_at,
      'skip audit stamp did not persist — Mixed path needs markModified()',
    );
  } finally {
    matrix[stageKey] = original;
  }
});

await test('a skipped draft records no bandit rejection (capacity, not copy quality)', async () => {
  const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
  const stats = await VariantStats.find({}).lean();
  // recordVariantRejection() would have created/incremented an arm here.
  assert.equal(stats.length, 0, 'a timeout skip must not penalize the variant');
});

console.log('Section 5 — an unresolvable stage falls back to escalate');

await test('a draft with no variant_label escalates rather than being dropped', async () => {
  await clearTestDb();
  const draft = await makePendingDraft({ hoursAgo: 40, variantLabel: null });
  const run = await runApprovalTimeoutSweep({ now: NOW });
  assert.equal(run.rows[0].stage, 'unknown');
  assert.equal(run.rows[0].action, 'escalated');
  const fresh = await Message.findById(draft._id).lean();
  assert.equal(fresh.approval.status, 'pending', 'an unknown stage must never be dropped');
});

console.log('Section 6 — the shipped config matches what is implemented');

await test('first_touch_cold no longer declares the unimplemented skip', async () => {
  const yaml = await readFile(new URL('../../config/approval_matrix.yaml', import.meta.url), 'utf8');
  const block = yaml.match(/first_touch_cold:\n(.*?)\n  [a-z_]+:/s)?.[1] ?? '';
  assert.ok(block.includes('on_timeout: escalate'), 'first_touch_cold should be escalate');
  assert.ok(!/on_timeout:\s*skip/.test(block), 'first_touch_cold must not still say skip');
});

await stopTestMongo();
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
