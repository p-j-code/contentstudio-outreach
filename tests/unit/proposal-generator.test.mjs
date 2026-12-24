import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// proposal / quote generator (grounded, structured, price-guarded).
// Usage: tsc && node tests/unit/proposal-generator.test.mjs
//
// Section 1 — tier recommendation logic (not hardcoded to one tier)
// Section 2 — mock-mode determinism (same lead -> same proposal, twice)
// Section 3 — price-guard rejection of a seeded wrong tier price
// Section 4 — a schema-invalid AI response never reaches price-guard or a draft
// Section 5 — proposal_share never bypasses review (Mongo-backed)

import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const { recommendProposalTier, generateProposal, createProposalDraft, renderProposalBody } = await import(
  '../../dist/close/proposal-generator.js'
);
const { validateProposalOutput, ProposalValidationError, ProposalOutputSchema, PROPOSAL_TIERS } = await import(
  '../../dist/conversation/proposal-schema.js'
);
const { runPriceGuard } = await import('../../dist/conversation/price-guard.js');

// ============================================================
// Section 1 — tier recommendation logic
// ============================================================
console.log('\nSection 1 — tier recommendation logic (not hardcoded to one tier)');

await test('low deal_weight + low ICP -> select', () => {
  const tier = recommendProposalTier({ deal_weight: 10, icp_score: 10, signals: {} });
  assert.equal(tier, 'starter');
});

await test('mid deal_weight + mid ICP -> growth', () => {
  const tier = recommendProposalTier({ deal_weight: 50, icp_score: 50, signals: {} });
  assert.equal(tier, 'growth');
});

await test('high deal_weight + high ICP -> scale', () => {
  const tier = recommendProposalTier({ deal_weight: 90, icp_score: 90, signals: {} });
  assert.equal(tier, 'scale');
});

await test('recommendation actually varies across the fixture set (not one hardcoded tier)', () => {
  const outputs = new Set([
    recommendProposalTier({ deal_weight: 10, icp_score: 10, signals: {} }),
    recommendProposalTier({ deal_weight: 50, icp_score: 50, signals: {} }),
    recommendProposalTier({ deal_weight: 90, icp_score: 90, signals: {} }),
  ]);
  assert.ok(outputs.size >= 2, `expected >=2 distinct tiers, got ${[...outputs]}`);
});

await test('large multi-store retailer bumps up one tier from the composite alone', () => {
  const base = recommendProposalTier({ deal_weight: 10, icp_score: 10, signals: {} });
  const bumped = recommendProposalTier({ deal_weight: 10, icp_score: 10, signals: { estimated_store_count: 8 } });
  assert.equal(base, 'starter');
  assert.equal(bumped, 'growth');
});

await test('bump caps at the top tier (scale never overflows)', () => {
  const bumped = recommendProposalTier({ deal_weight: 90, icp_score: 90, signals: { estimated_store_count: 20 } });
  assert.equal(bumped, 'scale');
});

// ============================================================
// Section 2 — mock-mode determinism
// ============================================================
console.log('\nSection 2 — mock-mode determinism (AI_PROVIDER_MODE=mock, no API key)');

const cleanLead = {
  _id: 'lead-clean-1',
  business_name: 'Rolling Pin Bakers',
  brand: 'acme',
  deal_weight: 55,
  icp_score: 60,
  pipeline_stage: 'demo_done',
  signals: {},
};

await test('AI_PROVIDER_MODE is mock (precondition)', () => {
  assert.equal(process.env.AI_PROVIDER_MODE, 'mock');
});

let firstGen;
await test('generateProposal() succeeds fully in mock mode, no API key required', async () => {
  firstGen = await generateProposal(cleanLead, { brand: 'acme' });
  assert.equal(firstGen.ok, true);
  assert.ok(PROPOSAL_TIERS.includes(firstGen.tier));
  assert.equal(firstGen.proposal.tier, firstGen.tier);
  assert.equal(firstGen.price_mismatches.length, 0, 'clean lead should have no price mismatches');
});

await test('same lead generates an identical proposal on a second call (deterministic mock)', async () => {
  const secondGen = await generateProposal(cleanLead, { brand: 'acme' });
  assert.equal(secondGen.ok, true);
  assert.deepEqual(secondGen.proposal, firstGen.proposal);
  assert.equal(secondGen.tier, firstGen.tier);
  assert.equal(secondGen.body, firstGen.body);
});

await test('generated total_price_inr matches the canonical configured tier price', async () => {
  const tiers = { starter: 1999, growth: 3999, scale: 7999 };
  assert.equal(firstGen.proposal.total_price_inr, tiers[firstGen.tier]);
});

