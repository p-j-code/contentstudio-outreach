/**
 * Smoke test for per-lead enrichment budget guard.
 * Pure logic only — no DB, no API keys needed.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/lead-budget.test.mjs
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { budgetOk } from '../../dist/enrichment/budget.js';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

// ── budgetOk: disabled (cap <= 0) ───────────────────────────────────────────
console.log('\n=== disabled state (cap <= 0) ===\n');
check(budgetOk(3999, 0, 0),  'cap=0 always ok (unlimited)');
check(budgetOk(3999, -1, 3), 'cap=-1 always ok (unlimited)');

// ── budgetOk: no estimate (backwards-compat) ────────────────────────────────
console.log('\n=== no estimate (backwards-compat) ===\n');
check(budgetOk(0, 5, 0),   'spent=0, cap=5, est=0 → ok');
check(budgetOk(4.9, 5, 0), 'spent=4.9, cap=5, est=0 → ok');
check(!budgetOk(5, 5, 0),  'spent=5, cap=5, est=0 → NOT ok (at boundary)');
check(!budgetOk(6, 5, 0),  'spent=6, cap=5, est=0 → NOT ok (over)');

// ── budgetOk: with estimated cost ───────────────────────────────────────────
console.log('\n=== with estimated cost ===\n');
// spent=0, estimate=3, cap=5 → 0+3=3 < 5 → ok (first call should proceed)
check(budgetOk(0, 5, 3), 'spent=0 + est=3 < cap=5 → ok (first call passes)');
// spent=3, estimate=3, cap=5 → 3+3=6 >= 5 → NOT ok
check(!budgetOk(3, 5, 3), 'spent=3 + est=3 >= cap=5 → NOT ok');
// spent=0, estimate=6, cap=5 → 0+6=6 >= 5 → NOT ok (estimate alone exceeds cap)
check(!budgetOk(0, 5, 6), 'est=6 alone exceeds cap=5 → NOT ok');
// boundary: spent=0, estimate=5, cap=5 → 0+5=5 >= 5 → NOT ok (exclusive)
check(!budgetOk(0, 5, 5), 'spent=0 + est=5 = cap=5 → NOT ok (boundary exclusive)');
// first call ok; second concurrent call (both read spent=0) bounded
check(budgetOk(0, 5, 3),  'concurrent call 1: 0+3<5 → ok');
check(budgetOk(0, 5, 3),  'concurrent call 2: 0+3<5 → ok (bounded overshoot; not 3× cap)');

// ── Summary ─────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ per-lead budget logic correct.');
