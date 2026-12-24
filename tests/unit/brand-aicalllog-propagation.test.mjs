/**
 * brand propagation guard for AiCallLog.
 *
 * Proves `opts.brand` is threaded from every exercised call site onto the
 * persisted AiCallLog row, and that an absent in-scope brand is the only thing
 * that falls back to defaultBrand().
 *
 * ── Why this is NON-VACUOUS (the schema-default trap) ─────────────────────────
 * AiCallLog.brand has a schema-level thunk default (`default: () => defaultBrand()`),
 * so a null/undefined brand row is nearly impossible — a FORGOTTEN thread does
 * not yield null, it silently yields defaultBrand() ('acme'). That is exactly
 * the corruption we fear: a Globex call logged as an Acme call, no error.
 *
 * Therefore the load-bearing assertions drive each in-scope path with a
 * NON-DEFAULT brand (SCOPED='globex', distinct from defaultBrand()) and assert
 * the row carries EXACTLY 'globex'. If a call site forgot to thread brand, the
 * row would carry defaultBrand() ('acme') ≠ 'globex' → the assertion FAILS.
 * (We assert SCOPED !== defaultBrand() up front so this is provably detectable.)
 *
 * The no-brand paths (template lifecycle, discovery classification) have no
 * in-scope entity and pass defaultBrand() explicitly at the call site.
 *
 * ── Embedding caveat ──────────────────────────────────────────────────────────
 * embedTexts() short-circuits to mockEmbed() in mock mode and writes NO AiCallLog
 * row, so the embedding path cannot be proven end-to-end here. Instead we assert
 * the exported `buildEmbedAiCallLog()` seam (the single source of truth for that
 * write) threads linkage.brand and defaults to defaultBrand() — and persist one
 * built row to prove it round-trips through Mongo with the scoped brand.
 *
 * Run: node tests/unit/brand-aicalllog-propagation.test.mjs   (requires `tsc` first)
 */

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand_aicalllog';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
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

