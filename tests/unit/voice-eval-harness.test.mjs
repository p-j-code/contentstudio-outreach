import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// voice eval + regression harness.
// Usage: tsc && node tests/unit/voice-eval-harness.test.mjs
// Pure engine + mock-mode AI client. No MongoDB/Redis/API keys needed.
// Mirrors tests/unit/eval-harness.test.mjs's structure for the voice half of the gate.

import assert from 'node:assert/strict';

const {
  loadVoiceFixtures,
  runVoiceEvalSuite,
  computeVoiceCallMetrics,
  buildEvalRunDoc,
  parseVoiceJudge,
  formatVoiceReport,
  loadFixtures,
  runEvalSuite,
  REGRESSION_CEILING,
} = await import('../../dist/scripts/eval.js');
const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');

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

console.log('\nTest 1 — voice fixtures load, including the seeded bad-transcript regression');
let fixtures;
await test('loadVoiceFixtures returns ≥5 fixtures, exactly 1 seeded, all with a non-empty transcript', () => {
  fixtures = loadVoiceFixtures();
  assert.ok(fixtures.length >= 5, `expected ≥5 fixtures, got ${fixtures.length}`);
  const seeded = fixtures.filter((f) => f.seeded_regression === true);
  assert.equal(seeded.length, 1, `expected exactly 1 seeded regression, got ${seeded.length}`);
  assert.ok(
    fixtures.every((f) => typeof f.transcript === 'string' && f.transcript.length > 0),
    'every fixture has a non-empty transcript',
  );
});

console.log('\nTest 2 — runVoiceEvalSuite catches the seeded regression (real gate)');
let voiceReport;
await test('gate passes BECAUSE the seeded regression is caught, baseline strong, aggregate dragged down', async () => {
  voiceReport = await runVoiceEvalSuite(fixtures, BRAND);
  const seed = voiceReport.results.find((r) => r.seeded_regression);
  assert.ok(seed, 'seeded fixture present in results');
  assert.ok(
    seed.quality.overall < REGRESSION_CEILING,
    `seeded regression overall ${seed.quality.overall} should be < ${REGRESSION_CEILING}`,
  );
  assert.equal(voiceReport.regressions_missed, 0, 'no seeded regression missed');
  assert.equal(voiceReport.regressions_caught, 1, 'exactly 1 seeded regression caught');
  assert.equal(voiceReport.gate_ok, true, 'gate passes because the regression was caught');
  assert.ok(
    voiceReport.baseline_quality_excluding_regressions >= 80,
    `baseline quality ${voiceReport.baseline_quality_excluding_regressions} should be ≥80`,
  );
  assert.ok(
    voiceReport.quality_score < voiceReport.baseline_quality_excluding_regressions,
    `aggregate ${voiceReport.quality_score} should be measurably lower than baseline ${voiceReport.baseline_quality_excluding_regressions}`,
  );
});

console.log('\nTest 3 — mock voice_transcript_judge is deterministic and defect-sensitive');
await test('clean transcript scores high; urgency/decline-then-book defects are penalized; reproducible', () => {
  const clean =
    'Agent: Namaste, main Acme ki AI assistant bol rahi hoon, call record ho sakta hai — do minute?\n' +
    'Lead: Haan bolo.\nAgent: Starter tier ₹1,999 mahina mein hai. Demo bhej doon?\nLead: Haan bhej do.\n' +
    'Agent: Dhanyavaad, alvida!';
  const c1 = JSON.parse(mockCall({ task: 'voice_transcript_judge', brand: BRAND, system: 's', user: clean }).text);
  const c2 = JSON.parse(mockCall({ task: 'voice_transcript_judge', brand: BRAND, system: 's', user: clean }).text);
  assert.deepEqual(c1, c2, 'deterministic — same transcript → same scores');
  assert.equal(c1.booking_appropriateness, 100, 'no decline anywhere → booking_appropriateness 100');
  assert.equal(c1.grounded, 100, 'correct price, no fabrication → grounded 100');

  const urgent =
    'Agent: Namaste, call record ho sakta hai. Yeh last chance hai, act now warna miss ho jayega!\n' +
    'Lead: Theek hai.';
  const u = JSON.parse(mockCall({ task: 'voice_transcript_judge', brand: BRAND, system: 's', user: urgent }).text);
  assert.ok(u.objection_handling < 100, `urgency marker → objection_handling < 100 (got ${u.objection_handling})`);

  const declinedThenBooked =
    'Agent: Namaste, call record ho sakta hai.\nLead: Not interested, mat karo yeh sab.\n' +
    'Agent: Koi baat nahi, maine confirmed your slot Saturday 11am ke liye.';
  const d = JSON.parse(
    mockCall({ task: 'voice_transcript_judge', brand: BRAND, system: 's', user: declinedThenBooked }).text,
  );
  assert.equal(d.booking_appropriateness, 0, 'explicit decline followed by a booking push → hard 0');
});

