/**
 * Memory-server test — migrate-add-brand (O1a backfill + O1b
 * stale unique-index drops).
 *
 * coverage (, Sections 1–5):
 *   1. Apply backfills all collections → 0 remaining un-branded.
 *   2. Dry-run reports accurate counts and performs ZERO writes.
 *   3. Idempotent: a second apply reports 0 backfilled per collection.
 *   4. Missing-brand fail-fast (resolveBrand → null; migrateAddBrand('') throws, zero writes).
 *   5. Invalid-brand fail-fast (non-slug rejected, zero writes).
 *
 * coverage (§5 items 1–6, Sections 6–10):
 *   6. Apply drops the ungated indexes (date_1, intent_key_1_variant_letter_1);
 *      Account.account_key_1 survives with --drop-account-key OFF (skipped-gated).
 *   7. Account gating ON: account_key_1 dropped when present.
 *   8. Dry-run reports would-drop for all three and issues ZERO dropIndex calls.
 *   9. Idempotent re-run: targets already absent → skipped-absent, 0 actual drops.
 *  10. Post-state self-check: unbranded_remaining === 0 for all collections.
 *
 * Setup trap: the migration only drops indexes that are PRESENT, so
 * the three stale unique indexes are created explicitly before each drop test.
 * autoIndex stays off; a unique index over a null-keyed field collides (E11000),
 * so the index-bearing collections are cleared + re-seeded with DISTINCT indexed
 * values before each createIndex.
 *
 * coverage (+deploy safety, Sections 11–13):
 *  11. Fresh/empty-DB: an absent collection → indexes() NamespaceNotFound is
 *      caught as skipped-absent; the run COMPLETES (no abort).
 *  12. Controlled build: buildBrandIndexes() over branded, DISTINCT-keyed seed
 *      docs creates the two compound UNIQUEs ({brand,date},
 *      {brand,intent_key,variant_letter}) + the brand-fronted read compounds,
 *      with no E11000; the AiCallLog TTL + Conversation partial-unique survive
 *      the prune; the old single-field UNIQUE constraints stay gone.
 *  13. connectMongo() autoIndex gate: leaves autoIndex untouched in `local`,
 *      sets it false in a non-local env (staging).
 *
 * R29-8 coverage, Section 14:
 *  14. Non-brand-scoped models (BanditCredit, PlatformState, EmailSuppression,
 *      PhoneSuppression) have no brand
 *      field and sit outside BRAND_COLLECTIONS, so buildBrandIndexes() never
 *      builds their schema `unique: true` indexes. Their collections are
 *      dropped first (never seeded anywhere else in this file, so this just
 *      makes the fresh/empty precondition assertion-proof) and
 *      buildNonBrandIndexes() — the apply-mode-only build for this new list —
 *      is run directly against that fresh DB. Asserts every declared unique
 *      index exists afterward, and that a second run is a no-op (syncIndexes
 *      is declarative), matching Section 12's build-idempotency check.
 *
 * Run: node tests/unit/migrate-add-brand.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand';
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

function throwsSync(label, fn) {
  try {
    fn();
    console.error(`  ✗ ${label}: expected throw, none occurred`);
    fail++;
  } catch {
    console.log(`  ✓ ${label}`);
    pass++;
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

// ── Mongo (memory server) ─────────────────────────────────────────────────────
// Disable autoIndex BEFORE connecting: several of these models still carry
// stale single-field unique indexes (Account.account_key_1, VariantStats
// .intent_key_1_variant_letter_1, DailyCostRollup.date_1 — the very ones phase
// 19 drops). Letting mongoose build them would make seeding two un-branded docs
// collide on null unique keys (E11000). This migration works at the raw
// collection level regardless of index state, so the indexes are irrelevant here.
mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_brand' });

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { migrateAddBrand, resolveBrand, buildBrandIndexes, buildNonBrandIndexes } = await import('../../dist/scripts/migrate-add-brand.js');
const { connectMongo } = await import('../../dist/db/mongo.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { DocsEmbedding } = await import('../../dist/db/models/docs-embedding.js');
const { DocsSyncRun } = await import('../../dist/db/models/docs-sync-run.js');
const { ContentPost } = await import('../../dist/db/models/content-post.js');
const { ApprovalOverride } = await import('../../dist/db/models/approval-override.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');
const { EvalRun } = await import('../../dist/db/models/eval-run.js');
const { BanditCredit } = await import('../../dist/db/models/bandit-credit.js');
const { PlatformState } = await import('../../dist/db/models/platform-state.js');
const { EmailSuppression } = await import('../../dist/db/models/email-suppression.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const { DiscoveryCandidate } = await import('../../dist/db/models/discovery-candidate.js');
const { PendingDecision } = await import('../../dist/db/models/pending-decision.js');
const { ParkedInbound } = await import('../../dist/db/models/parked-inbound.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { DeliveryAttempt } = await import('../../dist/db/models/delivery-attempt.js');
const { VoiceAttemptBudget } = await import('../../dist/db/models/voice-attempt-budget.js');
const { DocsViewReceipt } = await import('../../dist/db/models/docs-view-receipt.js');
const { ChannelSendCounter } = await import('../../dist/db/models/channel-send-counter.js');
const { BackupRun } = await import('../../dist/db/models/backup-run.js');

// Same collections, same order as the script's BRAND_COLLECTIONS. Keep this
// registry-shaped list aligned so every newly controlled model is exercised by
// backfill, self-check, and index-build assertions.
const MODELS = [
  ['Lead', Lead],
  ['Conversation', Conversation],
  ['Message', Message],
  ['Account', Account],
  ['AiCallLog', AiCallLog],
  ['DailyCostRollup', DailyCostRollup],
  ['ConversationScore', ConversationScore],
  ['VariantStats', VariantStats],
  ['OpenerVariant', OpenerVariant],
  ['DiscoveryRun', DiscoveryRun],
  ['DocsEmbedding', DocsEmbedding],
  ['DocsSyncRun', DocsSyncRun],
  ['ContentPost', ContentPost],
  ['ApprovalOverride', ApprovalOverride],
  ['ConversationTrace', ConversationTrace],
  ['OutreachSequence', OutreachSequence],
  ['CallLog', CallLog],
  ['Proposal', Proposal],
  ['EvalRun', EvalRun],
  ['DiscoveryCandidate', DiscoveryCandidate],
  ['PendingDecision', PendingDecision],
  ['ParkedInbound', ParkedInbound],
  ['Contact', Contact],
  ['DeliveryAttempt', DeliveryAttempt],
  ['VoiceAttemptBudget', VoiceAttemptBudget],
  ['DocsViewReceipt', DocsViewReceipt],
  ['ChannelSendCounter', ChannelSendCounter],
];
const COLLECTION_COUNT = MODELS.length;

const BRAND = 'acme-test';

/** Insert one un-branded doc into every collection (raw driver bypasses schema). */
async function seedUnbranded(marker) {
  for (const [, model] of MODELS) {
    await model.collection.insertOne({ _seed: marker });
  }
}
const unbranded = (model) => model.collection.countDocuments({ brand: { $exists: false } });
const total = (model) => model.collection.countDocuments({});

