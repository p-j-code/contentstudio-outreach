/**
 * O4-3: attribution matcher (closes the O4 attribution bridge).
 *
 * Proves the matcher joins an inbound back to its originating ContentPost and
 * locks content_id/pillar onto the Lead, with the four requirement guarantees:
 *
 *   - Stamp on FIRST match (CTA token): a DM carrying a known token →
 *     first_discovered_content_id === post.content_id, pillar === post.pillar,
 *     and lead.brand is UNCHANGED (never copied from the post).
 *   - Idempotent across turns, NON-VACUOUS: a second inbound carrying a
 *     DIFFERENT valid token does NOT re-stamp (first-match lock). And the
 *     race-safe conditional update holds even against a STALE in-memory lead
 *     whose DB row was already stamped (no double-stamp).
 *   - No-match / unknown token: lead stays un-stamped, NO throw (total).
 *   - Cross-brand isolation (the leak bar), NON-VACUOUS: a token that
 *     exists ONLY under brand-B with a brand-A lead → no attribution. The same
 *     token IS findable brand-LESS (row proven to exist) so the test isn't vacuous.
 *   - IG-ref path: an instagram inbound whose raw carries a story id ==
 *     ContentPost.platform_post_id under the lead's brand → stamped via the
 *     second lookup.
 *   - The two pluggable extractors (extractCtaToken / extractIgPostRef) are
 *     unit-tested directly, including safe navigation of a malformed msg.raw.
 *
 * Drives the EXPORTED attributeLead/extractCtaToken/extractIgPostRef directly —
 * no orchestrator, no BullMQ, no Redis.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/attribution.test.mjs
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

async function noThrow(label, fn) {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${label}: threw ${err?.message ?? err}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { ContentPost } = await import('../../dist/db/models/content-post.js');
const { attributeLead, extractCtaToken, extractIgPostRef } = await import(
  '../../dist/conversation/attribution.js'
);
const { defaultBrand } = await import('../../dist/config/brand.js');

const BRAND_A = defaultBrand(); // 'acme'
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

// Build indexes once so the partial-unique on platform_post_id is real (seeds
// below keep platform_post_ids distinct so they never collide).
await ContentPost.syncIndexes();

// ── helpers ───────────────────────────────────────────────────────────────────
let contentSeq = 0;
async function seedPost(fields) {
  contentSeq++;
  return ContentPost.create({
    brand: BRAND_A,
    content_id: `c${contentSeq}`,
    platform: 'instagram',
    platform_post_id: `pp_${contentSeq}`,
    pillar: 'education',
    ...fields,
  });
}

let leadSeq = 0;
async function seedLead(brand) {
  leadSeq++;
  return Lead.create({
    source: 'mock',
    business_name: `Test Baker ${leadSeq}`,
    ...(brand !== undefined && { brand }),
  });
}

function inbound({ body = '', channel = 'whatsapp', raw = null } = {}) {
  return { from: 'tester', body, channel, account_id: '', raw, received_at: new Date() };
}

async function refetch(id) {
  return Lead.findById(id).lean();
}

// ============================================================
// Section 0 — the two pluggable extractors in isolation
// ============================================================
console.log('\nSection 0 — extractCtaToken (Q4) + extractIgPostRef (D3) unit behavior');

ok('extractCtaToken pulls token after ref:', extractCtaToken('Hi! saw your reel ref:tok_c1 — interested'), 'tok_c1');
ok('extractCtaToken handles ref= form', extractCtaToken('coupon ref=AB-12_x please'), 'AB-12_x');
ok('extractCtaToken is case-insensitive on the marker', extractCtaToken('REF: TOK9'), 'TOK9');
ok('extractCtaToken returns null when no token', extractCtaToken('just a normal hello'), null);
ok('extractCtaToken returns null on empty body', extractCtaToken(''), null);

ok('extractIgPostRef reads reply_to.story.id', extractIgPostRef({ message: { reply_to: { story: { id: 'story_77' } } } }), 'story_77');
ok('extractIgPostRef reads share/reel attachment payload.id', extractIgPostRef({ message: { attachments: [{ type: 'story_mention', payload: { id: 'media_88' } }] } }), 'media_88');
ok('extractIgPostRef returns null for a plain text DM', extractIgPostRef({ message: { text: 'hello' } }), null);
ok('extractIgPostRef safely returns null on null raw', extractIgPostRef(null), null);
ok('extractIgPostRef safely returns null on a non-object raw', extractIgPostRef('garbage'), null);
ok('extractIgPostRef safely returns null on a malformed message', extractIgPostRef({ message: 42 }), null);

// ============================================================
// Section 1 — stamp on FIRST match (CTA token); brand unchanged
// ============================================================
console.log('\nSection 1 — DM with a known CTA token → content_id/pillar stamped; brand unchanged');

const post1 = await seedPost({ cta_token: 'tok_one', pillar: 'social_proof' });
const lead1 = await seedLead(); // defaults to BRAND_A
ok('seeded lead defaults to brand A', lead1.brand, BRAND_A);

await attributeLead(lead1, inbound({ body: 'love it! ref:tok_one' }));
const lead1db = await refetch(lead1._id);
ok('first_discovered_content_id stamped from the matched post', lead1db.first_discovered_content_id, post1.content_id);
ok('pillar stamped from the matched post', lead1db.pillar, 'social_proof');
ok('lead.brand UNCHANGED (never copied from the post)', lead1db.brand, BRAND_A);
ok('in-memory lead mirrored the stamp', lead1.first_discovered_content_id, post1.content_id);

// ============================================================
// Section 2 — idempotent across turns (first-match lock), NON-VACUOUS
// ============================================================
console.log('\nSection 2 — a later DM with a DIFFERENT valid token does NOT re-stamp');

const post2 = await seedPost({ cta_token: 'tok_two', pillar: 'education' });
// Re-fetch the lead so the in-memory guard reflects the persisted (already-stamped) state.
const lead1again = await Lead.findById(lead1._id);
await attributeLead(lead1again, inbound({ body: 'also ref:tok_two now' }));
const lead1db2 = await refetch(lead1._id);
ok('content_id NOT re-stamped to the second post (first-match lock)', lead1db2.first_discovered_content_id, post1.content_id);
ok('pillar NOT re-stamped either', lead1db2.pillar, 'social_proof');
assert.notEqual(post1.content_id, post2.content_id, 'sanity: the two posts are distinct');

// Race-safe conditional update: a STALE in-memory lead (unset) whose DB row was
// already stamped must NOT double-stamp — the {$in:[null,undefined]} guard wins.
console.log('\nSection 2b — race-safe conditional update against a stale in-memory lead');
const racePost = await seedPost({ cta_token: 'tok_race', content_id: 'race_winner', pillar: 'pricing' });
const raceLead = await seedLead();
// Capture a STALE handle BEFORE stamping (its in-memory field is still unset).
const staleHandle = await Lead.findById(raceLead._id);
// Stamp the DB row out-of-band (simulating the inbound that won the race).
await Lead.updateOne(
  { _id: raceLead._id },
  { $set: { first_discovered_content_id: 'race_winner', pillar: 'pricing' } },
);
// The stale handle still thinks it's unset → passes the cheap guard → but the
// DB-level conditional update must be a no-op (field already set).
await attributeLead(staleHandle, inbound({ body: 'ref:tok_race' }));
const raceDb = await refetch(raceLead._id);
ok('stale-lead attribution did NOT overwrite the winner (race-safe)', raceDb.first_discovered_content_id, 'race_winner');
ok('stale-lead attribution did NOT overwrite pillar', raceDb.pillar, 'pricing');

// ============================================================
// Section 3 — no token / unknown token → un-stamped, no throw
// ============================================================
console.log('\nSection 3 — no token / unknown token → lead un-stamped, total (no throw)');

const leadNoTok = await seedLead();
await noThrow('attributeLead with no token returns cleanly', () =>
  attributeLead(leadNoTok, inbound({ body: 'plain hello, no token here' })),
);
ok('lead with no token stays un-stamped', (await refetch(leadNoTok._id)).first_discovered_content_id ?? null, null);

const leadUnknown = await seedLead();
await noThrow('attributeLead with an unknown token returns cleanly', () =>
  attributeLead(leadUnknown, inbound({ body: 'ref:tok_does_not_exist' })),
);
ok('lead with an unknown token stays un-stamped', (await refetch(leadUnknown._id)).first_discovered_content_id ?? null, null);

// ============================================================
// Section 4 — cross-brand isolation (the leak bar), NON-VACUOUS
// ============================================================
console.log('\nSection 4 — a brand-A lead never attributes to a brand-B post');

const tokB = 'tok_brandB_only';
await ContentPost.create({
  brand: BRAND_B,
  content_id: 'CB1',
  platform: 'instagram',
  platform_post_id: 'pp_brandB_1',
  pillar: 'education',
  cta_token: tokB,
});
// NON-VACUOUS proof: the token IS findable with a brand-LESS lookup (row exists).
const brandlessHit = await ContentPost.findOne({ cta_token: tokB }).lean();
ok('the brand-B post exists and a brand-less lookup WOULD match it', brandlessHit?.content_id, 'CB1');

const leadA = await seedLead(BRAND_A);
await attributeLead(leadA, inbound({ body: `interested ref:${tokB}` }));
ok('brand-A lead NOT attributed to the brand-B post (brand-scoped lookup)',
  (await refetch(leadA._id)).first_discovered_content_id ?? null, null);

// ============================================================
// Section 5 — IG post/story ref path (second lookup)
// ============================================================
console.log('\nSection 5 — instagram inbound with a story ref → stamped via {platform,platform_post_id}');

const igPost = await seedPost({ platform_post_id: 'ig_story_999', pillar: 'social_proof', cta_token: undefined });
const igLead = await seedLead();
const igRaw = { message: { reply_to: { story: { id: 'ig_story_999' } } }, _our_account: 'acc', _mid: 'm1' };
await attributeLead(igLead, inbound({ body: '[story_reply]', channel: 'instagram', raw: igRaw }));
const igDb = await refetch(igLead._id);
ok('IG story-ref inbound stamped content_id via the platform_post_id lookup', igDb.first_discovered_content_id, igPost.content_id);
ok('IG path stamped pillar too', igDb.pillar, 'social_proof');

// The IG lookup is also brand-scoped: a whatsapp/no-token inbound on the SAME
// raw ref but a different lookup channel must not match (defensive sanity — the
// IG branch only runs for channel==='instagram').
const igLeadWhats = await seedLead();
await attributeLead(igLeadWhats, inbound({ body: '[story_reply]', channel: 'whatsapp', raw: igRaw }));
ok('the IG-ref branch does NOT run for a non-instagram channel', (await refetch(igLeadWhats._id)).first_discovered_content_id ?? null, null);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ attribution matcher stamps content_id/pillar on first brand-scoped match; idempotent + race-safe across turns; no cross-brand attribution; IG-ref path works.');
}
