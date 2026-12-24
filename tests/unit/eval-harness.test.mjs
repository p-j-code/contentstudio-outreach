import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// offline eval + regression harness.
// Usage: tsc && node tests/unit/eval-harness.test.mjs
// Pure engine + mock-mode AI client. No MongoDB/Redis/API keys needed.
// (The mock AiCallLog write is fire-and-forget and abandoned at process.exit.)

import assert from 'node:assert/strict';

const {
  loadFixtures,
  runEvalSuite,
  buildEvalRunDoc,
  parseJudge,
  predictRouting,
  draftForKbIntent,
  formatReport,
  PLANNER_FALLTHROUGH,
  REGRESSION_CEILING,
  COPY_QUALITY_FLOOR,
} = await import('../../dist/scripts/eval.js');
const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');
const { matchKbIntent } = await import('../../dist/conversation/kb-matcher.js');

const BRAND = 'acme';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

console.log('\nTest 1 — fixtures load, including the seeded bad-KB-variant regression');
let fixtures;
await test('loadFixtures returns the golden set with ≥1 seeded regression', () => {
  fixtures = loadFixtures();
  assert.ok(fixtures.length >= 8, `expected ≥8 fixtures, got ${fixtures.length}`);
  const seeded = fixtures.filter((f) => f.seeded_regression === true);
  assert.ok(seeded.length >= 1, 'at least one seeded regression fixture');
  assert.ok(
    seeded.every((f) => typeof f.draft_override === 'string' && f.draft_override.length > 0),
    'every seeded regression carries a draft_override',
  );
  // A planner fall-through fixture proves the router reports non-KB routes too.
  assert.ok(fixtures.some((f) => f.expected_route === 'planner'), 'a planner-route fixture exists');
});

console.log('\nTest 2 — matchKbIntent classifies triggers deterministically, DB-free');
await test('exact/word-boundary hits + gibberish → null (planner fall-through)', () => {
  assert.equal(matchKbIntent('kitne ka hai', BRAND)?.intent_key, 'pricing_question');
  assert.equal(matchKbIntent('bhai iska price kya hai?', BRAND)?.intent_key, 'pricing_question');
  assert.equal(matchKbIntent('hello', BRAND)?.intent_key, 'greeting');
  assert.equal(matchKbIntent('Do you integrate with barcode label printers we already own?', BRAND), null);
});

console.log('\nTest 3 — routing prediction matches every fixture (intent/route/stage)');
let report;
await test('runEvalSuite reports 100% intent/route/stage accuracy on the golden set', async () => {
  report = await runEvalSuite(fixtures, BRAND);
  assert.equal(report.intent_accuracy, 100, `intent_accuracy=${report.intent_accuracy}`);
  assert.equal(report.route_accuracy, 100, `route_accuracy=${report.route_accuracy}`);
  assert.equal(report.stage_accuracy, 100, `stage_accuracy=${report.stage_accuracy}`);
  assert.equal(report.overall_routing_accuracy, 100, `overall=${report.overall_routing_accuracy}`);
});

console.log('\nTest 4 — copy-quality aggregate reported, and the seeded regression drags it down');
await test('baseline high, aggregate lower, seeded fixture near-zero', () => {
  // Both halves are reported.
  assert.ok(typeof report.copy_quality_score === 'number', 'copy_quality_score present');
  assert.ok(typeof report.overall_routing_accuracy === 'number', 'routing accuracy present');
  // Baseline (non-seeded) copy is strong.
  assert.ok(
    report.baseline_copy_quality_excluding_regressions >= 90,
    `baseline copy ${report.baseline_copy_quality_excluding_regressions} should be ≥90`,
  );
  // The regression drags the aggregate strictly below the baseline.
  assert.ok(
    report.copy_quality_score < report.baseline_copy_quality_excluding_regressions,
    `aggregate ${report.copy_quality_score} should be < baseline ${report.baseline_copy_quality_excluding_regressions}`,
  );
  // The seeded fixture itself scores below the regression ceiling → caught.
  const seed = report.results.find((r) => r.seeded_regression);
  assert.ok(seed?.copy_quality, 'seeded fixture was copy-scored');
  assert.ok(
    seed.copy_quality.overall < REGRESSION_CEILING,
    `seeded regression overall ${seed.copy_quality.overall} should be < ${REGRESSION_CEILING}`,
  );
  // A representative baseline KB fixture scores high.
  const good = report.results.find((r) => r.fixture_id === 'pricing-exact');
  assert.ok(good?.copy_quality && good.copy_quality.overall >= 90, 'pricing-exact draft scores ≥90');
});

console.log('\nTest 5 — the gate passes on the golden set and catches every seeded regression');
await test('gate_ok true, regressions_missed 0, no genuine failures', () => {
  assert.equal(report.regressions_missed, 0, 'no seeded regression missed');
  assert.equal(report.regressions_caught, report.seeded_regression_count, 'all seeds caught');
  assert.equal(report.genuine_routing_failures, 0, 'no genuine routing failures');
  assert.equal(report.genuine_copy_failures, 0, 'no genuine copy failures');
  assert.equal(report.gate_ok, true, 'gate ok');
});

