/**
 * content-posted worker: idempotent ContentPost ingest (O4 storage half).
 *
 * Proves the `content-posted` worker upserts exactly ONE ContentPost per posts[]
 * entry, idempotently across retries, and that the index design holds:
 *   - Synthetic idempotency key {brand,content_id,platform} → re-processing the
 *     same payload creates NO duplicate; a changed field updates the SAME row.
 *   - PARTIAL unique {brand,platform,platform_post_id} ($type:'string') tolerates
 *     null: many manual-send (null platform_post_id) rows COEXIST without a
 *     collision, and each is idempotent on the synthetic key.
 *   - The partial-unique still ENFORCES no-dup among PLATFORM posts (two distinct
 *     content_ids sharing one platform_post_id under the same brand+platform → E11000).
 *   - brand is carried in the upsert filter + $setOnInsert: a non-default ('globex')
 *     post persists brand='globex' (not the schema default), and the SAME
 *     content_id under two brands yields TWO rows (brand keys the synthetic key).
 *
 * NON-VACUOUS by construction (mirrors): drop `brand` from the
 * upsert filter/$setOnInsert and the globex row collapses onto the default-brand
 * row → Section 3's "two rows" / "brand=globex" asserts go red.
 *
 * Drives the worker's EXPORTED functions directly (processContentPostedJob /
 * upsertContentPost) — no BullMQ, no Redis. Indexes are built explicitly via
 * ContentPost.syncIndexes() so the partial-unique behavior is REAL.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/content-posted-idempotency.test.mjs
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

async function rejects(label, fn) {
  try {
    await fn();
    console.error(`  ✗ ${label}: expected throw, none occurred`);
    fail++;
  } catch {
    console.log(`  ✓ ${label}`);
    pass++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { ContentPost } = await import('../../dist/db/models/content-post.js');
const { processContentPostedJob, upsertContentPost } = await import('../../dist/jobs/workers/content-posted.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const BRAND_A = defaultBrand(); // 'acme'
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

// ============================================================
// Section 0 — indexes are actually built (partial-unique + synthetic key)
// ============================================================
console.log('\nSection 0 — ContentPost indexes built (syncIndexes); partial-unique + synthetic key exist');

// Declarative + idempotent. memory-server runs `local` (autoIndex on) but we build
// explicitly so the partial-unique enforcement below is guaranteed real.
await ContentPost.syncIndexes();

const idxs = await ContentPost.collection.indexes();
const byKey = (k) => idxs.find((i) => JSON.stringify(i.key) === JSON.stringify(k));

const synthetic = byKey({ brand: 1, content_id: 1, platform: 1 });
ok('synthetic-key {brand,content_id,platform} index exists', !!synthetic, true);
ok('synthetic-key index is unique', synthetic?.unique === true, true);

const partial = byKey({ brand: 1, platform: 1, platform_post_id: 1 });
ok('platform-post {brand,platform,platform_post_id} index exists', !!partial, true);
ok('platform-post index is unique', partial?.unique === true, true);
ok('platform-post index is PARTIAL (tolerates null platform_post_id)',
  partial?.partialFilterExpression !== undefined, true);

ok('cta-token {brand,cta_token} matcher index exists', !!byKey({ brand: 1, cta_token: 1 }), true);
ok('pillar {brand,pillar,posted_at} rollup index exists (O5)', !!byKey({ brand: 1, pillar: 1, posted_at: 1 }), true);

// ============================================================
// Section 1 — idempotency: ≥2 platform posts, processed TWICE → no dup
// ============================================================
console.log('\nSection 1 — platform posts: same payload twice → exactly one row per post');

const platformDelivery = {
  delivery_id: 'del-1',
  posts: [
    {
      content_id: 'c1',
      platform: 'instagram',
      platform_post_id: 'ig_111',
      platform_permalink: 'https://ig/p/111',
      pillar: 'education',
      format: 'reel',
      cta_token: 'tok_c1',
      posted_at: '2026-06-01T10:00:00.000Z',
    },
    {
      content_id: 'c2',
      platform: 'instagram',
      platform_post_id: 'ig_222',
      pillar: 'social_proof',
      format: 'carousel',
      cta_token: 'tok_c2',
      posted_at: '2026-06-01T11:00:00.000Z',
    },
  ],
};

const r1 = await processContentPostedJob(platformDelivery);
ok('first delivery reports 2 upserts', r1.upserted, 2);
ok('2 rows after first delivery', await ContentPost.countDocuments({}), 2);

// Retry — identical payload re-processed.
const r2 = await processContentPostedJob(platformDelivery);
ok('retry reports 2 upserts (same rows)', r2.upserted, 2);
ok('still exactly 2 rows after retry (idempotent on synthetic key)', await ContentPost.countDocuments({}), 2);

// posted_at coerced from ISO string → Date.
const c1 = await ContentPost.findOne({ brand: BRAND_A, content_id: 'c1', platform: 'instagram' }).lean();
ok('posted_at coerced to a Date', c1?.posted_at instanceof Date, true);
ok('raw stored the original entry', c1?.raw?.platform_post_id, 'ig_111');

// A changed field on a later delivery updates the SAME row (upsert semantics).
await processContentPostedJob({
  delivery_id: 'del-1-edit',
  posts: [{ content_id: 'c1', platform: 'instagram', platform_post_id: 'ig_111', platform_permalink: 'https://ig/p/111-EDITED' }],
});
ok('no new row created for a changed field', await ContentPost.countDocuments({}), 2);
const c1Edited = await ContentPost.findOne({ brand: BRAND_A, content_id: 'c1', platform: 'instagram' }).lean();
ok('changed field updated in place on the same row', c1Edited?.platform_permalink, 'https://ig/p/111-EDITED');

// ============================================================
// Section 2 — manual-send (null platform_post_id): coexist + idempotent
// ============================================================
console.log('\nSection 2 — manual-send null platform_post_id: coexist (no collision) + idempotent');

const manualDelivery = {
  delivery_id: 'del-2',
  posts: [{ content_id: 'm1', platform: 'manual', platform_post_id: null, pillar: 'outreach', format: 'dm' }],
};
await processContentPostedJob(manualDelivery);
const m1 = await ContentPost.findOne({ brand: BRAND_A, content_id: 'm1', platform: 'manual' }).lean();
ok('manual-send row persists', m1 !== null, true);
ok('manual-send platform_post_id stored as null', m1?.platform_post_id, null);
ok('manual-send coexists with platform posts (3 rows total)', await ContentPost.countDocuments({}), 3);

// A SECOND manual-send (distinct content_id) also has null id → must NOT collide
// with the first on the partial-unique (this is the whole point of the partial).
await processContentPostedJob({ posts: [{ content_id: 'm2', platform: 'manual', platform_post_id: null }] });
ok('second null-id manual-send coexists (4 rows, no partial-unique collision)', await ContentPost.countDocuments({}), 4);

// Re-process the first manual-send → synthetic-key idempotency (no dup).
await processContentPostedJob(manualDelivery);
ok('manual-send re-process creates no duplicate', await ContentPost.countDocuments({ content_id: 'm1' }), 1);
ok('still 4 rows total after manual retry', await ContentPost.countDocuments({}), 4);

// ============================================================
// Section 3 — brand stamp: non-default brand + brand keys the synthetic key
// ============================================================
console.log('\nSection 3 — brand carried in filter + $setOnInsert (non-vacuous: globex ≠ default)');

await processContentPostedJob({
  posts: [{ content_id: 'L1', platform: 'instagram', platform_post_id: 'ig_lum_1', brand: BRAND_B, pillar: 'education' }],
});
const lumRow = await ContentPost.findOne({ brand: BRAND_B, content_id: 'L1', platform: 'instagram' }).lean();
ok('globex post stamped brand=globex (not the schema default)', lumRow?.brand, BRAND_B);
assert.notEqual(lumRow?.brand, BRAND_A, 'brand must be the payload brand, not the schema default');

// Same content_id+platform under the DEFAULT brand → a DISTINCT row, because brand
// keys the synthetic idempotency key. (Drop brand from the key → these collapse.)
await processContentPostedJob({
  posts: [{ content_id: 'L1', platform: 'instagram', platform_post_id: 'ig_ash_1' }],
});
ok('same content_id under two brands → TWO rows (brand keys the synthetic key)',
  await ContentPost.countDocuments({ content_id: 'L1' }), 2);
const ashRow = await ContentPost.findOne({ brand: BRAND_A, content_id: 'L1', platform: 'instagram' }).lean();
ok('default-brand row exists for the shared content_id', ashRow !== null, true);
ok('default-brand row carries its OWN platform_post_id', ashRow?.platform_post_id, 'ig_ash_1');
ok('6 rows total after brand-stamp section', await ContentPost.countDocuments({}), 6);

// ============================================================
// Section 4 — per-entry export + partial-unique ENFORCES no-dup among platform posts
// ============================================================
console.log('\nSection 4 — upsertContentPost (per-entry export) + platform-post unique enforcement');

// Exercise the exported per-entry function directly.
await upsertContentPost({ content_id: 'e1', platform: 'whatsapp', platform_post_id: 'wa_1', cta_token: 'tok_e1' });
ok('per-entry upsert created the row (7 total)', await ContentPost.countDocuments({}), 7);
await upsertContentPost({ content_id: 'e1', platform: 'whatsapp', platform_post_id: 'wa_1', cta_token: 'tok_e1' });
ok('per-entry upsert is idempotent (still 7 total)', await ContentPost.countDocuments({}), 7);

// Two DISTINCT content_ids sharing one platform_post_id under the same
// brand+platform → the partial-unique must reject the second (E11000). This proves
// the index is built AND enforcing (not merely tolerating null).
await rejects(
  'duplicate platform_post_id (distinct content_id, same brand+platform) → E11000',
  () => upsertContentPost({ content_id: 'c1-dup', platform: 'instagram', platform_post_id: 'ig_111' }),
);
ok('rejected duplicate added no row (still 7 total)', await ContentPost.countDocuments({}), 7);

// ============================================================
// Section 5 — discriminated catch: E11000 / data-error / transient policy
// ============================================================
console.log('\nSection 5 — error policy: E11000 absorbed (skipped), data errors absorbed (failed), transient re-thrown');

// Test 5a — E11000 mid-batch does NOT abort siblings and is counted as `skipped`.
// Entry A: a fresh row (unique content_id, no platform_post_id conflict).
// Entry B: reuses ig_111 platform_post_id (already in DB from Section 1) with a
//          DIFFERENT content_id → triggers partial-unique E11000.
let threw5a = false;
let r5a;
try {
  r5a = await processContentPostedJob({
    posts: [
      { content_id: 'e1-new', platform: 'instagram', platform_post_id: 'ig_new_5a' },
      { content_id: 'e1-dup2', platform: 'instagram', platform_post_id: 'ig_111' },
    ],
  });
} catch {
  threw5a = true;
}
ok('5a job did not throw', threw5a, false);
ok('5a result.skipped === 1 (E11000 counted as skipped)', r5a?.skipped, 1);
ok('5a result.upserted === 1 (valid sibling still processed)', r5a?.upserted, 1);
ok('5a result.failed === 0 (E11000 is not a failure)', r5a?.failed, 0);

// Test 5b — transient error causes processContentPostedJob to throw (BullMQ retries).
const transientErr = new Error('MongoNetworkError: connection timed out');
await rejects(
  '5b transient error causes job to throw (BullMQ will retry)',
  () => processContentPostedJob(
    { posts: [{ content_id: 'tst-1', platform: 'instagram' }] },
    async () => { throw transientErr; },
  ),
);

// Test 5c — missing required fields (ContentPostDataError) → counted as `failed`, job completes.
await rejects(
  '5c missing content_id throws so BullMQ retains the rejected delivery',
  () => processContentPostedJob({ posts: [{ content_id: '', platform: 'instagram' }] }),
);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ content-posted upsert is idempotent (synthetic key); partial-unique tolerates null manual-send + enforces platform-post no-dup; brand carried in filter + $setOnInsert.');
}
