import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// AI-quality spine: grounding-check + price-guard.
// Usage: tsc && node tests/unit/grounding-price-guard.test.mjs
// Pure logic + mock-mode AI client. No MongoDB/Redis/API keys needed.
// (The mock AiCallLog write is fire-and-forget and abandoned at process.exit.)

import assert from 'node:assert/strict';

const {
  evaluateDraftSafety,
  forcedReviewMode,
  buildHallucinationAlert,
  crossCheckClaims,
  parseClaims,
} = await import('../../dist/conversation/grounding-check.js');
const { runPriceGuard } = await import('../../dist/conversation/price-guard.js');
const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');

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

// Hermetic grounding corpus — the docs the planner was grounded on. Distinct
// from anything a fabricated claim would mention.
const CORPUS = [
  'Acme the product covers billing, inventory, and supplier payments for Indian bakers. ' +
    'Online Store, Web Store, Content Studio and Billing are the other modules.',
];
const TIERS = { starter: 1999, growth: 3999, scale: 7999 };

console.log('\nTest 1 — a draft with a fabricated feature is flagged + forced to review (mock mode)');
await test('fabricated feature → flagged, unsupported claim, auto→review', async () => {
  const body =
    'Acme includes a built-in cryptocurrency trading exchange with blockchain settlement for flour.';
  const res = await evaluateDraftSafety({
    body,
    brand: 'acme',
    source: 'ai',
    grounding_sources: CORPUS,
    include_kb_corpus: false,
  });
  assert.equal(res.flagged, true, 'flagged');
  assert.ok(res.unsupported_claims.length >= 1, 'at least one unsupported claim');
  assert.ok(res.flag_count >= 1, 'flag_count set');
  // The gate downgrades an auto draft to review — never a silent hard-block.
  assert.equal(forcedReviewMode('auto', res), 'review');
});

console.log('\nTest 2 — a draft quoting a wrong price is flagged + forced to review');
await test('wrong price (₹7,777 for Starter) → price mismatch, auto→review', async () => {
  // source 'ai' + no explicit tiers → exercises the real config pricing_tiers wiring.
  const res = await evaluateDraftSafety({
    body: 'Humara Starter tier abhi sirf ₹7,777/mo pe milega — best deal!',
    brand: 'acme',
    source: 'ai',
    grounding_sources: CORPUS,
    include_kb_corpus: false,
  });
  assert.equal(res.flagged, true, 'flagged');
  assert.ok(res.price_mismatches.length >= 1, 'at least one price mismatch');
  assert.equal(forcedReviewMode('auto', res), 'review');
});

console.log('\nTest 3 — a grounded, correctly-priced draft passes through untouched');
await test('grounded feature + correct ₹1,999 Starter price → not flagged, mode unchanged', async () => {
  const body =
    'Acme the product handles billing and inventory for bakers. Starter tier ₹1,999/mo se start hota hai.';
  const res = await evaluateDraftSafety({
    body,
    brand: 'acme',
    source: 'ai',
    grounding_sources: CORPUS,
    include_kb_corpus: false,
  });
  assert.equal(res.flagged, false, 'not flagged');
  assert.equal(res.unsupported_claims.length, 0, 'no unsupported claims');
  assert.equal(res.price_mismatches.length, 0, 'no price mismatches');
  assert.equal(forcedReviewMode('auto', res), 'auto', 'auto stays auto');
});

console.log('\nTest 4 — price-guard runs on non-AI (vetted) drafts too, without a Haiku call');
await test('KB-sourced draft with a stale price is still price-checked (ai_cost stays 0)', async () => {
  const res = await evaluateDraftSafety({
    body: 'Growth plan ₹12,345/mo ho gaya hai.',
    brand: 'acme',
    source: 'kb',
    grounding_sources: [],
    include_kb_corpus: false,
  });
  assert.equal(res.flagged, true, 'flagged on price');
  assert.ok(res.price_mismatches.length >= 1, 'price mismatch caught');
  assert.equal(res.ai_cost_inr, 0, 'no Haiku call for a vetted KB draft → ₹0');
  assert.equal(res.claims_checked, 0, 'no claims grounding-checked for KB source');
});

