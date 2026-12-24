/**
 * tests/unit/paylink-mock-guard.test.mjs — a MOCK payment link must never reach a prospect.
 *
 * THE BUG: createPaymentLink() falls back to a deterministic mock
 * (`https://rzp.io/i/mock_<seed>`) whenever RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET
 * are unset — which is their state in the shipped `.env` today. The resulting
 * `mock: true` was computed AND persisted onto Proposal.payment_link, but NOTHING
 * read it: not createPaymentLinkDraft, not /paylink, not the approval card. So the
 * operator was handed a dead URL with no warning at the single highest-stakes
 * moment in the funnel, and one approve tap would mail it to a real prospect. A
 * dead payment link doesn't just fail to collect — it reads as a scam.
 *
 * THE FIX: fail closed. AGENT_ENV=local stays permissive so the flow is still
 * exercisable in dev; every env that can really transmit refuses to draft at all.
 *
 * Sections:
 *   1 — in a live-capable env a mock link is REFUSED, with no draft and no
 *       half-written Proposal.payment_link left behind.
 *   2 — in local the draft is allowed but explicitly flagged mock:true.
 *   3 — the refusal reason names the missing config, including the webhook secret
 *       (without which nothing ever reconciles to won).
 *
 * Run: node tests/unit/paylink-mock-guard.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

// No Razorpay keys => createPaymentLink takes the mock branch. The env guard has
// already hard-cleared them, so this holds even on a provisioned box.
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

// This test flips AGENT_ENV to canary/staging/beta/prod and calls clearEnvCache(),
// which re-runs the full zod EnvSchema — and those envs require secrets that local
// does not. Stub them so the re-validation passes. `||=` is safe and correct here:
// tests/helpers/env-guard.mjs has already hard-cleared the real provider credentials to '',
// so these stubs actually apply rather than silently inheriting a live key.
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
process.env.I_KNOW_THIS_IS_PROD ||= 'yes';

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

await startTestMongo();
await clearTestDb();

const mongoose = await import('mongoose');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');
const { createPaymentLinkDraft, createPaymentLink } = await import('../../dist/close/payment-link.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

/** env() memoizes on first read, so flipping process.env.AGENT_ENV alone has no
 *  effect — the cache must be dropped for the new value to be observed. */
function setAgentEnv(value) {
  process.env.AGENT_ENV = value;
  clearEnvCache();
}

const BRAND = defaultBrand();

async function fixture() {
  const account = await Account.create({
    account_key: `email-paylink-${Date.now()}-${Math.floor(performance.now())}`,
    brand: BRAND,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'hello@outreach.acme.example',
    display_name: 'Email Paylink Test Account',
    roles: [],
    daily_cap: 100,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
  });
  const lead = await Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: 'Closing Bakers',
    pipeline_stage: 'verbal_yes',
    deal_weight: 90,
  });
  const conv = await Conversation.create({ brand: BRAND, lead_id: lead._id, channel: 'email' });
  const proposal = await Proposal.create({
    brand: BRAND,
    lead_id: lead._id,
    conversation_id: conv._id,
    tier: 'growth',
    total_price_inr: 3999,
    status: 'approved',
    validity_days: 14,
    terms: 'Monthly billing, cancel anytime.',
    line_items: [{ description: 'Growth plan', label: 'Growth plan', amount_inr: 3999 }],
  });
  return { account, lead, conv, proposal };
}

console.log('Section 0 — the mock branch is genuinely active (no Razorpay keys)');

await test('createPaymentLink returns mock:true with no keys configured', async () => {
  const link = await createPaymentLink({
    _id: new mongoose.Types.ObjectId(),
    tier: 'growth',
    total_price_inr: 3999,
    brand: BRAND,
  });
  assert.equal(link.ok, true);
  assert.equal(link.mock, true, 'expected the deterministic mock branch');
  assert.ok(link.short_url.includes('mock'), `expected a mock URL, got ${link.short_url}`);
});

console.log('Section 1 — a live-capable env REFUSES a mock link');

const originalEnv = process.env.AGENT_ENV;

await test('canary refuses to draft a mock payment link', async () => {
  await clearTestDb();
  setAgentEnv('canary');
  try {
    const { proposal, conv, account } = await fixture();
    const result = await createPaymentLinkDraft({
      proposal,
      conversation_id: conv._id,
      account_id: account._id,
      channel: 'email',
      brand: BRAND,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'mock_link_in_live_env');
  } finally {
    setAgentEnv(originalEnv);
  }
});

await test('no draft Message was created by the refused attempt', async () => {
  const drafts = await Message.find({ brand: BRAND, direction: 'outbound' }).lean();
  assert.equal(drafts.length, 0, 'a refused paylink must leave no draft behind');
});

await test('no half-written payment_link was persisted on the Proposal', async () => {
  const p = await Proposal.findOne({ brand: BRAND }).lean();
  assert.equal(p.payment_link?.id, undefined, 'refusal must precede the Proposal write');
});

for (const envName of ['staging', 'beta', 'prod']) {
  await test(`${envName} also refuses`, async () => {
    await clearTestDb();
    setAgentEnv(envName);
    try {
      const { proposal, conv, account } = await fixture();
      const result = await createPaymentLinkDraft({
        proposal,
        conversation_id: conv._id,
        account_id: account._id,
        channel: 'email',
        brand: BRAND,
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'mock_link_in_live_env');
    } finally {
      setAgentEnv(originalEnv);
    }
  });
}

console.log('Section 2 — local still allows it, but flags it');

await test('local drafts the link and reports mock:true', async () => {
  await clearTestDb();
  setAgentEnv('local');
  try {
    const { proposal, conv, account } = await fixture();
    const result = await createPaymentLinkDraft({
      proposal,
      conversation_id: conv._id,
      account_id: account._id,
      channel: 'email',
      brand: BRAND,
    });
    assert.equal(result.ok, true, `expected local to allow the draft, got ${result.reason}`);
    assert.equal(result.mock, true, 'local must still SURFACE that the link is fake');
  } finally {
    setAgentEnv(originalEnv);
  }
});

await test('the local draft is still review-gated (no auto-send path)', async () => {
  const draft = await Message.findOne({ brand: BRAND, direction: 'outbound' }).lean();
  assert.equal(draft.approval.mode, 'review');
  assert.equal(draft.approval.status, 'pending');
});

console.log('Section 3 — the refusal explains what to configure');

await test('the error names both the keys and the webhook secret', async () => {
  await clearTestDb();
  setAgentEnv('canary');
  try {
    const { proposal, conv, account } = await fixture();
    const result = await createPaymentLinkDraft({
      proposal,
      conversation_id: conv._id,
      account_id: account._id,
      channel: 'email',
      brand: BRAND,
    });
    assert.ok(result.error.includes('RAZORPAY_KEY_ID'));
    assert.ok(result.error.includes('RAZORPAY_KEY_SECRET'));
    // Without this one, paid events are dropped and no deal ever reaches 'won'.
    assert.ok(result.error.includes('RAZORPAY_WEBHOOK_SECRET'));
  } finally {
    setAgentEnv(originalEnv);
  }
});

await stopTestMongo();
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
