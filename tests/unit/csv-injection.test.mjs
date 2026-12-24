import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
/**
 * Unit tests for CSV formula-injection sanitization.
 * No Mongo or AI required — pure unit test of sanitizeCsvCell + parseCsv.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x node tests/unit/csv-injection.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import assert from 'node:assert/strict';
import { sanitizeCsvCell, parseCsv } from '../../dist/lead-management/csv-import.js';

// ── Section 1: sanitizeCsvCell — dangerous prefixes are neutralized ───────────

assert.strictEqual(
  sanitizeCsvCell('=HYPERLINK("http://x.com")'),
  '\'=HYPERLINK("http://x.com")',
  'formula = prefix neutralized',
);
assert.strictEqual(sanitizeCsvCell('+cmd|something'), "'+cmd|something", 'formula + prefix neutralized');
assert.strictEqual(sanitizeCsvCell('-1+1'), "'-1+1", 'formula - prefix neutralized');
assert.strictEqual(sanitizeCsvCell('@SUM(A1:A10)'), "'@SUM(A1:A10)", 'formula @ prefix neutralized');
assert.strictEqual(sanitizeCsvCell('\t=injected'), "'\t=injected", 'tab prefix neutralized');
assert.strictEqual(sanitizeCsvCell('\r=injected'), "'\r=injected", 'CR prefix neutralized');
assert.strictEqual(sanitizeCsvCell(''), '', 'empty string unchanged');

// ── Section 2: sanitizeCsvCell — normal lead values are unaffected ────────────

assert.strictEqual(sanitizeCsvCell('Hearthside Bakers'), 'Hearthside Bakers', 'plain business name unchanged');
// Phone starting with + gets prefixed — intentional: prevents formula execution on export.
// isValidIndianPhone strips non-digit chars before regex, so the leading ' is harmless downstream.
assert.strictEqual(sanitizeCsvCell('+910000010223'), "'+910000010223", 'E.164 phone + prefix neutralized');
assert.strictEqual(sanitizeCsvCell('0000010223'), '0000010223', 'plain-digit phone unchanged');
// Valid emails never start with @; invalid @-prefixed values get neutralized correctly.
assert.strictEqual(sanitizeCsvCell('info@example.com'), 'info@example.com', 'mid-string @ in email unchanged');
assert.strictEqual(sanitizeCsvCell('@handle'), "'@handle", '@ prefix neutralized (invalid email / IG handle)');
assert.strictEqual(sanitizeCsvCell('Pune'), 'Pune', 'city unchanged');
assert.strictEqual(sanitizeCsvCell('Mr. Sharma'), 'Mr. Sharma', 'name unchanged');
assert.strictEqual(sanitizeCsvCell('walked by store'), 'walked by store', 'notes unchanged');
assert.strictEqual(sanitizeCsvCell('0.50'), '0.50', 'leading digit not treated as formula');

// ── Section 3: Full CSV pipeline — dangerous cells neutralized, normal unchanged ──

const csv = [
  'business_name,phone,notes',
  '"=HYPERLINK(""http://evil.com"",""click"")","=cmd|calc","normal notes"',
  '"Honest Bakers",+910000010223,"good customer"',
].join('\n');

const rows = parseCsv(csv);
const dataRow0 = rows[1].map((cell) => sanitizeCsvCell(cell.trim()));
const dataRow1 = rows[2].map((cell) => sanitizeCsvCell(cell.trim()));

assert.match(dataRow0[0], /^'=/, 'formula business_name neutralized');
assert.match(dataRow0[1], /^'=/, 'formula phone neutralized');
assert.strictEqual(dataRow0[2], 'normal notes', 'normal notes unchanged');
assert.strictEqual(dataRow1[0], 'Honest Bakers', 'normal business_name unchanged');
assert.match(dataRow1[1], /^'\+/, 'E.164 phone with + neutralized');
assert.strictEqual(dataRow1[2], 'good customer', 'normal notes unchanged');

// ── Section 4: MAX_ROWS cap — parseCsv returns >500 rows for oversized input ──

const manyRows = ['business_name'];
for (let i = 0; i < 502; i++) manyRows.push(`Lead ${i}`);
const bigCsv = manyRows.join('\n');
const bigParsed = parseCsv(bigCsv);
assert(bigParsed.length - 1 > 500, 'parseCsv returns >500 data rows when input exceeds cap');

console.log('test-csv-injection: all assertions passed');
