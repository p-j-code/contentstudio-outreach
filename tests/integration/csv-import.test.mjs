/**
 * Integration: CSV bulk import against real Mongo.
 * Covers the full file → parse → validate → persist → dedup pipeline.
 */
import assert from 'node:assert/strict';
import { randomMobile } from '../helpers/phone.mjs';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: CSV import ===\n');
await startTestMongo();
await clearTestDb();

const { importLeadsFromCsv } = await import('../../dist/lead-management/csv-import.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// ============================================================
// Test 1: happy path — 3 valid rows, all created
// ============================================================
{
  const csv = `business_name,phone,ig_handle,area
"Hearthside Kothrud",+910000010223,@hearthside_kothrud,Kothrud
"Windmill Bakers",${randomMobile()},windmill_bakes,Aundh
"Larkspur Hadapsar",,@larkspur_hadapsar,Hadapsar
`;
  const r = await importLeadsFromCsv(csv);
  assert.equal(r.fatal_errors.length, 0, `unexpected fatal: ${r.fatal_errors.join(',')}`);
  assert.equal(r.total_rows, 3);
  assert.equal(r.created, 3);
  assert.equal(r.duplicates, 0);
  assert.equal(r.invalid, 0);

  const leads = await Lead.find({}).lean();
  assert.equal(leads.length, 3);
  const hearthside = leads.find((l) => l.business_name === 'Hearthside Kothrud');
  assert.equal(hearthside.channels.whatsapp.number, '+910000010223');
  assert.equal(hearthside.channels.instagram.handle, 'hearthside_kothrud');
  assert.equal(hearthside.geo.area, 'Kothrud');
  assert.equal(hearthside.engagement.review_status, 'approved');
  // CSV import delegates to addManualLead → Lead.create stamps brand.
  assert.equal(hearthside.brand, defaultBrand(), 'csv-import Lead carries default brand');
  console.log('  ✓ 3 valid rows → 3 created with normalized contact fields + brand');
}

// ============================================================
// Test 2: mixed validity — created/duplicate/invalid counts
// ============================================================
{
  await clearTestDb();
  // First, seed an existing lead
  await Lead.create({
    source: 'manual',
    business_name: 'Pre-existing',
    channels: { whatsapp: { number: '+910000010149' } },
    pipeline_stage: 'cold',
    tier: 'C',
    engagement: { review_status: 'approved' },
  });

  const csv = `business_name,phone,ig_handle
"Good 1",+910000010223,@good1
"Bad Phone",not-a-phone,@bad
"",+910000014848,@no_name
"Duplicates Existing",+910000010149,
"Good 2",,@good2
`;
  const r = await importLeadsFromCsv(csv);
  assert.equal(r.fatal_errors.length, 0);
  assert.equal(r.total_rows, 5);
  assert.equal(r.created, 2, `expected 2 created, got ${r.created}`);
  assert.equal(r.duplicates, 1, `expected 1 duplicate, got ${r.duplicates}`);
  assert.equal(r.invalid, 2, `expected 2 invalid, got ${r.invalid}`);

  // Verify the bad rows report meaningful errors
  const invalid = r.rows.filter((x) => x.outcome === 'invalid');
  const phoneErr = invalid.find((x) => x.business_name === 'Bad Phone');
  const nameErr = invalid.find((x) => !x.business_name);
  assert.ok(phoneErr && /phone/.test(phoneErr.error), `phone err: ${phoneErr?.error}`);
  assert.ok(nameErr && /business_name/.test(nameErr.error), `name err: ${nameErr?.error}`);
  console.log('  ✓ mixed CSV: 2 created, 1 duplicate, 2 invalid (with sensible errors)');
}

// ============================================================
// Test 3: missing required header column → fatal abort
// ============================================================
{
  await clearTestDb();
  const csv = `name,phone\nNo business_name,+910000010223\n`;
  const r = await importLeadsFromCsv(csv);
  assert.ok(r.fatal_errors.length > 0, 'should fatal-error');
  assert.match(r.fatal_errors[0], /business_name/i);
  assert.equal(r.created, 0);
  assert.equal(await Lead.countDocuments({}), 0, 'no leads persisted on header fail');
  console.log('  ✓ missing business_name column → fatal_errors, zero writes');
}

// ============================================================
// Test 4: empty CSV → fatal
// ============================================================
{
  const r = await importLeadsFromCsv('');
  assert.ok(r.fatal_errors.length > 0);
  assert.match(r.fatal_errors[0], /empty/i);
  console.log('  ✓ empty CSV → fatal error');
}

// ============================================================
// Test 5: header only, no data rows → fatal
// ============================================================
{
  const r = await importLeadsFromCsv('business_name,phone\n');
  assert.ok(r.fatal_errors.length > 0);
  assert.match(r.fatal_errors[0], /No data rows/i);
  console.log('  ✓ header-only CSV → fatal error');
}

// ============================================================
// Test 6: header order doesn't matter
// ============================================================
{
  await clearTestDb();
  const csv = `notes,ig_handle,business_name,phone
"walked by",@reorder_test,"Out-of-order Headers",+910000014885
`;
  const r = await importLeadsFromCsv(csv);
  assert.equal(r.created, 1);
  const lead = await Lead.findOne({ business_name: 'Out-of-order Headers' }).lean();
  assert.equal(lead.channels.instagram.handle, 'reorder_test');
  assert.equal(lead.channels.whatsapp.number, '+910000014885');
  assert.equal(lead.notes_manual, 'walked by');
  console.log('  ✓ header column order doesn\'t matter');
}

// ============================================================
// Test 7: unknown columns ignored (don't fatal)
// ============================================================
{
  await clearTestDb();
  const csv = `business_name,phone,gst_number,annual_revenue
"With Extras",+910000014922,27ABCDE,5cr
`;
  const r = await importLeadsFromCsv(csv);
  assert.equal(r.created, 1, `expected create, got: ${JSON.stringify(r)}`);
  console.log('  ✓ unknown columns ignored, valid row still creates');
}

// ============================================================
// Test 8: normalizeIgHandle strips injection-quote before @ (the bug case)
// Proves the fix works at the addManualLead boundary, independent of the CSV
// pipeline (i.e. the '@ form from sanitizeCsvCell is handled correctly).
// ============================================================
{
  await clearTestDb();
  const { addManualLead } = await import('../../dist/lead-management/manual-add.js');

  // Simulate what the CSV pipeline delivers after sanitizeCsvCell('@hearthside_official'):
  // the '@ prefix is injected by the formula-injection guard, and normalizeIgHandle
  // must now strip it before storing.
  const r = await addManualLead({
    business_name: 'Injection Quote Test',
    ig_handle: "'@hearthside_official",
  });
  assert.equal(r.outcome, 'created', `expected created, got: ${r.outcome} ${r.error ?? ''}`);

  const lead = await Lead.findOne({ business_name: 'Injection Quote Test' }).lean();
  assert.ok(lead, 'lead must exist');
  assert.equal(
    lead.channels.instagram.handle,
    'hearthside_official',
    `handle must be 'hearthside_official', got '${lead.channels.instagram.handle}'`
  );
  console.log("  ✓ '@ input → handle stored as 'hearthside_official' (injection-quote stripped)");
}

// ============================================================
// Test 9: normalizeIgHandle does NOT strip a leading quote when there is no @
// A handle like "'hearthside_official" (no @ — not from sanitizeCsvCell, but a
// hypothetical direct input) must be stored verbatim.
// The fix regex is /^'?@/ (requires @ after the optional quote), so plain-quote
// inputs are unaffected.
// ============================================================
{
  await clearTestDb();
  const { addManualLead } = await import('../../dist/lead-management/manual-add.js');

  const r = await addManualLead({
    business_name: 'Plain Quote Test',
    ig_handle: "'hearthside_no_at",
  });
  assert.equal(r.outcome, 'created');

  const lead = await Lead.findOne({ business_name: 'Plain Quote Test' }).lean();
  assert.ok(lead);
  // The ' without a following @ must not be stripped — /^'?@/ requires the @.
  assert.equal(
    lead.channels.instagram.handle,
    "'hearthside_no_at",
    `handle must be preserved as "'hearthside_no_at", got '${lead.channels.instagram.handle}'`
  );
  console.log("  ✓ plain-quote handle (no @) is stored verbatim (no over-stripping)");
}

console.log('\n✅ CSV import: 9/9 passed\n');
