/**
 * few-shot eval-gating harness.
 *
 * Coverage:
 *   Section 1 — draftForPlannerRoute(): a planner-routed fixture now gets a
 *       REAL planTurn() draft (previously unscored — see eval.ts's
 *       docstring), deterministic and DB-free by default (flag off).
 *   Section 2 — runFewShotComparison(): runs the fixture set twice (flag off
 *       / flag on) via the DB-free `__setFewShotEvalOverride` seam and
 *       returns both scores; the override is reset to null afterwards so
 *       normal (config-driven, DB-backed) retrieveFewShotTraces behavior is
 *       unaffected by a prior comparison run.
 *   Section 3 — buildEvalRunDoc + EvalRun schema: `few_shot_comparison`
 *       round-trips through Mongo when supplied, and is simply absent (never
 *       a fake zero) when the 4th param is omitted.
 *   Section 4 — summarizeEvalRun / formatEvalCard: render the comparison
 *       when present, render exactly as before when absent.
 *   Section 5 — dashboard page.ts: the eval tile has a DOM anchor for the
 *       comparison and its client JS references the new field.
 *
 * Run: npx tsc && node tests/unit/few-shot-eval-gate.test.mjs
 */

import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';

process.env.DASHBOARD_TOKEN ||= 'few-shot-eval-gate-test-token-32ch';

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

const {
  loadFixtures,
  runFewShotComparison,
  draftForPlannerRoute,
  buildEvalRunDoc,
  runEvalSuite,
} = await import('../../dist/scripts/eval.js');
const { retrieveFewShotTraces } = await import('../../dist/learning/few-shot-retrieval.js');
const { summarizeEvalRun, formatEvalCard } = await import('../../dist/telegram/commands/eval.js');

const BRAND = 'acme';
const fixtures = loadFixtures();
const plannerFixture = fixtures.find((f) => f.expected_route === 'planner');

// ============================================================
// Section 1 — draftForPlannerRoute (real planTurn() draft, deterministic)
// ============================================================
console.log('\n=== Section 1 — draftForPlannerRoute ===');
{
  await test('a planner-route fixture exists in the golden set', () => {
    assert.ok(plannerFixture, 'expected at least one expected_route:"planner" fixture');
  });

  await test('draftForPlannerRoute returns a non-empty, deterministic draft', async () => {
    const d1 = await draftForPlannerRoute(plannerFixture, BRAND);
    const d2 = await draftForPlannerRoute(plannerFixture, BRAND);
    assert.ok(typeof d1 === 'string' && d1.length > 0, 'a draft string is returned');
    assert.equal(d1, d2, 'same fixture -> same draft (deterministic mock planner)');
  });

  await test('runEvalSuite now copy-scores the planner-route fixture (was unscored earlier)', async () => {
    const report = await runEvalSuite(fixtures, BRAND);
    const plannerResult = report.results.find((r) => r.fixture_id === plannerFixture.id);
    assert.ok(plannerResult.copy_quality, 'planner fixture carries a copy_quality score');
    assert.ok(plannerResult.copy_quality.overall >= 60, 'planner fixture draft is not a copy-quality failure');
  });
}

// ============================================================
// Section 2 — runFewShotComparison (DB-free override, real numbers)
// ============================================================
console.log('\n=== Section 2 — runFewShotComparison ===');
{
  let comparison;
  await test('runs the fixture set flag-off / flag-on and returns both scores', async () => {
    comparison = await runFewShotComparison(fixtures, BRAND);
    assert.equal(typeof comparison.baseline_score, 'number');
    assert.equal(typeof comparison.with_few_shot_score, 'number');
  });

  await test('measured for real: with-few-shot does not regress vs. baseline', () => {
    assert.ok(
      comparison.with_few_shot_score >= comparison.baseline_score,
      `expected no regression, got baseline=${comparison.baseline_score} withFewShot=${comparison.with_few_shot_score}`,
    );
  });

  await test('the eval-only override is reset after the comparison — normal retrieveFewShotTraces unaffected', async () => {
    // Default config has learning.few_shot_retrieval.enabled:false everywhere — a
    // leaked override (stuck "on") would make this return non-empty.
    const traces = await retrieveFewShotTraces({ brand: BRAND, queryText: 'kitne ka hai' });
    assert.deepEqual(traces, [], 'no leaked override — retrieval still gated off by default config');
  });

  await test('DB-free: the comparison completes with no live Mongo connection required', async () => {
    // No startTestMongo() anywhere in this file — if runFewShotComparison (or the
    // override path it exercises) required a live connection, the awaits above
    // would already have hung/thrown. Re-run once more as an explicit assertion.
    const again = await runFewShotComparison([plannerFixture], BRAND);
    assert.equal(typeof again.baseline_score, 'number');
  });
}

