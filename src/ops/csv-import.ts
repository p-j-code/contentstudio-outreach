/**
 * Bulk lead import from CSV — preview first, commit second.
 *
 * WHY THIS DOES NOT REUSE importLeadsFromCsv()
 * --------------------------------------------
 * Two reasons, both substantive:
 *
 *  1. IT IS BLIND. `importLeadsFromCsv` parses and writes in one pass, so the
 *     only way to learn that 300 of your 500 rows are duplicates is to have
 *     already created the other 200 — each of which fires a PAID enrichment
 *     run. That is the single highest-blast-radius write in the product, and a
 *     file drop is exactly the gesture where a mistake is easiest to make. The
 *     console splits it: `previewCsvImport` reports what WOULD happen (per row,
 *     including duplicate detection against the live collection) and writes
 *     nothing; `commitCsvImport` then performs it.
 *
 *  2. IT IGNORES BRAND. It calls `addManualLead(input)` with no brand argument,
 *     so every row lands in `defaultBrand()` regardless of who imported it. On
 *     a multi-brand deployment that silently writes into the wrong tenant. This
 *     module threads the caller's validated brand through both phases.
 *
 * Parsing itself is NOT reimplemented — `parseCsv` and `sanitizeCsvCell` are
 * imported, so quoting, escaping, line endings and formula-injection stripping
 * behave identically to the Telegram path.
 */

import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { parseCsv, sanitizeCsvCell } from '../lead-management/csv-import.js';
import { addManualLead, type ManualLeadInput } from '../lead-management/manual-add.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:csv-import');

/** Mirrors csv-import.ts's cap — one import must not run away. */
const MAX_ROWS = 500;

/** Columns the importer understands. Anything else is ignored, not an error. */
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

export type RowOutcome = 'create' | 'duplicate' | 'invalid';

export interface PreviewRow {
  row_number: number;
  business_name: string | null;
  outcome: RowOutcome;
  /** Why it is invalid, or which lead it duplicates. */
  detail: string | null;
  existing_lead_id: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
}

export interface CsvPreview {
  total_rows: number;
  will_create: number;
  duplicates: number;
  invalid: number;
  rows: PreviewRow[];
  /** Header-level problems that make the whole file unusable. */
  fatal_errors: string[];
  /** Recognised headers found, and unknown ones that will be ignored. */
  headers: { recognised: string[]; ignored: string[] };
}

/** Normalisations mirroring manual-add's, so preview predicts its dedup. */
function normalizeEmail(raw: string | undefined): string | undefined {
  const e = raw?.trim().toLowerCase();
  return e || undefined;
}

function rowToInput(obj: Record<string, string>): ManualLeadInput {
  return {
    business_name: obj['business_name'] ?? '',
    ...(obj['phone'] && { phone: obj['phone'] }),
    ...(obj['ig_handle'] && { ig_handle: obj['ig_handle'] }),
    ...(obj['website'] && { website: obj['website'] }),
    ...(obj['email'] && { email: obj['email'] }),
    ...(obj['area'] && { area: obj['area'] }),
    ...(obj['city'] && { city: obj['city'] }),
    ...(obj['owner_name'] && { owner_name: obj['owner_name'] }),
    ...(obj['notes'] && { notes: obj['notes'] }),
  };
}

/** Parse + validate the file into row objects, or report a fatal header problem. */
function parseRows(
  csvText: string,
): { ok: true; header: string[]; rows: Record<string, string>[] } | { ok: false; errors: string[] } {
  const parsed = parseCsv(csvText);
  if (parsed.length === 0) return { ok: false, errors: ['CSV is empty'] };

  const header = parsed[0]!.map((h) => h.trim().toLowerCase());
  if (!header.includes('business_name')) {
    return { ok: false, errors: ["Header row must include 'business_name'"] };
  }

  const dataRows = parsed.slice(1);
  if (dataRows.length === 0) return { ok: false, errors: ['No data rows after the header'] };
  if (dataRows.length > MAX_ROWS) {
    return {
      ok: false,
      errors: [`Too many rows (${dataRows.length}). The cap is ${MAX_ROWS} — split the file and re-import.`],
    };
  }

  const rows = dataRows.map((row) => {
    const obj: Record<string, string> = {};
    for (let j = 0; j < header.length; j++) {
      const key = header[j];
      if (!key) continue;
      obj[key] = sanitizeCsvCell((row[j] ?? '').trim());
    }
    return obj;
  });

  return { ok: true, header, rows };
}

/**
 * Report what an import WOULD do. Writes nothing.
 *
 * Duplicate detection replays manual-add's rule — match on any of phone / IG
 * handle / email / website within the brand, excluding soft-deleted leads — so
 * the preview's "duplicate" count is the real one rather than an estimate. It
 * also flags rows that would collide with an EARLIER row in the same file,
 * which the live importer only discovers by creating the first one.
 */
