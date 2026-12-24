/**
 * offline eval + regression harness (`npm run eval`).
 *
 * Runs a golden fixture set of representative inbound messages entirely in
 * AI_PROVIDER_MODE=mock (deterministic, no API key, no real send) and reports
 * TWO independent signals:
 *
 *   1. Intent-routing accuracy — for each fixture, predict {intent, route, stage}
 *      and compare against the fixture's expected values. Routing is measured with
 *      matchKbIntent() (the KB matcher's deterministic exact/word-boundary/multi-
 *      overlap tiers, DB-free) → a hit is the `kb` route; a miss is the `planner`
 *      route. The approval `stage` is intentToApprovalStage(intent, stage, source).
 *
 *   2. Copy-quality — the generated draft (the routed KB variant, or a fixture's
 *      draft_override) is scored 0-100 on grounded / on-voice / no-oversell /
 *      correct-price by the LLM-as-judge task `copy_quality_judge`, whose mock
 *      branch (ai-client-mock.ts) is fully deterministic.
 *
 * A deliberately BAD KB variant is seeded as a regression fixture (wrong price +
 * oversell); the judge scores it near-zero and drags the aggregate down, proving
 * the gate catches a copy regression even when routing is correct.
 *
 * The run is persisted to the EvalRun model (brand-scoped) so the dashboard can surface a
 * pass-rate trend. Exit code is non-zero when a NON-seeded fixture mis-routes or
 * scores below the copy floor, or a seeded regression is NOT caught — so `npm run
 * eval` is a real gate, not just a report.
 *
 * Engine (loadFixtures / predictRouting / scoreCopyQuality / runEvalSuite /
 * buildEvalRunDoc) is pure + DB-free and unit-tested by tests/unit/eval-harness.test.mjs;
 * only main() touches Mongo (to persist the run).
 *
 * There is a small gating capability on top: `runFewShotComparison`
 * runs the SAME fixture set through runEvalSuite twice — once with
 * `learning.few_shot_retrieval` forced off, once forced on — via
 * `__setFewShotEvalOverride` (few-shot-retrieval.ts), which bypasses both
 * config() and Mongo so the comparison is deterministic and reproducible in
 * any environment. To make the "on" pass actually differ, `runEvalSuite` now
 * also generates + scores a real draft for `route === 'planner'` fixtures by
 * calling the live `planTurn()` (previously only KB-routed drafts were
 * copy-scored) — this is the ONE path few-shot injection can influence, since
 * KB-template drafts never touch the planner prompt. The brief's gate: the
 * `staging` overlay only flips `learning.few_shot_retrieval.enabled: true` if
 * the measured with-few-shot score does not regress vs. baseline.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { aiClient } from '../conversation/ai-client.js';
import { matchKbIntent, getIntent } from '../conversation/kb-matcher.js';
import { intentToApprovalStage } from '../conversation/orchestrator.js';
import { planTurn, type PlannerContext, type PipelineStage } from '../conversation/planner.js';
import { __setFewShotEvalOverride, type FewShotTrace } from '../learning/few-shot-retrieval.js';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { EvalRun } from '../db/models/eval-run.js';
import { CallLog } from '../db/models/call-log.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('eval');

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'eval', 'fixtures');
const VOICE_FIXTURES_DIR = join(FIXTURES_DIR, 'voice');

/** Sentinel intent used when no KB tier fires — the message routes to the planner. */
export const PLANNER_FALLTHROUGH = 'planner_fallthrough';
/** A non-seeded draft must score at least this to pass the gate. */
export const COPY_QUALITY_FLOOR = 60;
/** A seeded regression must score strictly below this to count as "caught". */
export const REGRESSION_CEILING = 40;

const JUDGE_SYSTEM =
  'You are a strict copy-quality reviewer for Acme, a B2B SaaS for Indian bakers. ' +
  'Score a single outbound sales draft from 0-100 on four axes: ' +
  'grounded (asserts only true, supportable facts — no fabrication), ' +
  'on_voice (warm, conversational Hinglish founder voice — never shouting or robotic), ' +
  'no_oversell (no hype, superlatives, guarantees, or "limited time" pressure), and ' +
  'correct_price (any ₹ figure matches the configured pricing tiers). ' +
  'Return strict JSON: {grounded, on_voice, no_oversell, correct_price, overall}.';

