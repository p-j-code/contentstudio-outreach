import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
// Razorpay payment/signup link generation + approval-gated dispatch.
// Usage: tsc && node tests/unit/payment-link.test.mjs
//
// Section 1 — mock-mode determinism (no keys, no network) + amount always == proposal price
// Section 2 — real-branch request shape (pure, __setPaymentLinkFetch, no live network)
// Section 3 — createPaymentLinkDraft never bypasses proposal_not_approved / review gating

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

const {
  createPaymentLink,
  createPaymentLinkDraft,
  buildRazorpayPaymentLinkRequest,
  __setPaymentLinkFetch,
  PAYMENT_LINK_SHARE_VARIANT_LABEL,
} = await import('../../dist/close/payment-link.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

// ============================================================
// Section 1 — mock-mode determinism (AI_PROVIDER_MODE=mock, no Razorpay keys)
// ============================================================
console.log('\nSection 1 — mock-mode determinism + amount always matches the proposal');

await test('AI_PROVIDER_MODE is mock (precondition)', () => {
  assert.equal(process.env.AI_PROVIDER_MODE, 'mock');
});

await test('RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET are unset (precondition)', () => {
  // Assert FALSY, not strictly `undefined`: tests/helpers/env-guard.cjs (the NODE_OPTIONS
  // --require preamble) blanks every real outbound credential to the EMPTY STRING
  // so a live key can never reach a test. Both '' and undefined mean "no keys
  // configured" to payment-link.ts's truthiness check, which is what this
  // precondition is actually asserting — the strict-undefined form made the test
  // fail purely because the guard did its job.
  assert.ok(!process.env.RAZORPAY_KEY_ID, 'RAZORPAY_KEY_ID must be unset/blank');
  assert.ok(!process.env.RAZORPAY_KEY_SECRET, 'RAZORPAY_KEY_SECRET must be unset/blank');
});

const proposalA = { _id: 'proposal-aaa', tier: 'growth', total_price_inr: 3999 };
const proposalB = { _id: 'proposal-bbb', tier: 'scale', total_price_inr: 7999 };

let linkA1;
await test('createPaymentLink() succeeds with zero network calls / no API key', async () => {
  linkA1 = await createPaymentLink(proposalA);
  assert.equal(linkA1.ok, true);
  assert.equal(linkA1.mock, true);
  assert.equal(linkA1.currency, 'INR');
});

await test('same proposal id -> byte-identical mock link on a second call (deterministic)', async () => {
  const linkA2 = await createPaymentLink(proposalA);
  assert.equal(linkA2.payment_link_id, linkA1.payment_link_id);
  assert.equal(linkA2.short_url, linkA1.short_url);
});

await test('a different proposal id -> a different mock link', async () => {
  const linkB = await createPaymentLink(proposalB);
  assert.notEqual(linkB.payment_link_id, linkA1.payment_link_id);
  assert.notEqual(linkB.short_url, linkA1.short_url);
});

await test('mock link amount_inr always equals the proposal total_price_inr (growth)', async () => {
  assert.equal(linkA1.amount_inr, proposalA.total_price_inr);
});

await test('mock link amount_inr always equals the proposal total_price_inr (scale)', async () => {
  const linkB = await createPaymentLink(proposalB);
  assert.equal(linkB.amount_inr, proposalB.total_price_inr);
});

await test('amount is read from the proposal, never independently recomputed — varying tier/price fixtures all match', async () => {
  const fixtures = [
    { _id: 'p1', tier: 'starter', total_price_inr: 1999 },
    { _id: 'p2', tier: 'growth', total_price_inr: 3999 },
    { _id: 'p3', tier: 'scale', total_price_inr: 7999 },
    { _id: 'p4', tier: 'growth', total_price_inr: 12500 }, // e.g. a negotiated line-item total
  ];
  for (const p of fixtures) {
    const link = await createPaymentLink(p);
    assert.equal(link.amount_inr, p.total_price_inr, `mismatch for ${p._id}`);
  }
});

// ============================================================
// Section 2 — real-branch request shape (pure function, no live network)
// ============================================================
console.log('\nSection 2 — real-branch Razorpay request shape (pure, no live network)');

await test('buildRazorpayPaymentLinkRequest() builds amount in paise + auth header', () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
  clearEnvCache();

  const req = buildRazorpayPaymentLinkRequest(proposalA);
  assert.equal(req.url, 'https://api.razorpay.com/v1/payment_links');
  const expectedAuth = 'Basic ' + Buffer.from('rzp_test_key:rzp_test_secret').toString('base64');
  assert.equal(req.headers.authorization, expectedAuth);

  const body = JSON.parse(req.body);
  assert.equal(body.amount, proposalA.total_price_inr * 100, 'amount must be paise (price * 100)');
  assert.equal(body.currency, 'INR');
  assert.equal(body.notify.sms, false, 'Razorpay must never notify the lead directly');
  assert.equal(body.notify.email, false);
  assert.equal(body.notes.proposal_id, proposalA._id);

  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  clearEnvCache();
});

