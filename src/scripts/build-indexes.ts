#!/usr/bin/env node
/**
 * one-shot index-build script.
 *
 * WHY THIS SCRIPT EXISTS: non-local `connectMongo()` sets `autoIndex: false`
 * (src/db/mongo.ts), so boot never builds ANY index outside `local` — the only
 * places that create indexes on a live DB are `migrate-add-brand.ts`'s
 * `buildBrandIndexes()`/`buildNonBrandIndexes()`, which run only as the LAST
 * step of a full `--brand=<slug>` backfill migration. That migration is the
 * right tool the FIRST time a DB is branded, but it is the wrong tool for the
 * routine case of "a later phase added a new schema index (or a new model to
 * BRAND_COLLECTIONS) and canary needs it built" — re-running the full backfill
 * migration re-walks every collection's un-branded-doc filter and re-attempts
 * the gated Account.account_key_1 drop for no reason. This script does ONLY
 * the index build (`Model.syncIndexes()` over every brand-scoped +
 * non-brand-unique model), nothing else — zero backfill writes, zero index
 * drops beyond syncIndexes' own declarative prune of non-schema indexes.
 *
 * Covers, notably:
 *   - The P4 sparse-unique `Message.provider_message_id` index —
 *     Message is a BRAND_COLLECTIONS entry, so `buildBrandIndexes()` builds it.
 *   - Every `{brand, ...}` compound index across BRAND_COLLECTIONS (including
 *     the CallLog/Proposal/EvalRun entries added in this same phase).
 *   - The brand-less `unique: true` indexes in NON_BRAND_UNIQUE_COLLECTIONS.
 *
 * DEPLOY ORDER (do not reorder):
 *   1. `npm run migrate:brand -- --brand=<slug>`  — FIRST TIME ONLY, backfills
 *      `brand` on every existing doc across BRAND_COLLECTIONS (this step
 *      already runs buildBrandIndexes()/buildNonBrandIndexes() itself once, at
 *      its end — so a fresh env doesn't also need step 2 immediately after).
 *   2. `npm run build:indexes`                    — run on EVERY subsequent
 *      deploy that adds a new schema index or a new BRAND_COLLECTIONS entry,
 *      against data that is ALREADY branded (a compound `{brand,...}` UNIQUE
 *      built over un-branded docs throws E11000 on the shared null key — this
 *      script assumes step 1 already ran at least once in this environment).
 *
 * Idempotent + safe to re-run: `syncIndexes()` is declarative (no-op when
 * already in sync).
 *
 * Usage:
 *   node dist/scripts/build-indexes.js
 */

import mongoose from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { buildBrandIndexes, buildNonBrandIndexes } from './migrate-add-brand.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('build-indexes');

async function main(): Promise<void> {
  // Belt-and-braces — connectMongo() already sets this OFF for non-local envs,
  // but setting it explicitly BEFORE connecting means this script's own build
  // is the only thing that creates indexes here, regardless of env.
  mongoose.set('autoIndex', false);

  log.info('Building indexes — syncIndexes over BRAND_COLLECTIONS + NON_BRAND_UNIQUE_COLLECTIONS');
  await connectMongo();
  try {
    const brandBuild = await buildBrandIndexes();
    const nonBrandBuild = await buildNonBrandIndexes();

    const prunedBrand = brandBuild.builds.reduce((n, b) => n + b.dropped.length, 0);
    const prunedNonBrand = nonBrandBuild.builds.reduce((n, b) => n + b.dropped.length, 0);
    log.info(
      { collections: brandBuild.builds.length, pruned: prunedBrand },
      'Brand-scoped index build complete',
    );
    log.info(
      { collections: nonBrandBuild.builds.length, pruned: prunedNonBrand },
      'Non-brand unique index build complete',
    );

    // Human-facing summary banner (mirrors migrate-add-brand.ts's template).
    console.log('');
    console.log('Index build (syncIndexes — brand-scoped collections):');
    for (const b of brandBuild.builds) {
      const pruned = b.dropped.length > 0 ? `pruned ${b.dropped.join(', ')}` : 'in sync';
      console.log(`  ${b.label.padEnd(20)} ${pruned}`);
    }
    console.log('Index build (syncIndexes — non-brand unique-only collections):');
    for (const b of nonBrandBuild.builds) {
      const pruned = b.dropped.length > 0 ? `pruned ${b.dropped.join(', ')}` : 'in sync';
      console.log(`  ${b.label.padEnd(20)} ${pruned}`);
    }
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('build-indexes.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Index build failed');
    process.exit(1);
  });
}