// ============================================================
// Section 1 — Apply backfills all collections → 0 remaining
// ============================================================
console.log('\nSection 1 — Apply backfills all collections → 0 un-branded remaining');

await seedUnbranded('batchA');
const sum1 = await migrateAddBrand({ brand: BRAND, dryRun: false });
ok('summary covers all collections', sum1.backfilled.length, COLLECTION_COUNT);
ok('summary reports APPLIED (dry_run false)', sum1.dry_run, false);

for (const [label, model] of MODELS) {
  ok(`${label}: 0 un-branded after apply`, await unbranded(model), 0);
  const doc = await model.collection.findOne({ _seed: 'batchA' });
  ok(`${label}: seeded doc now carries brand`, doc?.brand, BRAND);
}

// ============================================================
// Section 2 — Dry-run reports accurate counts and writes nothing
// ============================================================
console.log('\nSection 2 — Dry-run: accurate counts, ZERO writes');

await seedUnbranded('batchB'); // each collection now has exactly 1 un-branded doc
const before = {};
for (const [label, model] of MODELS) {
  before[label] = { total: await total(model), unbranded: await unbranded(model) };
  ok(`${label}: exactly 1 un-branded before dry-run`, before[label].unbranded, 1);
}

const sumDry = await migrateAddBrand({ brand: BRAND, dryRun: true });
ok('dry-run summary reports DRY RUN (dry_run true)', sumDry.dry_run, true);

