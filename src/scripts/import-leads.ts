#!/usr/bin/env node
/**
 * CLI bulk lead import.
 *
 * Usage: node dist/scripts/import-leads.js <path/to/file.csv>
 *
 * Same parser, same dedup, same review-gate as the Telegram /lead import.
 * Output goes to stdout — useful for nightly cron jobs or migrating an
 * existing spreadsheet to the agent.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { closeRedis } from '../jobs/connection.js';
import { closeQueues } from '../jobs/queue.js';
import { importLeadsFromCsv } from '../lead-management/csv-import.js';

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) {
    console.error('Usage: node dist/scripts/import-leads.js <path/to/file.csv>');
    process.exit(2);
  }
  const full = resolve(path);
  const csvText = readFileSync(full, 'utf-8');
  console.log(`Reading ${full} (${csvText.length} bytes)`);

  await connectMongo();
  try {
    const summary = await importLeadsFromCsv(csvText);
    if (summary.fatal_errors.length > 0) {
      console.error('Import aborted:');
      for (const e of summary.fatal_errors) console.error(`  • ${e}`);
      process.exit(1);
    }
    console.log('');
    console.log(`Total rows:  ${summary.total_rows}`);
    console.log(`Created:     ${summary.created}`);
    console.log(`Duplicates:  ${summary.duplicates}`);
    console.log(`Invalid:     ${summary.invalid}`);
    const invalid = summary.rows.filter((r) => r.outcome === 'invalid');
    if (invalid.length > 0) {
      console.log('');
      console.log('Invalid rows:');
      for (const r of invalid)
        console.log(`  Row ${r.row_number} (${r.business_name ?? '—'}): ${r.error}`);
    }
    const dups = summary.rows.filter((r) => r.outcome === 'duplicate');
    if (dups.length > 0) {
      console.log('');
      console.log('Duplicates:');
      for (const r of dups)
        console.log(`  Row ${r.row_number} (${r.business_name ?? '—'}) → existing ${r.existing_lead_id}`);
    }
  } finally {
    // The import queues enrichment jobs, so close Redis too or the script never exits.
    await closeQueues();
    await closeRedis();
    await disconnectMongo();
  }
}

main().catch((err) => {
  console.error('Import failed:', err);
  process.exit(1);
});
