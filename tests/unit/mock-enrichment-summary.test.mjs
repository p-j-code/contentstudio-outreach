/**
 * tests/unit/mock-enrichment-summary.test.mjs
 *
 * before this phase, `mockCall()` had no case for
 * task 'enrichment_summary' (web-research-provider.ts's structured-extraction
 * call), so it fell through to `mockGenericTextOutput`, which returns free-form
 * prose (`[MOCK RESPONSE for enrichment_summary] ...`) — NOT JSON. Every
 * mock-mode enrichment_summary call therefore always resulted in
 * web-research-provider.ts's `extractJson()` finding no `{...}` block and
 * `enrich()` returning `{ok:false, error:'extraction_parse_failed'}`,
 * regardless of what was actually researched — mock mode could never exercise
 * a successful enrichment_summary extraction.
 *
 * Proves:
 *   1. mockCall({task:'enrichment_summary', ...}) now returns valid,
 *      well-shaped JSON (not prose) — matching web-research-provider.ts's
 *      WebResearch field set exactly.
 *   2. Re-implements web-research-provider.ts's own extractJson() (grab the
 *      first `{...}` block) against the mock's raw text, proving it parses
 *      successfully — the exact operation that always failed before this fix.
 *   3. Distinct inputs (a bakery's site text vs. unrelated text)
 *      produce DIFFERENT is_bakery / celebration_focus verdicts — proves
 *      the mock actually reads the input rather than returning a fixed blob.
 *
 * Run: tsc && node tests/unit/mock-enrichment-summary.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_mock_enrichment_summary';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const { mockCall } = await import('../../dist/conversation/ai-client-mock.js');

// Mirrors web-research-provider.ts's extractJson() exactly (that function is
// not exported — this is the same "grab the first {...} block" operation it
// performs on the raw model text before JSON.parse).
function extractJsonLikeProdCode(text) {
  if (!text) return null;
  const fenced = text.replace(/```json|```/g, '');
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1));
  } catch {
    return null;
  }
}

const RETAILER_TEXT =
  'Business name: Windmill Cake Studio\nKnown city: Pune\n\n' +
  'WEBSITE CONTENT:\n[/] Windmill Bakers is a bakery specializing in sourdough bread and celebration cakes. ' +
  'We have 2 stores in Pune. Visit our shop for festive Diwali hampers.';

const UNRELATED_TEXT =
  'Business name: Unknown\nKnown city: unknown\n\n' +
  'WEBSITE CONTENT:\n[/] We are a software consultancy building mobile apps for logistics companies.';

console.log('\n=== mockCall({task:"enrichment_summary"}) returns valid, parseable JSON ===\n');

test('mock enrichment_summary output is valid JSON matching the WebResearch shape (a SUCCESS case, not extraction_parse_failed)', () => {
  const result = mockCall({ task: 'enrichment_summary', system: 'sys', user: RETAILER_TEXT, lead_id: 'test-lead' });
  assert.ok(result.text, 'result.text must be set');

  // The exact production parse path: this must NOT return null (that's what
  // previously produced 'extraction_parse_failed' 100% of the time).
  const extracted = extractJsonLikeProdCode(result.text);
  assert.ok(extracted, 'web-research-provider.ts-style extractJson() must find a valid {...} block');

  for (const key of [
    'is_bakery', 'business_summary', 'estimated_store_count', 'has_physical_store',
    'celebration_focus', 'festival_campaigns', 'wholesale_only', 'online_only', 'product_focus',
    'owner_or_decision_maker', 'detected_pains', 'contact_email', 'contact_phone', 'city', 'area',
    'confidence',
  ]) {
    assert.ok(key in extracted, `expected key '${key}' in the extracted WebResearch object`);
  }
  assert.equal(typeof extracted.confidence, 'number', 'confidence must be a number');
  assert.ok(extracted.confidence >= 0 && extracted.confidence <= 1, 'confidence must be in [0,1]');
});

test('a bakery input → is_bakery:true, celebration_focus:true, festival_campaigns:true, has_physical_store:true', () => {
  const result = mockCall({ task: 'enrichment_summary', system: 'sys', user: RETAILER_TEXT, lead_id: 'test-lead' });
  const extracted = extractJsonLikeProdCode(result.text);
  assert.equal(extracted.is_bakery, true);
  assert.equal(extracted.celebration_focus, true);
  assert.equal(extracted.festival_campaigns, true);
  assert.equal(extracted.has_physical_store, true);
  assert.equal(extracted.estimated_store_count, 2);
  assert.equal(extracted.city, 'Pune');
});

test('an unrelated (non-bakery) input → is_bakery:false, celebration_focus:false (proves input-sensitivity, not a fixed blob)', () => {
  const result = mockCall({ task: 'enrichment_summary', system: 'sys', user: UNRELATED_TEXT, lead_id: 'test-lead' });
  const extracted = extractJsonLikeProdCode(result.text);
  assert.equal(extracted.is_bakery, false);
  assert.equal(extracted.celebration_focus, false);
  assert.equal(extracted.city, null);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