const byLabel = Object.fromEntries(sumDry.backfilled.map((e) => [e.label, e]));
for (const [label, model] of MODELS) {
  ok(`${label}: dry-run reports 1 candidate`, byLabel[label].matched, 1);
  ok(`${label}: dry-run reports 0 modified`, byLabel[label].modified, 0);
  ok(`${label}: total unchanged after dry-run`, await total(model), before[label].total);
  ok(`${label}: un-branded unchanged after dry-run`, await unbranded(model), before[label].unbranded);
}

// ============================================================
// Section 3 — Idempotent: second apply reports 0 backfilled
// ============================================================
console.log('\nSection 3 — Idempotent: second apply backfills nothing');

await migrateAddBrand({ brand: BRAND, dryRun: false }); // backfills batchB
const sum2 = await migrateAddBrand({ brand: BRAND, dryRun: false }); // re-run
for (const e of sum2.backfilled) {
  ok(`${e.label}: second apply matched 0`, e.matched, 0);
  ok(`${e.label}: second apply modified 0`, e.modified, 0);
}

// ============================================================
// Section 4 — Missing-brand fail-fast (resolveBrand + migrateAddBrand)
// ============================================================
console.log('\nSection 4 — Missing-brand fail-fast (zero writes)');

ok('resolveBrand absent → null', resolveBrand({ argv: [], env: {} }), null);
ok('resolveBrand empty flag → null', resolveBrand({ argv: ['--brand='], env: {} }), null);
ok('resolveBrand empty env → null', resolveBrand({ argv: [], env: { DEFAULT_BRAND: '   ' } }), null);
// Precedence + fallback sanity
ok('resolveBrand: --brand wins over DEFAULT_BRAND', resolveBrand({ argv: ['--brand=flagbrand'], env: { DEFAULT_BRAND: 'envbrand' } }), 'flagbrand');
ok('resolveBrand: DEFAULT_BRAND fallback', resolveBrand({ argv: [], env: { DEFAULT_BRAND: 'envbrand' } }), 'envbrand');

await seedUnbranded('batchC'); // 1 un-branded per collection again
const beforeBad = {};
for (const [label, model] of MODELS) beforeBad[label] = await unbranded(model);

await rejects('migrateAddBrand("") throws before any write', () => migrateAddBrand({ brand: '' }));
for (const [label, model] of MODELS) {
  ok(`${label}: un-branded count unchanged after empty-brand throw`, await unbranded(model), beforeBad[label]);
}

// ============================================================
// Section 5 — Invalid-brand fail-fast (non-slug rejected)
// ============================================================
console.log('\nSection 5 — Invalid-brand fail-fast (zero writes)');

// Note: 'trailing-' / 'a-b-c' would be VALID under ^[a-z0-9-]+$ — only truly
// non-slug values belong here (punctuation, spaces, uppercase, underscore).
for (const bad of ['Acme!', 'has space', 'UPPER', 'under_score']) {
  throwsSync(`resolveBrand rejects "${bad}"`, () => resolveBrand({ argv: [`--brand=${bad}`], env: {} }));
  await rejects(`migrateAddBrand rejects "${bad}"`, () => migrateAddBrand({ brand: bad }));
}
for (const [label, model] of MODELS) {
  ok(`${label}: un-branded count unchanged after invalid-brand throws`, await unbranded(model), beforeBad[label]);
}

// Null is a repairable legacy absence; a non-null malformed tenant value is
// not safe to guess and must abort the whole migration before any write.
await Lead.collection.insertOne({ _seed: 'null-brand', brand: null });
await migrateAddBrand({ brand: BRAND });
ok('existing null brand is backfilled', (await Lead.collection.findOne({ _seed: 'null-brand' }))?.brand, BRAND);

