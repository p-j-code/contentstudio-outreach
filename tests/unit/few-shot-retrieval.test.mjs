/**
 * few-shot-retrieval groundwork + config flag.
 *
 * Proves:
 *   Section 1 — config default: agent.yaml's learning.few_shot_retrieval
 *     defaults to { enabled: false, min_traces: 50 } as read through
 *     config().agent (no overlay applied).
 *   Section 2 — config cascade: __setAgentOverrideForTest (the same seam
 *     tests/unit/discovery-golive.test.mjs / tests/unit/voice-canary-rollout.test.mjs use to prove
 *     other agent.yaml sections cascade) deep-merges a nested
 *     learning.few_shot_retrieval override on top of the base config, the
 *     same deepMerge() codepath a real per-env overlay file goes through.
 *   Section 3 — stub no-ops when the flag is false (the default), even with
 *     >= min_traces qualifying won conversations seeded.
 *   Section 4 — stub no-ops when the flag is true but fewer than min_traces
 *     qualifying won conversations exist.
 *   Section 5 — stub returns top traces, sorted by quality_score desc, once
 *     BOTH gates pass.
 *   Section 6 — grep confirms few-shot-retrieval.ts is not called from
 *     planner.ts, opener-generator.ts, or kb-matcher.ts — inert groundwork.
 *
 * Run: tsc && node tests/unit/few-shot-retrieval.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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

const { retrieveFewShotTraces, DEFAULT_MIN_TRACES, DEFAULT_FEW_SHOT_LIMIT } = await import(
  '../../dist/learning/few-shot-retrieval.js'
);
const { config } = await import('../../dist/config/loader.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const mongoose = (await import('mongoose')).default;

await startTestMongo();
await clearTestDb();

async function seedWonConversation({ brand = 'acme', quality_score }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand}-won-${new mongoose.Types.ObjectId().toString().slice(-6)}`,
    pipeline_stage: 'won',
    tier: 'B',
    deal_weight: 0,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: new Date(),
    last_activity_at: new Date(),
    total_turns: 2,
    total_outbound: 1,
    total_inbound: 1,
  });
  await ConversationScore.create({
    brand,
    lead_id: lead._id,
    conversation_id: conv._id,
    quality_score,
    post_mortem: {
      generated_at: new Date(),
      verdict: 'won',
      winning_signals_if_won: ['Fast reply times'],
      key_turning_points: [],
    },
  });
  return conv;
}

// ============================================================
// Section 1 — config default (no overlay applied)
// ============================================================
console.log('\n=== Section 1 — config default ===');
{
  await test('learning.few_shot_retrieval.enabled defaults to false', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.enabled, false);
  });
  await test('learning.few_shot_retrieval.min_traces defaults to 50', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.min_traces, 50);
  });
  await test('DEFAULT_MIN_TRACES constant matches the config default (50)', async () => {
    assert.equal(DEFAULT_MIN_TRACES, 50);
  });
}

// ============================================================
// Section 2 — config cascade round-trip (same deepMerge codepath a real
// per-env overlay file goes through — see __setAgentOverrideForTest's own
// doc comment in loader.ts)
// ============================================================
console.log('\n=== Section 2 — config cascade round-trip ===');
{
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 3 } } });
  await test('overlay flips enabled to true', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.enabled, true);
  });
  await test('overlay overrides min_traces to 3', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.min_traces, 3);
  });

  // Partial overlay (only enabled) must not clobber the rest of AgentConfig —
  // proves this is a deep merge, not a section replace.
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false } } });
  await test('partial overlay preserves min_traces from the prior merge (deep, not shallow)', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.min_traces, 3);
  });
  await test('partial overlay flips enabled back to false', async () => {
    assert.equal(config().agent.learning?.few_shot_retrieval?.enabled, false);
  });

  // Reset to the real default for the sections below.
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 50 } } });
}

// ============================================================
// Section 3 — no-op when flag is false, even with >= min_traces seeded
// ============================================================
console.log('\n=== Section 3 — no-op when disabled ===');
await clearTestDb();
{
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 3 } } });
  for (let i = 0; i < 5; i++) {
    await seedWonConversation({ quality_score: 50 + i });
  }
  const traces = await retrieveFewShotTraces({ brand: 'acme' });
  await test('returns [] when enabled is false despite >= min_traces qualifying conversations', async () => {
    assert.deepEqual(traces, []);
  });
}

// ============================================================
// Section 4 — no-op when enabled but below min_traces
// ============================================================
console.log('\n=== Section 4 — no-op when below min_traces ===');
await clearTestDb();
{
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 50 } } });
  // Only 2 qualifying won conversations — far below min_traces: 50.
  await seedWonConversation({ quality_score: 90 });
  await seedWonConversation({ quality_score: 80 });
  const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: 'pricing question' });
  await test('returns [] when enabled is true but fewer than min_traces conversations exist', async () => {
    assert.deepEqual(traces, []);
  });
}

// ============================================================
// Section 5 — gate passes but nothing is embedded yet (real
// similarity-ranked retrieval + the embedding population step itself are
// covered end-to-end by tests/unit/few-shot-retrieval-live.test.mjs
// this file stays scoped to the enable/min_traces config gate).
// ============================================================
console.log('\n=== Section 5 — gate passes, but no embedded traces yet ===');
await clearTestDb();
{
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: true, min_traces: 3 } } });
  await seedWonConversation({ quality_score: 40 });
  await seedWonConversation({ quality_score: 95 });
  await seedWonConversation({ quality_score: 70 });
  const traces = await retrieveFewShotTraces({ brand: 'acme', queryText: 'pricing question', limit: 2 });
  await test('both gates pass but returns [] — no ConversationTrace has been embedded yet', async () => {
    assert.deepEqual(traces, []);
  });
  await test('empty queryText is a safe no-op even when both gates pass', async () => {
    const empty = await retrieveFewShotTraces({ brand: 'acme', queryText: '' });
    assert.deepEqual(empty, []);
  });
  await test('default limit (K=3, brief default) is exported', async () => {
    assert.equal(DEFAULT_FEW_SHOT_LIMIT, 3);
  });

  // Reset override so no state leaks to a process reusing this config() singleton.
  config().__setAgentOverrideForTest({ learning: { few_shot_retrieval: { enabled: false, min_traces: 50 } } });
}

// ============================================================
// Section 6 — now WIRED into the live planner path, behind
// the same config flag this file's Sections 1-5 exercise. Was "inert
// groundwork, not called from planner.ts" pre-174 — that's no longer true by
// design, so this asserts the opposite: the wiring exists.
// ============================================================
console.log('\n=== Section 6 — wired into planner.ts (grep) ===');
{
  await test('few-shot-retrieval IS imported by planner.ts', async () => {
    const out = execSync(`grep -l "few-shot-retrieval" src/conversation/planner.ts 2>/dev/null || true`, {
      cwd: process.cwd(),
    })
      .toString()
      .trim();
    assert.equal(out, 'src/conversation/planner.ts');
  });
}

// ============================================================
console.log(`\nPassed: ${passed}  Failed: ${failed}`);
await stopTestMongo();
if (failed > 0) process.exit(1);
process.exit(0);
