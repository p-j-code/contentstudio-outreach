/**
 * per-brand conversation scoring + per-brand safety floor
 *.
 *
 * Proves the two halves of the brand safety floor:
 *   1. scoreConversation STAMPS the conversation's own brand on the
 *      ConversationScore it writes — a Globex conversation's score carries
 *      brand:'globex', NEVER the schema-default brand ('acme').
 *   2. guardSend() resolves shadow_mode + pause PER BRAND — brand A can be
 *      shadowed/paused while brand B keeps sending; the GLOBAL halt still blocks
 *      everyone. dry-run + whitelist stay the env-level floor.
 *
 * NON-VACUOUS by construction: every assertion names a NON-DEFAULT scoped brand
 * ('globex') alongside defaultBrand() ('acme'). If the score stamp were
 * dropped, the globex score would fall back to the schema thunk → 'acme' and
 * the Section-1 asserts would FAIL. If guardSend resolved shadow/pause globally
 * (forgot to thread brand), the globex-only blocks would also block acme and
 * the Section-2/3 asserts would FAIL.
 *
 * Redis: `halt-flag` normally uses bullmqConnection() (ioredis), which the
 * `test:unit` suite has no live Redis for. We inject an in-memory connection via
 * the `__setHaltConnectionForTest` seam, so both the direct halt-flag
 * round-trip AND the guardSend pause path run hermetically. Shadow runs config-
 * only through the `__setBrandOverlayForTest` seam (no Redis).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-safety-floor.test.mjs
 */

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
// Per-brand shadow/pause are the testable levers — they only matter once dry-run
// is OFF (dry-run is the env-global short-circuit, gate 1). Force it off here so
// guardSend reaches the halt + shadow gates. Hard-set (not ||=) so a local .env
// with DRY_RUN=true can't mask the test; dotenv never overrides an existing var.
process.env.DRY_RUN = 'false';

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
const { Types } = await import('mongoose');

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { guardSend } = await import('../../dist/engagement/whitelist-guard.js');
const { setHalt, isHalted, getHaltReasons, __setHaltConnectionForTest } = await import(
  '../../dist/engagement/halt-flag.js'
);
const { scoreConversation } = await import('../../dist/learning/score-conversation.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');

// brand A = default ('acme'); brand B = NON-default ('globex').
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');
assert.equal(BRAND_A, 'acme', 'default brand should be acme in local config');

// ============================================================
// Section 1 — scoreConversation stamps the conversation's own brand
// ============================================================
console.log('\nSection 1 — ConversationScore.brand is the conversation brand, not the schema thunk default');

await startTestMongo();
await clearTestDb();