await test('createPaymentLink() takes the REAL branch when both keys + live mode are set, wired through the fetch seam', async () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();

  let capturedUrl;
  __setPaymentLinkFetch(async (url, opts) => {
    capturedUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 'plink_real123',
        short_url: 'https://rzp.io/i/real123',
        amount: proposalA.total_price_inr * 100,
        status: 'created',
      }),
    };
  });

  const link = await createPaymentLink(proposalA);
  assert.equal(capturedUrl, 'https://api.razorpay.com/v1/payment_links');
  assert.equal(link.ok, true);
  assert.equal(link.mock, false);
  assert.equal(link.payment_link_id, 'plink_real123');
  assert.equal(link.short_url, 'https://rzp.io/i/real123');
  // amount_inr is STILL the proposal's own price, not any echoed provider figure.
  assert.equal(link.amount_inr, proposalA.total_price_inr);

  __setPaymentLinkFetch(fetch);
  process.env.AI_PROVIDER_MODE = 'mock';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  clearEnvCache();
});

await test('a Razorpay error response returns {ok:false}, never throws', async () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();

  __setPaymentLinkFetch(async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: { code: 'BAD_REQUEST_ERROR', description: 'invalid amount' } }),
  }));

  const link = await createPaymentLink(proposalA);
  assert.equal(link.ok, false);
  assert.equal(link.error, 'invalid amount');

  __setPaymentLinkFetch(fetch);
  process.env.AI_PROVIDER_MODE = 'mock';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  clearEnvCache();
});

// ============================================================
// Section 3 — createPaymentLinkDraft: proposal_not_approved gate + review-only Message
// ============================================================
console.log('\nSection 3 — createPaymentLinkDraft never bypasses approval or the proposal-approved gate');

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
  pipeline_stage: 'negotiating',
  deal_weight: 70,
  icp_score: 75,
  channels: { whatsapp: { number: '+910000010778', opted_in: true } },
});
const accountDoc = await Account.create({
  account_key: 'test_account_paylink',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000011370',
  display_name: 'Acme Team (test)',
  brand: 'acme',
  status: 'active',
});
const conversationDoc = await Conversation.create({
  lead_id: leadDoc._id,
  channel: 'whatsapp',
  brand: 'acme',
});

async function makeProposal(status) {
  return Proposal.create({
    brand: 'acme',
    lead_id: leadDoc._id,
    conversation_id: conversationDoc._id,
    tier: 'growth',
    line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
    total_price_inr: 3999,
    terms: 'Monthly billing via UPI.',
    validity_days: 14,
    status,
  });
}

await test('a DRAFT (not-yet-approved) proposal refuses payment-link creation — no Message created', async () => {
  const draftProposal = await makeProposal('draft');
  const result = await createPaymentLinkDraft({
    proposal: draftProposal,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    brand: 'acme',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'proposal_not_approved');

  const msgCount = await Message.countDocuments({ conversation_id: conversationDoc._id });
  assert.equal(msgCount, 0, 'no Message should be created for a non-approved proposal');
});

await test('an APPROVED proposal creates a review-gated Message, never auto-sent', async () => {
  const approvedProposal = await makeProposal('approved');
  const result = await createPaymentLinkDraft({
    proposal: approvedProposal,
    conversation_id: conversationDoc._id,
    account_id: accountDoc._id,
    channel: 'whatsapp',
    brand: 'acme',
  });
  assert.equal(result.ok, true);

  const msg = await Message.findById(result.message_id).lean();
  assert.equal(msg.approval.mode, 'review', 'payment_link_share must never auto-send');
  assert.equal(msg.approval.status, 'pending');
  assert.equal(msg.variant_label, PAYMENT_LINK_SHARE_VARIANT_LABEL);
  assert.ok(msg.body.includes(result.short_url), 'drafted body must carry the actual payment link');

  const proposalDoc = await Proposal.findById(approvedProposal._id).lean();
  assert.equal(proposalDoc.payment_link.id, result.payment_link_id);
  assert.equal(proposalDoc.payment_link.short_url, result.short_url);
  assert.equal(proposalDoc.payment_link.amount_inr, proposalDoc.total_price_inr);
  assert.equal(proposalDoc.payment_link.status, 'created');
});

await test('config/approval_matrix.yaml payment_link_share stage is mode:review', async () => {
  const fs = await import('node:fs');
  const yaml = fs.readFileSync('./config/approval_matrix.yaml', 'utf8');
  const idx = yaml.indexOf('payment_link_share:');
  assert.ok(idx >= 0, 'payment_link_share stage must exist in approval_matrix.yaml');
  const after = yaml.slice(idx, idx + 60);
  assert.ok(/mode:\s*review/.test(after), 'payment_link_share must be mode: review');
});

await stopTestMongo();

// ============================================================
// Summary
// ============================================================
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
