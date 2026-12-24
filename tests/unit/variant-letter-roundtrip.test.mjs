/**
 * Round-trip test: nextVariantLetter (kb-promotion) ↔ parseVariantLabel (bandit).
 *
 * widened parseVariantLabel's variant-letter grammar to also
 * accept the channel-qualified compound letters (`D_email`, `C_enterprise`,
 * ...) that config/kb/intents/*.yaml already ships today — pre-fix, every
 * outbound Message stamped with one of these silently failed to credit/
 * decrement its arm (recordOutcome/recordVariantRejection no-op'd). Sections
 * 5-6 below enumerate the REAL variant_letter values from those YAML files
 * (not a hand-picked subset) and exercise the actual Mongo-backed crediting
 * path so a regression here reintroduces a live, not hypothetical, bug.
 *
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs) for
 * Section 6 only; Sections 1-5 need no Mongo/Redis/API keys.
 *
 * Run: npx tsc && npm run build && node tests/unit/variant-letter-roundtrip.test.mjs
 */

// Must be set BEFORE any dynamic imports (ESM static imports are hoisted — use await import() below)
process.env.MONGODB_URI        ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME    ||= 'acme-test';
process.env.REDIS_URL          ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE   ||= 'mock';
process.env.AGENT_ENV          ||= 'local';
process.env.DISABLE_QUEUE      ||= '1';
process.env.DRY_RUN            ||= 'true';
process.env.RESEND_API_KEY     ||= 're_test_stub';
process.env.EMAIL_FROM_COLD    ||= 'test@acme.example';

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { nextVariantLetter } = await import('../../dist/conversation/kb-promotion.js');
const { parseVariantLabel }  = await import('../../dist/learning/bandit.js');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
    failed++;
  }
}

// ── Test 1: Single-letter variants A-Z all round-trip ──────────────────────────
console.log('\nTest 1 — single-letter variants round-trip');
for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  check(`KB:pricing_question/${letter} parses`, () => {
    const parsed = parseVariantLabel(`KB:pricing_question/${letter}`);
    assert.ok(parsed !== null, `should not be null`);
    assert.equal(parsed.intent_key, 'pricing_question');
    assert.equal(parsed.variant_letter, letter);
  });
}
check('KB-semantic:demo_request/B parses', () => {
  const parsed = parseVariantLabel('KB-semantic:demo_request/B');
  assert.ok(parsed !== null);
  assert.equal(parsed.intent_key, 'demo_request');
  assert.equal(parsed.variant_letter, 'B');
});

// ── Test 2: Overflow letter round-trips ────────────────────────────────────────
console.log('\nTest 2 — nextVariantLetter overflow round-trips through parseVariantLabel');
check('nextVariantLetter with all 26 taken emits multi-char overflow', () => {
  const allLetters = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''));
  const overflowLetter = nextVariantLetter(allLetters);
  assert.ok(overflowLetter.length > 1, `expected multi-char, got '${overflowLetter}'`);
  assert.ok(/^Z[0-9]+$/.test(overflowLetter), `expected Z<digits>, got '${overflowLetter}'`);

  const label = `KB:pricing_question/${overflowLetter}`;
  const parsed = parseVariantLabel(label);
  assert.ok(parsed !== null, `overflow label '${label}' must parse (was null)`);
  assert.equal(parsed.intent_key, 'pricing_question');
  assert.equal(parsed.variant_letter, overflowLetter);
});
check('Z26 label parses as variant_letter Z26', () => {
  const parsed = parseVariantLabel('KB:pricing_question/Z26');
  assert.ok(parsed !== null);
  assert.equal(parsed.intent_key, 'pricing_question');
  assert.equal(parsed.variant_letter, 'Z26');
});
check('Z27 label parses as variant_letter Z27', () => {
  const parsed = parseVariantLabel('KB:pricing_question/Z27');
  assert.ok(parsed !== null);
  assert.equal(parsed.variant_letter, 'Z27');
});
check('KB-semantic:intent/Z99 parses', () => {
  const parsed = parseVariantLabel('KB-semantic:intent/Z99');
  assert.ok(parsed !== null);
  assert.equal(parsed.intent_key, 'intent');
  assert.equal(parsed.variant_letter, 'Z99');
});

// ── Test 3: Non-KB labels return null ─────────────────────────────────────────
console.log('\nTest 3 — non-KB labels return null');
const nullCases = [
  'cache:pricing_question',
  'AI:demo_request',
  'opener:wa_template/A',
  'KB:pricing_question',        // no slash+letter
  'KB:pricing_question/',       // empty letter
  'KB:pricing_question/a',      // lowercase — not a valid letter
  'KB:pricing_question/AA',     // two uppercase letters — not emitted by nextVariantLetter
  'KB:pricing_question/A_',     // trailing underscore with no suffix — not a real compound form
  'KB:pricing_question/_email', // no leading letter
];
for (const label of nullCases) {
  check(`'${label}' returns null`, () => {
    const parsed = parseVariantLabel(label);
    assert.equal(parsed, null, `expected null for '${label}'`);
  });
}