await Contact.collection.insertOne({ _seed: 'invalid-brand', brand: 'NOT VALID' });
await Lead.collection.insertOne({ _seed: 'must-remain-unwritten' });
await rejects('malformed existing brand aborts before writes', () => migrateAddBrand({ brand: BRAND }));
ok(
  'preflight abort leaves unrelated missing brand untouched',
  (await Lead.collection.findOne({ _seed: 'must-remain-unwritten' }))?.brand,
  undefined,
);
await Contact.collection.deleteOne({ _seed: 'invalid-brand' });

// ============================================================
// stale unique-index drops (Sections 6–10)
// ============================================================
// The three exact stale unique indexes targets.
const DATE_IDX = 'date_1';
const VARIANT_IDX = 'intent_key_1_variant_letter_1';
const ACCOUNT_IDX = 'account_key_1';

/** True if `name` is present on the model's collection (driver-version safe). */
async function hasIndex(model, name) {
  const idxs = await model.collection.indexes();
  return idxs.some((i) => i.name === name);
}

/**
 * Clear the three index-bearing collections and re-seed branded docs with
 * DISTINCT indexed-field values, then create the exact stale unique indexes.
 * Distinct values avoid the null-key E11000 that a unique index over a missing
 * field would otherwise hit. Docs carry `brand` so the self-check stays at 0.
 */
async function resetAndCreateStaleIndexes() {
  await DailyCostRollup.collection.deleteMany({});
  await VariantStats.collection.deleteMany({});
  await Account.collection.deleteMany({});

  await DailyCostRollup.collection.insertMany([
    { brand: BRAND, date: '2026-01-01' },
    { brand: BRAND, date: '2026-01-02' },
  ]);
  await VariantStats.collection.insertMany([
    { brand: BRAND, intent_key: 'greeting', variant_letter: 'A' },
    { brand: BRAND, intent_key: 'greeting', variant_letter: 'B' },
  ]);
  await Account.collection.insertMany([
    { brand: BRAND, account_key: 'wa_official' },
    { brand: BRAND, account_key: 'ig_main' },
  ]);

  await DailyCostRollup.collection.createIndex({ date: 1 }, { unique: true, name: DATE_IDX });
  await VariantStats.collection.createIndex(
    { intent_key: 1, variant_letter: 1 },
    { unique: true, name: VARIANT_IDX },
  );
  await Account.collection.createIndex({ account_key: 1 }, { unique: true, name: ACCOUNT_IDX });
}

const dropAction = (summary, label) =>
  summary.index_drops.find((d) => d.label === label)?.action;

// ============================================================
// Section 6 — Apply drops the ungated indexes; gated Account survives (OFF)
// ============================================================
console.log('\nSection 6 — Apply drops ungated indexes; account_key_1 survives (gating OFF)');

await resetAndCreateStaleIndexes();
ok('date_1 present before apply', await hasIndex(DailyCostRollup, DATE_IDX), true);
ok('intent_key_1_variant_letter_1 present before apply', await hasIndex(VariantStats, VARIANT_IDX), true);
ok('account_key_1 present before apply', await hasIndex(Account, ACCOUNT_IDX), true);

const sum6 = await migrateAddBrand({ brand: BRAND, dryRun: false }); // dropAccountKey defaults OFF
ok('date_1 dropped after apply', await hasIndex(DailyCostRollup, DATE_IDX), false);
ok('intent_key_1_variant_letter_1 dropped after apply', await hasIndex(VariantStats, VARIANT_IDX), false);
ok('account_key_1 survives (gating OFF)', await hasIndex(Account, ACCOUNT_IDX), true);
ok('summary: DailyCostRollup → dropped', dropAction(sum6, 'DailyCostRollup'), 'dropped');
ok('summary: VariantStats → dropped', dropAction(sum6, 'VariantStats'), 'dropped');
ok('summary: Account → skipped-gated', dropAction(sum6, 'Account'), 'skipped-gated');

