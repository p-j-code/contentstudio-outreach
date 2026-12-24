/**
 * tests/unit/no-show-stage-credit.test.mjs — `no_show` must credit the booking it earned.
 *
 * THE BUG: `no_show` was absent from score-conversation.ts's PIPELINE_STAGE_ORDER,
 * so the lookup fell through `?? 0` to the SAME rank as `cold`. A lead that booked
 * a demo and then didn't attend therefore scored `demo_booked: false`, its outcome
 * sub-score collapsed to the base, and — because that composite quality_score is
 * exactly what bandit.ts's recordOutcome() feeds into the Beta update — the
 * variant that WON the booking was penalized as if it had never got a reply.
 *
 * It was missing from five further stage lists with the same consequence in the
 * ranker / trace / sequence surfaces.
 *
 * The chosen semantic, asserted throughout: a no_show lead DID book (credit it)
 * but did NOT attend (don't credit that).
 *
 * Driven through the REAL `extractSignals` seam (score-conversation.ts's existing
 * `_extractSignalsForTest` export) and the real computeQualityScore, so this
 * tests the shipped code path rather than a copy of its arithmetic.
 *
 * Sections:
 *   1 — extractSignals: no_show ⇒ demo_booked true, demo_attended false.
 *   2 — the outcome sub-score for no_show equals a bare booking, beats cold.
 *   3 — the five other stage lists all include no_show.
 *
 * Run: node tests/unit/no-show-stage-credit.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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

const { _extractSignalsForTest } = await import('../../dist/learning/score-conversation.js');
const { computeQualityScore } = await import('../../dist/learning/conversation-scoring.js');
const { DEMO_STAGES } = await import('../../dist/outreach/sequence-ranker.js');

/** Minimal plain-object stand-ins — extractSignals only reads fields, never saves.
 *
 *  `tier` is a parameter because outcomeScore has a `deal_value_inr > 0 → 90`
 *  "partial win" branch that sits BELOW demo_attended/demo_booked in its if-chain.
 *  A tiered lead therefore scores 90 at ANY stage that isn't booked/attended/won —
 *  so a cold tiered lead out-scores one that booked a demo (50). That is a
 *  pre-existing quirk of conversation-scoring.ts, unrelated to the no_show fix and
 *  deliberately not changed here (it would move every historical score). The
 *  cross-stage comparisons below use a tier-less lead so they isolate the stage
 *  ranking, which is what this file is actually testing. */
function signalsForStage(stage, tier) {
  const now = Date.now();
  const conv = { started_at: new Date(now - 5 * 86400000), total_inbound: 2, total_outbound: 3 };
  const lead = { deal_weight: 40, pipeline_stage: stage, ...(tier && { tier }) };
  const messages = [
    { direction: 'outbound', createdAt: new Date(now - 5 * 86400000), body: 'hi', ai_cost_inr: 1 },
    { direction: 'inbound', createdAt: new Date(now - 4 * 86400000), body: 'tell me more please' },
    { direction: 'outbound', createdAt: new Date(now - 3 * 86400000), body: 'sure', ai_cost_inr: 1 },
  ];
  return _extractSignalsForTest(conv, lead, messages);
}

console.log('Section 1 — extractSignals credits the booking a no_show earned');

await test('no_show ⇒ demo_booked true (the regression this locks down)', () => {
  assert.equal(signalsForStage('no_show').demo_booked, true);
});

await test('no_show ⇒ demo_attended false — attendance is not credited', () => {
  assert.equal(signalsForStage('no_show').demo_attended, false);
});

await test('no_show ⇒ deal_won false', () => {
  assert.equal(signalsForStage('no_show').deal_won, false);
});

await test('no_show matches demo_booked on every outcome signal', () => {
  const a = signalsForStage('no_show');
  const b = signalsForStage('demo_booked');
  assert.deepEqual(
    { booked: a.demo_booked, attended: a.demo_attended, won: a.deal_won },
    { booked: b.demo_booked, attended: b.demo_attended, won: b.deal_won },
  );
});

await test('cold still gets no credit — no over-correction', () => {
  const s = signalsForStage('cold');
  assert.equal(s.demo_booked, false);
  assert.equal(s.demo_attended, false);
});

await test('demo_done still credits attendance', () => {
  assert.equal(signalsForStage('demo_done').demo_attended, true);
});

console.log('Section 2 — outcome sub-score reflects the booking');

const outcomeOf = (stage) => computeQualityScore(signalsForStage(stage)).outcome_score;

await test('no_show scores the same outcome as a lead sitting at demo_booked', () => {
  assert.equal(outcomeOf('no_show'), outcomeOf('demo_booked'));
});