// ── Test 4: No regression on existing labels ───────────────────────────────────
console.log('\nTest 4 — no regression on previously-valid labels');
const regressionCases = [
  ['KB:pricing_question/A',      { intent_key: 'pricing_question', variant_letter: 'A' }],
  ['KB:pricing_question/Z',      { intent_key: 'pricing_question', variant_letter: 'Z' }],
  ['KB-semantic:demo_request/C', { intent_key: 'demo_request',     variant_letter: 'C' }],
  ['KB:follow_up/M',             { intent_key: 'follow_up',        variant_letter: 'M' }],
];
for (const [label, expected] of regressionCases) {
  check(`'${label}' still parses correctly`, () => {
    const parsed = parseVariantLabel(label);
    assert.ok(parsed !== null, `should not be null`);
    assert.equal(parsed.intent_key, expected.intent_key);
    assert.equal(parsed.variant_letter, expected.variant_letter);
  });
}

// ── Test 5: every real variant_letter in config/kb/intents/*.yaml round-trips ──
console.log('\nTest 5 — every variant_letter actually shipped in config/kb/intents/*.yaml round-trips');

const kbIntentsDir = path.join(__dirname, '../..', 'config', 'kb', 'intents');
const kbFixtures = []; // { intent_key, variant_letter }[]
for (const file of readdirSync(kbIntentsDir)) {
  if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue; // skips _TODO_ONBOARDING_INTENTS.md
  const doc = parseYaml(readFileSync(path.join(kbIntentsDir, file), 'utf8'));
  const intent_key = doc?.intent_key;
  for (const v of doc?.variants ?? []) {
    if (v?.variant_letter) kbFixtures.push({ intent_key, variant_letter: v.variant_letter, file });
  }
}

// Sanity: this run actually found the compound-letter forms the fix targets —
// if kbFixtures stops containing these, the enumeration below is silently
// testing nothing and the test would give false confidence.
const foundLetters = new Set(kbFixtures.map((f) => f.variant_letter));
for (const mustHave of ['D_email', 'B_email', 'C_enterprise', 'C_email']) {
  check(`config/kb/intents/*.yaml still contains a '${mustHave}' fixture (enumeration sanity)`, () => {
    assert.ok(foundLetters.has(mustHave), `expected to find variant_letter '${mustHave}' in the KB YAMLs`);
  });
}
check('at least one real KB variant_letter fixture was discovered', () => {
  assert.ok(kbFixtures.length > 0, 'expected to discover at least one variant_letter fixture from config/kb/intents/*.yaml');
});

for (const { intent_key, variant_letter, file } of kbFixtures) {
  check(`${file}: KB:${intent_key}/${variant_letter} round-trips`, () => {
    const parsed = parseVariantLabel(`KB:${intent_key}/${variant_letter}`);
    assert.ok(parsed !== null, `KB:${intent_key}/${variant_letter} must parse (was null pre-fix for compound letters)`);
    assert.equal(parsed.intent_key, intent_key);
    assert.equal(parsed.variant_letter, variant_letter);
  });
}

// ── Test 6: a D_email-style variant actually credits/decrements its arm ────────
// (end-to-end via the real Mongo-backed recordVariantRejection — pre-fix this
// silently returned null instead of penalizing the arm)
console.log('\nTest 6 — a compound-letter variant_label actually credits its bandit arm (not a silent no-op)');

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { recordVariantRejection } = await import('../../dist/learning/bandit.js');

// Pre-fix, parseVariantLabel('KB:pricing_question/D_email') returned null, so
// recordVariantRejection short-circuited to null and never touched Mongo —
// call it first (await), then assert synchronously so a failed assertion is
// actually caught by `check` instead of becoming an unhandled rejection.
const rejectResult = await recordVariantRejection('KB:pricing_question/D_email');
check("recordVariantRejection('KB:pricing_question/D_email') does NOT no-op", () => {
  assert.ok(rejectResult !== null, 'recordVariantRejection must not no-op for a real KB compound-letter variant');
  assert.equal(rejectResult.alpha, 2, 'fresh arm seeded at the Beta(2,2) prior — alpha unchanged by a rejection');
  assert.equal(rejectResult.beta, 3, 'fresh arm penalized: beta 2 -> 3');
});

const compoundArm = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: 'D_email' }).lean();
check("a VariantStats row was actually persisted for 'D_email' (not silently dropped)", () => {
  assert.ok(compoundArm !== null, 'expected a persisted VariantStats row for D_email');
});
check('persisted variant_letter preserves the full compound form', () => {
  assert.equal(compoundArm?.variant_letter, 'D_email');
});

await stopTestMongo();

// ── Summary ────────────────────────────────────────────────────────────────────
console.log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