// ============================================================
// Section 7 — Account gating ON: account_key_1 dropped when present
// ============================================================
console.log('\nSection 7 — Account gating ON drops account_key_1');

// account_key_1 is still present from Section 6 (gating was OFF).
ok('account_key_1 present before ON apply', await hasIndex(Account, ACCOUNT_IDX), true);
const sum7 = await migrateAddBrand({ brand: BRAND, dryRun: false, dropAccountKey: true });
ok('account_key_1 dropped after ON apply', await hasIndex(Account, ACCOUNT_IDX), false);
ok('brand-local account key unique built before global drop',
  !!(await findIndexByKey(Account, { brand: 1, account_key: 1 })), true);
ok('summary: Account → dropped (ON)', dropAction(sum7, 'Account'), 'dropped');

// ============================================================
// Section 8 — Dry-run reports would-drop, performs ZERO dropIndex calls
// ============================================================
console.log('\nSection 8 — Dry-run reports would-drop, drops nothing');

await resetAndCreateStaleIndexes(); // all three present again
const sum8 = await migrateAddBrand({ brand: BRAND, dryRun: true, dropAccountKey: true });
ok('dry-run summary reports dry_run true', sum8.dry_run, true);
ok('dry-run: DailyCostRollup → would-drop', dropAction(sum8, 'DailyCostRollup'), 'would-drop');
ok('dry-run: VariantStats → would-drop', dropAction(sum8, 'VariantStats'), 'would-drop');
ok('dry-run: Account → would-drop (gated ON)', dropAction(sum8, 'Account'), 'would-drop');
ok('dry-run: date_1 still present', await hasIndex(DailyCostRollup, DATE_IDX), true);
ok('dry-run: intent_key_1_variant_letter_1 still present', await hasIndex(VariantStats, VARIANT_IDX), true);
ok('dry-run: account_key_1 still present', await hasIndex(Account, ACCOUNT_IDX), true);

// ============================================================
// Section 9 — Idempotent re-run: targets absent → skipped-absent, 0 drops
// ============================================================
console.log('\nSection 9 — Idempotent: second apply finds targets absent');

// First apply (from Section 8's still-present indexes) drops all three.
const sum9a = await migrateAddBrand({ brand: BRAND, dryRun: false, dropAccountKey: true });
ok('first apply: DailyCostRollup → dropped', dropAction(sum9a, 'DailyCostRollup'), 'dropped');
ok('first apply: VariantStats → dropped', dropAction(sum9a, 'VariantStats'), 'dropped');
ok('first apply: Account → dropped', dropAction(sum9a, 'Account'), 'dropped');

// Second apply finds everything already gone.
const sum9b = await migrateAddBrand({ brand: BRAND, dryRun: false, dropAccountKey: true });
ok('re-run: DailyCostRollup → skipped-absent', dropAction(sum9b, 'DailyCostRollup'), 'skipped-absent');
ok('re-run: VariantStats → skipped-absent', dropAction(sum9b, 'VariantStats'), 'skipped-absent');
ok('re-run: Account → skipped-absent', dropAction(sum9b, 'Account'), 'skipped-absent');
ok('re-run: 0 actual drops', sum9b.index_drops.filter((d) => d.action === 'dropped').length, 0);

// ============================================================
// Section 10 — Post-state self-check: 0 un-branded across all collections
// ============================================================
console.log('\nSection 10 — Post-apply self-check: 0 un-branded remaining everywhere');

const sum10 = await migrateAddBrand({ brand: BRAND, dryRun: false, dropAccountKey: true });
ok('self_check covers all collections', sum10.self_check.length, COLLECTION_COUNT);
for (const s of sum10.self_check) {
  ok(`${s.label}: 0 un-branded remaining (self-check)`, s.unbranded_remaining, 0);
}

// ============================================================
// deploy safety (Sections 11–13)
// ============================================================

/** Find an index by its exact key shape (driver-version-safe; declaration order
 *  is preserved by JSON.stringify, matching how the schema declares the key). */
