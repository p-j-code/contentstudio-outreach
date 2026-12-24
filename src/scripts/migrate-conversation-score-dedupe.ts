#!/usr/bin/env node
/**
 * Ops migration for: dedupe ConversationScore rows sharing a
 * conversation_id BEFORE the new unique index on that field
 * (src/db/models/conversation-score.ts) is built.
 *
 * WHY A SCRIPT (a schema-level unique index alone is not enough on a live DB):
 *   scoreConversation()'s `findOneAndUpdate({conversation_id}, ..., {upsert:true})`
 *   (src/learning/score-conversation.ts) is a read-then-write race under
 *   concurrent scorers — two concurrent first-scores of the same conversation
 *   can each miss the upsert's match and insert their own row. Any DB that has
 *   run without the unique index may already carry such duplicates; building a
 *   unique index directly over them throws E11000 and the deploy fails.
 *
 * POLICY: for each conversation_id with >1 row, keep the NEWEST (by updatedAt,
 * falling back to createdAt for the — currently impossible, since the schema
 * has `timestamps:true` — case a row predates timestamps) and delete the rest.
 * "Newest" is the brief's chosen default: it reflects whatever the most recent
 * scoring pass computed, which is the freshest read of the conversation.
 *
 * DRY-RUN COUNTS ONLY, then logs exactly what would be removed
 * (conversation_id + the specific row ids) before any delete runs for real.
 * Idempotent: a DB with zero duplicate groups is a no-op; running twice in a
 * row deletes nothing the second time (the first run already reduced every
 * group to size 1).
 *
 * DEPLOY ORDER (do not reorder):
 *   1. `npm run migrate:conversation-score-dedupe`        — removes existing
 *      duplicate conversation_id rows.
 *   2. `npm run build:indexes`                            — builds the new
 *      unique index (safe now that step 1 has run).
 *
 * Usage:
 *   node dist/scripts/migrate-conversation-score-dedupe.js            # apply
 *   node dist/scripts/migrate-conversation-score-dedupe.js --dry-run  # report only
 */

import type { Types } from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { ConversationScore } from '../db/models/conversation-score.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('migrate:conv-score-dedupe');

interface DuplicateGroupResult {
  conversation_id: string;
  kept_id: string;
  removed_ids: string[];
}

export interface ConversationScoreDedupeSummary {
  duplicate_groups: number;
  rows_removed: number;
  groups: DuplicateGroupResult[];
  dry_run: boolean;
}

interface DuplicateGroupRow {
  _id: unknown; // conversation_id
  ids: unknown[];
  updated_ats: (Date | undefined)[];
  created_ats: (Date | undefined)[];
}

/**
 * Dedupe ConversationScore rows sharing a conversation_id, keeping the newest
 * (by updatedAt, falling back to createdAt) per group. Idempotent + safe to
 * re-run against a DB with zero duplicates (no-op). Exported so integration
 * tests can drive it against a real collection.
 */
export async function dedupeConversationScores(
  opts: { dryRun?: boolean } = {},
): Promise<ConversationScoreDedupeSummary> {
  const dryRun = opts.dryRun === true;
  const coll = ConversationScore.collection;

  const groups = await coll
    .aggregate<DuplicateGroupRow>([
      { $group: { _id: '$conversation_id', ids: { $push: '$_id' }, updated_ats: { $push: '$updatedAt' }, created_ats: { $push: '$createdAt' } } },
      { $match: { $expr: { $gt: [{ $size: '$ids' }, 1] } } },
    ])
    .toArray();

  const results: DuplicateGroupResult[] = [];
  let rows_removed = 0;

  for (const group of groups) {
    // Pair each row's id with its own sort key (updatedAt, falling back to
    // createdAt), then rank newest-first — index-parallel arrays from the
    // $group above, so `i` lines up across ids/updated_ats/created_ats.
    const ranked = group.ids
      .map((id, i) => ({
        id,
        sortKey: (group.updated_ats[i] ?? group.created_ats[i] ?? new Date(0)) as Date,
      }))
      .sort((a, b) => b.sortKey.getTime() - a.sortKey.getTime());

    const kept = ranked[0]!;
    const toRemove = ranked.slice(1);

    results.push({
      conversation_id: String(group._id),
      kept_id: String(kept.id),
      removed_ids: toRemove.map((r) => String(r.id)),
    });

    log.warn(
      {
        conversation_id: String(group._id),
        kept_id: String(kept.id),
        removed_ids: toRemove.map((r) => String(r.id)),
        dry_run: dryRun,
      },
      dryRun
        ? 'ConversationScore duplicate group found (dry run — would remove)'
        : 'ConversationScore duplicate group — removing all but the newest row',
    );

    if (!dryRun) {
      const res = await coll.deleteMany({ _id: { $in: toRemove.map((r) => r.id as Types.ObjectId) } });
      rows_removed += res.deletedCount ?? 0;
    } else {
      rows_removed += toRemove.length;
    }
  }

  return { duplicate_groups: groups.length, rows_removed, groups: results, dry_run: dryRun };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  log.info(
    { dryRun },
    dryRun ? 'ConversationScore dedupe — DRY RUN' : 'ConversationScore dedupe — applying',
  );

  await connectMongo();
  try {
    const summary = await dedupeConversationScores({ dryRun });
    log.info(
      { duplicate_groups: summary.duplicate_groups, rows_removed: summary.rows_removed },
      'ConversationScore dedupe complete',
    );
    console.log('');
    console.log(`Mode:              ${dryRun ? 'DRY RUN (no writes)' : 'APPLIED'}`);
    console.log(`Duplicate groups:  ${summary.duplicate_groups}`);
    console.log(`Rows removed:      ${summary.rows_removed}${dryRun ? ' (would remove)' : ''}`);
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('migrate-conversation-score-dedupe.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'ConversationScore dedupe failed');
    process.exit(1);
  });
}