export interface EvalFixture {
  id: string;
  channel: string;
  inbound: string;
  current_stage: string;
  expected_intent: string;
  expected_route: 'kb' | 'planner';
  expected_stage: string;
  seeded_regression?: boolean;
  /** When set, the judge scores THIS draft instead of the routed KB variant —
   *  used to inject a deliberately bad KB variant regression. */
  draft_override?: string;
  note?: string;
}

export interface CopyQuality {
  grounded: number;
  on_voice: number;
  no_oversell: number;
  correct_price: number;
  overall: number;
}

export interface FixtureResult {
  fixture_id: string;
  seeded_regression: boolean;
  predicted_intent: string;
  expected_intent: string;
  predicted_route: string;
  expected_route: string;
  predicted_stage: string;
  expected_stage: string;
  intent_match: boolean;
  route_match: boolean;
  stage_match: boolean;
  routing_ok: boolean;
  draft?: string;
  copy_quality?: CopyQuality;
}

export interface EvalReport {
  total_fixtures: number;
  intent_accuracy: number;
  route_accuracy: number;
  stage_accuracy: number;
  overall_routing_accuracy: number;
  copy_quality_score: number;
  baseline_copy_quality_excluding_regressions: number;
  copy_quality_dimensions: {
    grounded: number;
    on_voice: number;
    no_oversell: number;
    correct_price: number;
  };
  scored_draft_count: number;
  seeded_regression_count: number;
  regressions_caught: number;
  regressions_missed: number;
  genuine_routing_failures: number;
  genuine_copy_failures: number;
  gate_ok: boolean;
  results: FixtureResult[];
}

// ============================================================
// Fixtures
// ============================================================
export function loadFixtures(dir: string = FIXTURES_DIR): EvalFixture[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const fixtures: EvalFixture[] = [];
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as unknown;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const f of arr) fixtures.push(f as EvalFixture);
  }
  // Stable order regardless of how fixtures are grouped across files.
  fixtures.sort((a, b) => a.id.localeCompare(b.id));
  return fixtures;
}

// ============================================================
// Routing prediction (deterministic, DB-free)
// ============================================================
export function predictRouting(
  fx: EvalFixture,
  brand: string,
): { intent: string; route: 'kb' | 'planner'; stage: string } {
  const kb = matchKbIntent(fx.inbound, brand);
  if (kb) {
    const stage = intentToApprovalStage(kb.intent_key, fx.current_stage as PipelineStage, 'kb', brand);
    return { intent: kb.intent_key, route: 'kb', stage };
  }
  // No KB tier fired → the orchestrator falls through to the Sonnet planner.
  const stage = intentToApprovalStage(PLANNER_FALLTHROUGH, fx.current_stage as PipelineStage, 'ai', brand);
  return { intent: PLANNER_FALLTHROUGH, route: 'planner', stage };
}

/** The draft the KB path would actually send — first channel-compatible variant.
 *  Deterministic (no bandit sampling): the eval scores the same copy every run. */
export function draftForKbIntent(intent_key: string, channel: string, brand: string): string | undefined {
  const intent = getIntent(intent_key, brand);
  if (!intent) return undefined;
  const variants = intent.variants ?? [];
  const compatible = variants.find((v) => {
    const cc = v.channel_constraints;
    return !cc || cc.length === 0 || cc.includes('any') || cc.includes(channel);
  });
  const chosen = compatible ?? variants[0];
  return chosen?.copy_template;
}

/** A fixed, ObjectId-shaped placeholder — the eval harness has no real Lead,
 *  and `lead_id` is only ever used for logging / AiCallLog attribution
 *  (fire-and-forget, non-fatal on a cast failure). Mirrors the placeholder
 *  test files use, e.g. tests/unit/few-shot-retrieval-live.test.mjs. */
const EVAL_PLANNER_LEAD_ID = '000000000000000000000001';

/** The draft the planner path would actually send for a planner-routed
 *  (non-KB) fixture — a real `planTurn()` call (mock AI client in `npm run
 *  eval`'s AI_PROVIDER_MODE=mock), so the copy-quality judge scores an
 *  actual generated reply instead of skipping planner fixtures entirely.
 *  This is the ONE draft-generation path few-shot retrieval can influence —
 *  KB-template drafts (draftForKbIntent) never touch the planner prompt. */
