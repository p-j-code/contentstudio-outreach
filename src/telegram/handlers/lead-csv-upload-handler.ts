/**
 * CSV-upload handler for `/lead import`.
 *
 * Listens for document uploads from the operator's Telegram chat. Triggers
 * when:
 *   - The document's caption contains "/lead import" (case-insensitive)
 *   - OR file name ends in .csv AND caption is empty (opt-in: only if you
 *     also set ENABLE_BARE_CSV_UPLOADS=true to avoid accidental imports)
 *
 * Downloads the file via Telegram's getFile API, parses as UTF-8, and runs
 * the CSV importer. Reports the result back inline.
 */

import type { Telegraf } from 'telegraf';
import { importLeadsFromCsv, type CsvImportSummary } from '../../lead-management/csv-import.js';
import { env } from '../../utils/env.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';

const log = createLogger('csv-upload-handler');

const TRIGGER_REGEX = /\/lead\s+import/i;
const MAX_FILE_BYTES = 1 * 1024 * 1024; // 1 MB — well above any reasonable 500-row CSV

export function registerCsvUploadHandler(tg: Telegraf): void {
  tg.on('document', async (ctx) => {
    const doc = ctx.message.document;
    if (!doc) return;
    const caption = ctx.message.caption ?? '';

    const captionTriggered = TRIGGER_REGEX.test(caption);
    const bareUpload =
      env().ENABLE_BARE_CSV_UPLOADS === 'true' &&
      caption === '' &&
      doc.file_name?.toLowerCase().endsWith('.csv');

    if (!captionTriggered && !bareUpload) {
      // Not for us — let other document handlers (if any) try.
      return;
    }

    log.info(
      { file_name: doc.file_name, file_size: doc.file_size, captionTriggered, bareUpload },
      'CSV upload received',
    );

    // Reported size is a fast pre-download reject when Telegram supplies it —
    // but `doc.file_size` is optional per Telegram's API, so it must never be
    // the ONLY gate: a missing/falsy value must not let an oversized file
    // skip the cap entirely. The actual downloaded byte length (below) is the
    // authoritative check.
    if (doc.file_size && doc.file_size > MAX_FILE_BYTES) {
      await ctx.reply(tooLargeMessage(doc.file_size), { parse_mode: 'Markdown' });
      return;
    }

    // Download the file via Telegram's API.
    let csvText: string;
    try {
      const link = await ctx.telegram.getFileLink(doc.file_id);
      const res = await fetch(link.toString());
      if (!res.ok) throw new Error(`download_${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_FILE_BYTES) {
        await ctx.reply(tooLargeMessage(buf.byteLength), { parse_mode: 'Markdown' });
        return;
      }
      csvText = buf.toString('utf-8');
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Failed to download CSV');
      await ctx.reply(`❌ Couldn't download file: ${(err as Error).message}`, {
        parse_mode: 'Markdown',
      });
      return;
    }

    let summary: CsvImportSummary;
    try {
      summary = await importLeadsFromCsv(csvText);
    } catch (err) {
      log.error({ err: (err as Error).message }, 'CSV import threw');
      await ctx.reply(`❌ Import failed: ${(err as Error).message}`, { parse_mode: 'Markdown' });
      return;
    }

    await ctx.reply(formatSummary(summary, doc.file_name ?? 'upload.csv'), {
      parse_mode: 'Markdown',
    });
  });
}

function tooLargeMessage(bytes: number): string {
  return `❌ File too large (${(bytes / 1024).toFixed(0)} KB). Max ${MAX_FILE_BYTES / 1024} KB. Split and re-import.`;
}

function formatSummary(s: CsvImportSummary, fileName: string): string {
  if (s.fatal_errors.length > 0) {
    return (
      `❌ *Import aborted:* \`${fileName}\`\n\n` +
      s.fatal_errors.map((e) => `  • ${e}`).join('\n') +
      '\n\n_See `docs/lead-import.md` for the expected format._'
    );
  }

  const lines: string[] = [
    `📥 *Import complete:* \`${fileName}\``,
    '',
    `Total rows: \`${s.total_rows}\``,
    `✅ Created: \`${s.created}\``,
    `⚠️  Duplicates: \`${s.duplicates}\``,
    `❌ Invalid: \`${s.invalid}\``,
  ];

  // Show up to 5 invalid rows for fast debugging
  const invalidRows = s.rows.filter((r) => r.outcome === 'invalid').slice(0, 5);
  if (invalidRows.length > 0) {
    lines.push('');
    lines.push('*Invalid rows (first 5):*');
    for (const r of invalidRows) {
      lines.push(`  • Row ${r.row_number}${r.business_name ? ` (${escapeMarkdownLegacy(r.business_name)})` : ''}: ${r.error}`);
    }
  }
  // Show up to 3 duplicate hits for awareness
  const dupRows = s.rows.filter((r) => r.outcome === 'duplicate').slice(0, 3);
  if (dupRows.length > 0) {
    lines.push('');
    lines.push('*Duplicates (first 3):*');
    for (const r of dupRows) {
      lines.push(`  • Row ${r.row_number}: ${r.business_name ? escapeMarkdownLegacy(r.business_name) : '(unknown)'} — matched existing \`${r.existing_lead_id}\``);
    }
  }
  if (s.created > 0) {
    lines.push('');
    lines.push(`_New leads queued for enrichment. All manual-source = auto-approved for engagement._`);
  }
  return lines.join('\n');
}

// Test-only export — mirrors review-button-handler.ts's _formatLeadDetailForTest.
export { formatSummary as _formatSummaryForTest };
