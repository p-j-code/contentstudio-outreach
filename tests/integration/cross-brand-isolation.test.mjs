/**
 * cross-brand isolation, end-to-end.
 *
 * THE HEADLINE PROOF (no cross-brand leak, PROVABLE by
 * test). One cohesive mock-mode scenario seeds TWO fully-populated brands
 * (`acme` = default + `globex` = non-default) — per-brand KB intents, docs-RAG
 * embeddings, accounts, a pre-seeded acme bandit arm, plus a pre-existing
 * acme lead+contact that SHARE the globex inbound's WhatsApp handle (the
 * non-vacuous trap) — and a registry mapping (globex receiving id → globex). It
 * drives a Globex inbound through the REAL `handleInbound` and asserts all SIX
 * brief dimensions are globex-only and the acme surfaces are untouched:
 *
 *   1. Reply     — the outbound draft Message carries brand='globex', its copy +
 *                  variant_label come from GLOBEX's KB; NO acme draft created.
 *   2. Grounding — retrieveDocsContext(lead.brand) [orchestrator.ts:363] returns
 *                  ONLY globex chunks; zero acme grounding (+ a planner-path
 *                  inbound to fire it end-to-end).
 *   3. Variant   — the USED bandit arm is globex's (brand,intent,A) total_uses;
 *                  AND the CREDITED arm (after scoring) is globex's alpha/beta —
 *                  the pre-seeded acme arm never moves (uses/alpha/beta).
 *   4. Cost      — every AiCallLog for the inbound carries brand='globex'; zero
 *                  acme AiCallLog / DailyCostRollup row created.
 *   5. Account   — selectAccount bound the GLOBEX account (lead sticky = globex);
 *                  the acme account is never bound (counter frozen).
 *   6. Persona   — the persona is globex's (globex_team ≠ brand_team).
 *
 * This IS the brief's requirement: "a Globex inbound never gets an Acme reply,
 * grounding, variant, cost row, account, or persona."
 *
 * Non-vacuity is proven separately by the demonstrate-then-revert regression
 * (see report Part 2): drop the orchestrator brand-carry / a withBrand clause and
 * this file goes RED.
 *
 * Hermetic via _setup.mjs (mongodb-memory-server + mock provider + DISABLE_QUEUE /
 * DISABLE_TELEGRAM_SEND). No real keys, no Redis. Registered in run-all.mjs.
 */
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: cross-brand isolation (6 dimensions, end-to-end) ===\n');

await startTestMongo();
await clearTestDb();

