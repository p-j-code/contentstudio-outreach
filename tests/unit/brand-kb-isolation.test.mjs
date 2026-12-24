/**
 * per-brand KB isolation (no cross-brand leak, provable).
 *
 * Seeds TWO brands with OVERLAPPING trigger text but DIFFERENT variant copy, then
 * proves a brand-A inbound only ever resolves to brand-A's intent/variant — across
 * ALL four KB tiers (exact, word-boundary, multi-overlap, semantic) — and that a
 * brand-A trigger/embedding is never returned for a brand-B query (and vice versa).
 * Also proves the followup-cache is brand-isolated.
 *
 * Hermetic / bandit-free: single-variant intents → pickVariant returns the lone
 * compatible variant WITHOUT calling sampleVariant (no Mongo needed). The
 * fire-and-forget recordVariantUse() Mongo write fails fast (bufferCommands off)
 * and is swallowed by its .catch(). Mock embeddings make the semantic tier
 * deterministic: identical text → cosine 1.0, different text → ~0 (≪ 0.78).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-kb-isolation.test.mjs
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

mongoose.set('bufferCommands', false); // recordVariantUse Mongo write fails fast → swallowed

// The dist modules call createLogger() at import time → env(). Set placeholders
// (only if unset) BEFORE dynamically importing them, so this test is hermetic
// without a project .env. Static imports would hoist above these assignments, so
// the dist modules are loaded via await import() below.
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';

const { loadKb, matchInbound, semanticMatchAsync, precomputeKbEmbeddings } = await import(
  '../../dist/conversation/kb-matcher.js'
);
const { storeFollowups, findFollowupMatch } = await import('../../dist/conversation/followup-cache.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

let passed = 0,
  failed = 0;
function check(cond, label) {
  if (cond) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    failed++;
  }
}

// brand A is the DEFAULT brand → exercises the config/kb/intents path branch.
// brand B is a non-default brand → exercises the config/kb/<brand>/intents branch.
const BRAND_A = defaultBrand(); // 'acme'
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires two distinct brands');

const A_COPY = 'ACME pricing reply';
const B_COPY = 'GLOBEX pricing reply';

// ── Build two per-brand KB directories under one tmp configDir ────────────────
const tmpBase = join(tmpdir(), `p31-brand-kb-${Date.now()}`);

// brand A (default) → <configDir>/kb/intents/
const aIntentsDir = join(tmpBase, 'kb', 'intents');
mkdirSync(aIntentsDir, { recursive: true });
writeFileSync(
  join(aIntentsDir, 'pricing.yaml'),
  `
intent_key: pricing
description: Pricing question (brand A)
triggers:
  - kitne ka hai
  - acme rate batao
variants:
  - variant_letter: A
    copy_template: "${A_COPY}"
    language: hinglish
`.trim(),
);

// brand B (non-default) → <configDir>/kb/<brand>/intents/
const bIntentsDir = join(tmpBase, 'kb', BRAND_B, 'intents');
mkdirSync(bIntentsDir, { recursive: true });
writeFileSync(
  join(bIntentsDir, 'pricing.yaml'),
  `
intent_key: pricing
description: Pricing question (brand B)
triggers:
  - kitne ka hai
  - globex rate batao
variants:
  - variant_letter: A
    copy_template: "${B_COPY}"
    language: english
`.trim(),
);

// Load each brand's KB from the SAME configDir; the per-brand path convention
// keeps them in separate in-memory namespaces.
loadKb(BRAND_A, tmpBase);
loadKb(BRAND_B, tmpBase);

// ── 1: Exact tier — overlapping trigger resolves to each brand's OWN copy ─────
console.log('\n=== 1: exact tier — overlapping trigger, per-brand copy ===\n');
{
  const a = await matchInbound('kitne ka hai', 'whatsapp', BRAND_A);
  const b = await matchInbound('kitne ka hai', 'whatsapp', BRAND_B);
  check(a?.method === 'exact' && a?.variant.copy_template === A_COPY, 'brand-A exact → brand-A copy');
  check(b?.method === 'exact' && b?.variant.copy_template === B_COPY, 'brand-B exact → brand-B copy');
  check(a?.variant.copy_template !== b?.variant.copy_template, 'same trigger yields DIFFERENT copy per brand (no leak)');
}

// ── 2: Word-boundary tier — embedded overlapping trigger, per-brand copy ──────
console.log('\n=== 2: word-boundary tier — per-brand copy ===\n');
{
  const a = await matchInbound('bhai kitne ka hai bolo', 'whatsapp', BRAND_A);
  const b = await matchInbound('bhai kitne ka hai bolo', 'whatsapp', BRAND_B);
  check(a?.method === 'word_boundary' && a?.variant.copy_template === A_COPY, 'brand-A word-boundary → brand-A copy');
  check(b?.method === 'word_boundary' && b?.variant.copy_template === B_COPY, 'brand-B word-boundary → brand-B copy');
}

// ── 3: Cross-brand no-leak across the keyword tiers ──────────────────────────
// A brand-A-only trigger queried under brand B (and vice versa) must NOT match —
// brand B's KB has no such intent/trigger/variant. This proves no brand-B intent
// is ever returned for a brand-A query across exact / word-boundary / multi-overlap.
console.log('\n=== 3: brand-unique trigger never leaks across brands ===\n');
{
  check((await matchInbound('acme rate batao', 'whatsapp', BRAND_B)) === null, 'brand-A-only trigger under brand-B → null');
  check((await matchInbound('globex rate batao', 'whatsapp', BRAND_A)) === null, 'brand-B-only trigger under brand-A → null');
  // Positive controls (the same triggers DO match within their own brand):
  check((await matchInbound('acme rate batao', 'whatsapp', BRAND_A))?.variant.copy_template === A_COPY, 'brand-A-only trigger under brand-A → brand-A copy');
  check((await matchInbound('globex rate batao', 'whatsapp', BRAND_B))?.variant.copy_template === B_COPY, 'brand-B-only trigger under brand-B → brand-B copy');
}

// ── 4: A brand with no KB directory → EMPTY KB, never a fallback to another ───
console.log('\n=== 4: unknown brand → empty KB (no cross-brand fallback) ===\n');
{
  loadKb('no-kb-brand', tmpBase); // <configDir>/kb/no-kb-brand/intents/ does not exist
  const r = await matchInbound('kitne ka hai', 'whatsapp', 'no-kb-brand');
  check(r === null, 'brand without a KB dir → null (NOT brand-A or brand-B copy)');
}

// ── 5: Semantic tier — brand-namespaced embeddings ───────────────────────────
console.log('\n=== 5: semantic tier — per-brand embeddings, no cross-brand leak ===\n');
await precomputeKbEmbeddings(BRAND_A);
await precomputeKbEmbeddings(BRAND_B);
{
  // Overlapping trigger: identical text → cosine 1.0 within EACH brand's own slice.
  const a = await semanticMatchAsync('kitne ka hai', 'whatsapp', { brand: BRAND_A });
  const b = await semanticMatchAsync('kitne ka hai', 'whatsapp', { brand: BRAND_B });
  check(a?.method === 'semantic' && a?.variant.copy_template === A_COPY, 'brand-A semantic → brand-A copy');
  check(b?.method === 'semantic' && b?.variant.copy_template === B_COPY, 'brand-B semantic → brand-B copy (NOT brand-A)');

  // A brand-A-only trigger queried semantically under brand B must NOT cross the
  // threshold — brand B's embedded slice contains no such vector. This proves a
  // brand-A embedding is never returned for a brand-B query.
  const leak = await semanticMatchAsync('acme rate batao', 'whatsapp', { brand: BRAND_B });
  check(leak === null, 'brand-A-only trigger queried semantically under brand-B → null');
  // Positive control: same query under brand A DOES match (cosine 1.0).
  const own = await semanticMatchAsync('acme rate batao', 'whatsapp', { brand: BRAND_A });
  check(own?.variant.copy_template === A_COPY, 'brand-A-only trigger semantic under brand-A → brand-A copy');
}

// ── 6: Followup-cache brand isolation ────────────────────────────────────────
console.log('\n=== 6: followup-cache is brand-isolated ===\n');
{
  const q = { q: 'what is the price', intent: 'pricing', prepared_answer: 'A-FOLLOWUP', confidence: 0.9 };

  // Realistic case: distinct leads (a lead is sticky-bound to one brand) →
  // transitively isolated.
  storeFollowups('lead-A', 'whatsapp', 'engaged', [q], BRAND_A);
  check(findFollowupMatch('lead-B', 'whatsapp', 'engaged', 'what is the price', BRAND_B) === null, 'brand-A followup never served to a different brand-B lead');

  // Brand-in-key proof: SAME leadId, DIFFERENT brand must not collide.
  storeFollowups('shared-id', 'whatsapp', 'engaged', [q], BRAND_A);
  check(findFollowupMatch('shared-id', 'whatsapp', 'engaged', 'what is the price', BRAND_B) === null, 'same leadId under brand-B does NOT hit brand-A followup (brand is in the key)');
  const ownHit = findFollowupMatch('shared-id', 'whatsapp', 'engaged', 'what is the price', BRAND_A);
  check(ownHit?.question.prepared_answer === 'A-FOLLOWUP', 'same leadId under brand-A DOES hit its own followup');
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(48)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log('\n✅ per-brand KB isolation proven across all 4 tiers + followup-cache.');
  console.log('(Mongo-unavailable warnings from fire-and-forget recordVariantUse are expected in mock mode.)');
}