function notEqual(label, a, b) {
  if (a !== b) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: both sides are ${JSON.stringify(a)} (expected them to differ)`);
    fail++;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { defaultBrand } = await import('../../dist/config/brand.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { planTurn } = await import('../../dist/conversation/planner.js');
const { classifySentiment } = await import('../../dist/conversation/sentiment-classifier.js');
const { generateOpener, loadOpenerFamilies } = await import('../../dist/conversation/opener-generator.js');
const { webResearchProvider, __setWebFetch } = await import('../../dist/enrichment/web-research-provider.js');
const { buildEmbedAiCallLog } = await import('../../dist/learning/embedding-client.js');
const { __setDnsLookup } = await import('../../dist/enrichment/url-guard.js');

// SCOPED is the non-default in-scope brand. It MUST differ from defaultBrand()
// for the load-bearing asserts to be able to fail on a forgotten thread.
const SCOPED = 'globex';
const DEFAULT = defaultBrand();

// autoIndex off — we only create/read, never rely on an index. Keeps boot fast.
mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_brand_aicalllog' });

const oidStr = () => new mongoose.Types.ObjectId().toString();

/** Poll for the first AiCallLog row matching `filter` (writes are fire-and-forget). */
async function waitForRow(filter, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await AiCallLog.findOne(filter).lean();
    if (row) return row;
    await sleep(50);
  }
  return null;
}

/** Assert the current collection has zero null/undefined/empty-brand rows. */
async function assertNoNullBrand(label) {
  const bad = await AiCallLog.countDocuments({
    $or: [{ brand: null }, { brand: { $exists: false } }, { brand: '' }],
  });
  ok(`${label}: floor — no null/undefined/empty-brand row written`, bad, 0);
}

// ============================================================
// Section 0 — preconditions
// ============================================================
console.log('\nSection 0 — preconditions');
ok('defaultBrand() resolves to "acme" in mock mode', DEFAULT, 'acme');
notEqual('SCOPED brand differs from defaultBrand() (makes asserts non-vacuous)', SCOPED, DEFAULT);

// ============================================================
// Section 1 — planner (in-scope brand)
// ============================================================
console.log('\nSection 1 — planner threads brand → AiCallLog');
await AiCallLog.deleteMany({});
await planTurn({
  lead_id: oidStr(),
  brand: SCOPED,
  business_name: 'Globex Bakes',
  current_stage: 'cold',
  current_deal_weight: 0,
  detected_pains_so_far: [],
  channel: 'whatsapp',
  persona: 'brand_team',
  conversation_history: [],
  kb_context: [],
  product_doc_context: [],
  inbound_body: 'kitne ka hai bhai',
});
const plannerRow = await waitForRow({ task: 'planner' });
ok('planner row exists', !!plannerRow, true);
ok('planner AiCallLog.brand === SCOPED (FAILS if thread forgotten → would be default)', plannerRow?.brand, SCOPED);
await assertNoNullBrand('planner');

// ============================================================
// Section 2 — sentiment (in-scope brand, fire-and-forget path)
// ============================================================
console.log('\nSection 2 — sentiment threads brand → AiCallLog');
await AiCallLog.deleteMany({});
await classifySentiment('haan bhai batao kya plan hai', oidStr(), SCOPED);
const sentimentRow = await waitForRow({ task: 'sentiment' });
ok('sentiment row exists', !!sentimentRow, true);
ok('sentiment AiCallLog.brand === SCOPED (FAILS if thread forgotten)', sentimentRow?.brand, SCOPED);
await assertNoNullBrand('sentiment');

// ============================================================
// Section 3 — opener self-criticism (in-scope brand)
// ============================================================
console.log('\nSection 3 — opener self_criticism threads brand → AiCallLog');
await AiCallLog.deleteMany({});
loadOpenerFamilies();
const opener = await generateOpener({
  lead_id: oidStr(),
  brand: SCOPED,
  business_name: 'Wheatleaf Bakes',
  tier: 'C',
  channel: 'email',
  detected_pains: [],
  enrichment: {
    angle: 'soft_intro',
    business_summary: 'Pune-based celebration cake shop, family-run since 1998.',
    product_focus: 'celebration cakes, sourdough bread',
  },
});
ok('generateOpener produced an opener (self_criticism call fired)', !!opener, true);
const openerRow = await waitForRow({ task: 'self_criticism' });
ok('opener row exists', !!openerRow, true);
ok('opener self_criticism AiCallLog.brand === SCOPED (FAILS if thread forgotten)', openerRow?.brand, SCOPED);
await assertNoNullBrand('opener');

// ============================================================
// Section 4 — web-research enrichment (in-scope brand, lead.brand directly)
// ============================================================
console.log('\nSection 4 — web-research enrichment_summary threads brand → AiCallLog');
await AiCallLog.deleteMany({});
const lead = await Lead.create({
  source: 'mock',
  business_name: 'Globex Retail Bakers',
  brand: SCOPED,
  channels: { website: 'https://globex-retail.example' },
});
// Hermetic site: a public IP for DNS and a stubbed page.
__setDnsLookup(async () => [{ address: '1.2.3.4', family: 4 }]);
__setWebFetch(async () => ({
  status: 200,
  ok: true,
  type: 'basic',
  headers: { get: () => 'text/html' },
  text: async () =>
    '<html><body><h1>Globex Retail Bakers</h1><p>A family-run bread and celebration cake shop in ' +
    'Baner, Pune, making sourdough loaves, birthday cakes and festive hampers.</p></body></html>',
}));
const enrichRes = await webResearchProvider.enrich(lead);
// enrich returns ok:false (mock extraction text isn't parseable JSON) — but the AI
// call fired BEFORE the parse, so the AiCallLog row was written with the brand.
ok('web-research enrich returned a result object', typeof enrichRes === 'object' && enrichRes !== null, true);
const enrichRow = await waitForRow({ task: 'enrichment_summary' });
ok('enrichment_summary row exists', !!enrichRow, true);
ok('web-research AiCallLog.brand === SCOPED (FAILS if thread forgotten)', enrichRow?.brand, SCOPED);
ok('web-research row linked to the lead', String(enrichRow?.lead_id), String(lead._id));
await assertNoNullBrand('web-research');

// ============================================================
// Section 5 — embedding write seam (in-scope brand via builder)
// ============================================================
// Caveat: mock embedTexts() short-circuits before any AiCallLog write, so we
// assert the exported builder (single source of truth) + persist one built row.
console.log('\nSection 5 — embedding write seam (buildEmbedAiCallLog) threads linkage.brand');
const embDocScoped = buildEmbedAiCallLog(
  { model: 'text-embedding-3-small', input_tokens: 12, cost_inr: 0.001, latency_ms: 5 },
  { brand: SCOPED, lead_id: oidStr() },
);
ok('builder: linkage.brand threaded onto doc', embDocScoped.brand, SCOPED);
notEqual('builder: scoped brand differs from default (non-vacuous)', embDocScoped.brand, DEFAULT);

const embDocNoBrand = buildEmbedAiCallLog(
  { model: 'm', input_tokens: 1, cost_inr: 0, latency_ms: 1 },
  { lead_id: oidStr() },
);
ok('builder: absent linkage.brand defaults to defaultBrand() (never null)', embDocNoBrand.brand, DEFAULT);

const embDocNoLinkage = buildEmbedAiCallLog({ model: 'm', input_tokens: 1, cost_inr: 0, latency_ms: 1 });
ok('builder: no linkage at all defaults to defaultBrand() (never null)', embDocNoLinkage.brand, DEFAULT);

// Prove the built row round-trips through Mongo carrying the scoped brand.
await AiCallLog.deleteMany({});
await AiCallLog.create(embDocScoped);
const embRow = await waitForRow({ task: 'embedding' });
ok('persisted embedding row exists', !!embRow, true);
ok('persisted embedding AiCallLog.brand === SCOPED', embRow?.brand, SCOPED);
await assertNoNullBrand('embedding');

// Reset seams so this file leaves no global state behind.
__setWebFetch(fetch);
__setDnsLookup((h) => import('node:dns/promises').then((m) => m.lookup(h, { all: true })));

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log(
  '\n✅ opts.brand threads through every exercised aiClient().call() onto AiCallLog;' +
    ' no null-brand rows.',
);
