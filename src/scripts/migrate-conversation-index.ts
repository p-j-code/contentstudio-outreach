#!/usr/bin/env node
/**
 * Ops migration step 3b: flip the Conversation unique index from
 * (lead_id, channel) to (contact_id, channel).
 *
 * WHY A SCRIPT (Mongoose won't do this safely on its own):
 *   - The OLD unique index `lead_id_1_channel_1` and the NEW *non-unique*
 *     (lead_id, channel) index share the same name, so Mongoose autoIndex can't
 *     just replace one with the other — MongoDB rejects same-name/different-
 *     options. The old unique index must be explicitly DROPPED first, or the
 *     old "one conversation per (lead, channel)" constraint silently stays
 *     active and per-contact inserts fail with duplicate-key errors.
 *
 * RUN THIS BEFORE the new code starts taking traffic. Idempotent + safe to
 * re-run. Prereq: run `migrate-contacts` first so conversations have contact_id
 * (orphans are tolerated by the partial index but won't be per-contact unique).
 *
 * Usage:
 *   node dist/scripts/migrate-conversation-index.js            # apply
 *   node dist/scripts/migrate-conversation-index.js --dry-run  # report only
 */

import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { Conversation } from '../db/models/conversation.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('migrate:conv-index');

const OLD_NAME = 'lead_id_1_channel_1';
const NEW_UNIQUE_NAME = 'contact_id_1_channel_1';

interface IndexInfo {
  name: string;
  key: Record<string, number>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}

export interface IndexFlipSummary {
  orphans: number;
  duplicate_groups: number;
  actions: string[];
  dry_run: boolean;
}

/**
 * Flip the Conversation unique index from (lead_id, channel) to
 * (contact_id, channel) [partial]. Idempotent. Exported so integration tests
 * can drive it against a real collection.
 */
export async function flipConversationIndex(opts: { dryRun?: boolean } = {}): Promise<IndexFlipSummary> {
  const dryRun = opts.dryRun === true;
  const coll = Conversation.collection;

  const orphans = await coll.countDocuments({
    $or: [{ contact_id: { $exists: false } }, { contact_id: null }],
  });
  if (orphans > 0) {
    log.warn(
      { orphans },
      'Conversations without contact_id — run migrate-contacts first; they will be excluded from the per-contact unique index',
    );
  }

  // Preflight the exact keyspace the new partial index will cover. This runs
  // before *any* index is dropped, so dirty data can never leave production
  // without the old uniqueness constraint.
  const duplicateRows = await coll.aggregate<{ _id: unknown }>([
    { $match: { contact_id: { $type: 'objectId' } } },
    { $group: { _id: { contact_id: '$contact_id', channel: '$channel' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 101 },
  ]).toArray();
  const duplicateGroups = duplicateRows.length;
  if (duplicateGroups > 0) {
    throw new Error(
      `Conversation index preflight failed: ${duplicateGroups}${duplicateGroups > 100 ? '+' : ''} ` +
      'duplicate (contact_id, channel) group(s); old index left intact',
    );
  }

  const indexes = (await coll.indexes()) as IndexInfo[];
  const byName = new Map(indexes.map((i) => [i.name, i]));
  const actions: string[] = [];

  // 1. Ensure the NEW unique partial (contact_id, channel) exists with the
  //    right options while the OLD unique still protects live traffic.
  const existingNew = byName.get(NEW_UNIQUE_NAME);
  const newKeyCorrect =
    existingNew?.key?.contact_id === 1 &&
    existingNew?.key?.channel === 1 &&
    Object.keys(existingNew.key).length === 2;
  const partialContact = existingNew?.partialFilterExpression?.contact_id as
    | Record<string, unknown>
    | undefined;
  const needsNew =
    !existingNew ||
    !newKeyCorrect ||
    !existingNew.unique ||
    partialContact?.$type !== 'objectId';
  if (existingNew && needsNew) {
    actions.push(`drop mismatched ${NEW_UNIQUE_NAME}`);
    if (!dryRun) await coll.dropIndex(NEW_UNIQUE_NAME);
  }
  if (needsNew) {
    actions.push(`create unique partial ${NEW_UNIQUE_NAME}`);
    if (!dryRun) {
      await coll.createIndex(
        { contact_id: 1, channel: 1 },
        { unique: true, partialFilterExpression: { contact_id: { $type: 'objectId' } }, name: NEW_UNIQUE_NAME },
      );
    }
  }

  // 2. Only after the replacement has built successfully may the old unique be
  //    dropped. A failed build above throws and leaves it untouched.
  const old = byName.get(OLD_NAME);
  if (old && old.unique) {
    actions.push(`drop unique ${OLD_NAME}`);
    if (!dryRun) await coll.dropIndex(OLD_NAME);
  }

  // 3. Ensure a NON-unique (lead_id, channel) index exists for rollups
  //    (recreated under the freed-up old name after the unique drop).
  const leadIdx = (await coll.indexes() as IndexInfo[]).find((i) => i.name === OLD_NAME);
  if (!leadIdx || leadIdx.unique) {
    actions.push(`create non-unique ${OLD_NAME}`);
    if (!dryRun) await coll.createIndex({ lead_id: 1, channel: 1 }, { name: OLD_NAME });
  }

  return { orphans, duplicate_groups: duplicateGroups, actions, dry_run: dryRun };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  log.info({ dryRun }, dryRun ? 'Conversation index flip — DRY RUN' : 'Conversation index flip — applying');

  await connectMongo();
  try {
    const summary = await flipConversationIndex({ dryRun });
    log.info(summary, 'Conversation index flip complete');
    console.log('');
    console.log(`Mode:                 ${dryRun ? 'DRY RUN (no writes)' : 'APPLIED'}`);
    console.log(`Orphan conversations: ${summary.orphans}${summary.orphans > 0 ? '  ⚠️  run migrate-contacts first' : ''}`);
    console.log(`Duplicate key groups: ${summary.duplicate_groups}`);
    console.log(`Actions:              ${summary.actions.length ? summary.actions.join('; ') : 'none (already migrated)'}`);
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('migrate-conversation-index.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Conversation index flip failed');
    process.exit(1);
  });
}
