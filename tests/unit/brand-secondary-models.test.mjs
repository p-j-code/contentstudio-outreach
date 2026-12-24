/**
 * Mock-mode test: brand field + default + guard +
 * index fronting on the 6 SECONDARY models, the two compound UNIQUE re-keys, and
 * the FIELD-ONLY treatment on the 2 docs models.
 *
 * Secondary models (full treatment): AiCallLog, ConversationScore, OpenerVariant,
 * DiscoveryRun, VariantStats, DailyCostRollup.
 * Docs models (field only): DocsEmbedding, DocsSyncRun.
 *
 * Coverage (ACs 1–6):
 *   Section 1 — auto-branding: a default-created doc on each of the 8 models
 *       (no explicit `brand`) ends up with `doc.brand === defaultBrand()`
 *       ('acme' in mock mode), driven by the per-document thunk default.
 *       Explicit brand overrides the default.
 *   Section 2 — fronted compound indexes: after Model.init() builds indexes on a
 *       live mongodb-memory-server, the exact brand-led compounds are present on
 *       the 4 read-fronted models. AiCallLog's TTL index stays SINGLE-FIELD
 *       ({createdAt:1} + expireAfterSeconds) and the {createdAt:-1} sort survives.
 *   Section 3 — DailyCostRollup: {brand,date} unique enforces; a duplicate
 *       (brand,date) is rejected (E11000); `date` alone is no longer globally
 *       unique (two docs, same date, different brand, both insert). The inline
 *       {date:1} unique is gone (only a non-unique {date:1} index remains).
 *   Section 4 — VariantStats: the unique is RE-KEYED to
 *       {brand,intent_key,variant_letter} (exactly one unique index, NOT the old
 *       {intent_key,variant_letter}); same tuple under a different brand inserts.
 *   Section 5 — docs models field-only: DocsEmbedding/DocsSyncRun gain the brand
 *       field (single-field index from index:true) but NO brand-led compound and
 *       NO guard (a brand-less find is SILENT). A create+mutate+save() preserves
 *       brand — proving strict mode no longer strips O1's backfilled value.
 *   Section 6 — both new compound uniques build with NO E11000 on (a) an empty DB
 *       and (b) a DB pre-seeded as O1 leaves it (branded docs, distinct keys, old
 *       single-field uniques absent). (c) the inverse hazard: UN-BRANDED rows
 *       sharing an indexed value collide on the {brand:null,...} compound key, so
 *       the unique build MUST reject with E11000 — proving migrate-first (backfill
 *       `brand` before the build) is mandatory, not optional discipline.
 *
 * Warn-capture mechanism (proven): the guard logs via a pino child
 * whose default destination is a SonicBoom on fd 1 that bypasses
 * process.stdout.write. We spy on `fs.write` for fd 1 and drain via pino flush().
 *
 * Run: node tests/unit/brand-secondary-models.test.mjs   (build dist first: tsc)
 */

import fs from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
// Hard-pin NODE_ENV (assignment, NOT ||=, so a real .env's NODE_ENV=development
// cannot win). The brand-guard warn capture spies on fs.write for fd 1, which
// only works while pino writes through its main-thread SonicBoom. Under
// NODE_ENV=development src/utils/logger.ts attaches the `pino-pretty` TRANSPORT,
// which emits from a separate WORKER THREAD the fd-1 spy never sees. 'test' is in
// EnvSchema's NODE_ENV enum, and isDevMode() (src/db/brand-scope.ts) keys off
// AGENT_ENV/AI_PROVIDER_MODE — NOT NODE_ENV — so the guard still fires.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand_secondary';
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

/** Assert `fn` rejects with a Mongo duplicate-key error (E11000). */
async function expectDup(label, fn) {
  try {
    await fn();
    console.error(`  ✗ ${label}: expected E11000, none thrown`);
    fail++;
  } catch (err) {
    if (err && err.code === 11000) {
      console.log(`  ✓ ${label}`);
      pass++;
    } else {
      console.error(`  ✗ ${label}: expected code 11000, got ${err && err.code} (${err && err.message})`);
      fail++;
    }
  }
}

