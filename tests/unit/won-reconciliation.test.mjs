/**
 * closed-won reconciliation unit tests.
 *
 * Proves the money-touching invariants of src/close/won-reconciliation.ts:
 *   1. advanceLeadToWon() CAS advances a non-'won' lead → 'won' and stamps
 *      revenue_inr + won_at FROM the payment payload (not guessed), returning the
 *      updated lead.
 *   2. A SECOND advanceLeadToWon() for the already-'won' lead returns null and
 *      does NOT rewrite revenue_inr / won_at (idempotent replay guard — the CAS
 *      is the dedup).
 *   3. reconcilePaidPayment() end-to-end: resolves proposal (by notes proposal_id
 *      AND by payment_link id fallback) → lead → CAS → marks payment_link paid;
 *      delivered TWICE it returns 'won' then 'duplicate' with revenue recorded
 *      exactly once (replay-dedup).
 *   4. proposal_not_found / lead_not_found are safe no-ops (no throw).
 *
 * Runs against mongodb-memory-server (no real Razorpay account, mock mode).
 *
 * Run: tsc && node tests/unit/won-reconciliation.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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

const { Lead } = await import('../../dist/db/models/lead.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');
const { advanceLeadToWon, reconcilePaidPayment } = await import('../../dist/close/won-reconciliation.js');

const BRAND = 'acme';

async function makeLead(overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Bakes',
    pipeline_stage: 'negotiating',
    ...overrides,
  });
}

async function makeProposal(leadId, overrides = {}) {
  return Proposal.create({
    brand: BRAND,
    lead_id: leadId,
    tier: 'growth',
    line_items: [{ description: 'Growth plan', amount_inr: 15000 }],
    total_price_inr: 15000,
    terms: 'Monthly, cancel anytime.',
    validity_days: 14,
    status: 'approved',
    payment_link: { id: 'plink_abc123', short_url: 'https://rzp.io/i/abc', amount_inr: 15000, status: 'created' },
    ...overrides,
  });
}

// ══════════════════════════════════════════════════════════════
// Section 1 — advanceLeadToWon CAS
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: advanceLeadToWon CAS ===');

await test('advances non-won lead → won and stamps revenue_inr + won_at from payload', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const proposal = await makeProposal(lead._id);
  const paidAt = new Date('2026-07-18T09:30:00.000Z');
  const won = await advanceLeadToWon(lead, proposal, { amount_inr: 15000, paid_at: paidAt, payment_id: 'pay_1' });
  assert.ok(won, 'CAS returned the updated lead');
  assert.equal(won.pipeline_stage, 'won');
  assert.equal(won.revenue_inr, 15000, 'revenue_inr taken from payment payload');
  assert.equal(won.won_at.toISOString(), paidAt.toISOString(), 'won_at taken from payment payload');
});

await test('second advanceLeadToWon on already-won lead → null, no revenue rewrite', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const proposal = await makeProposal(lead._id);
  const firstPaidAt = new Date('2026-07-18T09:30:00.000Z');
  const first = await advanceLeadToWon(lead, proposal, { amount_inr: 15000, paid_at: firstPaidAt });
  assert.ok(first, 'first CAS wins');

  // Replay with a DIFFERENT (attacker-ish) amount + time — must be ignored.
  const second = await advanceLeadToWon(lead, proposal, {
    amount_inr: 999999,
    paid_at: new Date('2030-01-01T00:00:00.000Z'),
  });
  assert.equal(second, null, 'replayed delivery is a no-op (returns null)');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.revenue_inr, 15000, 'revenue not double-recorded / not overwritten');
  assert.equal(fresh.won_at.toISOString(), firstPaidAt.toISOString(), 'won_at unchanged by replay');
});

// ══════════════════════════════════════════════════════════════
// Section 2 — reconcilePaidPayment end-to-end + replay dedup
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: reconcilePaidPayment end-to-end ===');

await test('resolves proposal by notes proposal_id → advances lead to won', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const proposal = await makeProposal(lead._id);
  const res = await reconcilePaidPayment({
    proposal_id: String(proposal._id),
    payment_link_id: 'plink_abc123',
    payment_id: 'pay_x',
    amount_inr: 15000,
    paid_at: new Date('2026-07-18T10:00:00.000Z'),
  });
  assert.equal(res.status, 'won');
  assert.equal(res.lead_id, String(lead._id));
  assert.equal(res.revenue_inr, 15000);

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'won');
  assert.equal(fresh.revenue_inr, 15000);

  const freshProp = await Proposal.findById(proposal._id).lean();
  assert.equal(freshProp.payment_link.status, 'paid', 'proposal payment_link marked paid');
});

await test('resolves proposal by payment_link id when notes proposal_id absent', async () => {
  await clearTestDb();
  const lead = await makeLead();
  await makeProposal(lead._id, { payment_link: { id: 'plink_fallback', short_url: 'x', amount_inr: 15000, status: 'created' } });
  const res = await reconcilePaidPayment({
    payment_link_id: 'plink_fallback',
    amount_inr: 15000,
    paid_at: new Date('2026-07-18T10:00:00.000Z'),
  });
  assert.equal(res.status, 'won');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'won');
});

await test('delivered TWICE → won then duplicate; revenue recorded exactly once', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const proposal = await makeProposal(lead._id);
  const input = {
    proposal_id: String(proposal._id),
    payment_link_id: 'plink_abc123',
    payment_id: 'pay_dup',
    amount_inr: 15000,
    paid_at: new Date('2026-07-18T10:00:00.000Z'),
  };
  const first = await reconcilePaidPayment(input);
  const second = await reconcilePaidPayment({ ...input, amount_inr: 888888 });
  assert.equal(first.status, 'won', 'first delivery wins');
  assert.equal(second.status, 'duplicate', 'second delivery is a duplicate no-op');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.revenue_inr, 15000, 'revenue recorded once, replay ignored');
});

await test('unknown proposal → proposal_not_found, no throw, no state change', async () => {
  await clearTestDb();
  const res = await reconcilePaidPayment({
    proposal_id: String(new Types.ObjectId()),
    amount_inr: 15000,
    paid_at: new Date(),
  });
  assert.equal(res.status, 'proposal_not_found');
});

await test('proposal with missing lead → lead_not_found, no throw', async () => {
  await clearTestDb();
  const proposal = await makeProposal(new Types.ObjectId()); // lead never created
  const res = await reconcilePaidPayment({
    proposal_id: String(proposal._id),
    amount_inr: 15000,
    paid_at: new Date(),
  });
  assert.equal(res.status, 'lead_not_found');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
