/**
 * Integration: P2 close-funnel middle — the full verbal_yes -> proposal
 * -> paylink -> won money path, driven through the REAL seams.
 *
 * Section 1 — verbal_yes CAS fires the operator-critical alert card exactly
 *             once (never on a no-op replay).
 * Section 2 — /propose seam: generateProposal + createProposalDraft persist a
 *             draft Proposal linked to a review-gated Message.
 * Section 3 — operator-approving the proposal_share draft flips the linked
 *             Proposal draft->approved via CAS (flipLinkedProposalApproved),
 *             and a second approve is a safe no-op.
 * Section 4 — /paylink seam: createPaymentLinkDraft rejects a non-approved
 *             proposal and drafts a review-gated Message for an approved one.
 * Section 5 — approving the payment_link_share draft does NOT re-touch the
 *             already-approved Proposal (flipLinkedProposalApproved no-ops —
 *             its message_id backlink still points at the proposal_share
 *             draft, not this one).
 * Section 6 — a signed Razorpay payment_link.paid webhook advances the lead
 *             to 'won' with revenue/won_at set; a replayed delivery is a
 *             no-op duplicate.
 * Section 7 — reconcilePaidPayment's source unconditionally calls
 *             enqueueOnboardingKickoff on the winning transition.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startTestMongo, clearTestDb, stopTestMongo } from './_setup.mjs';

const RAZORPAY_SECRET = 'rzp-webhook-secret-close-funnel-test';
process.env.RAZORPAY_WEBHOOK_SECRET = RAZORPAY_SECRET;
// env() memoizes on first call and run-all.mjs shares one process across all
// integration test files — an earlier file may have already cached env()
// before the line above ran, so the cache must be invalidated here (mirrors
// platform-degradation/platform-reconcile/platform-template-resubmit).
const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

console.log('=== Integration: close-funnel money path ===\n');
await startTestMongo();
await clearTestDb();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');
const { _applyLeadStateUpdateForTest, dispatchApprovedDraft } = await import(
  '../../dist/conversation/orchestrator.js'
);
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { flipLinkedProposalApproved } = await import('../../dist/telegram/handlers/approval-handler.js');
const { generateProposal, createProposalDraft } = await import('../../dist/close/proposal-generator.js');
const { createPaymentLinkDraft, PAYMENT_LINK_SHARE_VARIANT_LABEL } = await import(
  '../../dist/close/payment-link.js'
);
const { createRazorpayWebhookRouter } = await import('../../dist/webhooks/razorpay.js');

function minimalPlannerOutput(overrides = {}) {
  return {
    reply: 'ok',
    intent: 'generic',
    confidence: 0.5,
    lead_state_update: {
      deal_weight_delta: 0,
      detected_pains: [],
      detected_signals_positive: [],
      detected_signals_negative: [],
      ...overrides,
    },
    predicted_next_questions: [],
    risk_flags: [],
    approval_load_inputs: { legal_risk: 0, financial_risk: 0, brand_risk: 0, hallucination_risk: 0 },
    claims: [],
  };
}

// Express router invocation helper (mirrors tests/unit/razorpay-webhook.test.mjs).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) { resolved = true; resolve({ body, code }); }
    };
    const res = {
      _code: 200,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code); return this; },
      send(raw) { done(null, this._code); return this; },
      sendStatus(code) { done(null, code); return this; },
    };
    const req = {
      method: 'POST', url: '/', path: '/', headers: {}, query: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => { if (err) reject(err); else done(null, 404); });
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

function sign(rawString, secret) {
  const raw = Buffer.from(rawString, 'utf8');
  const sig = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig };
}

// ══════════════════════════════════════════════════════════════
// Section 1 — verbal_yes CAS fires the operator card exactly once
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: verbal_yes -> operator-critical alert ===');

const lead = await Lead.create({
  source: 'manual',
  brand: 'acme',
  business_name: 'Rolling Pin Bakers',
  pipeline_stage: 'negotiating',
  deal_weight: 55,
  icp_score: 60,
  channels: { whatsapp: { number: '+910000010778', opted_in: true } },
});

const captured = [];
__setCriticalSendFnForTest(async (brand, message) => {
  captured.push({ brand, message });
  return true;
});

try {
  await test('verbal_yes CAS advance fires exactly one operator-critical alert', async () => {
    await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ new_pipeline_stage: 'verbal_yes' }));
    // Alert send is fire-and-forget — give it a tick before asserting.
    await new Promise((r) => setImmediate(r));

    const fresh = await Lead.findById(lead._id).lean();
    assert.equal(fresh.pipeline_stage, 'verbal_yes');
    assert.equal(captured.length, 1, `expected exactly 1 alert, got ${captured.length}`);
    assert.ok(captured[0].message.includes('Rolling Pin Bakers'), 'alert must name the business');
    assert.match(captured[0].message, /Recommended tier:/, 'alert must include a tier hint');
    assert.ok(
      captured[0].message.includes(`/propose ${String(lead._id)}`),
      'alert must include the exact /propose <lead_id> instruction',
    );
  });

  await test('a second verbal_yes CAS on an already-verbal_yes lead is a no-op (no duplicate alert)', async () => {
    await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ new_pipeline_stage: 'verbal_yes' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(captured.length, 1, 'replayed verbal_yes must not push a second alert');
  });
} finally {
  __setCriticalSendFnForTest(null);
}

// ══════════════════════════════════════════════════════════════
// Section 2 — /propose seam: generate + draft the proposal_share
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: /propose seam — generateProposal + createProposalDraft ===');

const accountDoc = await Account.create({
  account_key: 'test_account_close_funnel',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000014589',
  display_name: 'Acme Team (test)',
  brand: 'acme',
  status: 'active',
});
const conversationDoc = await Conversation.create({
  lead_id: lead._id,
  channel: 'whatsapp',
  brand: 'acme',
});

const leadLike = {
  _id: lead._id,
  business_name: lead.business_name,
  brand: 'acme',
  deal_weight: lead.deal_weight,
  icp_score: lead.icp_score,
  pipeline_stage: 'verbal_yes',
  signals: {},
};

let proposalId;
let proposalMessageId;
await test('generateProposal() + createProposalDraft() persist a draft Proposal linked to a review-gated Message', async () => {
  const generated = await generateProposal(leadLike, { brand: 'acme' });
  assert.equal(generated.ok, true);

  const created = await createProposalDraft({
    lead: leadLike,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    generated,
    brand: 'acme',
  });
  proposalId = created.proposal_id;
  proposalMessageId = created.message_id;

  const proposalDoc = await Proposal.findById(proposalId).lean();
  assert.equal(proposalDoc.status, 'draft');
  assert.equal(String(proposalDoc.message_id), String(proposalMessageId));

  const msg = await Message.findById(proposalMessageId).lean();
  assert.equal(msg.approval.mode, 'review');
  assert.equal(msg.approval.status, 'pending');
});

// ══════════════════════════════════════════════════════════════
// Section 3 — approving the proposal_share draft CAS-flips the Proposal
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: approve proposal_share draft -> Proposal draft->approved (CAS) ===');

await test('dispatchApprovedDraft + flipLinkedProposalApproved flip the linked Proposal to approved', async () => {
  const result = await dispatchApprovedDraft(proposalMessageId);
  assert.equal(result.ok, true, `dispatch must succeed, got ${JSON.stringify(result)}`);
  await flipLinkedProposalApproved(proposalMessageId);

  const proposalDoc = await Proposal.findById(proposalId).lean();
  assert.equal(proposalDoc.status, 'approved');
});

await test('re-approving the same draft (double-tap) is a safe no-op — status stays approved', async () => {
  await flipLinkedProposalApproved(proposalMessageId);
  const proposalDoc = await Proposal.findById(proposalId).lean();
  assert.equal(proposalDoc.status, 'approved', 'must not throw or re-flip past approved');
});

// ══════════════════════════════════════════════════════════════
// Section 4 — /paylink seam: reject non-approved, draft for approved
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: /paylink seam — createPaymentLinkDraft ===');

await test('createPaymentLinkDraft rejects a proposal that is not yet approved', async () => {
  const throwawayProposal = await Proposal.create({
    brand: 'acme',
    lead_id: lead._id,
    conversation_id: conversationDoc._id,
    tier: 'growth',
    line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
    total_price_inr: 3999,
    terms: 'Monthly billing via UPI.',
    validity_days: 14,
    status: 'draft',
  });
  const result = await createPaymentLinkDraft({
    proposal: throwawayProposal,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    brand: 'acme',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'proposal_not_approved');
});

let paylinkMessageId;
let paymentLinkId;
await test('createPaymentLinkDraft drafts a review-gated Message for an approved proposal', async () => {
  const approvedProposal = await Proposal.findById(proposalId);
  const result = await createPaymentLinkDraft({
    proposal: approvedProposal,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    brand: 'acme',
  });
  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result)}`);
  paylinkMessageId = result.message_id;
  paymentLinkId = result.payment_link_id;

  const msg = await Message.findById(paylinkMessageId).lean();
  assert.equal(msg.variant_label, PAYMENT_LINK_SHARE_VARIANT_LABEL);
  assert.equal(msg.approval.mode, 'review');
  assert.equal(msg.approval.status, 'pending');
});

// ══════════════════════════════════════════════════════════════
// Section 5 — approving the payment_link_share draft doesn't re-touch Proposal
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: approve payment_link_share draft — Proposal already-approved, untouched ===');

await test('dispatching + "approving" the payment_link_share draft leaves the Proposal status unchanged', async () => {
  const result = await dispatchApprovedDraft(paylinkMessageId);
  assert.equal(result.ok, true);
  await flipLinkedProposalApproved(paylinkMessageId);

  const proposalDoc = await Proposal.findById(proposalId).lean();
  assert.equal(proposalDoc.status, 'approved', 'no Proposal.message_id backlink matches this draft — must stay untouched');
});

// ══════════════════════════════════════════════════════════════
// Section 6 — signed Razorpay payment_link.paid webhook -> lead won
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 6: Razorpay payment_link.paid webhook -> lead won ===');

const router = createRazorpayWebhookRouter();

function paidEnvelope({ amountPaise, event = 'payment_link.paid' }) {
  return {
    event,
    payload: {
      payment_link: {
        entity: {
          id: paymentLinkId,
          amount: amountPaise,
          amount_paid: amountPaise,
          status: 'paid',
          notes: { proposal_id: String(proposalId) },
        },
      },
      payment: { entity: { id: 'pay_close_funnel_1', amount: amountPaise, created_at: 1752831000 } },
    },
  };
}

await test('valid signature on payment_link.paid -> 200 status:won, lead advances with revenue/won_at', async () => {
  const approvedProposal = await Proposal.findById(proposalId).lean();
  const amountPaise = approvedProposal.total_price_inr * 100;
  const obj = paidEnvelope({ amountPaise });
  const { raw, sig } = sign(JSON.stringify(obj), RAZORPAY_SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.status, 'won');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'won');
  assert.equal(fresh.revenue_inr, approvedProposal.total_price_inr);
  assert.equal(fresh.won_at.toISOString(), new Date(1752831000 * 1000).toISOString());
});

await test('the same signed payload delivered twice is a no-op duplicate the second time', async () => {
  const approvedProposal = await Proposal.findById(proposalId).lean();
  const amountPaise = approvedProposal.total_price_inr * 100;
  const obj = paidEnvelope({ amountPaise });
  const { raw, sig } = sign(JSON.stringify(obj), RAZORPAY_SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(resp.body?.status, 'duplicate');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.revenue_inr, approvedProposal.total_price_inr, 'revenue unchanged on replay');
});

// ══════════════════════════════════════════════════════════════
// Section 7 — onboarding_kickoff enqueued on the winning transition
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 7: onboarding_kickoff wiring ===');

await test('reconcilePaidPayment source unconditionally calls enqueueOnboardingKickoff on the won transition', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('./src/close/won-reconciliation.ts', 'utf8');
  const fnMatch = src.match(/export async function reconcilePaidPayment[\s\S]*?\n}\n/);
  assert.ok(fnMatch, 'reconcilePaidPayment function body not found');
  assert.match(fnMatch[0], /await enqueueOnboardingKickoff\(/);
});

await stopTestMongo();

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