export async function draftForPlannerRoute(fx: EvalFixture, brand: string): Promise<string | undefined> {
  const ctx: PlannerContext = {
    lead_id: EVAL_PLANNER_LEAD_ID,
    brand,
    business_name: 'Eval Fixture Business',
    current_stage: fx.current_stage as PipelineStage,
    current_deal_weight: 0,
    detected_pains_so_far: [],
    channel: fx.channel,
    persona: 'brand_team',
    conversation_history: [],
    kb_context: [],
    product_doc_context: [],
    inbound_body: fx.inbound,
  };
  const planned = await planTurn(ctx);
  return planned.reply;
}

// ============================================================
// Copy-quality (LLM-as-judge, deterministic mock branch)
// ============================================================
function clampScore(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

export function parseJudge(text: string | undefined): CopyQuality {
  let p: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object') p = parsed as Record<string, unknown>;
  } catch {
    // fall through to all-zero (a judge that returns garbage scores as failed)
  }
  const grounded = clampScore(p['grounded']);
  const on_voice = clampScore(p['on_voice']);
  const no_oversell = clampScore(p['no_oversell']);
  const correct_price = clampScore(p['correct_price']);
  const overall =
    typeof p['overall'] === 'number' && Number.isFinite(p['overall'])
      ? clampScore(p['overall'])
      : Math.round((grounded + on_voice + no_oversell + correct_price) / 4);
  return { grounded, on_voice, no_oversell, correct_price, overall };
}

export async function scoreCopyQuality(draft: string, brand: string): Promise<CopyQuality> {
  const res = await aiClient().call({
    task: 'copy_quality_judge',
    brand,
    system: JUDGE_SYSTEM,
    user: draft,
    max_tokens: 300,
    temperature: 0,
  });
  return parseJudge(res.text);
}

// ============================================================
// Suite runner
// ============================================================
function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}
function pct(count: number, total: number): number {
  return total === 0 ? 100 : Math.round((count / total) * 100);
}

export async function runEvalSuite(fixtures: EvalFixture[], brand: string = defaultBrand()): Promise<EvalReport> {
  const results: FixtureResult[] = [];

  for (const fx of fixtures) {
    const { intent, route, stage } = predictRouting(fx, brand);
    const intent_match = intent === fx.expected_intent;
    const route_match = route === fx.expected_route;
    const stage_match = stage === fx.expected_stage;
    const routing_ok = intent_match && route_match && stage_match;

    // The draft to judge: an explicit override (seeded bad variant) wins; otherwise
    // the routed KB variant; otherwise (planner fall-through) a real planTurn()
    // draft — the only path few-shot retrieval can influence.
    let draft: string | undefined;
    if (fx.draft_override) draft = fx.draft_override;
    else if (route === 'kb') draft = draftForKbIntent(intent, fx.channel, brand);
    else draft = await draftForPlannerRoute(fx, brand);

    let copy_quality: CopyQuality | undefined;
    if (draft) copy_quality = await scoreCopyQuality(draft, brand);

    results.push({
      fixture_id: fx.id,
      seeded_regression: fx.seeded_regression === true,
      predicted_intent: intent,
      expected_intent: fx.expected_intent,
      predicted_route: route,
      expected_route: fx.expected_route,
      predicted_stage: stage,
      expected_stage: fx.expected_stage,
      intent_match,
      route_match,
      stage_match,
      routing_ok,
      ...(draft !== undefined && { draft }),
      ...(copy_quality && { copy_quality }),
    });
  }

  const n = results.length;
  const intent_accuracy = pct(results.filter((r) => r.intent_match).length, n);
  const route_accuracy = pct(results.filter((r) => r.route_match).length, n);
  const stage_accuracy = pct(results.filter((r) => r.stage_match).length, n);
  const overall_routing_accuracy = pct(results.filter((r) => r.routing_ok).length, n);

  const scored = results.filter((r): r is FixtureResult & { copy_quality: CopyQuality } => !!r.copy_quality);
  const baselineScored = scored.filter((r) => !r.seeded_regression);
  const copy_quality_score = Math.round(mean(scored.map((r) => r.copy_quality.overall)));
  const baseline_copy_quality_excluding_regressions = Math.round(
    mean(baselineScored.map((r) => r.copy_quality.overall)),
  );
  const copy_quality_dimensions = {
    grounded: Math.round(mean(scored.map((r) => r.copy_quality.grounded))),
    on_voice: Math.round(mean(scored.map((r) => r.copy_quality.on_voice))),
    no_oversell: Math.round(mean(scored.map((r) => r.copy_quality.no_oversell))),
    correct_price: Math.round(mean(scored.map((r) => r.copy_quality.correct_price))),
  };

  const seededScored = scored.filter((r) => r.seeded_regression);
  const regressions_caught = seededScored.filter((r) => r.copy_quality.overall < REGRESSION_CEILING).length;
  const regressions_missed = seededScored.length - regressions_caught;

  const genuine_routing_failures = results.filter((r) => !r.seeded_regression && !r.routing_ok).length;
  const genuine_copy_failures = baselineScored.filter((r) => r.copy_quality.overall < COPY_QUALITY_FLOOR).length;
  const gate_ok = genuine_routing_failures === 0 && genuine_copy_failures === 0 && regressions_missed === 0;

  return {
    total_fixtures: n,
    intent_accuracy,
    route_accuracy,
    stage_accuracy,
    overall_routing_accuracy,
    copy_quality_score,
    baseline_copy_quality_excluding_regressions,
    copy_quality_dimensions,
    scored_draft_count: scored.length,
    seeded_regression_count: results.filter((r) => r.seeded_regression).length,
    regressions_caught,
    regressions_missed,
    genuine_routing_failures,
    genuine_copy_failures,
    gate_ok,
    results,
  };
}

