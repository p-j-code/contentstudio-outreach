/**
 * per-brand config plumbing.
 *
 * Proves `config().forBrand(brand)` layers `base ∘ env ∘ brand` and that the
 * brand is threaded into the PURE hot-path helpers — `resolveApprovalMode`,
 * `intentToApprovalStage`, `resolveProvider` — not merely the accessor.
 *
 * Non-vacuous by construction: two brands with different approval/provider
 * overlays resolve to DIFFERENT values through the same process-wide singleton,
 * and a no-overlay brand matches base. Each helper assertion would FAIL if the
 * helper read the bare global `config()` instead of the brand view (a global
 * read makes every brand return the same base value).
 *
 * Pure test — config() only, no Mongo, no dispatch. Brand overlays are injected
 * via the `__setBrandOverlayForTest` seam, so nothing is written to config/.
 */

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand_config';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function notEqual(label, a, b) {
  if (a !== b) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: both sides are ${JSON.stringify(a)} (expected them to differ)`);
    fail++;
  }
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { resolveApprovalMode, intentToApprovalStage } = await import('../../dist/conversation/orchestrator.js');
const { aiClient } = await import('../../dist/conversation/ai-client.js');

// Two brands with distinct overlays + one brand with no overlay at all.
const BRAND_A = 'brandcfg-alpha';
const BRAND_B = 'brandcfg-bravo';
const BRAND_BASE = 'brandcfg-nooverlay';

// Inject overlays WITHOUT touching config/ (the seam clears any memoized view).
// Brand A: pricing_question→auto, a brand-only stage, planner→gemini (google).
// Brand B: pricing_question→review (=base), planner→gpt-4o-mini (openai).
config().__setBrandOverlayForTest(BRAND_A, {
  agent: { ai: { models: { planner: 'gemini-2.0-flash' } } },
  approval_matrix: {
    approval_matrix: {
      pricing_question: { mode: 'auto' },
      custom_brand_stage: { mode: 'auto' },
    },
  },
});
config().__setBrandOverlayForTest(BRAND_B, {
  agent: { ai: { models: { planner: 'gpt-4o-mini' } } },
  approval_matrix: { approval_matrix: { pricing_question: { mode: 'review' } } },
});

// ============================================================
// Section 1 — forBrand view layering (base ∘ env ∘ brand; no-overlay = base)
// ============================================================
console.log('\nSection 1 — forBrand view layering');

// No-overlay brand returns the base objects BY REFERENCE → provably identical.
ok('no-overlay brand: agent === base agent (same ref)', config().forBrand(BRAND_BASE).agent === config().agent, true);
ok('no-overlay brand: approvalMatrix === base approvalMatrix (same ref)', config().forBrand(BRAND_BASE).approvalMatrix === config().approvalMatrix, true);
ok('defaultBrand() (acme) also has no overlay → base agent', config().forBrand(defaultBrand()).agent === config().agent, true);

// Brand overlay overrides only its diffed keys.
ok('brand A: ai.models.planner overridden', config().forBrand(BRAND_A).agent.ai.models.planner, 'gemini-2.0-flash');
ok('brand A: pricing_question.mode overridden', config().forBrand(BRAND_A).approvalMatrix.approval_matrix.pricing_question.mode, 'auto');

// Thin-diff inheritance: a key the brand did NOT override equals base.
ok(
  'brand A inherits non-overridden ai.cost_ceiling from base/env',
  config().forBrand(BRAND_A).agent.ai.cost_ceiling_inr_per_day,
  config().agent.ai.cost_ceiling_inr_per_day,
);

// The overlay must NOT mutate the base config objects.
ok('base agent.ai.models.planner untouched (no base mutation)', config().agent.ai.models.planner, undefined);
ok('base pricing_question.mode untouched (no base mutation)', config().approvalMatrix.approval_matrix.pricing_question.mode, 'review');

// ============================================================
// Section 2 — resolveApprovalMode threaded into the pure helper (non-vacuous)
// ============================================================
console.log('\nSection 2 — resolveApprovalMode reads the brand view');

// Minimal DraftRouting: no plan (→ not low-confidence), deal_weight 0 (→ not
// high-value). With shadow_mode=false (local env) the matrix mode wins.
const r = { lead: { deal_weight: 0 }, plan: undefined };

const modeBase = resolveApprovalMode('pricing_question', r, BRAND_BASE);
const modeA = resolveApprovalMode('pricing_question', r, BRAND_A);
const modeB = resolveApprovalMode('pricing_question', r, BRAND_B);

ok('brand A → pricing_question resolves to auto (FAILS if bare global read)', modeA, 'auto');
ok('brand B → pricing_question resolves to review', modeB, 'review');
ok('no-overlay brand → matches base (review)', modeBase, 'review');
notEqual('brand A and base resolve to DIFFERENT modes (proves threading)', modeA, modeBase);

// AC3 mechanism: with no explicit brand arg, the brand falls back to r.lead.brand.
const modeFromLead = resolveApprovalMode('pricing_question', { lead: { deal_weight: 0, brand: BRAND_A } });
ok('brand sourced from r.lead.brand when arg omitted → auto', modeFromLead, 'auto');

// ============================================================
// Section 3 — resolveProvider threaded into the pure helper (non-vacuous)
// ============================================================
console.log('\nSection 3 — resolveProvider reads the brand view');

const provBase = aiClient().__resolveProviderForTest('planner', undefined, BRAND_BASE);
const provA = aiClient().__resolveProviderForTest('planner', undefined, BRAND_A);
const provB = aiClient().__resolveProviderForTest('planner', undefined, BRAND_B);

ok('brand A → planner provider is google (FAILS if bare global read)', provA.provider, 'google');
ok('brand A → planner model is gemini-2.0-flash', provA.model, 'gemini-2.0-flash');
ok('brand B → planner provider is openai', provB.provider, 'openai');
ok('brand B → planner model is gpt-4o-mini', provB.model, 'gpt-4o-mini');
// base: no per-brand planner; falls back to conversation model → anthropic.
ok('no-overlay brand → planner provider is base (anthropic)', provBase.provider, 'anthropic');
notEqual('brand A and base resolve to DIFFERENT models (proves threading)', provA.model, provBase.model);
notEqual('brand A and brand B resolve to DIFFERENT models', provA.model, provB.model);

// ============================================================
// Section 4 — intentToApprovalStage threaded into the pure helper (non-vacuous)
// ============================================================
console.log('\nSection 4 — intentToApprovalStage reads the brand view');

// Brand A has a brand-only matrix stage; base does not. A bare-global read would
// not see it and would fall through to the cold-default ('first_touch_cold').
ok('brand A: brand-only stage is recognized (FAILS if bare global read)', intentToApprovalStage('custom_brand_stage', 'cold', undefined, BRAND_A), 'custom_brand_stage');
ok('no-overlay brand: brand-only stage falls through to cold default', intentToApprovalStage('custom_brand_stage', 'cold', undefined, BRAND_BASE), 'first_touch_cold');
// Sanity: a shared stage still maps the same way under any brand.
ok('shared stage maps identically under brand A', intentToApprovalStage('pricing_question', 'cold', undefined, BRAND_A), 'pricing_question');

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log('\n✅ per-brand config resolves through forBrand into the three hot-path helpers.');
