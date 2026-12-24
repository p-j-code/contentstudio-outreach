/**
 * Smoke test for signalPerformance cold-start guard.
 * Pure logic only — no DB needed.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/signal-performance.test.mjs
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { buildLift } from '../../dist/enrichment/signal-performance.js';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

const advanced = (l) => ['engaged', 'demo_booked', 'won'].includes(l.pipeline_stage ?? '');

// ── Cold-start: baseRate === 0, no leads advanced ────────────────────────────
console.log('\n=== cold-start (baseRate=0) ===\n');

// 20 leads with the signal, none advanced, minSample=10 → previously 'decrease', now 'insufficient_data'
{
  const withSig = Array.from({ length: 20 }, () => ({ pipeline_stage: 'new' }));
  const r = buildLift('has_website', withSig, advanced, 0, 10);
  check(r.recommendation === 'insufficient_data',
    `baseRate=0, leads_with=20 >= minSample=10 → insufficient_data (was 'decrease')`);
  check(r.lift === 0, 'lift=0 when baseRate=0');
}

// leads_with=5, under minSample — should still be insufficient_data (unchanged path)
{
  const withSig = Array.from({ length: 5 }, () => ({ pipeline_stage: 'new' }));
  const r = buildLift('ig_active', withSig, advanced, 0, 10);
  check(r.recommendation === 'insufficient_data',
    'baseRate=0, leads_with=5 < minSample=10 → insufficient_data (unchanged)');
}

// Every boolean signal name: none should emit 'decrease' with baseRate=0
{
  const SIGNALS = [
    'has_website', 'ig_active', 'celebration_focus', 'festival_campaigns',
    'wholesale_only_hint', 'online_only_hint', 'non_bakery_primary_hint', 'contactable',
    'detected_pains_present', 'web_research_present',
  ];
  const withSig = Array.from({ length: 20 }, () => ({ pipeline_stage: 'prospecting' }));
  const anyDecrease = SIGNALS.some((sig) => {
    const r = buildLift(sig, withSig, advanced, 0, 10);
    return r.recommendation === 'decrease';
  });
  check(!anyDecrease, 'no signal gets recommendation="decrease" when baseRate=0 and leads_with>=minSample');
}

// ── Normal operation: baseRate > 0 ───────────────────────────────────────────
console.log('\n=== normal operation (baseRate > 0) ===\n');

// All 20 leads with signal advanced; base rate 0.1 → lift = (1.0 / 0.1) = 10 → 'increase'
{
  const withSig = Array.from({ length: 20 }, () => ({ pipeline_stage: 'engaged' }));
  const r = buildLift('has_website', withSig, advanced, 0.1, 10);
  check(r.recommendation === 'increase',
    'lift=10 (all advanced, baseRate=0.1) → increase');
  check(r.rate_with === 1, 'rate_with=1 when all leads advanced');
}

// 0 of 20 leads with signal advanced; base rate 0.5 → lift = 0 / 0.5 = 0 → 'decrease'
{
  const withSig = Array.from({ length: 20 }, () => ({ pipeline_stage: 'new' }));
  const r = buildLift('wholesale_only_hint', withSig, advanced, 0.5, 10);
  check(r.recommendation === 'decrease',
    'lift=0 (none advanced, baseRate=0.5) → decrease (normal behavior preserved)');
}

// Neutral signal: lift ~1 → 'keep'
{
  const withSig = Array.from({ length: 20 }, (_, i) => ({
    pipeline_stage: i < 10 ? 'engaged' : 'new', // 50% advanced
  }));
  const r = buildLift('contactable', withSig, advanced, 0.5, 10);
  // rate_with = 0.5, baseRate = 0.5, lift = 1.0 → keep
  check(r.recommendation === 'keep',
    'lift=1.0 (signal same as base rate) → keep');
}

// Under minSample even with baseRate > 0
{
  const withSig = [{ pipeline_stage: 'engaged' }]; // only 1 lead
  const r = buildLift('ig_active', withSig, advanced, 0.5, 10);
  check(r.recommendation === 'insufficient_data',
    'leads_with=1 < minSample=10 with baseRate>0 → insufficient_data (unchanged)');
}

// ── Boundary: baseRate exactly 0 vs small positive ──────────────────────────
console.log('\n=== boundary: baseRate near zero ===\n');

{
  // baseRate just above 0 (one lead advanced out of 1000) → normal path
  const withSig = Array.from({ length: 20 }, () => ({ pipeline_stage: 'new' }));
  const r = buildLift('festival_campaigns', withSig, advanced, 0.001, 10);
  // lift = 0/0.001 = 0 → decrease
  check(r.recommendation === 'decrease',
    'baseRate=0.001 (>0) → normal decrease path still applies');
}

{
  // baseRate exactly 0 → insufficient_data even with lots of samples
  const withSig = Array.from({ length: 100 }, () => ({ pipeline_stage: 'new' }));
  const r = buildLift('festival_campaigns', withSig, advanced, 0, 10);
  check(r.recommendation === 'insufficient_data',
    'baseRate=0 with leads_with=100 → insufficient_data');
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ signalPerformance cold-start guard correct.');