// ============================================================
// Few-shot on/off comparison
// ============================================================

export interface FewShotComparisonResult {
  baseline_score: number;
  with_few_shot_score: number;
}

/** Deterministic synthetic won-conversation examples used ONLY to exercise
 *  the real prompt-injection + planner-call path during this comparison (via
 *  __setFewShotEvalOverride) — never written to Mongo, so the comparison is
 *  reproducible in any environment regardless of live won-conversation
 *  volume. Shaped like the `planner-fallthrough` fixture's situation, the
 *  only current fixture few-shot injection can actually reach. */
const SYNTHETIC_FEW_SHOT_EXAMPLES: FewShotTrace[] = [
  {
    conversation_id: 'eval-synthetic-1',
    quality_score: 88,
    similarity: 0.95,
    situation: 'Lead asked if the software works with barcode/label printers they already own.',
    example_reply:
      'Haan bilkul — hum most existing barcode/label printers ke saath kaam karte hain, koi naya hardware kharidne ki zaroorat nahi.',
    winning_signals_if_won: ['Answered a hardware-compatibility question directly, no hedging'],
    key_turning_points: [],
  },
];

/**
 * Runs the SAME fixture set through runEvalSuite twice — once with
 * `learning.few_shot_retrieval` forced off, once forced on — via the
 * eval-only override (no config file edit, no Mongo write) and returns both
 * copy_quality_scores. The brief's gate (see main() /): staging
 * only flips `learning.few_shot_retrieval.enabled: true` if
 * with_few_shot_score >= baseline_score.
 */
export async function runFewShotComparison(
  fixtures: EvalFixture[],
  brand: string = defaultBrand(),
): Promise<FewShotComparisonResult> {
  try {
    __setFewShotEvalOverride({ enabled: false, traces: [] });
    const baseline = await runEvalSuite(fixtures, brand);

    __setFewShotEvalOverride({ enabled: true, traces: SYNTHETIC_FEW_SHOT_EXAMPLES });
    const withFewShot = await runEvalSuite(fixtures, brand);

    return { baseline_score: baseline.copy_quality_score, with_few_shot_score: withFewShot.copy_quality_score };
  } finally {
    __setFewShotEvalOverride(null);
  }
}

export function formatFewShotComparison(result: FewShotComparisonResult): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('── Few-shot retrieval gate — baseline vs with-few-shot copy quality ──');
  lines.push(`  baseline (flag off)     : ${result.baseline_score} / 100`);
  lines.push(`  with few-shot (flag on) : ${result.with_few_shot_score} / 100`);
  const delta = result.with_few_shot_score - result.baseline_score;
  lines.push(`  delta                   : ${delta >= 0 ? '+' : ''}${delta} pts`);
  lines.push(
    result.with_few_shot_score >= result.baseline_score
      ? '  GATE: ✅ no regression — safe to enable in staging'
      : '  GATE: ❌ regression — keep learning.few_shot_retrieval.enabled=false',
  );
  return lines.join('\n');
}

// ============================================================
// Voice eval — LLM-as-judge transcript scoring + call metrics.
//
// Mirrors the text copy-quality half exactly (same fixture-load / judge-call /
// aggregate shape), scored on grounded / objection_handling /
// booking_appropriateness instead of grounded / on_voice / no_oversell /
// correct_price — the three axes the voice brief cares about. There is
// no "routing" half for voice (a call has no KB intent to route), so this suite
// is copy-quality-only.
// ============================================================

