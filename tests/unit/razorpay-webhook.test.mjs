/**
 * Razorpay webhook router tests.
 *
 * Proves the security floor + idempotency of src/webhooks/razorpay.ts:
 *   1. Valid X-Razorpay-Signature (HMAC-SHA256 bare hex over the RAW body) on a
 *      `payment_link.paid` event → 200 { status:'won' } AND the lead advances to
 *      'won' with revenue_inr/won_at populated from the payload.
 *   2. Forged / missing signature → 200 skipped:'bad_signature' AND ZERO state
 *      change (lead stays not-won) — signature is checked BEFORE any state.
 *   3. RAW-BYTES proof: a body whose re-serialization differs still verifies
 *      (digest is over req.rawBody, never JSON.stringify(req.body)).
 *   4. Missing RAZORPAY_WEBHOOK_SECRET → 200 skipped:'no_secret' (fail-closed).
 *   5. Delivered TWICE (valid) → 'won' then 'duplicate'; revenue recorded once.
 *   6. A non-paid event (payment.failed) → 200 skipped:'ignored_event', no writes.
 *
 * Mock end-to-end: mongodb-memory-server, no real Razorpay account/keys.
 *
 * Run: tsc && node tests/unit/razorpay-webhook.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const SECRET = 'rzp-webhook-secret-aaaaaaaaaaaaaaaaaa';
process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';
await startTestMongo();

const { createRazorpayWebhookRouter, verifyRazorpaySignature } = await import('../../dist/webhooks/razorpay.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');

const BRAND = 'acme';
const router = createRazorpayWebhookRouter();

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

// Express router invocation helper (mirrors tests/unit/content-posted-webhook.test.mjs).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code, raw) => {
      if (!resolved) { resolved = true; resolve({ body, code, raw }); }
    };
    const res = {
      _code: 200,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code, null); return this; },
      send(raw) { done(null, this._code, raw); return this; },
      sendStatus(code) { done(null, code, null); return this; },
    };
    const req = {
      method: 'POST', url: '/', path: '/', headers: {}, query: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => { if (err) reject(err); else done(null, 404, null); });
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

// Sign an EXACT raw string → { raw Buffer, bare-hex sig } (Razorpay has NO prefix).
function sign(rawString, secret) {
  const raw = Buffer.from(rawString, 'utf8');
  const sig = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig };
}

async function makeLeadAndProposal(overrides = {}) {
  const lead = await Lead.create({
    source: 'manual', brand: BRAND, business_name: 'Test Bakes', pipeline_stage: 'negotiating',
  });
  const proposal = await Proposal.create({
    brand: BRAND, lead_id: lead._id, tier: 'growth',
    line_items: [{ description: 'Growth plan', amount_inr: 15000 }],
    total_price_inr: 15000, terms: 'Monthly.', validity_days: 14, status: 'approved',
    payment_link: { id: 'plink_abc123', short_url: 'https://rzp.io/i/abc', amount_inr: 15000, status: 'created' },
    ...overrides,
  });
  return { lead, proposal };
}

function paidEnvelope(proposalId, { amountPaise = 1500000, event = 'payment_link.paid' } = {}) {
  return {
    event,
    payload: {
      payment_link: {
        entity: { id: 'plink_abc123', amount: amountPaise, amount_paid: amountPaise, status: 'paid', notes: { proposal_id: proposalId } },
      },
      payment: { entity: { id: 'pay_1', amount: amountPaise, created_at: 1752831000 } },
    },
  };
}

// ══════════════════════════════════════════════════════════════
// Section 1 — valid signature → accept + advance to won
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: valid signature → won ===');

await test('valid sig on payment_link.paid → 200 status:won + lead advanced, revenue/won_at set', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const obj = paidEnvelope(String(proposal._id));
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.ok, true);
  assert.equal(resp.body?.status, 'won');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'won');
  assert.equal(fresh.revenue_inr, 15000, 'revenue from payload paise/100');
  assert.equal(fresh.won_at.toISOString(), new Date(1752831000 * 1000).toISOString(), 'won_at from payment created_at');
});

// ══════════════════════════════════════════════════════════════
// Section 2 — forged / missing signature → reject, ZERO state change
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: bad signature → reject, no state change ===');

await test('forged signature → skipped:bad_signature, lead NOT advanced', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const obj = paidEnvelope(String(proposal._id));
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const resp = await callRouter(router, {
    body: obj, rawBody: raw,
    headers: { 'x-razorpay-signature': '00'.repeat(32) }, // valid-length hex, wrong digest
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'bad_signature');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'negotiating', 'no state change on forged sig');
  assert.equal(fresh.revenue_inr, undefined, 'no revenue recorded');
});

await test('missing signature header → skipped:bad_signature, no state change', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const obj = paidEnvelope(String(proposal._id));
  const resp = await callRouter(router, {
    body: obj, rawBody: Buffer.from(JSON.stringify(obj), 'utf8'), headers: {},
  });
  assert.equal(resp.body?.skipped, 'bad_signature');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'negotiating');
});

// ══════════════════════════════════════════════════════════════
// Section 3 — RAW-BYTES proof
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: digest over RAW bytes, not re-serialized body ===');

await test('raw body differing from its re-serialization STILL verifies', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const rawString =
    `{  "event" : "payment_link.paid" ,  "payload" : { "payment_link" : { "entity" : { "id":"plink_abc123", "amount_paid":1500000 , "notes":{"proposal_id":"${String(proposal._id)}"} } } }  }`;
  assert.notEqual(JSON.stringify(JSON.parse(rawString)), rawString, 'test premise: raw differs from re-serialization');
  const { raw, sig } = sign(rawString, SECRET);
  const resp = await callRouter(router, {
    body: JSON.parse(rawString), rawBody: raw, headers: { 'x-razorpay-signature': sig },
  });
  assert.equal(resp.body?.skipped, undefined, 'must NOT be dropped — raw-byte digest matches');
  assert.equal(resp.body?.status, 'won');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'won');
});

// ══════════════════════════════════════════════════════════════
// Section 4 — fail-closed: missing secret
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: fail-closed on missing secret ===');

await test('no RAZORPAY_WEBHOOK_SECRET → skipped:no_secret, no state change', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const saved = process.env.RAZORPAY_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  clearEnvCache();
  try {
    const obj = paidEnvelope(String(proposal._id));
    const { raw, sig } = sign(JSON.stringify(obj), saved);
    const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
    assert.equal(resp.body?.skipped, 'no_secret');
    const fresh = await Lead.findById(lead._id).lean();
    assert.equal(fresh.pipeline_stage, 'negotiating', 'missing secret must not advance');
  } finally {
    process.env.RAZORPAY_WEBHOOK_SECRET = saved;
    clearEnvCache();
  }
});

// ══════════════════════════════════════════════════════════════
// Section 5 — replay dedup at the HTTP layer
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: replay-dedup (delivered twice) ===');

await test('valid event delivered twice → won then duplicate; revenue recorded once', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const obj = paidEnvelope(String(proposal._id));
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const first = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  const second = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(first.body?.status, 'won', 'first delivery advances');
  assert.equal(second.body?.status, 'duplicate', 'replay is a no-op');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.revenue_inr, 15000, 'revenue recorded exactly once');
});

// ══════════════════════════════════════════════════════════════
// Section 6 — non-paid event ignored
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 6: non-paid event ignored ===');

await test('payment.failed → skipped:ignored_event, no state change', async () => {
  await clearTestDb();
  const { lead, proposal } = await makeLeadAndProposal();
  const obj = paidEnvelope(String(proposal._id), { event: 'payment.failed' });
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(resp.body?.skipped, 'ignored_event');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'negotiating');
});

// ══════════════════════════════════════════════════════════════
// Section 7 — verifyRazorpaySignature unit (bare hex over raw bytes)
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 7: verifyRazorpaySignature unit ===');

await test('bare-hex HMAC over raw bytes verifies; tampered bytes do not', async () => {
  const raw = Buffer.from('{"a":1}', 'utf8');
  const good = createHmac('sha256', SECRET).update(raw).digest('hex');
  assert.equal(verifyRazorpaySignature(raw, good, SECRET), true);
  assert.equal(verifyRazorpaySignature(Buffer.from('{"a":2}', 'utf8'), good, SECRET), false);
  assert.equal(verifyRazorpaySignature(raw, '', SECRET), false, 'missing sig → false');
  assert.equal(verifyRazorpaySignature(undefined, good, SECRET), false, 'missing body → false');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