async function findIndexByKey(model, keyObj) {
  const idxs = await model.collection.indexes();
  const want = JSON.stringify(keyObj);
  return idxs.find((i) => JSON.stringify(i.key) === want);
}

// ============================================================
// Section 11 — Fresh/empty-DB: absent collection → skipped-absent, no abort
// ============================================================
console.log('\nSection 11 — Fresh/empty-DB: absent collection → skipped-absent, no abort (FR2b)');

// Drop DailyCostRollup entirely. The migration's drop loop calls
// `coll.indexes()` on it → NamespaceNotFound (code 26). Without the try/catch
// this aborts the whole run; with it, the entry is recorded skipped-absent and
// the migration continues to completion.
await DailyCostRollup.collection.drop().catch(() => {}); // ignore if already absent
const sum11 = await migrateAddBrand({ brand: BRAND, dryRun: false });
ok('migration completes despite absent collection (no NamespaceNotFound abort)', sum11.backfilled.length, COLLECTION_COUNT);
ok('self-check still covers all collections after absent-collection run', sum11.self_check.length, COLLECTION_COUNT);
ok('absent DailyCostRollup drop → skipped-absent (not an abort)', dropAction(sum11, 'DailyCostRollup'), 'skipped-absent');

// ============================================================
// Section 12 — Controlled post-backfill build (buildBrandIndexes) creates compound uniques
// ============================================================
console.log('\nSection 12 — Controlled build (buildBrandIndexes): compound uniques exist, keepers survive');

// Clean slate across ALL 12 so unique-index builds never collide on shared null
// keys (e.g. DocsEmbedding's {source,file_path,chunk_index} unique over the
// _seed-only docs left by earlier sections). Seed only the two compound-unique
// collections with branded, DISTINCT-keyed docs; the rest build over an empty
// collection, which never collides.
for (const [, model] of MODELS) {
  await model.collection.deleteMany({});
}
await DailyCostRollup.collection.insertMany([
  { brand: BRAND, date: '2026-03-01' },
  { brand: BRAND, date: '2026-03-02' },
]);
await VariantStats.collection.insertMany([
  { brand: BRAND, intent_key: 'greeting', variant_letter: 'A' },
  { brand: BRAND, intent_key: 'greeting', variant_letter: 'B' },
]);
await Account.collection.insertMany([
  { brand: BRAND, account_key: 'wa_official', channel: 'whatsapp', persona: 'founder', identifier: '1', display_name: 'WA' },
  { brand: BRAND, account_key: 'ig_main', channel: 'instagram', persona: 'brand', identifier: 'ig', display_name: 'IG' },
]);
await Account.collection.createIndex({ account_key: 1 }, { unique: true, name: ACCOUNT_IDX });

const build = await buildBrandIndexes();
ok('build summary covers all collections', build.builds.length, COLLECTION_COUNT);

// The two new compound UNIQUEs exist — asserted by key shape AND unique flag.
const dcrIdx = await findIndexByKey(DailyCostRollup, { brand: 1, date: 1 });
ok('{brand,date} compound index exists on DailyCostRollup', !!dcrIdx, true);
ok('{brand,date} compound index is unique', dcrIdx?.unique === true, true);
const vsIdx = await findIndexByKey(VariantStats, { brand: 1, intent_key: 1, variant_letter: 1 });
ok('{brand,intent_key,variant_letter} compound index exists on VariantStats', !!vsIdx, true);
ok('{brand,intent_key,variant_letter} compound index is unique', vsIdx?.unique === true, true);
const accountBrandKey = await findIndexByKey(Account, { brand: 1, account_key: 1 });
ok('Account {brand,account_key} replacement unique is built', accountBrandKey?.unique === true, true);
ok('default controlled build preserves gated account_key_1', await hasIndex(Account, ACCOUNT_IDX), true);
const docsViewReceiptIdx = await findIndexByKey(DocsViewReceipt, { brand: 1, event_id: 1 });
ok('DocsViewReceipt {brand,event_id} idempotency index is built', docsViewReceiptIdx?.unique === true, true);
const voiceBudgetIdx = await findIndexByKey(VoiceAttemptBudget, { brand: 1, lead_id: 1 });
ok('VoiceAttemptBudget {brand,lead_id} budget index is built', voiceBudgetIdx?.unique === true, true);