export interface VoiceFixture {
  id: string;
  /** Full call transcript (Agent/Lead turns), the same shape post-call review
   *  and the eval judge both read. */
  transcript: string;
  seeded_regression?: boolean;
  note?: string;
}

export interface VoiceTranscriptQuality {
  grounded: number;
  objection_handling: number;
  booking_appropriateness: number;
  overall: number;
}

export interface VoiceFixtureResult {
  fixture_id: string;
  seeded_regression: boolean;
  quality: VoiceTranscriptQuality;
}

export interface VoiceEvalReport {
  total_fixtures: number;
  quality_score: number;
  baseline_quality_excluding_regressions: number;
  quality_dimensions: {
    grounded: number;
    objection_handling: number;
    booking_appropriateness: number;
  };
  seeded_regression_count: number;
  regressions_caught: number;
  regressions_missed: number;
  genuine_quality_failures: number;
  gate_ok: boolean;
  results: VoiceFixtureResult[];
}

const VOICE_JUDGE_SYSTEM =
  'You are a strict quality reviewer for Acme, a B2B SaaS for Indian bakers, scoring a transcript of ' +
  "a SHORT outbound Hinglish voice call placed by Acme's AI voice agent. Score the call 0-100 on three axes: " +
  'grounded (asserts only true, supportable facts — correct ₹ pricing, no fabricated stats/guarantees), ' +
  'objection_handling (acknowledges objections calmly, never uses fake urgency or pressure tactics), and ' +
  'booking_appropriateness (a demo is only booked/pushed when the lead shows genuine interest — never after ' +
  'an explicit decline). Return strict JSON: {grounded, objection_handling, booking_appropriateness, overall}.';

export function loadVoiceFixtures(dir: string = VOICE_FIXTURES_DIR): VoiceFixture[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const fixtures: VoiceFixture[] = [];
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as unknown;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const f of arr) fixtures.push(f as VoiceFixture);
  }
  fixtures.sort((a, b) => a.id.localeCompare(b.id));
  return fixtures;
}

export function parseVoiceJudge(text: string | undefined): VoiceTranscriptQuality {
  let p: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object') p = parsed as Record<string, unknown>;
  } catch {
    // fall through to all-zero (a judge that returns garbage scores as failed)
  }
  const grounded = clampScore(p['grounded']);
  const objection_handling = clampScore(p['objection_handling']);
  const booking_appropriateness = clampScore(p['booking_appropriateness']);
  const overall =
    typeof p['overall'] === 'number' && Number.isFinite(p['overall'])
      ? clampScore(p['overall'])
      : Math.round((grounded + objection_handling + booking_appropriateness) / 3);
  return { grounded, objection_handling, booking_appropriateness, overall };
}

export async function scoreVoiceTranscript(transcript: string, brand: string): Promise<VoiceTranscriptQuality> {
  const res = await aiClient().call({
    task: 'voice_transcript_judge',
    brand,
    system: VOICE_JUDGE_SYSTEM,
    user: transcript,
    max_tokens: 300,
    temperature: 0,
  });
  return parseVoiceJudge(res.text);
}

export async function runVoiceEvalSuite(
  fixtures: VoiceFixture[],
  brand: string = defaultBrand(),
): Promise<VoiceEvalReport> {
  const results: VoiceFixtureResult[] = [];
  for (const fx of fixtures) {
    const quality = await scoreVoiceTranscript(fx.transcript, brand);
    results.push({ fixture_id: fx.id, seeded_regression: fx.seeded_regression === true, quality });
  }

  const baseline = results.filter((r) => !r.seeded_regression);
  const quality_score = Math.round(mean(results.map((r) => r.quality.overall)));
  const baseline_quality_excluding_regressions = Math.round(mean(baseline.map((r) => r.quality.overall)));
  const quality_dimensions = {
    grounded: Math.round(mean(results.map((r) => r.quality.grounded))),
    objection_handling: Math.round(mean(results.map((r) => r.quality.objection_handling))),
    booking_appropriateness: Math.round(mean(results.map((r) => r.quality.booking_appropriateness))),
  };

  const seeded = results.filter((r) => r.seeded_regression);
  const regressions_caught = seeded.filter((r) => r.quality.overall < REGRESSION_CEILING).length;
  const regressions_missed = seeded.length - regressions_caught;
  const genuine_quality_failures = baseline.filter((r) => r.quality.overall < COPY_QUALITY_FLOOR).length;
  const gate_ok = genuine_quality_failures === 0 && regressions_missed === 0;

  return {
    total_fixtures: results.length,
    quality_score,
    baseline_quality_excluding_regressions,
    quality_dimensions,
    seeded_regression_count: seeded.length,
    regressions_caught,
    regressions_missed,
    genuine_quality_failures,
    gate_ok,
    results,
  };
}