console.log('\nTest 5 — price-guard: correct prices pass, wrong prices flag, value-framing ₹ ignored');
await test('runPriceGuard deterministic behaviour (explicit tiers)', () => {
  assert.equal(
    runPriceGuard('Starter ₹1,999, Growth ₹3,999, Scale ₹7,999, Enterprise custom', 'acme', TIERS).length,
    0,
    'all-correct tier list passes',
  );
  assert.ok(
    runPriceGuard('Starter tier is ₹7,777/mo', 'acme', TIERS).length >= 1,
    'wrong Starter monthly price flagged',
  );
  assert.equal(
    runPriceGuard('₹500 per order ka time bachta hai. 14 din free trial.', 'acme', TIERS).length,
    0,
    'value-framing ₹500 per order + "14 din" are NOT pricing claims',
  );
  assert.equal(runPriceGuard('anything', 'acme', {}).length, 0, 'no tiers configured → no-op');
});

console.log('\nTest 6 — the mock ai-client backs a deterministic grounding_extraction task');
await test('mock grounding_extraction returns claims[] at ~₹0.05', () => {
  const r = mockCall({
    task: 'grounding_extraction',
    system: 's',
    user: 'Acme has billing. Inventory bhi manage karta hai.',
    lead_id: 'x',
  });
  const parsed = JSON.parse(r.text);
  assert.ok(Array.isArray(parsed.claims) && parsed.claims.length >= 1, 'claims extracted');
  assert.ok(r.cost_inr > 0 && r.cost_inr < 0.1, `~₹0.05 Haiku cost (got ₹${r.cost_inr.toFixed(3)})`);
  assert.equal(r.model, 'mock-claude-haiku');
});

console.log('\nTest 7 — crossCheckClaims: currency claims skipped, thin claims pass, empty corpus flags');
await test('token-overlap grounding heuristic edge cases', () => {
  // Price-bearing claim skipped (price-guard owns it) even with empty corpus.
  assert.equal(crossCheckClaims(['Starter tier costs ₹1,999/mo'], '').unsupported.length, 0);
  // Thin claim (too few salient tokens) is not fact-checked.
  assert.equal(crossCheckClaims(['Sure thing'], '').unsupported.length, 0);
  // A real factual claim with no corpus at all is unsupported (forces review).
  assert.equal(crossCheckClaims(['Acme supports native batch expiry tracking'], '').unsupported.length, 1);
});

console.log('\nTest 8 — parseClaims tolerates fences / prose / garbage without throwing');
await test('robust extraction-response parsing', () => {
  assert.equal(parseClaims('```json\n{"claims":["a real claim here"]}\n```').length, 1);
  assert.equal(parseClaims('Here you go: {"claims":["x claim","y claim"]} done').length, 2);
  assert.equal(parseClaims('["bare array claim"]').length, 1);
  assert.equal(parseClaims('total garbage, not json').length, 0);
  assert.equal(parseClaims(undefined).length, 0);
});

console.log('\nTest 9 — buildHallucinationAlert renders escaped, actionable operator text');
await test('alert text carries lead, both flag sections, and the review CTA (escaped)', () => {
  const txt = buildHallucinationAlert('Anu*Bakery', 'AI:pricing_question', {
    unsupported_claims: ['Acme has a crypto exchange'],
    price_mismatches: ['Starter quoted as ₹7,777 but the configured price is ₹1,999'],
  });
  assert.ok(txt.includes('grounding'), 'mentions grounding');
  assert.ok(/review/i.test(txt), 'mentions review');
  assert.ok(txt.includes('Unsupported claims'), 'lists unsupported claims');
  assert.ok(txt.includes('Price mismatch'), 'lists price mismatch');
  assert.ok(txt.includes('Anu'), 'includes lead business name');
  assert.ok(!txt.includes('Anu*Bakery'), 'the raw unescaped * is not present');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
// Force-exit: the mock AiCallLog write is a fire-and-forget Mongoose op with no
// live connection; abandoning it here avoids a buffer-timeout hang on exit.
process.exit(failed > 0 ? 1 : 0);
