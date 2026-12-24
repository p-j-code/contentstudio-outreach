/**
 * tests/unit/conversation-score-dedupe-migration.test.mjs 
 *
 * ConversationScore.conversation_id previously had no unique constraint, and
 * scoreConversation()'s findOneAndUpdate({conversation_id}, ..., {upsert:true})
 * (src/learning/score-conversation.ts) is a read-then-write race under
 * concurrent scorers — two concurrent first-scores of the same conversation
 * can each miss the upsert's match and insert their own row.
 *
 * Coverage:
 *   Section 1 — dryRun: reports the correct duplicate-group/row count for TWO
 *       independent duplicate groups (3-row group + 2-row group) plus one
 *       untouched singleton, and performs ZERO deletes.
 *   Section 2 — apply: removes all but the NEWEST (by updatedAt) row per
 *       duplicate group; the singleton is untouched.
 *   Section 3 — idempotent re-run: a DB with zero duplicate groups left is a
 *       true no-op (0 groups, 0 removed).
 *   Section 4 — DEPLOY ORDER: building the schema's new unique index over the
 *       now-deduped collection succeeds with no E11000.
 *   Section 5 — the unique index itself: a concurrent double-insert attempt
 *       for the SAME conversation_id never results in two rows (one insert
 *       wins, the other rejects with a duplicate-key error).
 *
 * Run: npx tsc && node tests/unit/conversation-score-dedupe-migration.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_conv_score_dedupe';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

// ── Mongo (memory server) — autoIndex OFF, mirrors tests/unit/migrate-add-brand.test.mjs's
//    rationale: we need to seed raw duplicate conversation_id rows BEFORE the
//    new unique index exists, so autoIndex must not race a build in underneath us.
mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_conv_score_dedupe' });

const { dedupeConversationScores } = await import('../../dist/scripts/migrate-conversation-score-dedupe.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');

const coll = ConversationScore.collection;

function oid() {
  return new mongoose.Types.ObjectId();
}

const leadId = oid();

// ── Fixture ──────────────────────────────────────────────────────────────────
// Group A: 3 duplicate rows for the SAME conversation_id, distinct updatedAt.
const convA = oid();
const aOld = oid();
const aMid = oid();
const aNew = oid();
await coll.insertOne({
  _id: aOld,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convA,
  quality_score: 10,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});
await coll.insertOne({
  _id: aMid,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convA,
  quality_score: 20,
  createdAt: new Date('2026-01-02T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
});
await coll.insertOne({
  _id: aNew,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convA,
  quality_score: 30,
  createdAt: new Date('2026-01-03T00:00:00Z'),
  updatedAt: new Date('2026-01-03T00:00:00Z'),
});

// Group C: 2 duplicate rows for a DIFFERENT conversation_id.
const convC = oid();
const cOld = oid();
const cNew = oid();
await coll.insertOne({
  _id: cOld,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convC,
  quality_score: 40,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});
await coll.insertOne({
  _id: cNew,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convC,
  quality_score: 50,
  createdAt: new Date('2026-01-05T00:00:00Z'),
  updatedAt: new Date('2026-01-05T00:00:00Z'),
});

// Singleton — untouched control.
const convB = oid();
const bOnly = oid();
await coll.insertOne({
  _id: bOnly,
  brand: 'acme',
  lead_id: leadId,
  conversation_id: convB,
  quality_score: 99,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

const totalSeeded = await coll.countDocuments({});
ok('fixture: 6 rows seeded', totalSeeded, 6);

// ============================================================
// Section 1 — dry run
// ============================================================
console.log('\n=== Section 1 — dry run ===');
{
  const summary = await dedupeConversationScores({ dryRun: true });
  ok('dryRun: 2 duplicate groups found', summary.duplicate_groups, 2);
  ok('dryRun: 3 rows would be removed (2 from A, 1 from C)', summary.rows_removed, 3);
  ok('dryRun: dry_run flag set', summary.dry_run, true);

  const stillThere = await coll.countDocuments({});
  ok('dryRun: performs ZERO deletes — 6 rows still present', stillThere, 6);
}

// ============================================================
// Section 2 — apply
// ============================================================
console.log('\n=== Section 2 — apply ===');
{
  const summary = await dedupeConversationScores({ dryRun: false });
  ok('apply: 2 duplicate groups processed', summary.duplicate_groups, 2);
  ok('apply: 3 rows removed', summary.rows_removed, 3);

  const remaining = await coll.countDocuments({});
  ok('apply: 3 rows remain (6 - 3)', remaining, 3);

  const groupARows = await coll.find({ conversation_id: convA }).toArray();
  ok('apply: group A left with exactly 1 row', groupARows.length, 1);
  ok('apply: group A kept the NEWEST row (quality_score 30, updatedAt 2026-01-03)', groupARows[0]._id.toString(), aNew.toString());

  const groupCRows = await coll.find({ conversation_id: convC }).toArray();
  ok('apply: group C left with exactly 1 row', groupCRows.length, 1);
  ok('apply: group C kept the NEWEST row (quality_score 50, updatedAt 2026-01-05)', groupCRows[0]._id.toString(), cNew.toString());

  const singletonRows = await coll.find({ conversation_id: convB }).toArray();
  ok('apply: singleton (group B) untouched', singletonRows.length, 1);
  ok('apply: singleton row is the same doc', singletonRows[0]._id.toString(), bOnly.toString());
}

// ============================================================
// Section 3 — idempotent re-run
// ============================================================
console.log('\n=== Section 3 — idempotent re-run ===');
{
  const summary = await dedupeConversationScores({ dryRun: false });
  ok('re-run: 0 duplicate groups left', summary.duplicate_groups, 0);
  ok('re-run: 0 rows removed (true no-op)', summary.rows_removed, 0);

  const remaining = await coll.countDocuments({});
  ok('re-run: still 3 rows (nothing further removed)', remaining, 3);
}

// ============================================================
// Section 4 — DEPLOY ORDER: unique index builds cleanly post-dedupe
// ============================================================
console.log('\n=== Section 4 — unique index build (post-dedupe, no E11000) ===');
{
  let threw = false;
  try {
    await ConversationScore.syncIndexes();
  } catch (err) {
    threw = true;
    console.error(`  unexpected error: ${err.message}`);
  }
  ok('syncIndexes() over the deduped collection does not throw E11000', threw, false);

  const idxs = await coll.indexes();
  const uniqueConvIdx = idxs.find(
    (i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ conversation_id: 1 }),
  );
  ok('unique index on conversation_id now exists', Boolean(uniqueConvIdx), true);
}

// ============================================================
// Section 5 — the unique index prevents a concurrent double-insert
// ============================================================
console.log('\n=== Section 5 — concurrent double-insert never creates two rows ===');
{
  const convRace = oid();
  const insert = (score) =>
    coll.insertOne({
      brand: 'acme',
      lead_id: leadId,
      conversation_id: convRace,
      quality_score: score,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

  const results = await Promise.allSettled([insert(1), insert(2)]);
  const succeeded = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');

  ok('concurrent double-insert: exactly 1 of 2 concurrent inserts succeeds', succeeded.length, 1);
  ok('concurrent double-insert: the other rejects (duplicate key)', rejected.length, 1);
  if (rejected.length === 1) {
    ok('concurrent double-insert: rejection is a duplicate-key error (E11000)', rejected[0].reason?.code, 11000);
  }

  const rowsForRaceConv = await coll.countDocuments({ conversation_id: convRace });
  ok('concurrent double-insert: exactly 1 row exists for the racing conversation_id', rowsForRaceConv, 1);
}

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