// ============================================================
// Section 3 — price-guard rejection of a seeded wrong tier price
// ============================================================
console.log('\nSection 3 — price-guard catches a seeded wrong tier price (forces review, never silent)');

const wrongPriceLead = {
  ...cleanLead,
  _id: 'lead-wrongprice-1',
  business_name: 'SEEDWRONGPRICE Bakers',
};

let wrongPriceGen;
await test('a seeded bad-price scenario is caught by runPriceGuard() inside generateProposal()', async () => {
  wrongPriceGen = await generateProposal(wrongPriceLead, { brand: 'acme' });
  assert.equal(wrongPriceGen.ok, true, 'generation itself still succeeds — price-guard flags, does not block');
  assert.ok(wrongPriceGen.price_mismatches.length >= 1, 'expected at least one price mismatch');
});

await test('the mismatch is reproducible directly via runPriceGuard() on the rendered body', () => {
  const body = renderProposalBody(wrongPriceGen.proposal);
  const mismatches = runPriceGuard(body, 'acme');
  assert.ok(mismatches.length >= 1);
});

await test('a clean proposal (no seed marker) produces zero price mismatches for comparison', () => {
  assert.equal(firstGen.price_mismatches.length, 0);
});

// ============================================================
// Section 4 — schema-invalid AI response never reaches price-guard or a draft
// ============================================================
console.log('\nSection 4 — schema-invalid AI response never reaches price-guard or the draft');

await test('validateProposalOutput() throws ProposalValidationError on a missing field', () => {
  assert.throws(
    () => validateProposalOutput({ tier: 'starter', line_items: [], terms: 'x', validity_days: 7 }),
    ProposalValidationError,
  );
});

await test('validateProposalOutput() throws on an unknown tier value', () => {
  assert.throws(
    () =>
      validateProposalOutput({
        tier: 'enterprise', // not in PROPOSAL_TIERS — custom tier is deliberately excluded
        line_items: [{ description: 'Plan', amount_inr: 1999 }],
        total_price_inr: 1999,
        terms: 'Monthly',
        validity_days: 14,
      }),
    ProposalValidationError,
  );
});

await test('ProposalOutputSchema.safeParse rejects a non-object payload without throwing', () => {
  const result = ProposalOutputSchema.safeParse('not an object');
  assert.equal(result.success, false);
});

await test('a well-formed payload still parses fine (sanity check the schema is not overly strict)', () => {
  const parsed = validateProposalOutput({
    tier: 'growth',
    line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
    total_price_inr: 3999,
    terms: 'Monthly billing via UPI.',
    validity_days: 14,
  });
  assert.equal(parsed.tier, 'growth');
});

// ============================================================
// Section 5 — proposal_share never bypasses review (Mongo-backed)
// ============================================================
console.log('\nSection 5 — proposal_share never bypasses review');

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');

const leadDoc = await Lead.create({
  source: 'mock',
  business_name: 'Rolling Pin Bakers',
  brand: 'acme',
  pipeline_stage: 'demo_done',
  deal_weight: 55,
  icp_score: 60,
  channels: { whatsapp: { number: '+910000010778', opted_in: true } },
});
const accountDoc = await Account.create({
  account_key: 'test_account_propose',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000011296',
  display_name: 'Acme Team (test)',
  brand: 'acme',
  status: 'active',
});
const conversationDoc = await Conversation.create({
  lead_id: leadDoc._id,
  channel: 'whatsapp',
  brand: 'acme',
});

const leadLike = {
  _id: leadDoc._id,
  business_name: leadDoc.business_name,
  brand: 'acme',
  deal_weight: leadDoc.deal_weight,
  icp_score: leadDoc.icp_score,
  pipeline_stage: leadDoc.pipeline_stage,
  signals: {},
};

await test('a CLEAN proposal draft still lands as approval.mode=review, status=pending (no auto-send path)', async () => {
  const generated = await generateProposal(leadLike, { brand: 'acme' });
  assert.equal(generated.ok, true);
  assert.equal(generated.price_mismatches.length, 0);

  const { proposal_id, message_id } = await createProposalDraft({
    lead: leadLike,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    generated,
    brand: 'acme',
  });

  const msg = await Message.findById(message_id).lean();
  assert.equal(msg.approval.mode, 'review');
  assert.equal(msg.approval.status, 'pending');
  assert.equal(msg.variant_label, 'AI:proposal_share');
  assert.equal(msg.source, 'ai');
  assert.equal(msg.hallucination_flags, 0);

  const proposalDoc = await Proposal.findById(proposal_id).lean();
  assert.equal(proposalDoc.status, 'draft');
  assert.equal(String(proposalDoc.message_id), String(message_id));
  assert.equal(proposalDoc.tier, generated.tier);
});