async function seedConversation(brand) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand} test store`,
    tier: 'B',
    pipeline_stage: 'engaged',
    deal_weight: 10,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: new Date(Date.now() - 3 * 86400000),
    last_activity_at: new Date(),
    total_outbound: 2,
    total_inbound: 1,
    total_turns: 3,
  });
  const account_id = new Types.ObjectId();
  await Message.create({
    brand,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi there, interested in our catalog?',
    variant_label: 'KB:opener/A',
    sent_at: new Date(Date.now() - 2 * 86400000),
  });
  await Message.create({
    brand,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id,
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Yes, please share more details.',
  });
  return conv;
}

const globexConv = await seedConversation(BRAND_B);
const acmeConv = await seedConversation(BRAND_A);

const globexOutcome = await scoreConversation(String(globexConv._id));
const acmeOutcome = await scoreConversation(String(acmeConv._id));
ok('scoreConversation(globex) returned an outcome', globexOutcome !== null, true);
ok('scoreConversation(acme) returned an outcome', acmeOutcome !== null, true);

const globexScore = await ConversationScore.findOne({ conversation_id: globexConv._id }).lean();
const acmeScore = await ConversationScore.findOne({ conversation_id: acmeConv._id }).lean();

// THE no-leak assertion: a dropped stamp would let the schema brand thunk fire on
// insert → defaultBrand() = 'acme' → this would read 'acme' and FAIL.
ok('globex score row carries brand=globex (stamp, not thunk default)', globexScore?.brand, BRAND_B);
ok('acme score row carries brand=acme', acmeScore?.brand, BRAND_A);
// Exactly one score per conversation (upsert key unchanged: { conversation_id }).
ok('exactly one ConversationScore for the globex conversation', await ConversationScore.countDocuments({ conversation_id: globexConv._id }), 1);
// Cross-brand isolation: no globex-branded score points at the acme conv.
ok('no globex-branded score for the acme conversation', await ConversationScore.countDocuments({ brand: BRAND_B, conversation_id: acmeConv._id }), 0);

await stopTestMongo();

// ============================================================
// Section 2 — guardSend resolves shadow_mode PER BRAND (config-only, hermetic)
// ============================================================
console.log('\nSection 2 — guardSend shadow gate is per brand (forBrand overlay); acme unaffected');

// Inject an in-memory halt connection so the halt gate (gate 2) is reachable
// without a live Redis — and so Section 3 can drive brand-keyed halts.
const store = new Map();
const mockRedis = {
  async get(k) {
    return store.has(k) ? store.get(k) : null;
  },
  async set(k, v) {
    store.set(k, v);
    return 'OK';
  },
  async del(k) {
    return store.delete(k) ? 1 : 0;
  },
};
__setHaltConnectionForTest(mockRedis);

// globex goes into shadow via its overlay. acme has no overlay
// → base shadow_mode (false in local) → single-brand identical.
config().__setBrandOverlayForTest(BRAND_B, { agent: { shadow_mode: true } });

// Contact whitelisted via allow_any_internal_domain (contacts.local.yaml) so the
// non-prod whitelist gate (gate 3) passes and we actually reach the shadow gate.
function msgFor(brand) {
  const meta = { lead_id: 'lead-x', draft_id: 'draft-x' };
  if (brand !== undefined) meta.brand = brand;
  return { to: 'qa@acme.example', body: 'hello from the agent', account_id: 'acct-1', metadata: meta };
}

const globexShadow = await guardSend('test', 'email', msgFor(BRAND_B));
const acmeShadow = await guardSend('test', 'email', msgFor(BRAND_A));
ok('globex send BLOCKED (its overlay shadow_mode=true)', globexShadow.allowed, false);
ok('globex block reason is shadow_mode (reached gate 4, not dry_run/halt/whitelist)', globexShadow.reason, 'shadow_mode');
ok('acme send ALLOWED (base shadow_mode=false — not affected by globex)', acmeShadow.allowed, true);

// Brand omitted → resolves to defaultBrand() (acme) → not shadowed → allowed.
// Proves the `?? defaultBrand()` fallback and single-brand-identical behaviour.
const noBrand = await guardSend('test', 'email', msgFor(undefined));
ok('brand-less metadata resolves to default brand → allowed (single-brand identical)', noBrand.allowed, true);

// ============================================================
// Section 3 — guardSend resolves PAUSE per brand; global halt blocks everyone
// ============================================================
console.log('\nSection 3 — guardSend halt gate is per brand; the global halt still blocks all brands');

// Isolate from Section 2: drop globex's shadow overlay so the halt gate is what
// decides (gate 2 precedes gate 4 anyway, but this keeps the reasons unambiguous).
config().__setBrandOverlayForTest(BRAND_B, {});
store.clear();

// 3a — brand-specific pause blocks only that brand.
await setHalt('paused', true, BRAND_B);
const globexPaused = await guardSend('test', 'email', msgFor(BRAND_B));
const acmeDuringGlobexPause = await guardSend('test', 'email', msgFor(BRAND_A));
ok('globex send BLOCKED by its own pause', globexPaused.allowed, false);
ok('globex block reason is halted', globexPaused.reason, 'halted');
ok('acme send ALLOWED during a globex-only pause', acmeDuringGlobexPause.allowed, true);

// 3b — clearing the brand pause unblocks the brand.
await setHalt('paused', false, BRAND_B);
const globexAfterClear = await guardSend('test', 'email', msgFor(BRAND_B));
ok('globex send ALLOWED after its pause is cleared', globexAfterClear.allowed, true);

// 3c — the GLOBAL halt (no brand) blocks every brand.
await setHalt('paused', true);
const globexGlobal = await guardSend('test', 'email', msgFor(BRAND_B));
const acmeGlobal = await guardSend('test', 'email', msgFor(BRAND_A));
ok('global pause blocks globex', globexGlobal.allowed, false);
ok('global pause blocks acme too', acmeGlobal.allowed, false);
ok('acme global-pause reason is halted', acmeGlobal.reason, 'halted');
await setHalt('paused', false);

// ============================================================
// Section 4 — halt-flag brand-keyed round-trip (global preserved)
// ============================================================
console.log('\nSection 4 — setHalt/isHalted/getHaltReasons are brand-keyed; global keys preserved');

store.clear();

// Brand pause: visible to that brand + status, invisible to other brands + global.
await setHalt('paused', true, BRAND_B);
ok('isHalted(globex) true after globex pause', await isHalted(BRAND_B), true);
ok('isHalted(acme) false (brand isolation)', await isHalted(BRAND_A), false);
ok('isHalted() global false (brand pause is not a global pause)', await isHalted(), false);
ok('getHaltReasons(globex) includes paused', (await getHaltReasons(BRAND_B)).includes('paused'), true);
ok('getHaltReasons(acme) empty', (await getHaltReasons(BRAND_A)).length, 0);
ok('getHaltReasons() global empty', (await getHaltReasons()).length, 0);

// Independent reasons coexist per brand.
await setHalt('forced_shadow', true, BRAND_B);
await setHalt('paused', false, BRAND_B);
ok('still halted via forced_shadow after paused cleared', await isHalted(BRAND_B), true);
ok('getHaltReasons(globex) now forced_shadow only', JSON.stringify(await getHaltReasons(BRAND_B)), JSON.stringify(['forced_shadow']));
await setHalt('forced_shadow', false, BRAND_B);
ok('isHalted(globex) false after all brand reasons cleared', await isHalted(BRAND_B), false);

// Global halt is seen by every brand (back-compat all-brands kill switch).
await setHalt('paused', true);
ok('global pause → isHalted() true', await isHalted(), true);
ok('global pause → isHalted(globex) true', await isHalted(BRAND_B), true);
ok('global pause → isHalted(acme) true', await isHalted(BRAND_A), true);
ok('global pause → getHaltReasons() includes paused', (await getHaltReasons()).includes('paused'), true);
await setHalt('paused', false);
ok('global cleared → isHalted() false', await isHalted(), false);

// Restore the real connection so nothing else in-process is affected.
__setHaltConnectionForTest(null);

// ============================================================
// Summary
// ============================================================
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ scores carry their conversation brand; guardSend resolves shadow + pause per brand (global halt preserved).');
  process.exit(0);
}
