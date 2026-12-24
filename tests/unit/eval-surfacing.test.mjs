/**
 * Integration test for eval surfacing.
 *
 * Coverage:
 *   Section 1 — auth: the `/api/dashboard/eval` route is gated by the
 *       SAME `requireDashboardToken` proven exhaustively in
 *       tests/unit/dashboard-api.test.mjs (no token → 401); not re-proven in full here.
 *   Section 2 — getLatestEvalRuns() reads persisted EvalRun docs (seeded
 *       directly, mirroring buildEvalRunDoc()'s shape from src/scripts/eval.ts
 *), newest-first, brand-scoped, and derives
 *       `seeded_regressions` / `baseline_copy_quality` from `results`.
 *   Section 3 — GET /api/dashboard/eval reconciles EXACTLY with a direct
 *       getLatestEvalRuns() call (dashboard convention: same reader, two
 *       surfaces) and is brand-isolated.
 *   Section 4 — formatEvalCard(): the /eval command's formatter renders a
 *       persisted run's routing accuracy, copy-quality score, and (when
 *       present) the seeded-regression score drop as text.
 *   Section 5 — empty state: a brand with no EvalRun history returns [] from
 *       both the reader and the API, and formatEvalCard is never asked to
 *       render one (mirrors registerEvalCommand's "no runs yet" branch).
 *
 * Run: npx tsc && node tests/unit/eval-surfacing.test.mjs
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
const TOKEN = 'eval-surfacing-test-token-32chars-aaaa';
process.env.DASHBOARD_TOKEN = TOKEN;

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { createDashboardRouter, __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { EvalRun } = await import('../../dist/db/models/eval-run.js');
const { getLatestEvalRuns, formatEvalCard, summarizeEvalRun } = await import('../../dist/telegram/commands/eval.js');

__setDashboardBrandsForTest(['acme', 'auth-check-eval', 'eval-brand-a', 'eval-brand-b', 'eval-brand-never-run']);

const router = createDashboardRouter();

// Mirrors tests/unit/dashboard-api.test.mjs's callRouter() convention.
function callRouter(method, path, query, headers = {}) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code });
      }
    };
    const res = {
      _code: 200,
      _headers: {},
      status(code) { this._code = code; return this; },
      setHeader(name, value) { this._headers[name.toLowerCase()] = value; return this; },
      json(body) { done(body, this._code); return this; },
    };
    const req = { method, url: path, path, headers, query, header(name) { return headers[name.toLowerCase()]; } };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done({ ok: false, error: 'not_found' }, 404);
    });
    setTimeout(() => {
      if (!resolved) reject(new Error(`Router handler timed out for ${path}`));
    }, 8000);
  });
}

function get(path, query = {}) {
  return callRouter('GET', path, query, { 'x-dashboard-token': TOKEN });
}

// A "clean" run (baseline): every fixture scores 100, no seeded regressions.
function cleanRunDoc(brand) {
  return {
    brand,
    total_fixtures: 3,
    intent_accuracy: 100,
    route_accuracy: 100,
    stage_accuracy: 100,
    overall_routing_accuracy: 100,
    copy_quality_score: 100,
    copy_quality_dimensions: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100 },
    results: [
      { fixture_id: 'greeting_hi', seeded_regression: false, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100, overall: 100 } },
      { fixture_id: 'pricing_question', seeded_regression: false, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100, overall: 100 } },
      { fixture_id: 'demo_request', seeded_regression: false, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100, overall: 100 } },
    ],
  };
}

// A run WITH the seeded regression: routing still correct, but the bad KB
// variant drags the copy-quality aggregate 100 → 91 (mirrors).
function regressionRunDoc(brand) {
  return {
    brand,
    total_fixtures: 3,
    intent_accuracy: 100,
    route_accuracy: 100,
    stage_accuracy: 100,
    overall_routing_accuracy: 100,
    copy_quality_score: 91,
    copy_quality_dimensions: { grounded: 94, on_voice: 92, no_oversell: 88, correct_price: 90 },
    results: [
      { fixture_id: 'greeting_hi', seeded_regression: false, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100, overall: 100 } },
      { fixture_id: 'pricing_question', seeded_regression: false, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 100, on_voice: 100, no_oversell: 100, correct_price: 100, overall: 100 } },
      { fixture_id: 'regression-bad-kb-variant', seeded_regression: true, intent_match: true, route_match: true, stage_match: true, copy_quality: { grounded: 20, on_voice: 30, no_oversell: 0, correct_price: 0, overall: 18 } },
    ],
  };
}

// ============================================================
// Section 1 — auth
// ============================================================
console.log('\n=== Section 1 — auth ===');
{
  const resp = await callRouter('GET', '/eval', {}); // no token
  ok('/eval no token → 401', resp.code, 401);
}
{
  const resp = await get('/eval', { brand: 'auth-check-eval' });
  ok('/eval correct token → not 401', resp.code === 401, false);
}

// ============================================================
// Section 2 — getLatestEvalRuns() reads persisted docs correctly
// ============================================================
console.log('\n=== Section 2 — getLatestEvalRuns() ===');

const BRAND_A = 'eval-brand-a';
const BRAND_B = 'eval-brand-b';

// Seed oldest → newest so createdAt ordering is deterministic without relying
// on Mongoose's default clock resolution.
const t0 = new Date(Date.now() - 60_000);
const t1 = new Date(Date.now() - 30_000);
await EvalRun.create({ ...cleanRunDoc(BRAND_A), createdAt: t0 });
const regressionDoc = await EvalRun.create({ ...regressionRunDoc(BRAND_A), createdAt: t1 });
await EvalRun.create({ ...cleanRunDoc(BRAND_B), createdAt: t1 }); // other brand — must not leak into brand A reads

{
  const runs = await getLatestEvalRuns(BRAND_A, 10);
  ok('brand A: 2 runs returned', runs.length, 2);
  ok('newest-first: regression run is index 0', runs[0].id, String(regressionDoc._id));
  ok('regression run: overall_routing_accuracy', runs[0].overall_routing_accuracy, 100);
  ok('regression run: copy_quality_score (dragged down)', runs[0].copy_quality_score, 91);
  ok('regression run: 1 seeded regression surfaced', runs[0].seeded_regressions.length, 1);
  ok('regression run: seeded regression fixture_id', runs[0].seeded_regressions[0].fixture_id, 'regression-bad-kb-variant');
  ok('regression run: seeded regression scored 18/100', runs[0].seeded_regressions[0].overall, 18);
  ok(
    'regression run: baseline (non-regression fixtures) computed as 100',
    runs[0].baseline_copy_quality,
    100,
  );
  okTrue(
    'regression run: aggregate score is BELOW baseline — the "score drop"',
    runs[0].copy_quality_score < runs[0].baseline_copy_quality,
  );
  ok('older clean run: 0 seeded regressions', runs[1].seeded_regressions.length, 0);
  ok('older clean run: baseline === aggregate (no drop)', runs[1].baseline_copy_quality, runs[1].copy_quality_score);
}

{
  const runsB = await getLatestEvalRuns(BRAND_B, 10);
  ok('brand isolation: brand B has exactly 1 run (not 3)', runsB.length, 1);
}

// summarizeEvalRun() pure-function coverage (no seeded regressions / no scored fixtures at all)
{
  const summary = summarizeEvalRun({
    _id: 'x',
    brand: BRAND_A,
    createdAt: new Date(),
    total_fixtures: 0,
    intent_accuracy: 0,
    route_accuracy: 0,
    stage_accuracy: 0,
    overall_routing_accuracy: 0,
    copy_quality_score: 0,
    copy_quality_dimensions: {},
    results: [],
  });
  ok('summarizeEvalRun: empty results → baseline_copy_quality is null', summary.baseline_copy_quality, null);
  ok('summarizeEvalRun: empty results → no seeded regressions', summary.seeded_regressions.length, 0);
}

// ============================================================
// Section 3 — GET /api/dashboard/eval reconciles with getLatestEvalRuns()
// ============================================================
console.log('\n=== Section 3 — GET /api/dashboard/eval ===');

{
  const resp = await get('/eval', { brand: BRAND_A });
  ok('/eval 200', resp.code, 200);
  ok('/eval ok:true', resp.body.ok, true);
  ok('/eval brand echoed', resp.body.brand, BRAND_A);
  ok('/eval returns 2 runs for brand A', resp.body.runs.length, 2);

  const direct = await getLatestEvalRuns(BRAND_A, 10);
  ok(
    '/eval endpoint reconciles EXACTLY with direct getLatestEvalRuns() call',
    resp.body.runs.map((r) => r.id),
    direct.map((r) => r.id),
  );
  ok('/eval endpoint: latest copy_quality_score matches', resp.body.runs[0].copy_quality_score, direct[0].copy_quality_score);
  ok(
    '/eval endpoint: latest seeded_regressions matches',
    resp.body.runs[0].seeded_regressions,
    JSON.parse(JSON.stringify(direct[0].seeded_regressions)),
  );
}

{
  const resp = await get('/eval', { brand: BRAND_A, limit: '1' });
  ok('/eval respects ?limit=1', resp.body.runs.length, 1);
}

{
  const resp = await get('/eval', { brand: BRAND_B });
  ok('/eval brand isolation: brand B sees only its own run', resp.body.runs.length, 1);
}

// ============================================================
// Section 4 — formatEvalCard(): the /eval command's formatter
// ============================================================
console.log('\n=== Section 4 — formatEvalCard() (the /eval command reading a persisted run) ===');

{
  const runs = await getLatestEvalRuns(BRAND_A, 2);
  const card = formatEvalCard(runs[0], runs[1]);

  okTrue('card mentions routing accuracy', card.includes('100%'));
  okTrue('card mentions copy-quality score', card.includes('91'));
  okTrue('card flags the seeded regression', card.includes('Seeded regression'));
  okTrue('card names the seeded regression fixture', card.includes('regression-bad-kb-variant'));
  okTrue('card shows the score dragged to 18/100', card.includes('18/100'));
  okTrue('card shows the baseline-vs-aggregate drop', card.includes('baseline'));
  okTrue('card includes a delta vs the previous (clean) run', card.includes('Δ vs previous run'));
}

{
  // Clean run alone (no `previous`, no seeded regression) — the "all good" path.
  const runs = await getLatestEvalRuns(BRAND_A, 10);
  const cleanRun = runs.find((r) => r.seeded_regressions.length === 0);
  const card = formatEvalCard(cleanRun);
  okTrue('clean-run card reports no seeded regressions', card.includes('No seeded regressions'));
  okTrue('clean-run card has no delta line (no previous run passed)', !card.includes('Δ vs previous run'));
}

// ============================================================
// Section 5 — empty state (no EvalRun history for a brand yet)
// ============================================================
console.log('\n=== Section 5 — empty state ===');

const EMPTY_BRAND = 'eval-brand-never-run';
{
  const runs = await getLatestEvalRuns(EMPTY_BRAND, 10);
  ok('unused brand: getLatestEvalRuns returns []', runs.length, 0);
}
{
  const resp = await get('/eval', { brand: EMPTY_BRAND });
  ok('unused brand: /api/dashboard/eval returns ok:true with runs:[]', resp.body, { ok: true, brand: EMPTY_BRAND, runs: [] });
}

// ============================================================
// Section 6 — voice fields surface through the SAME reader
// ============================================================
console.log('\n=== Section 6 — voice trend surfacing (summarizeEvalRun / formatEvalCard) ===');

{
  // A lean doc WITH voice fields (a combined text+voice run).
  const summary = summarizeEvalRun({
    ...cleanRunDoc('eval-voice-brand'),
    _id: 'voice-doc',
    createdAt: new Date(),
    voice_quality_score: 87,
    voice_quality_dimensions: { grounded: 90, objection_handling: 85, booking_appropriateness: 86 },
    connect_rate: 0.6,
    booking_rate: 0.25,
    voice_call_counts: { dialed: 20, connected: 12, demo_booked: 3 },
  });
  ok('summary carries voice_quality_score', summary.voice_quality_score, 87);
  ok('summary carries connect_rate', summary.connect_rate, 0.6);
  ok('summary carries booking_rate', summary.booking_rate, 0.25);
  ok('summary carries voice_call_counts.dialed', summary.voice_call_counts.dialed, 20);

  const card = formatEvalCard(summary);
  okTrue('card renders the voice quality line', card.includes('Voice quality:* 87/100'));
  okTrue('card renders connect_rate as a percentage', card.includes('connect_rate=60%'));
  okTrue('card renders booking_rate as a percentage', card.includes('booking_rate=25%'));
}

{
  // A lean doc WITHOUT voice fields (a earlier run) — no voice section, no crash.
  const summary = summarizeEvalRun({ ...cleanRunDoc('eval-text-only-brand'), _id: 'text-only-doc', createdAt: new Date() });
  ok('older doc: voice_quality_score is undefined (not 0)', summary.voice_quality_score, undefined);
  const card = formatEvalCard(summary);
  okTrue('older card has no voice quality section', !card.includes('Voice quality'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