export async function previewCsvImport(brand: string, csvText: string): Promise<OpsResult<CsvPreview>> {
  if (typeof csvText !== 'string' || !csvText.trim()) {
    return opsFail('invalid', 'csv content is empty');
  }

  const parsed = parseRows(csvText);
  if (!parsed.ok) {
    return opsOk({
      total_rows: 0,
      will_create: 0,
      duplicates: 0,
      invalid: 0,
      rows: [],
      fatal_errors: parsed.errors,
      headers: { recognised: [], ignored: [] },
    });
  }

  const recognised = parsed.header.filter((h) => VALID_HEADERS.has(h));
  const ignored = parsed.header.filter((h) => h && !VALID_HEADERS.has(h));

  const rows: PreviewRow[] = [];
  let willCreate = 0;
  let duplicates = 0;
  let invalid = 0;

  // Identifiers claimed by earlier rows in THIS file — an intra-file duplicate
  // is invisible to a per-row DB check, because row 1 has not been written yet
  // when row 2 is examined.
  const seenInFile = new Set<string>();

  for (let i = 0; i < parsed.rows.length; i++) {
    const obj = parsed.rows[i]!;
    const rowNumber = i + 2; // header is row 1
    const businessName = obj['business_name'] || null;
    const email = normalizeEmail(obj['email']);
    const phone = obj['phone']?.trim() || undefined;

    const base = {
      row_number: rowNumber,
      business_name: businessName,
      email: email ?? null,
      phone: phone ?? null,
      city: obj['city'] || null,
    };

    if (!businessName) {
      rows.push({ ...base, outcome: 'invalid', detail: 'missing business_name', existing_lead_id: null });
      invalid++;
      continue;
    }
    if (email && !/^\S+@\S+\.\S+$/.test(email)) {
      rows.push({ ...base, outcome: 'invalid', detail: `invalid email: ${obj['email']}`, existing_lead_id: null });
      invalid++;
      continue;
    }

    const identifiers = [email && `email:${email}`, phone && `phone:${phone}`].filter(Boolean) as string[];
    const collidesInFile = identifiers.find((id) => seenInFile.has(id));
    if (collidesInFile) {
      rows.push({
        ...base,
        outcome: 'duplicate',
        detail: 'duplicates an earlier row in this file',
        existing_lead_id: null,
      });
      duplicates++;
      continue;
    }

    // Same $or shape manual-add uses.
    const dedupOr: Record<string, unknown>[] = [];
    if (phone) dedupOr.push({ 'channels.whatsapp.number': phone });
    if (obj['ig_handle']) dedupOr.push({ 'channels.instagram.handle': obj['ig_handle'] });
    if (email) dedupOr.push({ 'channels.email.address': email });
    if (obj['website']) dedupOr.push({ 'channels.website': obj['website'] });

    let existing = null;
    if (dedupOr.length > 0) {
      existing = await Lead.findOne(withBrand(brand, { $or: dedupOr, deleted_at: null }))
        .select('_id business_name')
        .lean();
    }

    if (existing) {
      rows.push({
        ...base,
        outcome: 'duplicate',
        detail: `already exists as "${(existing as { business_name?: string }).business_name ?? ''}"`,
        existing_lead_id: String(existing._id),
      });
      duplicates++;
    } else {
      for (const id of identifiers) seenInFile.add(id);
      rows.push({ ...base, outcome: 'create', detail: null, existing_lead_id: null });
      willCreate++;
    }
  }

  return opsOk({
    total_rows: parsed.rows.length,
    will_create: willCreate,
    duplicates,
    invalid,
    rows,
    fatal_errors: [],
    headers: { recognised, ignored },
  });
}

export interface CsvCommitResult {
  total_rows: number;
  created: number;
  duplicates: number;
  invalid: number;
  created_lead_ids: string[];
  fatal_errors: string[];
}

/**
 * Perform the import.
 *
 * Every created lead fires a paid enrichment run, so the caller is expected to
 * have shown the preview first and the HTTP layer requires confirmation. Rows
 * are processed sequentially — deliberately, since a parallel fan-out of up to
 * 500 enrichment enqueues plus their dedup reads is exactly the runaway this
 * cap exists to prevent.
 */
export async function commitCsvImport(
  brand: string,
  csvText: string,
  actor: OpsActor,
): Promise<OpsResult<CsvCommitResult>> {
  const parsed = parseRows(csvText);
  if (!parsed.ok) {
    return opsOk({
      total_rows: 0,
      created: 0,
      duplicates: 0,
      invalid: 0,
      created_lead_ids: [],
      fatal_errors: parsed.errors,
    });
  }

  let created = 0;
  let duplicates = 0;
  let invalid = 0;
  const createdIds: string[] = [];

  for (const obj of parsed.rows) {
    if (!obj['business_name']) {
      invalid++;
      continue;
    }
    // Brand is passed explicitly — the shared importer omits it and would write
    // every row into defaultBrand().
    const result = await addManualLead(rowToInput(obj), brand);
    if (result.outcome === 'created') {
      created++;
      if (result.lead_id) createdIds.push(result.lead_id);
    } else if (result.outcome === 'duplicate') {
      duplicates++;
    } else {
      invalid++;
    }
  }

  log.warn(
    { actor: actor.label, brand, total: parsed.rows.length, created, duplicates, invalid },
    'CSV lead import committed from ops console',
  );

  return opsOk({
    total_rows: parsed.rows.length,
    created,
    duplicates,
    invalid,
    created_lead_ids: createdIds,
    fatal_errors: [],
  });
}