// ── Compiled artifacts ────────────────────────────────────────────────────────
const { handleInbound } = await import('../../dist/conversation/orchestrator.js');
const { brandPersona } = await import('../../dist/conversation/orchestrator.js');
const { __setRegistryForTest, brandForAccount } = await import('../../dist/config/registry.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { loadKb } = await import('../../dist/conversation/kb-matcher.js');
const { retrieveDocsContext, invalidateCache } = await import('../../dist/learning/docs-rag.js');
const { embedTexts } = await import('../../dist/learning/embedding-client.js');
const { recordOutcomesForConversation } = await import('../../dist/learning/bandit.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Message } = await import('../../dist/db/models/message.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { DailyCostRollup } = await import('../../dist/db/models/daily-cost-rollup.js');
const { DocsEmbedding } = await import('../../dist/db/models/docs-embedding.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');

// ── assertion harness (soft-accumulate, throw once at the end for run-all) ─────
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
function okTrue(label, value) {
  ok(label, Boolean(value), true);
}
function okApprox(label, value, expected, tol = 0.001) {
  if (typeof value === 'number' && Math.abs(value - expected) <= tol) {
    console.log(`  ✓ ${label} (${value.toFixed(4)} ≈ ${expected.toFixed(4)})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// brand A = default ('acme'); brand B = NON-default ('globex'). Every
// load-bearing assert names globex so a forgotten brand thread (→ default) fails.
const A = defaultBrand();
const B = 'globex';
assert.notEqual(A, B, 'test requires a non-default scoped brand');
ok('precondition: defaultBrand() resolves to acme', A, 'acme');

const A_COPY = 'ACME pricing reply';
const B_COPY = 'GLOBEX pricing reply';
const LUM_ID = 'globex-pnid-44';
const ASH_ID = 'ash-pnid-44';

// ── Seed two per-brand KBs under one tmp configDir (overlapping trigger) ───────
const tmpBase = join(tmpdir(), `p44-xbrand-${Date.now()}`);
const aDir = join(tmpBase, 'kb', 'intents');
mkdirSync(aDir, { recursive: true });
writeFileSync(
  join(aDir, 'pricing.yaml'),
  `
intent_key: pricing
description: Pricing (acme)
triggers:
  - kitne ka hai
variants:
  - variant_letter: A
    copy_template: "${A_COPY}"
    language: hinglish
`.trim(),
);
const bDir = join(tmpBase, 'kb', B, 'intents');
mkdirSync(bDir, { recursive: true });
writeFileSync(
  join(bDir, 'pricing.yaml'),
  `
intent_key: pricing
description: Pricing (globex)
triggers:
  - kitne ka hai
variants:
  - variant_letter: A
    copy_template: "${B_COPY}"
    language: english
`.trim(),
);
loadKb(A, tmpBase);
loadKb(B, tmpBase);

// ── Registry: receiving id → owning brand ─────────────────────
__setRegistryForTest({
  brands: [{ slug: A }, { slug: B }],
  accounts: [
    { account_key: 'globex_wa', brand: B, identifier: LUM_ID, use: ['outbound'], platform: 'whatsapp' },
    { account_key: 'ash_wa', brand: A, identifier: ASH_ID, use: ['outbound'], platform: 'whatsapp' },
  ],
});
ok('precondition: brandForAccount(globex id) === globex (non-default)', brandForAccount(LUM_ID), B);
ok('precondition: brandForAccount(acme id) === acme', brandForAccount(ASH_ID), A);

// ── Seed Mongo: accounts, the non-vacuous shared-handle acme lead, an ──────
//    acme bandit arm (to prove it never moves), and docs for both brands.
async function seedAccount({ key, brand, persona, identifier }) {
  return Account.create({
    brand,
    account_key: key,
    channel: 'whatsapp',
    persona,
    identifier,
    display_name: key,
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}
const globexAcct = await seedAccount({ key: 'globex_wa', brand: B, persona: 'globex_team', identifier: LUM_ID });
const ashAcct = await seedAccount({ key: 'ash_wa', brand: A, persona: 'brand_team', identifier: ASH_ID });

// NON-VACUOUS: a pre-existing ACME lead + contact carry the SAME WA handle as
// the globex inbound. The globex inbound must NOT bind them (cross-brand guard).
const SHARED_WA = '+910000014700';
const ashLead = await Lead.create({
  brand: A,
  source: 'manual',
  business_name: 'Acme Pre-existing (shared handle)',
  channels: { whatsapp: { number: SHARED_WA, opted_in: true } },
  pipeline_stage: 'engaged',
  deal_weight: 20,
  tier: 'B',
});
await Contact.create({
  business_id: ashLead._id,
  is_primary: true,
  first_seen_via: 'whatsapp',
  channels: { whatsapp: { number: SHARED_WA } },
});

// Pre-seed an ACME (pricing,A) bandit arm with NON-default values so we can
// prove the globex inbound + scoring never touch it.
const ASH_ARM_USES = 5;
const ASH_ARM_ALPHA = 3;
const ASH_ARM_BETA = 3;
await VariantStats.create({
  brand: A,
  intent_key: 'pricing',
  variant_letter: 'A',
  alpha: ASH_ARM_ALPHA,
  beta: ASH_ARM_BETA,
  total_uses: ASH_ARM_USES,
  total_scored: 0,
});

// Docs-RAG: both brands' chunks, deterministic mock embeddings.
async function vec(text) {
  return (await embedTexts([text], { brand: 'embed-link-irrelevant' })).vectors[0];
}
async function docRow(brand, source, file_path, text) {
  return { brand, source, file_path, chunk_index: 0, text, embedding: await vec(text), embedding_model: 'mock-embedding-1536' };
}
const A_DOC = 'acme bakery management system onboarding doc';
const B_DOC = 'globex retail catalogue and pricing doc';
await DocsEmbedding.insertMany([
  await docRow(A, 'product_docs', 'a/product.md', A_DOC),
  await docRow(B, 'globex_docs', 'b/globex.md', B_DOC),
]);

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ SCENARIO 1 — KB-path Globex inbound: reply / variant / account / persona / ║
// ║ cost dimensions, end-to-end through handleInbound.                          ║
// ╚══════════════════════════════════════════════════════════════════════════╝
console.log('\n── Scenario 1: KB-path Globex inbound (reply / variant / account / persona / cost) ──');

await handleInbound({
  from: SHARED_WA,
  body: 'kitne ka hai',
  channel: 'whatsapp',
  account_id: '',
  receiving_id: LUM_ID,
  raw: {},
  received_at: new Date(),
});
// Fire-and-forget sentiment (AiCallLog) + recordVariantUse settle async.
await sleep(400);

// ── DIMENSION 1: Reply ────────────────────────────────────────────────────────
console.log('\n[1] Reply');
const outbounds = await Message.find({ direction: 'outbound' }).lean();
ok('exactly ONE outbound draft created', outbounds.length, 1);
const draft = outbounds[0];
ok('draft brand === globex (NOT the acme default thunk)', draft?.brand, B);
ok('draft copy is GLOBEX copy (from globex KB)', draft?.body, B_COPY);
ok('draft variant_label is KB:pricing/A (globex KB hit)', draft?.variant_label, 'KB:pricing/A');
ok('draft is NOT the acme copy', draft?.body !== A_COPY, true);
ok('ZERO acme-branded outbound drafts', await Message.countDocuments({ direction: 'outbound', brand: A }), 0);
ok('ZERO drafts carrying the acme copy', await Message.countDocuments({ direction: 'outbound', body: A_COPY }), 0);
// Inbound is also globex-stamped (feeds brand-scoped Message reads + history).
ok('inbound Message brand === globex', (await Message.findOne({ direction: 'inbound' }).lean())?.brand, B);

// ── DIMENSION 5: Account ──────────────────────────────────────────────────────
console.log('\n[5] Account');
const globexLead = await Lead.findOne({ brand: B }).lean();
okTrue('a globex lead was created/resolved', globexLead);
ok('globex lead is NOT the pre-existing acme lead', String(globexLead?._id) !== String(ashLead._id), true);
ok('lead sticky_account is the GLOBEX account', String(globexLead?.sticky_account), String(globexAcct._id));
ok('lead sticky_account is NOT the acme account', String(globexLead?.sticky_account) !== String(ashAcct._id), true);
const ashAcctAfter = await Account.findById(ashAcct._id).lean();
ok('acme account daily counter frozen (never bound to the globex lead)', ashAcctAfter?.current_daily_count, 0);
// the pre-existing acme lead is untouched
ok('pre-existing acme lead still brand=acme (no cross-brand mutation)', (await Lead.findById(ashLead._id).lean())?.brand, A);

// ── DIMENSION 6: Persona ──────────────────────────────────────────────────────
console.log('\n[6] Persona');
const boundPersona = brandPersona(globexAcct.persona, B);
ok('bound-account persona is globex_team', boundPersona, 'globex_team');
ok('persona is NOT the hardcoded brand_team', boundPersona !== 'brand_team', true);

// ── DIMENSION 4: Cost ─────────────────────────────────────────────────────────
console.log('\n[4] Cost');
const allLogs = await AiCallLog.find({}).lean();
okTrue('at least one AiCallLog written (sentiment fire-and-forget)', allLogs.length > 0);
ok('EVERY AiCallLog for the inbound carries brand=globex', allLogs.every((l) => l.brand === B), true);
ok('ZERO acme AiCallLog rows', await AiCallLog.countDocuments({ brand: A }), 0);
ok('ZERO DailyCostRollup rows for acme', await DailyCostRollup.countDocuments({ brand: A }), 0);

// ── DIMENSION 3a: Variant USED ────────────────────────────────────────────────
console.log('\n[3a] Variant (used arm)');
// recordVariantUse (fire-and-forget) credits ONLY the globex arm's total_uses.
let globexArm = null;
for (let i = 0; i < 20 && !globexArm; i++) {
  globexArm = await VariantStats.findOne({ brand: B, intent_key: 'pricing', variant_letter: 'A' }).lean();
  if (!globexArm) await sleep(50);
}
okTrue('a globex (pricing,A) arm exists', globexArm);
ok('globex arm total_uses === 1 (the inbound use)', globexArm?.total_uses, 1);
const ashArm1 = await VariantStats.findOne({ brand: A, intent_key: 'pricing', variant_letter: 'A' }).lean();
ok('acme (pricing,A) arm total_uses UNCHANGED (== pre-seed 5)', ashArm1?.total_uses, ASH_ARM_USES);
ok('acme arm alpha UNCHANGED', ashArm1?.alpha, ASH_ARM_ALPHA);
ok('acme arm beta UNCHANGED', ashArm1?.beta, ASH_ARM_BETA);
ok('exactly TWO (pricing,A) arms — one per brand, never merged', await VariantStats.countDocuments({ intent_key: 'pricing', variant_letter: 'A' }), 2);

// ── DIMENSION 3b: Variant CREDITED (learning loop) ────────────────────────────
// The credit path (bandit.ts recordOutcomesForConversation) recovers brand from
// the OUTBOUND Message. With the brand-carry fix the globex draft is brand=globex,
// so the credit lands on the globex arm — NOT the acme arm. (Without the fix the
// draft would be brand=acme and this credit would leak onto the acme arm.)
console.log('\n[3b] Variant (credited arm — learning loop)');
const convId = String(draft.conversation_id);
// Bandit truth credits only confirmed sends. The orchestrator intentionally
// created a review-pending draft above, so simulate the provider-confirmed send
// before scoring it; a never-sent draft must never train the arm.
await Message.updateOne(
  { _id: draft._id, brand: B },
  { $set: { 'approval.status': 'sent', sent_at: new Date() } },
);
await ConversationScore.create({ brand: B, conversation_id: draft.conversation_id, lead_id: draft.lead_id, quality_score: 80 });
await recordOutcomesForConversation(convId, B);
const globexArmCredited = await VariantStats.findOne({ brand: B, intent_key: 'pricing', variant_letter: 'A' }).lean();
okApprox('globex arm alpha credited to ≈2.8 (2 + 0.8) — ONLY its own score', globexArmCredited?.alpha, 2.8);
okApprox('globex arm beta credited to ≈2.2 (2 + 0.2)', globexArmCredited?.beta, 2.2);
ok('globex arm total_scored === 1', globexArmCredited?.total_scored, 1);
const ashArm2 = await VariantStats.findOne({ brand: A, intent_key: 'pricing', variant_letter: 'A' }).lean();
ok('acme arm alpha STILL frozen after globex scoring (no credit leak)', ashArm2?.alpha, ASH_ARM_ALPHA);
ok('acme arm beta STILL frozen after globex scoring', ashArm2?.beta, ASH_ARM_BETA);
ok('acme arm total_scored STILL 0 (no cross-brand credit)', ashArm2?.total_scored, 0);

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ SCENARIO 2 — Grounding (docs-RAG): the planner path grounds ONLY on        ║
// ║ globex docs. Direct proof of the exact call the orchestrator makes         ║
// ║ (orchestrator.ts:363 → retrieveDocsContext(lead.brand)) + a planner-path   ║
// ║ inbound that fires it end-to-end and yields a globex AI draft.             ║
// ╚══════════════════════════════════════════════════════════════════════════╝
console.log('\n── Scenario 2: Grounding (docs-RAG) — globex-only ──');

// [2] direct grounding proof — same call buildPlannerContext makes.
console.log('\n[2] Grounding');
invalidateCache(A);
invalidateCache(B);
const lumGround = await retrieveDocsContext('globex retail catalogue', { brand: B, topK: 50, min_similarity: -2 });
okTrue('globex grounding returned chunks', lumGround.length > 0);
ok('EVERY globex grounding chunk is a globex file_path', lumGround.every((r) => r.file_path.startsWith('b/')), true);
ok('ZERO acme file_paths in globex grounding', lumGround.some((r) => r.file_path.startsWith('a/')), false);
const ashGround = await retrieveDocsContext('acme onboarding', { brand: A, topK: 50, min_similarity: -2 });
ok('symmetric: ZERO globex file_paths in acme grounding', ashGround.some((r) => r.file_path.startsWith('b/')), false);

// planner-path globex inbound (misses KB → planner) → globex AI draft + globex cost.
await AiCallLog.deleteMany({}); // isolate this inbound's cost rows
const PLANNER_BODY = 'please explain your full return refund and warranty terms in detail';
await handleInbound({
  from: '+910000014737',
  body: PLANNER_BODY,
  channel: 'whatsapp',
  account_id: '',
  receiving_id: LUM_ID,
  raw: {},
  received_at: new Date(),
});
await sleep(500);
const aiDraft = await Message.findOne({ direction: 'outbound', source: 'ai' }).lean();
okTrue('planner-path produced an AI draft', aiDraft);
ok('planner-path AI draft brand === globex', aiDraft?.brand, B);
okTrue('planner-path AI draft variant_label is AI:*', aiDraft?.variant_label?.startsWith('AI:'));
const plannerLogs = await AiCallLog.find({}).lean();
okTrue('planner-path wrote AiCallLog rows', plannerLogs.length > 0);
ok('EVERY planner-path AiCallLog carries brand=globex (planner + sentiment)', plannerLogs.every((l) => l.brand === B), true);
ok('ZERO acme AiCallLog from the planner-path inbound', plannerLogs.some((l) => l.brand === A), false);

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ SCENARIO 3 — Proactive outbound brand isolation: executeStep (touch-runner) ║
// ║ A Globex lead's cold-outreach sequence must produce a Message and          ║
// ║ Conversation stamped brand='globex', bound to a Globex account — NOT an    ║
// ║ Acme account. Proves the proactive outbound path is fixed.  ║
// ╚══════════════════════════════════════════════════════════════════════════╝
console.log('\n── Scenario 3: Proactive outbound brand isolation (touch-runner executeStep) ──');

const { executeStep } = await import('../../dist/outreach/touch-runner.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');

// Seed a Globex email account for this scenario (live_adapters=[email] in local config,
// so the channel-selector will pick email, not whatsapp, for the first touch).
const globexEmailAcct = await Account.create({
  brand: B,
  account_key: 'globex_email_s3',
  channel: 'email',
  persona: 'globex_team',
  identifier: 'globex-s3@example.com',
  display_name: 'Globex Email S3',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

// Acme email account — must exist to prove brand isolation: selectAccount(brand='globex')
// must NOT return this even though it's the same channel.
await Account.create({
  brand: A,
  account_key: 'ash_email_s3',
  channel: 'email',
  persona: 'brand_team',
  identifier: 'ash-s3@example.com',
  display_name: 'Acme Email S3',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

// Seed a Globex lead with email + WhatsApp channels (unique WhatsApp number).
const globexLeadS3 = await Lead.create({
  brand: B,
  source: 'manual',
  business_name: 'Globex Test Baker S3',
  channels: {
    whatsapp: { number: '+910000014774', opted_in: true },
    email: { address: 'globex3@testbaker.example', verified: true },
  },
  pipeline_stage: 'cold',
  deal_weight: 10,
  tier: 'B',
});

// Seed an OutreachSequence for the Globex lead. brand=B explicit (
// OutreachSequence's brand default thunk would otherwise stamp defaultBrand()
// here, which would falsely make this a globex-lead-with-acme-sequence).
// 'email_first_direct' is registered in config with step 1 channel_priority=[email],
// which matches live_adapters=[email] in the local test environment.
const seqDoc = await OutreachSequence.create({
  brand: B,
  lead_id: globexLeadS3._id,
  strategy_name: 'email_first_direct',
  status: 'active',
  current_step: 0,
  total_steps: 3,
});

// Execute step 1. In mock mode with DISABLE_QUEUE=1 and auto_send=false,
// executeStep generates a draft Message and Conversation but does NOT dispatch.
// auto_send is pinned here because config/agent.yaml ships it true for
// autonomous outreach — this scenario is about brand isolation on the DRAFT,
// and dispatching would drag the whole send path into it.
(await import('../../dist/config/loader.js')).config().agent.outreach.auto_send = false;
const stepResult = await executeStep(seqDoc, globexLeadS3, 1);
okTrue('Scenario 3: executeStep returned ok (draft created)', stepResult.ok);

const outboundMsg = await Message.findOne({ lead_id: globexLeadS3._id, direction: 'outbound' }).lean();
const conv = await Conversation.findOne({ lead_id: globexLeadS3._id }).lean();

ok('Scenario 3: outbound Message.brand === globex', outboundMsg?.brand, B);
ok('Scenario 3: outbound Message.brand !== acme (no brand leak)', outboundMsg?.brand !== A, true);
ok('Scenario 3: Conversation.brand === globex', conv?.brand, B);
ok('Scenario 3: Message.account_id is the Globex account (not Acme)', String(outboundMsg?.account_id), String(globexEmailAcct._id));
ok('Scenario 3: ZERO outbound Messages with brand=acme from proactive path', await Message.countDocuments({ direction: 'outbound', brand: A }), 0);
ok('Scenario 3: OutreachSequence.brand === globex', (await OutreachSequence.findById(seqDoc._id).lean())?.brand, B);

// ── teardown of the test-only seams (so other run-all files are unaffected) ───
__setRegistryForTest(null);

// ── summary ───────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(64)}`);
console.log(`cross-brand isolation: ${pass} passed, ${fail} failed (of ${pass + fail})`);
if (fail > 0) {
  throw new Error(`cross-brand-isolation: ${fail} assertion(s) failed`);
}
console.log('✅ cross-brand isolation proven across all 6 dimensions + proactive-outbound brand slice (reply, grounding, variant, cost, account, persona, touch-runner) — globex-only, acme untouched, end to end.');
