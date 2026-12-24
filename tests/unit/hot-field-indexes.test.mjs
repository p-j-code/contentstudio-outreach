/**
 * tests/unit/hot-field-indexes.test.mjs 
 *
 * The data-integrity audit found four hot query shapes with no serving index:
 *   - Message  {brand, direction, sent_at}          — dashboard /today, /whatsapp, /channels
 *   - CallLog  {brand, started_at}                  — dashboard /calls (recent_transcripts)
 *   - Lead     {brand, at_risk_since}                — retention panel at-risk trend
 *   - Lead     {brand, churned_at}                   — retention panel churn trend
 *   - Lead     {brand, 'expansion.nudge_sent_at'}    — retention panel expansion pipeline
 *
 * These are all schema-declared indexes on models already registered in
 * BRAND_COLLECTIONS (src/scripts/migrate-add-brand.ts), so the ONE-SHOT
 * index-build script (src/scripts/build-indexes.ts -> buildBrandIndexes() ->
 * syncIndexes()) picks them up automatically with no separate wiring needed.
 *
 * Coverage:
 *   Section 1 — STATIC declared check: each model's Mongoose Schema declares
 *       the expected index keys, with no live DB at all (schema.indexes() is
 *       synchronous).
 *   Section 2 — DYNAMIC build check: buildBrandIndexes() (the exact function
 *       build-indexes.ts calls) actually creates each index on a real (but
 *       plain STANDALONE, non-replica-set) mongodb-memory-server instance —
 *       proving the index-build script's coverage without requiring a live
 *       Mongo replica set in the test environment.
 *
 * Run: npx tsc && node tests/unit/hot-field-indexes.test.mjs
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_hot_field_indexes';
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

/** True if `schema.indexes()` (an array of [keys, options] pairs) contains an
 *  entry whose `keys` exactly matches `expectedKeys` (same fields, same order,
 *  same direction) — order matters for a compound index's usefulness. */
function hasDeclaredIndex(schema, expectedKeys) {
  const declared = schema.indexes();
  return declared.some(([keys]) => JSON.stringify(keys) === JSON.stringify(expectedKeys));
}

/** True if a real MongoDB collection's `indexes()` result contains one whose
 *  `key` exactly matches `expectedKeys`. */
function hasBuiltIndex(rawIndexes, expectedKeys) {
  return rawIndexes.some((i) => JSON.stringify(i.key) === JSON.stringify(expectedKeys));
}

mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_hot_field_indexes' });

const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { buildBrandIndexes } = await import('../../dist/scripts/migrate-add-brand.js');

// ============================================================
// Section 1 — static declared check (no DB needed)
// ============================================================
console.log('\n=== Section 1 — schema-declared index check ===');

ok(
  'Message declares {brand:1, direction:1, sent_at:1}',
  hasDeclaredIndex(Message.schema, { brand: 1, direction: 1, sent_at: 1 }),
  true,
);
ok(
  'CallLog declares {brand:1, started_at:1}',
  hasDeclaredIndex(CallLog.schema, { brand: 1, started_at: 1 }),
  true,
);
ok(
  'Lead declares {brand:1, at_risk_since:1}',
  hasDeclaredIndex(Lead.schema, { brand: 1, at_risk_since: 1 }),
  true,
);
ok(
  'Lead declares {brand:1, churned_at:1}',
  hasDeclaredIndex(Lead.schema, { brand: 1, churned_at: 1 }),
  true,
);
ok(
  "Lead declares {brand:1, 'expansion.nudge_sent_at':1}",
  hasDeclaredIndex(Lead.schema, { brand: 1, 'expansion.nudge_sent_at': 1 }),
  true,
);

// ============================================================
// Section 2 — dynamic build check (standalone mongodb-memory-server,
// NOT a replica set — proves this doesn't need one)
// ============================================================
console.log('\n=== Section 2 — buildBrandIndexes() actually builds them ===');

await buildBrandIndexes();

const messageIdxs = await Message.collection.indexes();
ok(
  'Message: {brand:1, direction:1, sent_at:1} built on the real collection',
  hasBuiltIndex(messageIdxs, { brand: 1, direction: 1, sent_at: 1 }),
  true,
);

const callLogIdxs = await CallLog.collection.indexes();
ok(
  'CallLog: {brand:1, started_at:1} built on the real collection',
  hasBuiltIndex(callLogIdxs, { brand: 1, started_at: 1 }),
  true,
);

const leadIdxs = await Lead.collection.indexes();
ok(
  'Lead: {brand:1, at_risk_since:1} built on the real collection',
  hasBuiltIndex(leadIdxs, { brand: 1, at_risk_since: 1 }),
  true,
);
ok(
  'Lead: {brand:1, churned_at:1} built on the real collection',
  hasBuiltIndex(leadIdxs, { brand: 1, churned_at: 1 }),
  true,
);
ok(
  "Lead: {brand:1, 'expansion.nudge_sent_at':1} built on the real collection",
  hasBuiltIndex(leadIdxs, { brand: 1, 'expansion.nudge_sent_at': 1 }),
  true,
);

// Idempotency: re-running the build is a no-op (syncIndexes is declarative) —
// confirms the index-build script is safe to run on every deploy, not just once.
const before = (await Message.collection.indexes()).length;
await buildBrandIndexes();
const after = (await Message.collection.indexes()).length;
ok('re-running buildBrandIndexes() is a no-op (same index count)', after, before);

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