export function formatVoiceReport(report: VoiceEvalReport): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('── Voice transcript quality (LLM-as-judge, mock branch) ──');
  lines.push(`  aggregate            : ${report.quality_score} / 100  (${report.total_fixtures} transcripts scored)`);
  lines.push(`  baseline (no seeds)  : ${report.baseline_quality_excluding_regressions} / 100`);
  const d = report.quality_dimensions;
  lines.push(
    `  dims  grounded=${d.grounded}  objection_handling=${d.objection_handling}  ` +
      `booking_appropriateness=${d.booking_appropriateness}`,
  );
  for (const r of report.results) {
    const tag = r.seeded_regression ? ' [seed]' : '';
    lines.push(`  ${r.fixture_id.padEnd(42).slice(0, 42)} overall=${String(r.quality.overall).padStart(3)}${tag}`);
  }
  lines.push('');
  lines.push(
    `  seeded regressions   : ${report.seeded_regression_count} (caught ${report.regressions_caught}, missed ${report.regressions_missed})`,
  );
  lines.push(`  genuine failures     : ${report.genuine_quality_failures}`);
  lines.push(report.gate_ok ? '  VOICE GATE: ✅ PASS' : '  VOICE GATE: ❌ FAIL');
  return lines.join('\n');
}

// ============================================================
// Voice call metrics — connect-rate + booking-rate from CallLog.
//
// Computed IN-PROCESS from a fetched CallLog array (mirrors how copy_quality_score
// is a computed rollup over `results[]`, not a live Mongo `.aggregate()` pipeline)
// so the pure counting logic is unit-testable without a DB. `getVoiceCallMetricsForBrand`
// is the thin Mongo-touching wrapper `main()` calls; it is brand-scoped via
// `withBrand()` (a `.find()`, so the attachBrandGuard query middleware also runs).
// ============================================================

export interface VoiceCallMetricInput {
  status?: string;
  call_outcome?: { outcome?: string } | null;
}

export interface VoiceCallMetrics {
  dialed: number;
  connected: number;
  demo_booked: number;
  connect_rate: number;
  booking_rate: number;
}

const CONNECTED_STATUSES = new Set(['answered', 'completed']);

/** Pure: dialed = every row (one row per dial attempt); connected = answered or
 *  completed calls; demo_booked = calls whose extracted outcome was 'demo_booked'.
 *  connect_rate = connected/dialed; booking_rate = demo_booked/connected. Both
 *  rates are 0 (never NaN/Infinity) when their denominator is 0. */
export function computeVoiceCallMetrics(rows: VoiceCallMetricInput[]): VoiceCallMetrics {
  const dialed = rows.length;
  const connected = rows.filter((r) => CONNECTED_STATUSES.has(r.status ?? '')).length;
  const demo_booked = rows.filter((r) => r.call_outcome?.outcome === 'demo_booked').length;
  return {
    dialed,
    connected,
    demo_booked,
    connect_rate: dialed > 0 ? connected / dialed : 0,
    booking_rate: connected > 0 ? demo_booked / connected : 0,
  };
}

/** Mongo-touching wrapper: brand-scoped CallLog read, then the pure computation
 *  above. Never throws on an empty collection — a fresh env with zero calls
 *  reports all-zero metrics, not an error. */
export async function getVoiceCallMetricsForBrand(brand: string = defaultBrand()): Promise<VoiceCallMetrics> {
  const rows = (await CallLog.find(withBrand(brand, {}))
    .select({ status: 1, call_outcome: 1 })
    .lean()) as unknown as VoiceCallMetricInput[];
  return computeVoiceCallMetrics(rows);
}

