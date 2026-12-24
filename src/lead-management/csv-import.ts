/**
 * CSV bulk import for manual lead entry.
 *
 * Expected format:
 *
 *   business_name,phone,ig_handle,website,email,area,city,owner_name,notes
 *   "Hearthside Kothrud",+910000010223,@hearthside_official,https://www.hearthside.example,info@hearthside.example,Kothrud,Pune,Mr. Sharma,"walked by store"
 *   "Windmill Bakers",+910000014811,windmill_bakes,,,Aundh,,,
 *
 * Rules:
 *   - First line must be the header row (case-insensitive, in any column order)
 *   - business_name is required; all other fields optional
 *   - Lines are processed sequentially; each goes through dedup
 *   - Returns per-row outcome (created/duplicate/invalid) plus aggregate counts
 *
 * Implementation notes:
 *   - No CSV library dependency — minimal RFC 4180 parser inline. Handles
 *     quoted fields and escaped quotes ("Smith ""The Bold"" & Co").
 *   - Cap at 500 rows per import to avoid Telegram-induced runaway costs.
 */

import { addManualLead, type ManualAddResult } from './manual-add.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('csv-import');

/**
 * Neutralizes CSV formula-injection prefixes at import time.
 * Cells starting with = + - @ (formula starters) or \t \r (control chars that
 * trick some parsers) are prefixed with a single quote so spreadsheet apps
 * treat them as plain text, not formulas.
 * Single quote is the OWASP-recommended neutralization character — visible on
 * re-export to CSV, but harmless to all downstream consumers in this codebase.
 */
export function sanitizeCsvCell(value: string): string {
  if (!value) return value;
  const ch = value[0]!;
  if (ch === '=' || ch === '+' || ch === '-' || ch === '@' || ch === '\t' || ch === '\r') {
    return `'${value}`;
  }
  return value;
}

const MAX_ROWS = 500;
const VALID_HEADERS = new Set([
  'business_name',
  'phone',
  'ig_handle',
  'website',
  'email',
  'area',
  'city',
  'owner_name',
  'notes',
]);

export interface CsvImportRowResult extends ManualAddResult {
  row_number: number; // 1-indexed, header is row 0
  business_name?: string;
}

export interface CsvImportSummary {
  total_rows: number;
  created: number;
  duplicates: number;
  invalid: number;
  rows: CsvImportRowResult[];
  /** Header-level errors that aborted the entire import (e.g., missing required
   *  column). Empty when row-level processing was attempted. */
  fatal_errors: string[];
}

export async function importLeadsFromCsv(csvText: string): Promise<CsvImportSummary> {
  const summary: CsvImportSummary = {
    total_rows: 0,
    created: 0,
    duplicates: 0,
    invalid: 0,
    rows: [],
    fatal_errors: [],
  };

  const parsed = parseCsv(csvText);
  if (parsed.length === 0) {
    summary.fatal_errors.push('CSV is empty');
    return summary;
  }

  // First row = header
  const header = parsed[0]!.map((h) => h.trim().toLowerCase());
  if (!header.includes('business_name')) {
    summary.fatal_errors.push("Header row must include 'business_name'");
    return summary;
  }
  const unknown = header.filter((h) => h && !VALID_HEADERS.has(h));
  if (unknown.length > 0) {
    log.warn({ unknown }, 'Unknown CSV header columns (will be ignored)');
  }

  const dataRows = parsed.slice(1);
  if (dataRows.length === 0) {
    summary.fatal_errors.push('No data rows after header');
    return summary;
  }
  if (dataRows.length > MAX_ROWS) {
    summary.fatal_errors.push(
      `Too many rows (${dataRows.length}). Cap is ${MAX_ROWS}; split file and re-import.`,
    );
    return summary;
  }

  summary.total_rows = dataRows.length;
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i]!;
    const obj: Record<string, string> = {};
    for (let j = 0; j < header.length; j++) {
      const key = header[j];
      if (!key) continue;
      obj[key] = sanitizeCsvCell((row[j] ?? '').trim());
    }
    const business_name = obj.business_name;
    if (!business_name) {
      const rowResult: CsvImportRowResult = {
        row_number: i + 2, // header is row 1, first data row is 2
        outcome: 'invalid',
        error: 'missing business_name',
      };
      summary.rows.push(rowResult);
      summary.invalid++;
      continue;
    }
    const result = await addManualLead({
      business_name,
      phone: obj.phone || undefined,
      ig_handle: obj.ig_handle || undefined,
      website: obj.website || undefined,
      email: obj.email || undefined,
      area: obj.area || undefined,
      city: obj.city || undefined,
      owner_name: obj.owner_name || undefined,
      notes: obj.notes || undefined,
    });
    const rowResult: CsvImportRowResult = {
      row_number: i + 2,
      business_name,
      ...result,
    };
    summary.rows.push(rowResult);
    if (result.outcome === 'created') summary.created++;
    else if (result.outcome === 'duplicate') summary.duplicates++;
    else if (result.outcome === 'invalid') summary.invalid++;
  }

  log.info(
    {
      total: summary.total_rows,
      created: summary.created,
      duplicates: summary.duplicates,
      invalid: summary.invalid,
    },
    'CSV import complete',
  );
  return summary;
}

// ============================================================
// Minimal RFC 4180 CSV parser
// ============================================================
/**
 * Parse a CSV string into an array of rows (each row is an array of fields).
 * Supports:
 *   - Quoted fields with commas inside
 *   - Escaped quotes ("" → ")
 *   - \r\n, \n, and \r line endings
 *   - Trailing newlines (collapsed)
 *
 * Doesn't support:
 *   - Custom delimiters (always comma)
 *   - BOM stripping (kept as data; if you find BOM bytes in your business_name,
 *     strip the file before upload)
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        // Escaped quote or end of quoted field
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"' && field === '') {
        // Open quote (only at start of field)
        inQuotes = true;
        i++;
      } else if (ch === ',') {
        row.push(field);
        field = '';
        i++;
      } else if (ch === '\r' || ch === '\n') {
        row.push(field);
        field = '';
        // Only push non-empty rows; collapse blank lines.
        if (row.length > 1 || (row.length === 1 && row[0] !== '')) {
          rows.push(row);
        }
        row = [];
        // Skip \r\n pair
        if (ch === '\r' && text[i + 1] === '\n') i++;
        i++;
      } else {
        field += ch;
        i++;
      }
    }
  }
  // Trailing field/row
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || (row.length === 1 && row[0] !== '')) rows.push(row);
  }
  return rows;
}