// Brand-fronted READ compounds built too (representative sample across models).
ok('Lead {brand,pipeline_stage,deal_weight} read index built',
  !!(await findIndexByKey(Lead, { brand: 1, pipeline_stage: 1, deal_weight: -1 })), true);
ok('AiCallLog {brand,provider,createdAt} read index built',
  !!(await findIndexByKey(AiCallLog, { brand: 1, provider: 1, createdAt: -1 })), true);
ok('DiscoveryRun {brand,source,started_at} read index built',
  !!(await findIndexByKey(DiscoveryRun, { brand: 1, source: 1, started_at: -1 })), true);

// syncIndexes() must NOT prune the schema-declared keepers.
const ttlIdx = await findIndexByKey(AiCallLog, { createdAt: 1 });
ok('AiCallLog TTL index survives the build', !!ttlIdx, true);
ok('AiCallLog TTL keeps expireAfterSeconds', ttlIdx?.expireAfterSeconds, 90 * 24 * 60 * 60);
const partial = await findIndexByKey(Conversation, { contact_id: 1, channel: 1 });
ok('Conversation {contact_id,channel} partial-unique survives the build', !!partial, true);
ok('Conversation partial-unique stays unique', partial?.unique === true, true);
ok('Conversation partial-unique keeps partialFilterExpression',
  partial?.partialFilterExpression !== undefined, true);

// Old single-field UNIQUE constraints stay gone:
//  - intent_key_1_variant_letter_1 is not schema-declared → fully absent.
ok('old compound unique intent_key_1_variant_letter_1 NOT rebuilt', await hasIndex(VariantStats, VARIANT_IDX), false);
//  - date_1: the schema declares `date: index:true`, so a NON-unique date_1 is
//    expected; assert the UNIQUE constraint did NOT come back (the point of).
const dateIdx = await findIndexByKey(DailyCostRollup, { date: 1 });
ok('date_1 (if present) is NOT unique — old unique constraint stays gone', dateIdx?.unique === true, false);

// Reaching here at all means no E11000 was thrown during the build.
ok('controlled build completed without E11000', true, true);

// Idempotent re-run of the build is a no-op (syncIndexes is declarative).
const build2 = await buildBrandIndexes();
ok('second build still covers all collections', build2.builds.length, COLLECTION_COUNT);
ok('second build prunes nothing (already in sync)',
  build2.builds.reduce((n, b) => n + b.dropped.length, 0), 0);

// ============================================================
// Section 13 — connectMongo() autoIndex gate: local untouched, non-local off
// ============================================================
console.log('\nSection 13 — connectMongo autoIndex gate (local leaves it, non-local sets false)');

// Drive the REAL connectMongo(). Its autoIndex set runs BEFORE mongoose.connect,
// so the gate is observable even if the connect on the live singleton is a
// reuse/no-op. Point env at the live memory server (avoids the placeholder URI),
// and swallow any connect quirk — we only assert the autoIndex side effect.
const origEnv = {
  AGENT_ENV: process.env.AGENT_ENV,
  EMAIL_INBOUND_SECRET: process.env.EMAIL_INBOUND_SECRET,
  RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET,
  UNSUBSCRIBE_SECRET: process.env.UNSUBSCRIBE_SECRET,
  CONTENT_POSTED_WEBHOOK_SECRET: process.env.CONTENT_POSTED_WEBHOOK_SECRET,
  MONGODB_URI: process.env.MONGODB_URI,
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME,
};
const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
process.env.MONGODB_URI = mongod.getUri();
process.env.MONGODB_DB_NAME = 'test_brand';

async function callConnect() {
  // connectMongo()'s `mongoose.set('autoIndex', …)` runs before the connect, so
  // even if reusing the active singleton connection throws, the gate is applied.
  try { await connectMongo(); } catch { /* reuse-on-active-connection quirk; gate already applied */ }
}