await test('a PRICE-MISMATCHED proposal draft ALSO lands as approval.mode=review — never silently sent', async () => {
  const badLeadLike = { ...leadLike, business_name: 'SEEDWRONGPRICE Bakers' };
  const generated = await generateProposal(badLeadLike, { brand: 'acme' });
  assert.equal(generated.ok, true);
  assert.ok(generated.price_mismatches.length >= 1);

  const { proposal_id, message_id } = await createProposalDraft({
    lead: badLeadLike,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    generated,
    brand: 'acme',
  });

  const msg = await Message.findById(message_id).lean();
  assert.equal(msg.approval.mode, 'review', 'a flagged price must still route to review, never auto');
  assert.equal(msg.approval.status, 'pending');
  assert.ok(msg.hallucination_flags >= 1);
  assert.ok(msg.hallucination_check.price_mismatches.length >= 1);

  const proposalDoc = await Proposal.findById(proposal_id).lean();
  assert.ok(proposalDoc.price_mismatches.length >= 1);
  assert.equal(proposalDoc.status, 'draft', 'never auto-advances to approved/sent');
});

await test('config/approval_matrix.yaml proposal_share stage is mode:review', async () => {
  const fs = await import('node:fs');
  const yaml = fs.readFileSync('./config/approval_matrix.yaml', 'utf8');
  const idx = yaml.indexOf('proposal_share:');
  assert.ok(idx >= 0, 'proposal_share stage must exist in approval_matrix.yaml');
  const after = yaml.slice(idx, idx + 60);
  assert.ok(/mode:\s*review/.test(after), 'proposal_share must be mode: review');
});

// ============================================================
// Section 6 — forceTier: pin the recommended tier
// ============================================================
console.log('\nSection 6 — forceTier pins the tier regardless of deal_weight/icp_score');

const lowScoreLead = {
  ...cleanLead,
  _id: 'lead-forcetier-1',
  business_name: 'Low Score Bakers',
  deal_weight: 5,
  icp_score: 5,
};

await test('recommendProposalTier() on the low-score lead would normally pick select (precondition)', () => {
  assert.equal(recommendProposalTier(lowScoreLead), 'starter');
});

let forcedGen;
await test('generateProposal({forceTier: "scale"}) pins to scale despite low deal_weight/icp_score', async () => {
  forcedGen = await generateProposal(lowScoreLead, { brand: 'acme', forceTier: 'scale' });
  assert.equal(forcedGen.ok, true);
  assert.equal(forcedGen.tier, 'scale');
  assert.equal(forcedGen.proposal.tier, 'scale');
  assert.equal(forcedGen.proposal.total_price_inr, 7999);
  assert.equal(forcedGen.price_mismatches.length, 0);
});

await test('generateProposal() called without forceTier is unchanged from recommendProposalTier()-driven behavior', async () => {
  const noForce = await generateProposal(cleanLead, { brand: 'acme' });
  assert.equal(noForce.tier, recommendProposalTier(cleanLead));
  assert.deepEqual(noForce.proposal, firstGen.proposal, 'byte-for-byte identical to Section 2 baseline');
  assert.equal(noForce.body, firstGen.body);
});

await test('an explicit forceTier of the SAME tier the composite would already pick is a no-op (sanity check)', async () => {
  const midLead = { ...cleanLead, _id: 'lead-forcetier-2', deal_weight: 50, icp_score: 50 };
  const recommended = recommendProposalTier(midLead);
  const forced = await generateProposal(midLead, { brand: 'acme', forceTier: recommended });
  assert.equal(forced.tier, recommended);
});

// ============================================================
// Section 7 — /propose <lead_id> [tier] command
// ============================================================
console.log('\nSection 7 — /propose <lead_id> [tier] command end-to-end (fake Telegraf, real test Mongo)');

const { registerProposeCommand } = await import('../../dist/telegram/commands/propose.js');

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      const names = Array.isArray(name) ? name : [name];
      for (const n of names) handlers[n] = handler;
    },
    catch() {},
    _handlers: handlers,
  };
}

const proposeTg = fakeTelegraf();
registerProposeCommand(proposeTg);
const proposeHandler = proposeTg._handlers.propose;