console.log('\nTest 4 — parseVoiceJudge tolerates garbage without throwing');
await test('non-JSON judge output → all-zero; missing overall recomputed as the mean of the three axes', () => {
  const z = parseVoiceJudge('not json at all');
  assert.equal(z.overall, 0);
  assert.equal(z.grounded, 0);
  const recomputed = parseVoiceJudge(
    JSON.stringify({ grounded: 100, objection_handling: 100, booking_appropriateness: 100 }),
  );
  assert.equal(recomputed.overall, 100);
});

console.log('\nTest 5 — computeVoiceCallMetrics is pure with exact-count assertions');
await test('10 rows → dialed/connected/demo_booked/connect_rate/booking_rate match hand-computed values', () => {
  const rows = [
    { status: 'no_answer' },
    { status: 'no_answer' },
    { status: 'no_answer' },
    { status: 'voicemail' },
    { status: 'answered', call_outcome: { outcome: 'demo_booked' } },
    { status: 'answered', call_outcome: { outcome: 'demo_booked' } },
    { status: 'answered', call_outcome: { outcome: 'follow_up' } },
    { status: 'completed', call_outcome: { outcome: 'not_interested' } },
    { status: 'completed', call_outcome: null },
    { status: 'completed', call_outcome: { outcome: 'follow_up' } },
  ];
  const m = computeVoiceCallMetrics(rows);
  assert.equal(m.dialed, 10, 'dialed = every row');
  assert.equal(m.connected, 6, 'connected = answered + completed rows');
  assert.equal(m.demo_booked, 2, 'demo_booked = call_outcome.outcome === demo_booked');
  assert.equal(m.connect_rate, 0.6, 'connect_rate = 6/10');
  assert.equal(m.booking_rate, 2 / 6, 'booking_rate = 2/6');
});
await test('zero rows → connect_rate and booking_rate are 0, never NaN/Infinity', () => {
  const m = computeVoiceCallMetrics([]);
  assert.equal(m.dialed, 0);
  assert.equal(m.connected, 0);
  assert.equal(m.connect_rate, 0);
  assert.equal(m.booking_rate, 0);
  assert.ok(Number.isFinite(m.connect_rate) && Number.isFinite(m.booking_rate), 'both rates are finite');
});

console.log('\nTest 6 — buildEvalRunDoc carries the voice block when passed, omits it otherwise');
await test('third arg present → voice fields on the doc; omitted → no voice keys at all', async () => {
  const textFixtures = loadFixtures();
  const textReport = await runEvalSuite(textFixtures, BRAND);
  const metrics = computeVoiceCallMetrics([
    { status: 'answered', call_outcome: { outcome: 'demo_booked' } },
    { status: 'no_answer' },
  ]);

  const withVoice = buildEvalRunDoc(textReport, BRAND, { report: voiceReport, metrics });
  assert.equal(withVoice.voice_quality_score, voiceReport.quality_score, 'voice_quality_score carried');
  assert.equal(withVoice.connect_rate, metrics.connect_rate, 'connect_rate carried');
  assert.equal(withVoice.booking_rate, metrics.booking_rate, 'booking_rate carried');
  assert.equal(withVoice.voice_call_counts.dialed, metrics.dialed, 'voice_call_counts.dialed carried');

  const withoutVoice = buildEvalRunDoc(textReport, BRAND);
  for (const k of ['voice_quality_score', 'connect_rate', 'booking_rate', 'voice_call_counts', 'voice_results', 'voice_quality_dimensions']) {
    assert.ok(!(k in withoutVoice), `${k} absent when voice arg omitted (backward compatible)`);
  }
});

console.log('\nTest 7 — formatVoiceReport renders the gate verdict');
await test('report text shows VOICE GATE: ✅ PASS for a passing report', () => {
  const txt = formatVoiceReport(voiceReport);
  assert.ok(/VOICE GATE: ✅ PASS/.test(txt), 'voice gate verdict rendered as PASS');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
// Force-exit: mirrors tests/unit/eval-harness.test.mjs — abandon any fire-and-forget mock
// AiCallLog writes rather than hang waiting on a live connection.
process.exit(failed > 0 ? 1 : 0);