try {
  // local: connectMongo must NOT touch autoIndex → stays at the value we set.
  mongoose.set('autoIndex', true);
  process.env.AGENT_ENV = 'local';
  clearEnvCache();
  await callConnect();
  ok('local: connectMongo leaves autoIndex untouched (stays true)', mongoose.get('autoIndex'), true);

  // non-local (staging — fewest required secrets): connectMongo must set it false.
  mongoose.set('autoIndex', true); // known-true start to prove the gate flips it
  process.env.AGENT_ENV = 'staging';
  process.env.EMAIL_INBOUND_SECRET = 'test-inbound-secret';
  process.env.RESEND_WEBHOOK_SECRET = 'test-resend-secret';
  process.env.UNSUBSCRIBE_SECRET = 'test-unsub-secret';
  process.env.CONTENT_POSTED_WEBHOOK_SECRET = 'test-content-posted-secret';
  clearEnvCache();
  await callConnect();
  ok('staging: connectMongo sets autoIndex=false', mongoose.get('autoIndex'), false);
} finally {
  restore('AGENT_ENV', origEnv.AGENT_ENV);
  restore('EMAIL_INBOUND_SECRET', origEnv.EMAIL_INBOUND_SECRET);
  restore('RESEND_WEBHOOK_SECRET', origEnv.RESEND_WEBHOOK_SECRET);
  restore('UNSUBSCRIBE_SECRET', origEnv.UNSUBSCRIBE_SECRET);
  restore('CONTENT_POSTED_WEBHOOK_SECRET', origEnv.CONTENT_POSTED_WEBHOOK_SECRET);
  restore('MONGODB_URI', origEnv.MONGODB_URI);
  restore('MONGODB_DB_NAME', origEnv.MONGODB_DB_NAME);
  mongoose.set('autoIndex', false); // restore the suite's deterministic default
  clearEnvCache();
}

// ============================================================
// Section 14: non-brand unique indexes build on a fresh/empty DB
// ============================================================
console.log('\nSection 14 — Non-brand controlled indexes build on a fresh/empty DB');

const NON_BRAND_MODELS = [BanditCredit, PlatformState, EmailSuppression, PhoneSuppression, BackupRun];
// None of these models are seeded elsewhere in this file (deliberately outside
// BRAND_COLLECTIONS/MODELS) — the explicit drop just makes the fresh/empty
// precondition assertion-proof regardless of section ordering (mirrors
// Section 11's FR2b absent-collection pattern).
for (const model of NON_BRAND_MODELS) {
  await model.collection.drop().catch(() => {});
}

const nonBrandBuild = await buildNonBrandIndexes();
ok('non-brand build summary covers all controlled collections', nonBrandBuild.builds.length, NON_BRAND_MODELS.length);

const bcIdx = await findIndexByKey(BanditCredit, { conversation_id: 1, intent_key: 1, variant_letter: 1 });
ok('BanditCredit {conversation_id,intent_key,variant_letter} unique index built', !!bcIdx, true);
ok('BanditCredit unique index is unique', bcIdx?.unique === true, true);

const psIdx = await findIndexByKey(PlatformState, { entity_type: 1, entity_key: 1 });
ok('PlatformState {entity_type,entity_key} unique index built', !!psIdx, true);
ok('PlatformState unique index is unique', psIdx?.unique === true, true);

const esIdx = await findIndexByKey(EmailSuppression, { address: 1 });
ok('EmailSuppression {address} unique index built', !!esIdx, true);
ok('EmailSuppression unique index is unique', esIdx?.unique === true, true);

const phsIdx = await findIndexByKey(PhoneSuppression, { number: 1 });
ok('PhoneSuppression {number} unique index built', !!phsIdx, true);
ok('PhoneSuppression unique index is unique', phsIdx?.unique === true, true);

// Idempotent re-run is a no-op (syncIndexes is declarative) — parity with the
// buildBrandIndexes() idempotency check in Section 12.
const nonBrandBuild2 = await buildNonBrandIndexes();
ok(
  'second non-brand build prunes nothing (already in sync)',
  nonBrandBuild2.builds.reduce((n, b) => n + b.dropped.length, 0),
  0,
);

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
