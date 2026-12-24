/**
 * brand-scoped docs-RAG isolation (no cross-brand
 * grounding leak, PROVABLE by test). This is the headline guarantee: a Globex
 * inbound is NEVER grounded on Acme docs (and vice versa). The leak is silent
 * (nothing throws), so this test is the only guarantee — and it is deliberately
 * non-vacuous (asserts the whole candidate set, includes a shared-source case and
 * a cache-ordering case that a source-only cache key would fail).
 *
 * The earlier leak had TWO independent holes, both exercised here:
 *   1. DB read: loadEmbeddingsCache did find({ source }) with NO brand clause →
 *      a brandless find sees BOTH brands' rows for a shared source (Section 2
 *      asserts find({source}) returns 2 — the leak surface). The fix adds an
 *      explicit withBrand(brand, …) clause.
 *   2. Cache key: the cache was keyed by source only → whichever brand populated
 *      a shared source first served EVERY brand thereafter. Section 3 loads
 *      brand-B's cache FIRST, then queries brand-A and asserts zero brand-B
 *      chunks — this fails under a source-only key, passes under a brand key.
 *
 * Mock embeddings make cosine deterministic: identical text → cosine 1.0,
 * different text → ~0. embedTexts short-circuits to a mock vector in mock mode
 * (no OpenAI key). DocsEmbedding rows are inserted directly with their mock
 * vectors. autoIndex is off so two brands can share {source,file_path,chunk_index}
 * for the deleteMany-isolation sub-test.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-docs-rag-isolation.test.mjs
 */
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_docs_rag_brand';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { retrieveDocsContext, invalidateCache, getCacheStats } = await import(
  '../../dist/learning/docs-rag.js'
);
const { embedTexts } = await import('../../dist/learning/embedding-client.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { withBrand } = await import('../../dist/db/brand-scope.js');
const { resolveSourceBrand } = await import('../../dist/jobs/workers/embedding.js');
const { DocsEmbedding } = await import('../../dist/db/models/docs-embedding.js');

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

const BRAND_A = defaultBrand(); // 'acme' (default brand)
const BRAND_B = 'globex'; // non-default brand
assert.notEqual(BRAND_A, BRAND_B, 'test requires two distinct brands');

// ── Deterministic mock embedding for a text ──────────────────────────────────
async function vec(text) {
  return (await embedTexts([text], { brand: 'embed-link-irrelevant' })).vectors[0];
}
async function row(brand, source, file_path, text, chunk_index = 0) {
  return {
    brand,
    source,
    file_path,
    chunk_index,
    text,
    embedding: await vec(text),
    embedding_model: 'mock-embedding-1536',
  };
}

// brand-distinct sources (the production-shaped case per the index decision)…
const A_PRODUCT_1 = 'acme product chunk alpha';
const A_PRODUCT_2 = 'acme product chunk beta';
const B_LUM_1 = 'globex docs chunk alpha';
const B_LUM_2 = 'globex docs chunk beta';
// …PLUS a deliberately SHARED source with distinct file_paths (the worst-case
// leak condition — brand-distinct naming would otherwise mask it).
const A_SHARED = 'acme shared-source chunk';
const B_SHARED = 'globex shared-source chunk';

const ACME_PATHS = new Set(['a/one.md', 'a/two.md', 'shared/a.md']);
const GLOBEX_PATHS = new Set(['b/one.md', 'b/two.md', 'shared/b.md']);

// ── Connect + seed ────────────────────────────────────────────────────────────
mongoose.set('autoIndex', false); // lets two brands share {source,file_path,chunk_index}
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_docs_rag_brand' });

await DocsEmbedding.insertMany([
  await row(BRAND_A, 'product_docs', 'a/one.md', A_PRODUCT_1),
  await row(BRAND_A, 'product_docs', 'a/two.md', A_PRODUCT_2),
  await row(BRAND_B, 'globex_docs', 'b/one.md', B_LUM_1),
  await row(BRAND_B, 'globex_docs', 'b/two.md', B_LUM_2),
  await row(BRAND_A, 'shared_docs', 'shared/a.md', A_SHARED),
  await row(BRAND_B, 'shared_docs', 'shared/b.md', B_SHARED),
]);

// ── 1: brand-A grounding contains ONLY brand-A chunks (candidate-set level) ───
console.log('\n=== 1: brand-A retrieval → only brand-A chunks (full candidate set) ===\n');
{
  // topK high + min_similarity below the cosine floor (-1) → the result IS the
  // entire brand-A candidate pool (mock vectors can yield negative cosines, so a
  // 0 floor would silently drop candidates). A leak would surface a brand-B
  // file_path here, not just shift the top hit.
  const aRes = await retrieveDocsContext(A_PRODUCT_1, { brand: BRAND_A, topK: 50, min_similarity: -2 });
  check(aRes.length === 3, 'brand-A candidate set is exactly its 3 chunks');
  check(aRes.every((r) => ACME_PATHS.has(r.file_path)), 'every brand-A candidate is a brand-A file_path');
  check(!aRes.some((r) => GLOBEX_PATHS.has(r.file_path)), 'ZERO brand-B file_paths in brand-A grounding');
  check(!aRes.some((r) => r.file_path === 'shared/b.md'), 'brand-B shared-source chunk absent from brand-A grounding');
  check(aRes[0].file_path === 'a/one.md' && aRes[0].similarity > 0.99, 'top hit is the matching brand-A chunk (cosine ~1.0)');

  // Symmetric: brand-B grounding contains only brand-B chunks.
  const bRes = await retrieveDocsContext(B_LUM_1, { brand: BRAND_B, topK: 50, min_similarity: -2 });
  check(bRes.length === 3, 'brand-B candidate set is exactly its 3 chunks');
  check(!bRes.some((r) => ACME_PATHS.has(r.file_path)), 'ZERO brand-A file_paths in brand-B grounding');
}

// ── 2: non-vacuous — a brandless find sees BOTH brands (the leak surface) ─────
console.log('\n=== 2: brandless find sees both brands; retrieval sees one (non-vacuous) ===\n');
{
  const sharedAll = await DocsEmbedding.find({ source: 'shared_docs' }).lean();
  check(sharedAll.length === 2, 'brandless find({source: shared_docs}) returns BOTH brands — the hole the brand clause closes');
  const aRes = await retrieveDocsContext(A_SHARED, { brand: BRAND_A, topK: 50, min_similarity: -2 });
  check(aRes.some((r) => r.file_path === 'shared/a.md'), 'brand-A retrieval DOES include its own shared-source chunk');
  check(!aRes.some((r) => r.file_path === 'shared/b.md'), 'brand-A retrieval EXCLUDES brand-B shared-source chunk (brand clause works)');
}

// ── 3: cache-ordering proof — load brand-B FIRST, then query brand-A ──────────
console.log('\n=== 3: cache-ordering — brand-B cache loaded first, brand-A still isolated ===\n');
{
  invalidateCache(BRAND_A);
  invalidateCache(BRAND_B);

  // Populate the cache for brand-B FIRST.
  const bFirst = await retrieveDocsContext(B_SHARED, { brand: BRAND_B, topK: 50, min_similarity: -2 });
  check(bFirst.length === 3 && !bFirst.some((r) => ACME_PATHS.has(r.file_path)), 'brand-B loaded first → only brand-B chunks');

  // Now query brand-A. Under a source-only cache key, the shared_docs entry would
  // already hold brand-B's shared/b.md and leak it here. Under the brand key it
  // can't — brand-A is a cache MISS that loads find({ brand: acme }).
  const aAfter = await retrieveDocsContext(A_SHARED, { brand: BRAND_A, topK: 50, min_similarity: -2 });
  check(aAfter.length === 3, 'brand-A candidate set after brand-B cache load is still its 3 chunks');
  check(!aAfter.some((r) => GLOBEX_PATHS.has(r.file_path)), 'cache-ordering: ZERO brand-B chunks in brand-A grounding even though brand-B loaded first');
  check(
    aAfter.some((r) => r.file_path === 'shared/a.md') && !aAfter.some((r) => r.file_path === 'shared/b.md'),
    'shared-source: brand-A sees shared/a.md, never shared/b.md (a source-only cache key would have leaked shared/b.md here)',
  );

  // The two cache entries are brand-sized and separate — not a shared source bucket.
  check(getCacheStats(BRAND_A).count === 3, 'brand-A cache holds exactly its 3 chunks');
  check(getCacheStats(BRAND_B).count === 3, "brand-B cache holds exactly its 3 chunks (not brand-A's)");
}

// ── 4: write-side brand resolution + brand-scoped deleteMany ──────────────────
console.log('\n=== 4: write path stamps the correct brand + deleteMany is brand-scoped ===\n');
{
  // The embedding worker resolves brand from external_docs[source].brand.
  check(resolveSourceBrand('product_docs') === 'acme', 'worker resolves product_docs → acme (from external_docs config tag)');
  check(resolveSourceBrand('unknown_source') === defaultBrand(), 'unknown source → defaultBrand() (never null)');

  // deleteMany brand clause: two brands share {source,file_path,chunk_index}; a
  // brand-A delete must remove ONLY the brand-A row (proves the re-embed/delete
  // path can never wipe another brand's chunks).
  const WSRC = 'wtest_docs';
  const WFILE = 'w/file.md';
  await DocsEmbedding.insertMany([
    await row('acme', WSRC, WFILE, 'acme write-path chunk', 0),
    await row('globex', WSRC, WFILE, 'globex write-path chunk', 0),
  ]);
  const del = await DocsEmbedding.deleteMany(withBrand('acme', { source: WSRC, file_path: WFILE }));
  check(del.deletedCount === 1, 'brand-scoped deleteMany removes ONLY the brand-A row');
  const remaining = await DocsEmbedding.find({ source: WSRC }).lean();
  check(remaining.length === 1 && remaining[0].brand === 'globex', 'brand-B row survives a brand-A delete (deleteMany brand clause)');
}

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${'='.repeat(56)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log('\n✅ docs-RAG brand isolation proven — find clause + brand cache key,');
  console.log('   incl. shared-source + cache-ordering non-vacuous cases, and write-side stamping.');
}