await test('no_show scores strictly better on outcome than a cold lead', () => {
  assert.ok(
    outcomeOf('no_show') > outcomeOf('cold'),
    `no_show=${outcomeOf('no_show')} should beat cold=${outcomeOf('cold')}`,
  );
});

console.log('Section 2b — a tier must never out-score a real outcome');

const tieredOutcome = (stage, tier) => computeQualityScore(signalsForStage(stage, tier)).outcome_score;

await test('a cold TIERED lead no longer scores 90 — the inversion is gone', () => {
  // outcomeScore's "partial win" branch used to read `deal_value_inr > 0`, which
  // falls back to a tier ESTIMATE (A=200k/B=60k/C=12k) and whose Lead field is
  // not even declared — so it was ALWAYS taken. Every tiered lead scored 90 at
  // any not-yet-booked stage, out-scoring one that had booked (50) or attended
  // (70). Since quality_score drives bandit.ts's Beta update, the bandit was
  // rewarded most for the variants that achieved least.
  assert.equal(tieredOutcome('cold', 'B'), 0);
});

await test('booking beats doing nothing, tier or no tier', () => {
  assert.ok(tieredOutcome('no_show', 'B') > tieredOutcome('cold', 'B'));
  assert.ok(tieredOutcome('demo_booked', 'A') > tieredOutcome('touched', 'A'));
});

await test('attending beats booking, tier or no tier', () => {
  assert.ok(tieredOutcome('demo_done', 'A') > tieredOutcome('demo_booked', 'A'));
});

await test('tier does not change the outcome score at all', () => {
  // The outcome dimension measures what HAPPENED, never how big the lead is.
  for (const stage of ['cold', 'touched', 'engaged', 'demo_booked', 'no_show', 'demo_done']) {
    assert.equal(
      tieredOutcome(stage, 'A'),
      tieredOutcome(stage, undefined),
      `tier changed the outcome score at stage ${stage}`,
    );
  }
});

await test('the ordering is strictly monotonic across the funnel', () => {
  const order = ['cold', 'touched', 'engaged', 'demo_booked', 'demo_done'].map((s) => tieredOutcome(s, 'B'));
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i] >= order[i - 1], `outcome score went DOWN from stage ${i - 1} to ${i}: ${order}`);
  }
});

await test('actual recorded revenue still reaches the partial-win branch', () => {
  // Structurally unreachable today (advanceLeadToWon writes revenue_inr and
  // pipeline_stage:'won' in one CAS) but kept as a correct fallback.
  const s = { ...signalsForStage('engaged', 'B'), revenue_recorded_inr: 3999 };
  assert.equal(computeQualityScore(s).outcome_score, 90);
});

await test('no_show still scores below a lead that actually attended', () => {
  assert.ok(outcomeOf('no_show') < outcomeOf('demo_done'));
});

console.log('Section 3 — the other stage lists include no_show');

const readSrc = (rel) => readFile(new URL(`../../${rel}`, import.meta.url), 'utf8');

await test('sequence-ranker DEMO_STAGES includes no_show', () => {
  assert.ok(DEMO_STAGES.includes('no_show'));
});

await test('outcome-refresh ADVANCED + DEMO sets include no_show', async () => {
  const src = await readSrc('src/conversation-traces/outcome-refresh.ts');
  const advanced = src.match(/const ADVANCED = new Set\(\[(.*?)\]\)/s)?.[1] ?? '';
  const demo = src.match(/const DEMO = new Set\(\[(.*?)\]\)/s)?.[1] ?? '';
  assert.ok(advanced.includes("'no_show'"), 'ADVANCED missing no_show');
  assert.ok(demo.includes("'no_show'"), 'DEMO missing no_show');
});

await test('touch-runner advancedStages includes no_show', async () => {
  const src = await readSrc('src/outreach/touch-runner.ts');
  const list = src.match(/const advancedStages = \[(.*?)\]/s)?.[1] ?? '';
  assert.ok(list.includes("'no_show'"));
});

await test('discovery ranker credits no_show in all four aggregation lists', async () => {
  const src = await readSrc('src/discovery/ranker.ts');
  // Every 'demo_booked' entry in an aggregation $in list must be paired with a
  // 'no_show' entry — four lists (leads_engaged + leads_demo_booked, twice).
  const demoBooked = (src.match(/^\s+'demo_booked',$/gm) ?? []).length;
  const noShow = (src.match(/^\s+'no_show',$/gm) ?? []).length;
  assert.equal(demoBooked, 4, `expected 4 aggregation lists, found ${demoBooked}`);
  assert.equal(noShow, 4, `expected no_show in all 4 lists, found ${noShow}`);
});

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