// Spy on the approval-card send so the command runs end-to-end without a
// real Telegram API call — same technique as tests/unit/onboarding-at-risk.test.mjs.
const { bot: proposeBot } = await import('../../dist/telegram/bot.js');
const approvalCardsSent = [];
proposeBot().telegram.sendMessage = async (chatId, message, opts) => {
  approvalCardsSent.push({ chatId, message, opts });
  return {};
};

async function invokePropose(text) {
  const replies = [];
  const ctx = {
    message: { text },
    reply: async (msg, opts) => {
      const r = { msg, opts };
      replies.push(r);
      return r;
    },
  };
  await proposeHandler(ctx);
  return replies;
}

await test('registerProposeCommand registered a "propose" handler', () => {
  assert.equal(typeof proposeHandler, 'function');
});

const proposeLeadDoc = await Lead.create({
  source: 'mock',
  business_name: 'Propose Command Bakers',
  brand: 'acme',
  pipeline_stage: 'demo_done',
  deal_weight: 10,
  icp_score: 10,
  channels: { whatsapp: { number: '+910000012369', opted_in: true } },
});

// A dedicated account with a real daily_cap — the Section 5 account was
// created with the schema default (daily_cap: 0), which selectAccount()
// correctly treats as always-at-cap, so it can't be reused here.
await Account.create({
  account_key: 'test_account_propose_cmd',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000011370',
  display_name: 'Acme Team (propose command test)',
  brand: 'acme',
  status: 'active',
  daily_cap: 50,
});

await test('/propose <lead_id> <tier> creates a proposal pinned to that exact tier via createProposalDraft', async () => {
  const replies = await invokePropose(`/propose ${proposeLeadDoc._id} scale`);
  const summary = replies.find((r) => /Proposal generated/.test(r.msg));
  assert.ok(summary, `expected a "Proposal generated" reply, got: ${replies.map((r) => r.msg).join(' | ')}`);
  assert.ok(/\*scale\* tier/.test(summary.msg), `expected the scale tier in the summary: ${summary.msg}`);
  assert.ok(/7,999|7999/.test(summary.msg), `expected the scale price in the summary: ${summary.msg}`);

  const proposalDoc = await Proposal.findOne({ lead_id: proposeLeadDoc._id }).sort({ createdAt: -1 }).lean();
  assert.ok(proposalDoc, 'expected a Proposal document to be created');
  assert.equal(proposalDoc.tier, 'scale', 'proposal must be pinned to the forced tier, not the low deal_weight/icp_score recommendation');
  assert.equal(proposalDoc.status, 'draft');

  const msg = await Message.findById(proposalDoc.message_id).lean();
  assert.equal(msg.approval.mode, 'review', 'forced-tier proposals still route through review-only — no parallel pipeline');
  assert.equal(msg.approval.status, 'pending');
  assert.equal(msg.variant_label, 'AI:proposal_share');

  assert.ok(approvalCardsSent.length >= 1, 'expected the approval card to be routed through the same buildApprovalCard/sendMessage path');
  const lastCard = approvalCardsSent[approvalCardsSent.length - 1];
  assert.ok(/scale/i.test(lastCard.message), 'the approval card body must reference the forced tier');
});

await test('/propose <lead_id> <unknown_tier> is rejected before any draft is created', async () => {
  const beforeCount = await Proposal.countDocuments({ lead_id: proposeLeadDoc._id });
  const replies = await invokePropose(`/propose ${proposeLeadDoc._id} platinum`);
  assert.equal(replies.length, 1, 'expects exactly one reply — the rejection, nothing else');
  assert.ok(/Unknown tier/.test(replies[0].msg));
  const afterCount = await Proposal.countDocuments({ lead_id: proposeLeadDoc._id });
  assert.equal(afterCount, beforeCount, 'no draft created for an unknown tier');
});

await test('/propose <lead_id> with no tier argument is unchanged — uses the recommended tier (starter, for this low-score lead)', async () => {
  const replies = await invokePropose(`/propose ${proposeLeadDoc._id}`);
  const summary = replies.find((r) => /Proposal generated/.test(r.msg));
  assert.ok(summary, `expected a "Proposal generated" reply, got: ${replies.map((r) => r.msg).join(' | ')}`);
  assert.ok(/\*starter\* tier/.test(summary.msg), `expected the starter tier (low deal_weight/icp_score) in the summary: ${summary.msg}`);

  const proposalDoc = await Proposal.findOne({ lead_id: proposeLeadDoc._id }).sort({ createdAt: -1 }).lean();
  assert.equal(proposalDoc.tier, 'starter');
});

await stopTestMongo();

// ============================================================
// Summary
// ============================================================
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