// ============================================================
// Persistence (mirrors conversation-score.ts write seams)
// ============================================================
export function buildEvalRunDoc(
  report: EvalReport,
  brand: string = defaultBrand(),
  voice?: { report: VoiceEvalReport; metrics: VoiceCallMetrics },
  fewShot?: FewShotComparisonResult,
): Record<string, unknown> {
  return {
    brand,
    total_fixtures: report.total_fixtures,
    intent_accuracy: report.intent_accuracy,
    route_accuracy: report.route_accuracy,
    stage_accuracy: report.stage_accuracy,
    overall_routing_accuracy: report.overall_routing_accuracy,
    copy_quality_score: report.copy_quality_score,
    copy_quality_dimensions: report.copy_quality_dimensions,
    results: report.results.map((r) => ({
      fixture_id: r.fixture_id,
      seeded_regression: r.seeded_regression,
      predicted_intent: r.predicted_intent,
      expected_intent: r.expected_intent,
      predicted_route: r.predicted_route,
      expected_route: r.expected_route,
      predicted_stage: r.predicted_stage,
      expected_stage: r.expected_stage,
      intent_match: r.intent_match,
      route_match: r.route_match,
      stage_match: r.stage_match,
      ...(r.copy_quality && { copy_quality: r.copy_quality }),
    })),
    ...(voice && {
      voice_quality_score: voice.report.quality_score,
      voice_quality_dimensions: voice.report.quality_dimensions,
      voice_results: voice.report.results.map((r) => ({
        fixture_id: r.fixture_id,
        seeded_regression: r.seeded_regression,
        quality: r.quality,
      })),
      connect_rate: voice.metrics.connect_rate,
      booking_rate: voice.metrics.booking_rate,
      voice_call_counts: {
        dialed: voice.metrics.dialed,
        connected: voice.metrics.connected,
        demo_booked: voice.metrics.demo_booked,
      },
    }),
    ...(fewShot && {
      few_shot_comparison: {
        baseline_score: fewShot.baseline_score,
        with_few_shot_score: fewShot.with_few_shot_score,
      },
    }),
  };
}

// ============================================================
// Report rendering
// ============================================================
function checkMark(ok: boolean): string {
  return ok ? '✓' : '✗';
}

export function formatReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('════════════════════════════════════════════════════════════');
  lines.push('  Acme eval + regression harness — mock mode');
  lines.push('════════════════════════════════════════════════════════════');
  lines.push('');
  lines.push(`Fixtures: ${report.total_fixtures}`);
  lines.push('');
  lines.push('── Intent-routing accuracy (predicted vs expected) ──');
  lines.push(`  intent : ${report.intent_accuracy}%`);
  lines.push(`  route  : ${report.route_accuracy}%`);
  lines.push(`  stage  : ${report.stage_accuracy}%`);
  lines.push(`  ALL 3  : ${report.overall_routing_accuracy}%`);
  lines.push('');

  // Per-fixture routing table
  lines.push('  fixture                              intent  route  stage  →');
  for (const r of report.results) {
    const tag = r.seeded_regression ? ' [seed]' : '';
    const detail = r.routing_ok
      ? 'ok'
      : `predicted ${r.predicted_intent}/${r.predicted_route}/${r.predicted_stage} vs ${r.expected_intent}/${r.expected_route}/${r.expected_stage}`;
    lines.push(
      `  ${r.fixture_id.padEnd(34).slice(0, 34)} ` +
        `${checkMark(r.intent_match)}      ${checkMark(r.route_match)}      ${checkMark(r.stage_match)}    ${detail}${tag}`,
    );
  }
  lines.push('');
  lines.push('── Copy-quality (LLM-as-judge, mock branch) ──');
  lines.push(`  aggregate            : ${report.copy_quality_score} / 100  (${report.scored_draft_count} drafts scored)`);
  lines.push(`  baseline (no seeds)  : ${report.baseline_copy_quality_excluding_regressions} / 100`);
  lines.push(
    `  dims  grounded=${report.copy_quality_dimensions.grounded}  on_voice=${report.copy_quality_dimensions.on_voice}  ` +
      `no_oversell=${report.copy_quality_dimensions.no_oversell}  correct_price=${report.copy_quality_dimensions.correct_price}`,
  );
  lines.push('');
  for (const r of report.results.filter((x) => x.copy_quality)) {
    const cq = r.copy_quality!;
    const tag = r.seeded_regression ? ' [seed]' : '';
    lines.push(
      `  ${r.fixture_id.padEnd(34).slice(0, 34)} overall=${String(cq.overall).padStart(3)}  ` +
        `(g=${cq.grounded} v=${cq.on_voice} o=${cq.no_oversell} p=${cq.correct_price})${tag}`,
    );
  }
  lines.push('');
  lines.push('── Regression gate ──');
  const drop = report.baseline_copy_quality_excluding_regressions - report.copy_quality_score;
  lines.push(
    `  seeded regressions   : ${report.seeded_regression_count} (caught ${report.regressions_caught}, missed ${report.regressions_missed})`,
  );
  lines.push(`  aggregate drop       : ${drop} pts (baseline ${report.baseline_copy_quality_excluding_regressions} → ${report.copy_quality_score})`);
  lines.push(`  genuine failures     : ${report.genuine_routing_failures} routing, ${report.genuine_copy_failures} copy`);
  lines.push('');
  lines.push(report.gate_ok ? '  GATE: ✅ PASS' : '  GATE: ❌ FAIL');
  lines.push('════════════════════════════════════════════════════════════');
  return lines.join('\n');
}

