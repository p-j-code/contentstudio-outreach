#!/usr/bin/env node
/**
 * One-time (idempotent) migration: give every existing Lead a primary Contact.
 *
 * Introduces the Contact model. Pre-existing Leads have their person
 * data smeared across `owner_name` + `channels.*` + enrichment. This script
 * spawns ONE `is_primary` Contact per Lead from that data, then backfills
 * `Conversation.contact_id` to point at it (today every conversation is
 * implicitly with the primary contact). After this runs, the data is ready for
 * the later resolution step and the eventual (contact_id, channel) index flip.
 *
 * Safe to re-run: Leads that already have a primary Contact are skipped, and
 * conversations that already have a contact_id are left alone.
 *
 * Usage:
 *   node dist/scripts/migrate-contacts.js            # apply
 *   node dist/scripts/migrate-contacts.js --dry-run  # report only, no writes
 */

import { Types } from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { Lead } from '../db/models/lead.js';
import { Contact } from '../db/models/contact.js';
import { Conversation } from '../db/models/conversation.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import {
  buildPrimaryContactFromLead,
  type LeadLikeForContact,
} from '../conversation/contact-resolver.js';

// Re-export so existing tooling/tests can import the extractor from here.
export { buildPrimaryContactFromLead, type LeadLikeForContact };

const log = createLogger('migrate:contacts');

/** Summary of what the migration did (or would do, in dry-run). */
export interface MigrationSummary {
  leads_scanned: number;
  contacts_created: number;
  leads_skipped_existing: number;
  duplicate_primaries_demoted: number;
  conversations_backfilled: number;
  conversations_skipped: number;
  dry_run: boolean;
}

/**
 * Iterate Leads, create a primary Contact for any that lack one, and backfill
 * Conversation.contact_id. Idempotent.
 */
export async function migrateContacts(opts: { dryRun?: boolean } = {}): Promise<MigrationSummary> {
  const dryRun = opts.dryRun === true;
  const summary: MigrationSummary = {
    leads_scanned: 0,
    contacts_created: 0,
    leads_skipped_existing: 0,
    duplicate_primaries_demoted: 0,
    conversations_backfilled: 0,
    conversations_skipped: 0,
    dry_run: dryRun,
  };

  const cursor = Lead.find({}).lean().cursor();
  for await (const lead of cursor) {
    summary.leads_scanned++;
    const leadId = lead._id as Types.ObjectId;
    const brand = lead.brand ?? defaultBrand();

    // Repair legacy duplicate primaries deterministically before the unique
    // partial index is built: oldest remains primary, all later rows demote.
    const existingPrimaries = await Contact.find({ brand, business_id: leadId, is_primary: true })
      .sort({ createdAt: 1, _id: 1 })
      .select('_id')
      .lean();
    const existingPrimary = existingPrimaries[0];
    const duplicateIds = existingPrimaries.slice(1).map((c) => c._id);
    if (duplicateIds.length > 0) {
      summary.duplicate_primaries_demoted += duplicateIds.length;
      if (!dryRun) {
        await Contact.updateMany(
          { brand, business_id: leadId, _id: { $in: duplicateIds }, is_primary: true },
          { $set: { is_primary: false } },
        );
      }
    }

    let primaryId: Types.ObjectId;
    if (existingPrimary) {
      summary.leads_skipped_existing++;
      primaryId = existingPrimary._id as Types.ObjectId;
    } else {
      const doc = { ...buildPrimaryContactFromLead(lead as unknown as LeadLikeForContact), brand };
      if (dryRun) {
        // Synthesize an id placeholder for the conversation-backfill dry-run below.
        primaryId = new Types.ObjectId();
      } else {
        const created = await Contact.create(doc);
        primaryId = created._id as Types.ObjectId;
      }
      summary.contacts_created++;
    }

    // Backfill conversations for this lead that have no contact_id yet.
    const convFilter = { brand, lead_id: leadId, contact_id: { $in: [null, undefined] } as unknown as null };
    if (dryRun) {
      summary.conversations_backfilled += await Conversation.countDocuments(convFilter);
    } else {
      const res = await Conversation.updateMany(convFilter, {
        $set: { contact_id: primaryId },
      });
      summary.conversations_backfilled += res.modifiedCount ?? 0;
    }
    summary.conversations_skipped += await Conversation.countDocuments({
      brand,
      lead_id: leadId,
      contact_id: { $nin: [null, undefined] } as unknown as null,
    });
  }

  return summary;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  log.info({ dryRun }, dryRun ? 'Contact migration — DRY RUN (no writes)' : 'Contact migration — applying');

  await connectMongo();
  try {
    const summary = await migrateContacts({ dryRun });
    log.info(summary, 'Contact migration complete');
    console.log('');
    console.log(`Mode:                     ${summary.dry_run ? 'DRY RUN (no writes)' : 'APPLIED'}`);
    console.log(`Leads scanned:            ${summary.leads_scanned}`);
    console.log(`Primary contacts created: ${summary.contacts_created}`);
    console.log(`Leads already migrated:   ${summary.leads_skipped_existing}`);
    console.log(`Duplicate primaries fixed:${summary.duplicate_primaries_demoted}`);
    console.log(`Conversations backfilled: ${summary.conversations_backfilled}`);
    console.log(`Conversations already set:${summary.conversations_skipped}`);
  } finally {
    await disconnectMongo();
  }
}

// Run only when invoked directly (not when imported by tests).
const invokedDirectly = process.argv[1]?.endsWith('migrate-contacts.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Contact migration failed');
    process.exit(1);
  });
}
