/**
 * Per-brand OpenerVariant isolation in the channel
 * selector's reply-rate tiebreak.
 *
 * Proves selectOutreachChannel's best_reply_rate aggregation
 * (channel-selector.ts) is scoped to the calling brand: a brand-B lead with
 * two eligible channels must pick brand B's OWN winning channel, never a
 * channel that only wins because brand A's pooled data leaks in.
 *
 * NON-VACUOUS by construction: brand A is seeded with a LARGE, strongly
 * winning whatsapp sample (900/1000 replies) and a losing email sample
 * (10/1000). Brand B is seeded with the OPPOSITE winner — email wins
 * (95/100) and whatsapp loses (5/100) — but at smaller volume. If the
 * aggregation's $match dropped brand (the bug), pooling both brands' counts
 * would overwhelm brand B's own signal with brand A's larger volume and the
 * tiebreak would pick whatsapp for brand B — the WRONG, cross-brand-leaked
 * answer. With the fix (`$match: { brand }`), brand B's pick reads only its
 * own 100-sample rows and correctly picks email.
 * (Mutation check: drop the `brand: opts.brand` clause from the aggregation's
 * $match in channel-selector.ts and re-run — Section 3 goes red, picking
 * 'whatsapp' instead of 'email'.)
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-channel-selector-isolation.test.mjs
 */

import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

async function seedOpenerVariant({ brand, channel, sent, replies }) {
  await OpenerVariant.create({
    brand,
    template_family: `fam_${brand}_${channel}`,
    variant_letter: 'A',
    persona: 'default',
    language: 'en',
    channel,
    sample_size: sent,
    sent_count: sent,
    replies_7d: replies,
  });
}

async function makeLead(brand) {
  return Lead.create({
    source: 'mock',
    business_name: `Test Biz ${brand}`,
    brand,
    channels: {
      whatsapp: { number: '+910000010001', verified: true, opted_in: true },
      email: { address: `lead-${brand}@example.com`, verified: true, unsubscribed: false },
    },
  });
}

// ============================================================
// Section 1 — seed brand A (whatsapp wins, large volume) and brand B
// (email wins, smaller volume) on the SAME two channels.
// ============================================================
console.log('\nSection 1 — seed brand A (whatsapp wins big) + brand B (email wins, opposite)');

await seedOpenerVariant({ brand: BRAND_A, channel: 'whatsapp', sent: 1000, replies: 900 }); // rate 0.9
await seedOpenerVariant({ brand: BRAND_A, channel: 'email', sent: 1000, replies: 10 }); // rate 0.01
await seedOpenerVariant({ brand: BRAND_B, channel: 'whatsapp', sent: 100, replies: 5 }); // rate 0.05
await seedOpenerVariant({ brand: BRAND_B, channel: 'email', sent: 100, replies: 95 }); // rate 0.95

ok('brand A has 2 OpenerVariant rows', await OpenerVariant.countDocuments({ brand: BRAND_A }), 2);
ok('brand B has 2 OpenerVariant rows', await OpenerVariant.countDocuments({ brand: BRAND_B }), 2);

// ============================================================
// Section 2 — the actual fix: selectOutreachChannel(brand B) must pick
// brand B's OWN winner (email), never brand A's pooled-in winner (whatsapp).
// ============================================================
console.log("\nSection 2 — selectOutreachChannel(brand B) picks brand B's own winner (email)");

const leadB = await makeLead(BRAND_B);
const pickB = await selectOutreachChannel({
  lead: leadB,
  brand: BRAND_B,
  priority: ['whatsapp', 'email'],
  used: [],
  liveAdapters: ['whatsapp', 'email'],
});

ok('brand B pick is not null', pickB !== null, true);
ok("brand B's tiebreak reason is 'best_reply_rate'", pickB?.reason, 'best_reply_rate');
ok("brand B picks its OWN winner 'email' (rate 0.95), not brand A's 'whatsapp'", pickB?.channel, 'email');
ok('brand B pick is NOT whatsapp (no cross-brand leak)', pickB?.channel !== 'whatsapp', true);
ok("brand B's reply_rate_hint reflects its OWN data (0.95), not the pooled rate", pickB?.reply_rate_hint, 0.95);

// ============================================================
// Section 3 — control: selectOutreachChannel(brand A) still picks brand A's
// own winner (whatsapp) — proves the mechanism reads real per-brand data
// rather than always defaulting to priority order or always the other value.
// ============================================================
console.log("\nSection 3 — control: selectOutreachChannel(brand A) picks its own winner (whatsapp)");

const leadA = await makeLead(BRAND_A);
const pickA = await selectOutreachChannel({
  lead: leadA,
  brand: BRAND_A,
  priority: ['whatsapp', 'email'],
  used: [],
  liveAdapters: ['whatsapp', 'email'],
});

ok("brand A picks its own winner 'whatsapp' (rate 0.9)", pickA?.channel, 'whatsapp');
ok("brand A's reply_rate_hint reflects its own data (0.9)", pickA?.reply_rate_hint, 0.9);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ selectOutreachChannel\'s reply-rate tiebreak is brand-scoped — a brand always picks its OWN winning channel, never one leaked in from another brand\'s pooled data.',
  );
}
