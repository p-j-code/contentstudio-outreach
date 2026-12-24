/**
 * Integration: flipConversationIndex — the (lead_id,channel)→(contact_id,channel)
 * index migration. Sets up the OLD unique index, runs the flip, asserts the end
 * state, and checks idempotency + dry-run. Requires Mongo (see _setup.mjs).
 *
 * Runs LAST in the suite because it manipulates the Conversation collection's
 * indexes directly.
 */
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: conversation index flip ===\n');
await startTestMongo();
await clearTestDb();

const { flipConversationIndex } = await import('../../dist/scripts/migrate-conversation-index.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');

const coll = Conversation.collection;

async function indexMap() {
  const list = await coll.indexes();
  return new Map(list.map((i) => [i.name, i]));
}

// Reset to the OLD world: only _id + a unique (lead_id, channel).
// Wait for local-mode autoIndex once before resetting so it cannot race this
// deliberately hand-built pre-state in the background.
await Conversation.init();
await coll.createCollection?.().catch?.(() => {});
try { await coll.dropIndexes(); } catch { /* fresh collection */ }
await coll.createIndex({ lead_id: 1, channel: 1 }, { unique: true, name: 'lead_id_1_channel_1' });

// ============================================================
// 1. Pre-state: old unique index present
// ============================================================
{
  const ix = await indexMap();
  assert.ok(ix.get('lead_id_1_channel_1')?.unique, 'old unique index should exist');
  assert.ok(!ix.get('contact_id_1_channel_1'), 'new index should not exist yet');
  console.log('  ✓ pre-state: old unique (lead_id, channel) present');
}

// ============================================================
// 2. Dry-run reports actions but changes nothing
// ============================================================
{
  const dry = await flipConversationIndex({ dryRun: true });
  assert.ok(dry.dry_run);
  assert.ok(dry.actions.some((a) => a.includes('drop unique')), 'should plan to drop old unique');
  assert.ok(dry.actions.some((a) => a.includes('contact_id_1_channel_1')), 'should plan to create new');
  assert.ok(
    dry.actions.findIndex((a) => a.includes('create unique partial')) <
      dry.actions.findIndex((a) => a.includes('drop unique')),
    'replacement must build before old unique is dropped',
  );
  const ix = await indexMap();
  assert.ok(ix.get('lead_id_1_channel_1')?.unique, 'dry-run must NOT drop the old index');
  assert.ok(!ix.get('contact_id_1_channel_1'), 'dry-run must NOT create the new index');
  console.log('  ✓ dry-run plans the flip but writes nothing');
}

// ============================================================
// 3. Dirty-data preflight fails before dropping the old constraint
// ============================================================
{
  const sharedContact = new Types.ObjectId();
  await coll.insertMany([
    { lead_id: new Types.ObjectId(), contact_id: sharedContact, channel: 'email' },
    { lead_id: new Types.ObjectId(), contact_id: sharedContact, channel: 'email' },
  ]);
  await assert.rejects(() => flipConversationIndex(), /preflight failed/);
  const ix = await indexMap();
  assert.ok(ix.get('lead_id_1_channel_1')?.unique, 'old unique remains after failed preflight');
  assert.ok(!ix.get('contact_id_1_channel_1'), 'replacement was not attempted on dirty data');
  await coll.deleteMany({ contact_id: sharedContact });
  console.log('  ✓ duplicate preflight aborts with the old unique still intact');
}

// ============================================================
// 4. Apply: old unique dropped, new unique-partial created, lead idx non-unique
// ============================================================
{
  await flipConversationIndex({ dryRun: false });
  const ix = await indexMap();

  const newUnique = ix.get('contact_id_1_channel_1');
  assert.ok(newUnique, 'new index created');
  assert.ok(newUnique.unique, 'new index is unique');
  assert.ok(newUnique.partialFilterExpression, 'new index is partial');
  assert.equal(newUnique.partialFilterExpression.contact_id.$type, 'objectId');

  const leadIdx = ix.get('lead_id_1_channel_1');
  assert.ok(leadIdx, 'lead index still present (for rollups)');
  assert.ok(!leadIdx.unique, 'lead index is now NON-unique');
  console.log('  ✓ apply: unique flipped to (contact_id, channel) partial; lead idx non-unique');
}

// ============================================================
// 5. Idempotent: re-running does nothing
// ============================================================
{
  const again = await flipConversationIndex({ dryRun: false });
  assert.equal(again.actions.length, 0, `expected no actions, got: ${again.actions.join('; ')}`);
  console.log('  ✓ idempotent: second run is a no-op');
}

// Restore schema indexes for cleanliness (this file runs last).
await Conversation.syncIndexes().catch(() => {});

console.log('\n✓ conversation-index integration passed');