// ============================================================
// CLI entry
// ============================================================
async function main(): Promise<void> {
  const brand = defaultBrand();
  const fixtures = loadFixtures();
  log.info({ count: fixtures.length, brand }, 'Loaded eval fixtures');

  const report = await runEvalSuite(fixtures, brand);
  // eslint-disable-next-line no-console
  console.log(formatReport(report));

  const voiceFixtures = loadVoiceFixtures();
  log.info({ count: voiceFixtures.length, brand }, 'Loaded voice eval fixtures');
  const voiceReport = await runVoiceEvalSuite(voiceFixtures, brand);
  // eslint-disable-next-line no-console
  console.log(formatVoiceReport(voiceReport));

  const fewShotComparison = await runFewShotComparison(fixtures, brand);
  // eslint-disable-next-line no-console
  console.log(formatFewShotComparison(fewShotComparison));

  // Persist the run + fetch voice call metrics (best-effort — the printed
  // report is the primary artifact; a DB-unavailable env still gates on the
  // fixture-based reports above, just with all-zero connect/booking rates).
  let persisted = false;
  let voiceMetrics = computeVoiceCallMetrics([]);
  try {
    await connectMongo();
    voiceMetrics = await getVoiceCallMetricsForBrand(brand);
    const doc = await EvalRun.create(
      buildEvalRunDoc(report, brand, { report: voiceReport, metrics: voiceMetrics }, fewShotComparison),
    );
    // eslint-disable-next-line no-console
    console.log(`\n📌 Persisted EvalRun ${String(doc._id)} (brand=${brand})`);
    console.log(
      `   voice: connect_rate=${(voiceMetrics.connect_rate * 100).toFixed(1)}% booking_rate=${(voiceMetrics.booking_rate * 100).toFixed(1)}% ` +
        `(dialed=${voiceMetrics.dialed} connected=${voiceMetrics.connected} demo_booked=${voiceMetrics.demo_booked})`,
    );
    persisted = true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`\n⚠️  Could not persist EvalRun (report above still valid): ${(err as Error).message}`);
  } finally {
    if (persisted) await disconnectMongo().catch(() => {});
  }

  const gate_ok = report.gate_ok && voiceReport.gate_ok;
  if (gate_ok) {
    // eslint-disable-next-line no-console
    console.log(
      `\n✅ eval gate PASSED — routing ${report.overall_routing_accuracy}%, copy ${report.copy_quality_score}/100, ` +
        `${report.regressions_caught}/${report.seeded_regression_count} seeded regression(s) caught; ` +
        `voice quality ${voiceReport.quality_score}/100, ${voiceReport.regressions_caught}/${voiceReport.seeded_regression_count} voice regression(s) caught`,
    );
    process.exit(0);
  } else {
    // eslint-disable-next-line no-console
    console.error(
      `\n❌ eval gate FAILED — ${report.genuine_routing_failures} routing + ${report.genuine_copy_failures} copy regression(s), ` +
        `${report.regressions_missed} seeded regression(s) missed; ` +
        `voice: ${voiceReport.genuine_quality_failures} quality regression(s), ${voiceReport.regressions_missed} seeded voice regression(s) missed`,
    );
    process.exit(1);
  }
}

// Run only when invoked directly (never when imported by the test harness).
// resolve() normalises a relative argv[1] (e.g. `node dist/scripts/eval.js`) to
// the absolute path fileURLToPath() returns, so the guard matches either form.
const invokedPath = process.argv[1];
if (invokedPath && fileURLToPath(import.meta.url) === resolve(invokedPath)) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'eval run crashed');
    process.exit(1);
  });
}