/** Assert `fn` resolves without throwing (used to prove "no E11000 at build"). */
async function expectNoThrow(label, fn) {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${label}: unexpected throw ${err && (err.message ?? err)}`);
    fail++;
  }
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { defaultBrand } = await import('../../dist/config/brand.js');
const { withBrand } = await import('../../dist/db/brand-scope.js');
const { createLogger } = await import('../../dist/utils/logger.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');
const { DocsEmbedding } = await import('../../dist/db/models/docs-embedding.js');
const { DocsSyncRun } = await import('../../dist/db/models/docs-sync-run.js');

const BRAND = defaultBrand();
const OTHER = 'other-brand';

// A pino child sharing the root destination — used purely to drain SonicBoom.
const flusher = createLogger('test-flusher');

/** Drain pino's async SonicBoom buffer; resolve once fd 1 has been written. */
function flushLogs() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    try {
      if (typeof flusher.flush === 'function') flusher.flush(finish);
    } catch {
      /* fall through to the timeout */
    }
    setTimeout(finish, 120);
  });
}

/** Run `fn`, capturing everything pino writes to fd 1, then return that text. */
async function captureFd1(fn) {
  let cap = '';
  const orig = fs.write;
  fs.write = function patchedWrite(fd, buf, ...rest) {
    if (fd === 1) {
      try {
        cap += Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      } catch {
        /* ignore non-stringifiable chunk */
      }
    }
    return orig.call(this, fd, buf, ...rest);
  };
  try {
    await fn();
    await flushLogs();
  } finally {
    fs.write = orig;
  }
  return cap;
}

/** True iff `indexes` contains an index whose key matches `expected` exactly. */
function hasExactIndex(indexes, expected) {
  return indexes.some((ix) => JSON.stringify(ix.key) === JSON.stringify(expected));
}

/** True iff `indexes` contains a multi-key compound index whose FIRST key is brand. */
function hasBrandLedCompound(indexes) {
  return indexes.some((ix) => {
    const keys = Object.keys(ix.key);
    return keys.length > 1 && keys[0] === 'brand';
  });
}

/** Unique indexes excluding the implicit _id_ index. */
function uniqueIndexes(indexes) {
  return indexes.filter((ix) => ix.unique === true && ix.name !== '_id_');
}

// autoIndex ON so Model.init() builds the schema indexes we assert on (mirrors
// with autoIndex OFF, init() resolves WITHOUT creating indexes). The
// empty-vs-preseeded build-trap (Section 6) stays deterministic regardless because
// it DROPs each collection (clearing indexes) and rebuilds via syncIndexes() —
// the exact build code path autoIndex drives on compile.
mongoose.set('autoIndex', true);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_brand_secondary' });

const oid = () => new mongoose.Types.ObjectId();

// ============================================================
// Section 1 — auto-branding (thunk default per document)
// ============================================================
console.log('\nSection 1 — default-created docs auto-brand to defaultBrand()');

ok('defaultBrand() resolves to "acme" in mock mode', BRAND, 'acme');

const aiLog = await AiCallLog.create({ task: 'plan', provider: 'anthropic', model: 'claude', mode: 'mock' });
ok('AiCallLog auto-brands', aiLog.brand, BRAND);

const cScore = await ConversationScore.create({ lead_id: oid(), conversation_id: oid() });
ok('ConversationScore auto-brands', cScore.brand, BRAND);

const opener = await OpenerVariant.create({
  template_family: 'cold_intro',
  variant_letter: 'A',
  persona: 'brand_team',
  language: 'hinglish',
  channel: 'whatsapp',
});
ok('OpenerVariant auto-brands', opener.brand, BRAND);

const disco = await DiscoveryRun.create({ source: 'mock', geo: 'IN' });
ok('DiscoveryRun auto-brands', disco.brand, BRAND);

const vsSeed = await VariantStats.create({ intent_key: 'seed_intent', variant_letter: 'A' });
ok('VariantStats auto-brands', vsSeed.brand, BRAND);

const dcrSeed = await DailyCostRollup.create({ date: '2026-01-15' });
ok('DailyCostRollup auto-brands', dcrSeed.brand, BRAND);

const docEmb = await DocsEmbedding.create({
  file_path: 'seed/a.md',
  chunk_index: 0,
  text: 'seed chunk',
  embedding: [0.1, 0.2, 0.3],
  embedding_model: 'mock-embed',
});
ok('DocsEmbedding auto-brands (field-only)', docEmb.brand, BRAND);

const docSync = await DocsSyncRun.create({ trigger: 'manual', started_at: new Date() });
ok('DocsSyncRun auto-brands (field-only)', docSync.brand, BRAND);

const openerExplicit = await OpenerVariant.create({
  template_family: 'cold_intro',
  variant_letter: 'Z',
  persona: 'brand_team',
  language: 'hinglish',
  channel: 'whatsapp',
  brand: OTHER,
});
ok('explicit brand overrides the default', openerExplicit.brand, OTHER);

// ============================================================
// Section 2 — fronted compound indexes present (brand-led)
// ============================================================
console.log('\nSection 2 — fronted compound indexes present after Model.init()');

await Promise.all([
  AiCallLog.init(),
  ConversationScore.init(),
  OpenerVariant.init(),
  DiscoveryRun.init(),
  VariantStats.init(),
  DailyCostRollup.init(),
  DocsEmbedding.init(),
  DocsSyncRun.init(),
]);

const aiIdx = await AiCallLog.collection.indexes();
ok('AiCallLog has { brand:1, provider:1, createdAt:-1 }', hasExactIndex(aiIdx, { brand: 1, provider: 1, createdAt: -1 }), true);
ok('AiCallLog has { brand:1, lead_id:1, createdAt:-1 }', hasExactIndex(aiIdx, { brand: 1, lead_id: 1, createdAt: -1 }), true);
ok('AiCallLog keeps { createdAt:-1 } single-field sort', hasExactIndex(aiIdx, { createdAt: -1 }), true);
// TTL index unchanged + single-field — the single biggest trap of this phase.
const ttl = aiIdx.find((ix) => JSON.stringify(ix.key) === JSON.stringify({ createdAt: 1 }));
ok('AiCallLog TTL index { createdAt:1 } present', Boolean(ttl), true);
ok('AiCallLog TTL is single-field', ttl ? Object.keys(ttl.key).length : 0, 1);
ok('AiCallLog TTL keeps expireAfterSeconds=90d', ttl ? ttl.expireAfterSeconds : -1, 90 * 24 * 60 * 60);
ok('AiCallLog has NO { brand,createdAt } TTL (brand NOT fronted onto TTL)', hasExactIndex(aiIdx, { brand: 1, createdAt: 1 }), false);

const csIdx = await ConversationScore.collection.indexes();
ok('ConversationScore has { brand:1, quality_score:-1, createdAt:-1 }', hasExactIndex(csIdx, { brand: 1, quality_score: -1, createdAt: -1 }), true);
ok('ConversationScore has { brand:1, "post_mortem.verdict":1 }', hasExactIndex(csIdx, { brand: 1, 'post_mortem.verdict': 1 }), true);

const ovIdx = await OpenerVariant.collection.indexes();
ok('OpenerVariant has { brand:1, template_family:1, status:1, composite_score:-1 }', hasExactIndex(ovIdx, { brand: 1, template_family: 1, status: 1, composite_score: -1 }), true);
// Enums WIDENED — persona/channel are bare String now, so
// enumValues is empty. (planted these as forward-looking guards expecting 3;
// flips them to 0.) language enum stays closed — not scope.
ok('OpenerVariant persona enum widened to String', (OpenerVariant.schema.path('persona').enumValues ?? []).length, 0);
ok('OpenerVariant channel enum widened to String', (OpenerVariant.schema.path('channel').enumValues ?? []).length, 0);
ok('OpenerVariant language enum stays closed (en|hi|hinglish)', (OpenerVariant.schema.path('language').enumValues ?? []).length, 3);

const drIdx = await DiscoveryRun.collection.indexes();
ok('DiscoveryRun has { brand:1, source:1, started_at:-1 }', hasExactIndex(drIdx, { brand: 1, source: 1, started_at: -1 }), true);
ok('DiscoveryRun has { brand:1, strategy_name:1, started_at:-1 }', hasExactIndex(drIdx, { brand: 1, strategy_name: 1, started_at: -1 }), true);

// Every read-fronted secondary model carries at least one brand-led compound index.
ok('AiCallLog has a brand-led compound index', hasBrandLedCompound(aiIdx), true);
ok('ConversationScore has a brand-led compound index', hasBrandLedCompound(csIdx), true);
ok('OpenerVariant has a brand-led compound index', hasBrandLedCompound(ovIdx), true);
ok('DiscoveryRun has a brand-led compound index', hasBrandLedCompound(drIdx), true);

// ============================================================
// Section 3 — DailyCostRollup unique re-key + date no longer global-unique
// ============================================================
console.log('\nSection 3 — DailyCostRollup { brand,date } unique; date not globally unique');

const dcrIdx = await DailyCostRollup.collection.indexes();
ok('DailyCostRollup has { brand:1, date:1 } UNIQUE', dcrIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ brand: 1, date: 1 }) && ix.unique === true), true);
ok('DailyCostRollup has NO global { date:1 } UNIQUE (inline unique dropped)', dcrIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ date: 1 }) && ix.unique === true), false);
ok('DailyCostRollup still has a (non-unique) { date:1 } index', hasExactIndex(dcrIdx, { date: 1 }), true);
ok('DailyCostRollup has exactly one unique index', uniqueIndexes(dcrIdx).length, 1);

await DailyCostRollup.deleteMany({});
await DailyCostRollup.create({ brand: BRAND, date: '2026-02-01' });
await expectDup('duplicate (brand,date) rejected (E11000)', () => DailyCostRollup.create({ brand: BRAND, date: '2026-02-01' }));
await expectNoThrow('same date under a DIFFERENT brand inserts (date not globally unique)', () => DailyCostRollup.create({ brand: OTHER, date: '2026-02-01' }));

// ============================================================
// Section 4 — VariantStats unique RE-KEYED to { brand,intent,variant }
// ============================================================
console.log('\nSection 4 — VariantStats { brand,intent_key,variant_letter } unique (re-keyed)');

const vsIdx = await VariantStats.collection.indexes();
const vsUniques = uniqueIndexes(vsIdx);
ok('VariantStats has exactly one unique index', vsUniques.length, 1);
ok('VariantStats unique is keyed { brand,intent_key,variant_letter }', vsUniques.length === 1 && JSON.stringify(vsUniques[0].key) === JSON.stringify({ brand: 1, intent_key: 1, variant_letter: 1 }), true);
ok('VariantStats has NO old { intent_key,variant_letter } unique', vsIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ intent_key: 1, variant_letter: 1 }) && ix.unique === true), false);

await VariantStats.deleteMany({});
await VariantStats.create({ brand: BRAND, intent_key: 'greeting', variant_letter: 'A' });
await expectDup('duplicate (brand,intent,variant) rejected (E11000)', () => VariantStats.create({ brand: BRAND, intent_key: 'greeting', variant_letter: 'A' }));
await expectNoThrow('same (intent,variant) under a DIFFERENT brand inserts (per-brand arms)', () => VariantStats.create({ brand: OTHER, intent_key: 'greeting', variant_letter: 'A' }));

// ============================================================
// Section 5 — docs models: field only (no compound, no guard) + rewrite preserves brand
// ============================================================
console.log('\nSection 5 — docs models field-only: no compound, no guard, brand survives rewrite');

const deIdx = await DocsEmbedding.collection.indexes();
const dsIdx = await DocsSyncRun.collection.indexes();
ok('DocsEmbedding has NO brand-led compound index', hasBrandLedCompound(deIdx), false);
ok('DocsSyncRun has NO brand-led compound index', hasBrandLedCompound(dsIdx), false);
// brand field still got its single-field index from index:true (sanity, not required).
ok('DocsEmbedding has single-field { brand:1 } index', hasExactIndex(deIdx, { brand: 1 }), true);
ok('DocsSyncRun has single-field { brand:1 } index', hasExactIndex(dsIdx, { brand: 1 }), true);

// Guard presence contrast: a SECONDARY model warns on a brand-less find (guard
// attached); a DOCS model is SILENT (no guard attached) — proves AC#1 vs AC#5.
const capSecondary = await captureFd1(() => VariantStats.find({}).exec());
ok('secondary VariantStats brand-less find WARNs (guard attached)', capSecondary.includes('Brand-less VariantStats query'), true);

const capDocs = await captureFd1(() => DocsEmbedding.find({}).exec());
ok('docs DocsEmbedding brand-less find is SILENT (no guard)', capDocs.includes('Brand-less DocsEmbedding query'), false);
const capDocsSync = await captureFd1(() => DocsSyncRun.find({}).exec());
ok('docs DocsSyncRun brand-less find is SILENT (no guard)', capDocsSync.includes('Brand-less DocsSyncRun query'), false);

// Rewrite preserves brand: strict mode would strip an undeclared field on save().
const reEmb = await DocsEmbedding.findById(docEmb._id).exec();
ok('DocsEmbedding reload carries brand', reEmb.brand, BRAND);
reEmb.text = 'rewritten chunk';
await reEmb.save();
const reEmb2 = await DocsEmbedding.collection.findOne({ _id: docEmb._id });
ok('DocsEmbedding brand survives mutate+save (strict no longer strips)', reEmb2.brand, BRAND);

const reSync = await DocsSyncRun.findById(docSync._id).exec();
reSync.succeeded = true;
await reSync.save();
const reSync2 = await DocsSyncRun.collection.findOne({ _id: docSync._id });
ok('DocsSyncRun brand survives mutate+save (strict no longer strips)', reSync2.brand, BRAND);

// ============================================================
// Section 6 — both new uniques build with NO E11000 (empty + O1-pre-seeded)
// ============================================================
console.log('\nSection 6 — uniques build with no E11000 on empty + O1-pre-seeded DBs');

// (a) Empty-DB build: drop (removes docs + all indexes) → build on empty collection.
await VariantStats.collection.drop().catch(() => {});
await DailyCostRollup.collection.drop().catch(() => {});
await expectNoThrow('VariantStats unique builds on EMPTY db (no E11000)', () => VariantStats.syncIndexes());
await expectNoThrow('DailyCostRollup unique builds on EMPTY db (no E11000)', () => DailyCostRollup.syncIndexes());
const vsEmptyIdx = await VariantStats.collection.indexes();
const dcrEmptyIdx = await DailyCostRollup.collection.indexes();
ok('VariantStats unique present after empty build', vsEmptyIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ brand: 1, intent_key: 1, variant_letter: 1 }) && ix.unique === true), true);
ok('DailyCostRollup unique present after empty build', dcrEmptyIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ brand: 1, date: 1 }) && ix.unique === true), true);

// (b) O1-pre-seeded build: drop indexes again, raw-seed branded docs with DISTINCT
// indexed keys (the state O1 leaves: all branded, the old single-field uniques
// absent, the new compound not yet built), then build — must not E11000.
await VariantStats.collection.drop().catch(() => {});
await DailyCostRollup.collection.drop().catch(() => {});
await VariantStats.collection.insertMany([
  { brand: BRAND, intent_key: 'greeting', variant_letter: 'A' },
  { brand: BRAND, intent_key: 'greeting', variant_letter: 'B' },
  { brand: BRAND, intent_key: 'pricing', variant_letter: 'A' },
]);
await DailyCostRollup.collection.insertMany([
  { brand: BRAND, date: '2026-03-01' },
  { brand: BRAND, date: '2026-03-02' },
  { brand: BRAND, date: '2026-03-03' },
]);
await expectNoThrow('VariantStats unique builds over O1-pre-seeded db (no E11000)', () => VariantStats.syncIndexes());
await expectNoThrow('DailyCostRollup unique builds over O1-pre-seeded db (no E11000)', () => DailyCostRollup.syncIndexes());
const vsSeedIdx = await VariantStats.collection.indexes();
const dcrSeedIdx = await DailyCostRollup.collection.indexes();
ok('VariantStats unique present after pre-seeded build', vsSeedIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ brand: 1, intent_key: 1, variant_letter: 1 }) && ix.unique === true), true);
ok('DailyCostRollup unique present after pre-seeded build', dcrSeedIdx.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ brand: 1, date: 1 }) && ix.unique === true), true);

// ============================================================
// Section 6(c) — un-branded duplicate rows REJECT the unique build (the real hazard)
// ============================================================
// Sections 6(a)/(b) seed already-safe data (empty, or branded+distinct-keyed), so
// their builds pass vacuously — they never demonstrate WHY backfill-before-build is
// mandatory. 6(c) reproduces the actual hazard the migration exists to prevent:
// UN-BRANDED rows with a duplicate indexed value. With `brand` absent, both rows
// collapse onto the SAME compound key ({brand:null, date:'2026-04-01'} /
// {brand:null, intent_key:'greeting', variant_letter:'A'}), so the unique build
// MUST reject with E11000. This is exactly the collision an un-migrated O1 dataset
// would hit if the unique index were built before `brand` is backfilled — proving
// migrate-first (backfill `brand`, THEN build) is mandatory, not optional discipline.
//
// We use the RAW driver `collection.insertMany` (NOT `.create()`): the schema's
// thunk default `brand: () => defaultBrand()` would brand the docs on `.create()`,
// defeating the un-branded scenario. The raw driver bypasses schema defaults and
// validation, so `brand` is genuinely absent on both rows.
//
// Guarded post-behavior: autoIndex is now OFF on boot for non-local
// envs, so boot NO LONGER attempts this build — this un-branded collision cannot
// happen at boot. The migration backfills `brand` first, so the controlled
// buildBrandIndexes() only ever builds over distinct (brand, key) tuples (the safe
// state Section 6(b) models). 6(c) is purely a hazard demonstration; the leftover
// failed-build state is harmless here (last sub-section before teardown).
console.log('\nSection 6(c) — un-branded duplicate rows REJECT the unique build (proves migrate-first)');

// DailyCostRollup: two un-branded docs colliding on {brand:null, date:'2026-04-01'}.
await DailyCostRollup.collection.drop().catch(() => {});
await DailyCostRollup.collection.insertMany([{ date: '2026-04-01' }, { date: '2026-04-01' }]);
await expectDup(
  'un-branded duplicate (brand,date) rows REJECT the unique build — proves migrate-first is mandatory',
  () => DailyCostRollup.collection.createIndex({ brand: 1, date: 1 }, { unique: true }),
);

// VariantStats: two un-branded docs colliding on {brand:null, intent_key:'greeting', variant_letter:'A'}.
await VariantStats.collection.drop().catch(() => {});
await VariantStats.collection.insertMany([
  { intent_key: 'greeting', variant_letter: 'A' },
  { intent_key: 'greeting', variant_letter: 'A' },
]);
await expectDup(
  'un-branded duplicate (brand,intent_key,variant_letter) rows REJECT the unique build — proves migrate-first is mandatory',
  () => VariantStats.collection.createIndex({ brand: 1, intent_key: 1, variant_letter: 1 }, { unique: true }),
);

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
