#!/usr/bin/env node
/**
 * Re-score already-rejected, contactable leads.
 *
 * The ICP scorer now gives a +20 reachability floor to any lead with a
 * validated contact channel (icp-scorer.ts). That change is forward-only:
 * leads already sitting at `tier: 'rejected'` keep their old score until they
 * are re-enriched. The automatic re_enrichment_sweep (maintenance worker)
 * deliberately skips rejected leads (`tier: { $ne: 'rejected' }`), so this
 * one-off backfill exists to pull them through the pipeline once.
 *
 * It re-enqueues the `enrichment` job for each matching lead. That re-runs the
 * full provider chain — channel_validator (recomputes `contactable`) then
 * icp_scorer (recomputes score+tier with the new floor). Web-research still
 * no-ops on leads with nothing to research, and genuinely-bad leads
 * (wholesale/online-only/non-bakery) are simply re-rejected — so this is
 * safe to run and safe to re-run.
 *
 * Targets: tier === 'rejected', not soft-deleted, AND at least one contact
 * channel present (whatsapp / website / instagram / email). Uncontactable
 * rejected rows are left alone (the +20 floor wouldn't move them anyway).
 *
 * Usage:
 *   node dist/scripts/rescore-rejected.js              # apply (enqueue)
 *   node dist/scripts/rescore-rejected.js --dry-run    # report only, no enqueue
 *   node dist/scripts/rescore-rejected.js --limit 200  # cap (default 1000)
 *
 * Requires the queue (Redis) to be reachable, same as any enqueue path.
 */

import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { Lead } from '../db/models/lead.js';
import { enqueueEnrichment } from '../jobs/queue.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('script:rescore-rejected');

/** Mongo filter: rejected, live, and contactable via ≥1 channel. */
export function rejectedContactableFilter(): Record<string, unknown> {
  return {
    deleted_at: null,
    tier: 'rejected',
    $or: [
      { 'channels.whatsapp.number': { $exists: true, $ne: null } },
      { 'channels.website': { $exists: true, $ne: null } },
      { 'channels.instagram.handle': { $exists: true, $ne: null } },
      { 'channels.email.address': { $exists: true, $ne: null } },
    ],
  };
}

export interface RescoreSummary {
  dry_run: boolean;
  matched: number;
  enqueued: number;
}

export async function rescoreRejected(opts: {
  dryRun?: boolean;
  limit?: number;
}): Promise<RescoreSummary> {
  const limit = opts.limit ?? 1000;
  const leads = await Lead.find(rejectedContactableFilter())
    .select('_id business_name')
    .limit(limit)
    .lean();

  const summary: RescoreSummary = { dry_run: Boolean(opts.dryRun), matched: leads.length, enqueued: 0 };

  for (const l of leads) {
    if (opts.dryRun) {
      log.info({ lead_id: String(l._id), business: l.business_name }, 'Would re-enqueue enrichment');
      continue;
    }
    try {
      await enqueueEnrichment(String(l._id));
      summary.enqueued++;
    } catch (err) {
      log.warn({ lead_id: String(l._id), err: (err as Error).message }, 'Re-enqueue failed');
    }
  }
  return summary;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const limitArg = process.argv.indexOf('--limit');
  const limit = limitArg !== -1 ? Number(process.argv[limitArg + 1]) || undefined : undefined;

  log.info({ dryRun, limit: limit ?? 1000 }, dryRun ? 'Re-score rejected — DRY RUN' : 'Re-score rejected — applying');

  await connectMongo();
  try {
    const summary = await rescoreRejected({ dryRun, limit });
    console.log('');
    console.log(`Mode:                 ${summary.dry_run ? 'DRY RUN (no enqueue)' : 'APPLIED'}`);
    console.log(`Rejected+contactable: ${summary.matched}`);
    console.log(`Enqueued for re-score:${summary.dry_run ? ' (skipped)' : ' ' + summary.enqueued}`);
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('rescore-rejected.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Re-score rejected failed');
    process.exit(1);
  });
}
