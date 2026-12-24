#!/usr/bin/env node
/**
 * Remove test / seed junk leads from the lead DB.
 *
 * Real outreach must never touch fixtures like `valid@example.com`,
 * `buyer@example.com`, `Karafotis Antiques`, or `Para: TheGoddess`, and they
 * skew tier/contactability metrics. This deletes leads that match any junk
 * signature:
 *
 *   1. seeder-tagged rows           source_metadata.seed_tag === 'seed:test-data'
 *   2. reserved test-domain emails  channels.email.address ~ @example.com  (RFC 2606)
 *   3. known fixture identifiers    business_name / owner_name matching the
 *                                   specific names above
 *
 * DRY RUN BY DEFAULT — it prints every matched lead and deletes nothing.
 * Pass --apply to actually delete (hard delete, matching the seeder's own
 * cleanup convention). Review the dry-run list first.
 *
 * Usage:
 *   node dist/scripts/clean-test-leads.js              # DRY RUN — list matches
 *   node dist/scripts/clean-test-leads.js --apply      # hard-delete matches
 *
 * Safe to re-run.
 */

import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { Lead } from '../db/models/lead.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('script:clean-test-leads');

/** Filter matching test/seed junk. Deliberately narrow — only well-known
 *  fixture signatures, so it can never match a real discovered lead. */
export function junkFilter(): Record<string, unknown> {
  return {
    deleted_at: null,
    $or: [
      { 'source_metadata.seed_tag': 'seed:test-data' },
      // example.com is a reserved test domain (RFC 2606) — never a real lead.
      { 'channels.email.address': { $regex: '@example\\.com$', $options: 'i' } },
      { business_name: { $in: ['Karafotis Antiques'] } },
      { business_name: { $regex: 'thegoddess|valid@example\\.com|buyer@example\\.com', $options: 'i' } },
      { owner_name: { $regex: 'thegoddess', $options: 'i' } },
    ],
  };
}

export interface CleanupSummary {
  applied: boolean;
  matched: number;
  deleted: number;
}

export async function cleanTestLeads(opts: { apply?: boolean }): Promise<CleanupSummary> {
  const filter = junkFilter();
  const matches = await Lead.find(filter)
    .select('_id business_name owner_name channels.email.address source')
    .lean();

  for (const m of matches) {
    const email = (m as { channels?: { email?: { address?: string } } }).channels?.email?.address;
    log.info(
      { lead_id: String(m._id), business: m.business_name, owner: m.owner_name, email, source: m.source },
      opts.apply ? 'Deleting junk lead' : 'Would delete junk lead',
    );
  }

  const summary: CleanupSummary = { applied: Boolean(opts.apply), matched: matches.length, deleted: 0 };
  if (opts.apply && matches.length > 0) {
    const res = await Lead.deleteMany(filter);
    summary.deleted = res.deletedCount ?? 0;
  }
  return summary;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  log.info({ apply }, apply ? 'Clean test leads — APPLYING (hard delete)' : 'Clean test leads — DRY RUN (no writes)');

  await connectMongo();
  try {
    const summary = await cleanTestLeads({ apply });
    console.log('');
    console.log(`Mode:          ${summary.applied ? 'APPLIED (hard delete)' : 'DRY RUN (no writes)'}`);
    console.log(`Junk matched:  ${summary.matched}`);
    console.log(`Deleted:       ${summary.applied ? summary.deleted : '(dry run — pass --apply to delete)'}`);
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('clean-test-leads.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Clean test leads failed');
    process.exit(1);
  });
}