// ============================================================
// Section 3 — buildEvalRunDoc + EvalRun schema round-trip
// ============================================================
console.log('\n=== Section 3 — buildEvalRunDoc + EvalRun schema ===');
{
  const { startTestMongo, clearTestDb, stopTestMongo } = await import('../integration/_setup.mjs');
  const { EvalRun } = await import('../../dist/db/models/eval-run.js');

  await startTestMongo();
  await clearTestDb();

  const report = await runEvalSuite(fixtures, BRAND);
  const fewShot = { baseline_score: 92, with_few_shot_score: 95 };

  await test('buildEvalRunDoc includes few_shot_comparison when the 4th param is supplied', () => {
    const doc = buildEvalRunDoc(report, BRAND, undefined, fewShot);
    assert.deepEqual(doc.few_shot_comparison, fewShot);
  });

  await test('buildEvalRunDoc omits few_shot_comparison entirely when not supplied (no fake zeros)', () => {
    const doc = buildEvalRunDoc(report, BRAND);
    assert.equal('few_shot_comparison' in doc, false);
  });

  await test('few_shot_comparison round-trips through Mongo (not stripped by the schema)', async () => {
    const created = await EvalRun.create(buildEvalRunDoc(report, BRAND, undefined, fewShot));
    const reloaded = await EvalRun.findById(created._id).lean();
    assert.equal(reloaded.few_shot_comparison.baseline_score, 92);
    assert.equal(reloaded.few_shot_comparison.with_few_shot_score, 95);
  });

  await test('a run persisted without few_shot_comparison stores no field at all', async () => {
    const created = await EvalRun.create(buildEvalRunDoc(report, BRAND));
    const reloaded = await EvalRun.findById(created._id).lean();
    assert.equal(reloaded.few_shot_comparison, undefined);
  });

  await stopTestMongo();
}

// ============================================================
// Section 4 — summarizeEvalRun / formatEvalCard rendering
// ============================================================
console.log('\n=== Section 4 — summarizeEvalRun / formatEvalCard ===');
{
  const baseDoc = {
    _id: 'x',
    brand: BRAND,
    createdAt: new Date(),
    total_fixtures: 3,
    intent_accuracy: 100,
    route_accuracy: 100,
    stage_accuracy: 100,
    overall_routing_accuracy: 100,
    copy_quality_score: 92,
    copy_quality_dimensions: { grounded: 92, on_voice: 92, no_oversell: 92, correct_price: 92 },
    results: [],
  };

  await test('summarizeEvalRun carries few_shot_comparison when present', () => {
    const summary = summarizeEvalRun({ ...baseDoc, few_shot_comparison: { baseline_score: 92, with_few_shot_score: 95 } });
    assert.deepEqual(summary.few_shot_comparison, { baseline_score: 92, with_few_shot_score: 95 });
  });

  await test('formatEvalCard renders the few-shot gate line with a no-regression verdict', () => {
    const summary = summarizeEvalRun({ ...baseDoc, few_shot_comparison: { baseline_score: 92, with_few_shot_score: 95 } });
    const card = formatEvalCard(summary);
    assert.ok(card.includes('Few-shot gate'), 'card mentions the few-shot gate');
    assert.ok(card.includes('92/100'), 'card shows baseline score');
    assert.ok(card.includes('95/100'), 'card shows with-few-shot score');
    assert.ok(card.includes('no regression'), 'card shows the pass verdict');
  });

  await test('formatEvalCard renders a regressed verdict when with-few-shot is lower', () => {
    const summary = summarizeEvalRun({ ...baseDoc, few_shot_comparison: { baseline_score: 92, with_few_shot_score: 80 } });
    const card = formatEvalCard(summary);
    assert.ok(card.includes('regressed'), 'card flags the regression');
  });

  await test('summarizeEvalRun/formatEvalCard omit the section entirely when absent (earlier run)', () => {
    const summary = summarizeEvalRun(baseDoc);
    assert.equal(summary.few_shot_comparison, undefined);
    const card = formatEvalCard(summary);
    assert.ok(!card.includes('Few-shot gate'), 'no few-shot section rendered');
  });
}

// ============================================================
// Section 5 — dashboard page.ts DOM anchor + client JS reference
// ============================================================
console.log('\n=== Section 5 — dashboard page.ts ===');
{
  const { createDashboardPageRouter } = await import('../../dist/dashboard/page.js');
  const router = createDashboardPageRouter();

  function callRouter(method, path, query, headers = {}) {
    return new Promise((resolve, reject) => {
      let resolved = false;
      const done = (body, code, contentType) => {
        if (!resolved) {
          resolved = true;
          resolve({ body, code, contentType });
        }
      };
      const res = {
        _code: 200,
        _type: undefined,
        _headers: {},
        status(code) { this._code = code; return this; },
        type(t) { this._type = t; return this; },
        setHeader(name, value) { this._headers[name.toLowerCase()] = value; return this; },
        json(body) { done(body, this._code, this._type ?? 'application/json'); return this; },
        send(body) { done(body, this._code, this._type ?? 'text/html'); return this; },
      };
      const req = { method, url: path, path, headers, query, secure: false, header(name) { return headers[name.toLowerCase()]; } };
      router.handle(req, res, (err) => {
        if (err) reject(err);
        else done({ ok: false, error: 'not_found' }, 404, 'application/json');
      });
      setTimeout(() => {
        if (!resolved) reject(new Error(`Router handler timed out for ${path}`));
      }, 8000);
    });
  }

  await test('the eval tile HTML has a DOM anchor for the few-shot comparison', async () => {
    const resp = await callRouter('GET', '/', {}, { 'x-dashboard-token': process.env.DASHBOARD_TOKEN });
    assert.equal(resp.code, 200);
    assert.ok(resp.body.includes('id="eval-few-shot-note"'), 'anchor present');
    assert.ok(resp.body.includes('few_shot_comparison'), 'client JS references the new field');
  });
}

// ============================================================
console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