console.log('\nTest 6 — the run result persists in the EvalRun shape (mirrors conversation-score)');
await test('buildEvalRunDoc has both routing + copy fields and per-fixture detail', () => {
  const doc = buildEvalRunDoc(report, BRAND);
  assert.equal(doc.brand, BRAND);
  assert.equal(doc.total_fixtures, report.total_fixtures);
  for (const k of ['intent_accuracy', 'route_accuracy', 'stage_accuracy', 'overall_routing_accuracy', 'copy_quality_score']) {
    assert.equal(typeof doc[k], 'number', `${k} persisted`);
  }
  assert.ok(doc.copy_quality_dimensions && typeof doc.copy_quality_dimensions.correct_price === 'number', 'dims persisted');
  assert.ok(Array.isArray(doc.results) && doc.results.length === report.total_fixtures, 'per-fixture results persisted');
  const seededDoc = doc.results.find((r) => r.seeded_regression);
  assert.ok(seededDoc && seededDoc.copy_quality && typeof seededDoc.copy_quality.overall === 'number', 'seeded copy detail persisted');
});

console.log('\nTest 7 — the LLM-as-judge mock is deterministic and defect-sensitive');
await test('mock copy_quality_judge scores price/oversell defects, is reproducible', () => {
  const good = 'Acme ke plans: Starter ₹1,999/mo, Growth ₹3,999, Scale ₹7,999. Aapki bakery ke size ke hisaab se konsa fit hai, bata sakte ho?';
  const g1 = JSON.parse(mockCall({ task: 'copy_quality_judge', brand: BRAND, system: 's', user: good }).text);
  const g2 = JSON.parse(mockCall({ task: 'copy_quality_judge', brand: BRAND, system: 's', user: good }).text);
  assert.deepEqual(g1, g2, 'deterministic — same draft → same scores');
  assert.equal(g1.correct_price, 100, 'correct prices → correct_price 100');
  assert.equal(g1.no_oversell, 100, 'no hype → no_oversell 100');
  assert.ok(g1.overall >= 90, `clean draft overall ${g1.overall} ≥ 90`);

  // Wrong price → correct_price hard-fails via price-guard.
  const wrongPrice = JSON.parse(
    mockCall({ task: 'copy_quality_judge', brand: BRAND, system: 's', user: 'Starter tier sirf ₹2,999/mo mein le lo!' }).text,
  );
  assert.equal(wrongPrice.correct_price, 0, 'wrong Starter price → correct_price 0');

  // Oversell hype → no_oversell drops.
  const oversell = JSON.parse(
    mockCall({ task: 'copy_quality_judge', brand: BRAND, system: 's', user: 'GUARANTEED #1 best software, 100% results!!!' }).text,
  );
  assert.ok(oversell.no_oversell < 100, 'hype → no_oversell < 100');
  assert.ok(oversell.overall < COPY_QUALITY_FLOOR, `hype+shout overall ${oversell.overall} < floor`);

  // Cost is a realistic Haiku figure, never zero.
  const r = mockCall({ task: 'copy_quality_judge', brand: BRAND, system: 's', user: good });
  assert.ok(r.cost_inr > 0 && r.cost_inr < 0.1, `~₹0.05 Haiku cost (got ₹${r.cost_inr.toFixed(3)})`);
  assert.equal(r.model, 'mock-claude-haiku');
});

console.log('\nTest 8 — parseJudge tolerates garbage without throwing');
await test('non-JSON judge output → all-zero (scored as failed, never a crash)', () => {
  const z = parseJudge('not json at all');
  assert.equal(z.overall, 0);
  assert.equal(z.correct_price, 0);
  // Missing overall is recomputed from the four axes.
  const recomputed = parseJudge(JSON.stringify({ grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100 }));
  assert.equal(recomputed.overall, 100);
});

console.log('\nTest 9 — predictRouting + draftForKbIntent are pure and deterministic');
await test('same input → same routing + same draft copy across calls', () => {
  const fx = fixtures.find((f) => f.id === 'pricing-exact');
  const a = predictRouting(fx, BRAND);
  const b = predictRouting(fx, BRAND);
  assert.deepEqual(a, b, 'routing deterministic');
  assert.equal(a.route, 'kb');
  const d1 = draftForKbIntent('pricing_question', 'whatsapp', BRAND);
  const d2 = draftForKbIntent('pricing_question', 'whatsapp', BRAND);
  assert.equal(d1, d2, 'draft copy deterministic');
  assert.ok(typeof d1 === 'string' && d1.length > 0, 'a real KB variant copy is returned');
  // The planner sentinel is exported and used for fall-through.
  assert.equal(PLANNER_FALLTHROUGH, 'planner_fallthrough');
});

console.log('\nTest 10 — formatReport renders both halves + the regression callout');
await test('report text shows routing %, copy aggregate, and the gate verdict', () => {
  const txt = formatReport(report);
  assert.ok(/Intent-routing accuracy/.test(txt), 'routing section present');
  assert.ok(/Copy-quality/.test(txt), 'copy-quality section present');
  assert.ok(/Regression gate/.test(txt), 'regression gate section present');
  assert.ok(/GATE: ✅ PASS/.test(txt), 'gate verdict rendered');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
// Force-exit: the mock AiCallLog writes are fire-and-forget Mongoose ops with no
// live connection; abandoning them here avoids a buffer-timeout hang on exit.
process.exit(failed > 0 ? 1 : 0);
