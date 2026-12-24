/**
 * docs-portal engagement webhook router tests.
 *
 * Proves the security floor + deal-weight seam of src/webhooks/docs-view.ts:
 *   1. Valid x-docs-portal-signature (HMAC-SHA256 `sha256=<hex>` over the RAW
 *      body) on a mapped event (`pricing_page_viewed`) → 200 { new_weight,
 *      delta } AND the target lead's deal_weight actually moves by the
 *      configured delta.
 *   2. Forged / missing signature → 401 { error:'invalid_signature' } AND
 *      ZERO state change (deal_weight untouched) — signature is checked
 *      BEFORE any state.
 *   3. RAW-BYTES proof: a body whose re-serialization differs still verifies
 *      (digest is over req.rawBody, never JSON.stringify(req.body)).
 *   4. Missing DOCS_PORTAL_WEBHOOK_SECRET → 200 skipped:'no_secret' (fail-
 *      closed, mirrors razorpay.ts), no state change.
 *   5. Malformed payload (missing/invalid event or lead_id) → 400.
 *   6. Unmapped event name → 200 skipped:'unmapped_event', no state change.
 *   7. Unknown (but well-formed) lead_id → 200 skipped:'lead_not_found'.
 *   8. deal_weight clamps at 100 — a positive signal never pushes it over.
 *   9. Optional event_id is strongly validated; its durable Mongo receipt and
 *      Lead mutation commit atomically.
 *  10. Sequential and concurrent replays apply deal weight exactly once;
 *      conflicting reuse is rejected and an injected mid-transaction crash
 *      leaves neither a receipt nor a weight mutation.
 *
 * Mock end-to-end: mongodb-memory-server, no real docs-portal deployment.
 *
 * Run: tsc && node tests/unit/docs-view-webhook.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const SECRET = 'docs-portal-webhook-secret-aaaaaaaaaa';
process.env.DOCS_PORTAL_WEBHOOK_SECRET = SECRET;

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';
await startTestMongo();

const {
  createDocsViewWebhookRouter,
  __setDocsViewAfterWeightAppliedForTest,
} = await import('../../dist/webhooks/docs-view.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { config } = await import('../../dist/config/loader.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { DocsViewReceipt } = await import('../../dist/db/models/docs-view-receipt.js');

// The idempotency guarantee depends on the compound unique. Local/test uses
// autoIndex; explicitly await it before launching concurrency.
await DocsViewReceipt.init();

const BRAND = 'acme';
const router = createDocsViewWebhookRouter();

// Deterministic mapping regardless of config/agent.yaml's current contents.
config().__setAgentOverrideForTest({
  docs_portal: {
    signals_to_deal_weight: {
      pricing_page_viewed: 5,
      session_over_15min: 10,
      no_login_after_3d: -10,
    },
  },
});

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

// Express router invocation helper (mirrors tests/unit/razorpay-webhook.test.mjs).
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

// Sign an EXACT raw string → { raw Buffer, `sha256=<hex>` header }.
function sign(rawString, secret) {
  const raw = Buffer.from(rawString, 'utf8');
  const sig = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  return { raw, sig };
}

async function makeLead(overrides = {}) {
  // The webhook reads a majority-committed snapshot, so wait until this write is part of one.
  const [lead] = await Lead.create([{
    source: 'manual', brand: BRAND, business_name: 'Test Bakes', pipeline_stage: 'demo_booked', deal_weight: 40,
    ...overrides,
  }], { writeConcern: { w: 'majority' } });
  return lead;
}

// ══════════════════════════════════════════════════════════════
// Section 1 — valid signature + mapped event → deal-weight moves
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: valid signature + mapped event → deal-weight signal applied ===');

await test('valid sig on pricing_page_viewed → 200 new_weight=45, lead.deal_weight persisted', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const obj = { event: 'pricing_page_viewed', lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.ok, true);
  assert.equal(resp.body?.new_weight, 45);
  assert.equal(resp.body?.delta, 5);
  assert.equal(resp.body?.idempotency, 'non_idempotent');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 45, 'deal_weight actually moved');
});

await test('negative signal (no_login_after_3d) → deal_weight decreases', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = { event: 'no_login_after_3d', lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.body?.new_weight, 30);
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 30);
});

// ══════════════════════════════════════════════════════════════
// Section 2 — forged / missing signature → 401, ZERO state change
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: bad signature → 401, no state change ===');

await test('forged signature → 401 invalid_signature, deal_weight untouched', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const obj = { event: 'pricing_page_viewed', lead_id: String(lead._id) };
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const resp = await callRouter(router, {
    body: obj, rawBody: raw,
    headers: { 'x-docs-portal-signature': `sha256=${'00'.repeat(32)}` },
  });
  assert.equal(resp.code, 401);
  assert.equal(resp.body?.ok, false);
  assert.equal(resp.body?.error, 'invalid_signature');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 40, 'no state change on forged sig');
});

await test('missing signature header → 401, no state change', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const obj = { event: 'pricing_page_viewed', lead_id: String(lead._id) };
  const resp = await callRouter(router, {
    body: obj, rawBody: Buffer.from(JSON.stringify(obj), 'utf8'), headers: {},
  });
  assert.equal(resp.code, 401);
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 40);
});

// ══════════════════════════════════════════════════════════════
// Section 3 — RAW-BYTES proof
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: digest over RAW bytes, not re-serialized body ===');

await test('raw body differing from its re-serialization STILL verifies', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const rawString = `{  "event" : "pricing_page_viewed" ,  "lead_id" : "${String(lead._id)}"  }`;
  assert.notEqual(JSON.stringify(JSON.parse(rawString)), rawString, 'test premise: raw differs from re-serialization');
  const { raw, sig } = sign(rawString, SECRET);
  const resp = await callRouter(router, {
    body: JSON.parse(rawString), rawBody: raw, headers: { 'x-docs-portal-signature': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.new_weight, 45);
});

// ══════════════════════════════════════════════════════════════
// Section 4 — fail-closed: missing secret
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: fail-closed on missing secret ===');

await test('no DOCS_PORTAL_WEBHOOK_SECRET → 200 skipped:no_secret, no state change', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const saved = process.env.DOCS_PORTAL_WEBHOOK_SECRET;
  delete process.env.DOCS_PORTAL_WEBHOOK_SECRET;
  clearEnvCache();
  try {
    const obj = { event: 'pricing_page_viewed', lead_id: String(lead._id) };
    const { raw, sig } = sign(JSON.stringify(obj), saved);
    const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
    assert.equal(resp.code, 200);
    assert.equal(resp.body?.skipped, 'no_secret');
    const fresh = await Lead.findById(lead._id).lean();
    assert.equal(fresh.deal_weight, 40, 'missing secret must not change deal_weight');
  } finally {
    process.env.DOCS_PORTAL_WEBHOOK_SECRET = saved;
    clearEnvCache();
  }
});

// ══════════════════════════════════════════════════════════════
// Section 5 — malformed payload → 400
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: malformed payload → 400 ===');

await test('missing event → 400 bad_payload', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const obj = { lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.code, 400);
  assert.equal(resp.body?.error, 'bad_payload');
});

await test('invalid lead_id (not an ObjectId) → 400 bad_payload', async () => {
  await clearTestDb();
  const obj = { event: 'pricing_page_viewed', lead_id: 'not-an-object-id' };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.code, 400);
  assert.equal(resp.body?.error, 'bad_payload');
});

// ══════════════════════════════════════════════════════════════
// Section 6 — unmapped event → 200 no-op
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 6: unmapped event → no-op ===');

await test('unmapped event name → 200 skipped:unmapped_event, deal_weight untouched', async () => {
  await clearTestDb();
  const lead = await makeLead();
  const obj = { event: 'some_future_event_not_in_config', lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'unmapped_event');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 40);
});

// ══════════════════════════════════════════════════════════════
// Section 7 — unknown lead_id → 200 no-op
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 7: unknown lead_id → no-op ===');

await test('well-formed but nonexistent lead_id → 200 skipped:lead_not_found', async () => {
  await clearTestDb();
  const { Types } = await import('mongoose');
  const obj = { event: 'pricing_page_viewed', lead_id: String(new Types.ObjectId()) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.code, 200);
  assert.equal(resp.body?.skipped, 'lead_not_found');
});

// ══════════════════════════════════════════════════════════════
// Section 8 — clamping
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 8: deal_weight clamps at 100 ===');

await test('positive signal at deal_weight=98 clamps to 100, not 103', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 98 });
  const obj = { event: 'session_over_15min', lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const resp = await callRouter(router, { body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig } });
  assert.equal(resp.body?.new_weight, 100);
  assert.equal(resp.body?.delta, 2, 'actual delta clamped, not the raw +10');
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 100);
});

await test('ten concurrent +5 signals serialize atomically with no lost updates', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = { event: 'pricing_page_viewed', lead_id: String(lead._id) };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const responses = await Promise.all(Array.from({ length: 10 }, () => callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-docs-portal-signature': sig },
  })));
  assert.ok(responses.every((response) => response.code === 200));
  assert.ok(responses.every((response) => response.body?.idempotency === 'non_idempotent'));
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.deal_weight, 90, '40 + (10 × 5), with no read/modify/write loss');
});

// ══════════════════════════════════════════════════════════════
// Section 9 — durable event_id replay + conflict semantics
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 9: durable event_id applies exactly once ===');

await test('sequential replay returns the stored outcome and applies deal weight once', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = {
    event_id: 'docs_evt_price_0001',
    event: 'pricing_page_viewed',
    lead_id: String(lead._id),
    brand: BRAND,
  };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const first = await callRouter(router, {
    body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
  });
  const replay = await callRouter(router, {
    body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
  });
  const canonicalReplayObj = {
    ...obj,
    lead_id: obj.lead_id.toUpperCase(),
  };
  const canonicalReplaySigned = sign(JSON.stringify(canonicalReplayObj), SECRET);
  const canonicalReplay = await callRouter(router, {
    body: canonicalReplayObj,
    rawBody: canonicalReplaySigned.raw,
    headers: { 'x-docs-portal-signature': canonicalReplaySigned.sig },
  });

  assert.equal(first.code, 200);
  assert.equal(first.body?.idempotency, 'durable_applied');
  assert.equal(first.body?.new_weight, 45);
  assert.equal(replay.code, 200);
  assert.equal(replay.body?.idempotency, 'durable_replay');
  assert.equal(replay.body?.new_weight, 45, 'replay returns original committed outcome');
  assert.equal(canonicalReplay.code, 200);
  assert.equal(canonicalReplay.body?.idempotency, 'durable_replay');
  assert.equal(canonicalReplay.body?.new_weight, 45, 'ObjectId case normalizes to the same semantic payload');

  const fresh = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(fresh.deal_weight, 45, 'replay must not add another +5');
  assert.equal(
    await DocsViewReceipt.countDocuments({ brand: BRAND, event_id: obj.event_id }),
    1,
    'one durable receipt per brand/event_id',
  );
});

await test('concurrent copies race on the unique receipt and mutate the lead exactly once', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = {
    event_id: 'docs_evt_concurrent_0001',
    event: 'pricing_page_viewed',
    lead_id: String(lead._id),
    brand: BRAND,
  };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const responses = await Promise.all(Array.from({ length: 12 }, () => callRouter(router, {
    body: obj,
    rawBody: raw,
    headers: { 'x-docs-portal-signature': sig },
  })));

  assert.ok(responses.every((response) => response.code === 200));
  assert.equal(
    responses.filter((response) => response.body?.idempotency === 'durable_applied').length,
    1,
    'exactly one request owns the transaction',
  );
  assert.equal(
    responses.filter((response) => response.body?.idempotency === 'durable_replay').length,
    11,
    'all concurrent losers replay the committed receipt',
  );
  const fresh = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(fresh.deal_weight, 45, '12 concurrent copies still apply only one +5');
  assert.equal(await DocsViewReceipt.countDocuments({ brand: BRAND, event_id: obj.event_id }), 1);
});

await test('reusing one event_id for a different payload is a 409 and never mutates again', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const firstObj = {
    event_id: 'docs_evt_conflict_0001',
    event: 'pricing_page_viewed',
    lead_id: String(lead._id),
    brand: BRAND,
  };
  const firstSigned = sign(JSON.stringify(firstObj), SECRET);
  const first = await callRouter(router, {
    body: firstObj,
    rawBody: firstSigned.raw,
    headers: { 'x-docs-portal-signature': firstSigned.sig },
  });
  assert.equal(first.body?.new_weight, 45);

  const conflictingObj = { ...firstObj, event: 'session_over_15min' };
  const conflictingSigned = sign(JSON.stringify(conflictingObj), SECRET);
  const conflict = await callRouter(router, {
    body: conflictingObj,
    rawBody: conflictingSigned.raw,
    headers: { 'x-docs-portal-signature': conflictingSigned.sig },
  });
  assert.equal(conflict.code, 409);
  assert.equal(conflict.body?.error, 'event_id_conflict');
  const fresh = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(fresh.deal_weight, 45, 'conflicting +10 event did not apply');
});

// ══════════════════════════════════════════════════════════════
// Section 10 — crash rollback + validation + brand-local identity
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 10: transaction rollback and contract validation ===');

await test('a throw after the Lead update aborts both mutation and receipt; retry then applies once', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = {
    event_id: 'docs_evt_crash_0001',
    event: 'pricing_page_viewed',
    lead_id: String(lead._id),
    brand: BRAND,
  };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  __setDocsViewAfterWeightAppliedForTest(() => { throw new Error('injected_after_weight_before_commit'); });
  try {
    const failedAttempt = await callRouter(router, {
      body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
    });
    assert.equal(failedAttempt.code, 500);
  } finally {
    __setDocsViewAfterWeightAppliedForTest(null);
  }

  const afterAbort = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(afterAbort.deal_weight, 40, 'transaction rolled the Lead update back');
  assert.equal(await DocsViewReceipt.countDocuments({ brand: BRAND, event_id: obj.event_id }), 0);

  const retry = await callRouter(router, {
    body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
  });
  assert.equal(retry.code, 200);
  assert.equal(retry.body?.idempotency, 'durable_applied');
  const afterRetry = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(afterRetry.deal_weight, 45);
  assert.equal(await DocsViewReceipt.countDocuments({ brand: BRAND, event_id: obj.event_id }), 1);
});

await test('event_id rejects short, oversized, whitespace, and non-string values', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const invalidIds = ['short', 'contains whitespace', 'x'.repeat(129), null, 12345];
  for (const eventId of invalidIds) {
    const obj = { event_id: eventId, event: 'pricing_page_viewed', lead_id: String(lead._id), brand: BRAND };
    const { raw, sig } = sign(JSON.stringify(obj), SECRET);
    const response = await callRouter(router, {
      body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
    });
    assert.equal(response.code, 400, `event_id=${String(eventId)} should be rejected`);
    assert.equal(response.body?.error, 'bad_payload');
  }
  const fresh = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(fresh.deal_weight, 40);
  assert.equal(await DocsViewReceipt.countDocuments({ brand: BRAND }), 0);
});

await test('same event_id is independent across validated brands and every receipt/read is scoped', async () => {
  await clearTestDb();
  const brandA = 'docs-brand-a';
  const brandB = 'docs-brand-b';
  const leadA = await makeLead({ brand: brandA, business_name: 'A Bakes', deal_weight: 40 });
  const leadB = await makeLead({ brand: brandB, business_name: 'B Bakes', deal_weight: 60 });
  const eventId = 'docs_evt_brand_local_0001';

  for (const [brand, lead] of [[brandA, leadA], [brandB, leadB]]) {
    const obj = { event_id: eventId, event: 'pricing_page_viewed', lead_id: String(lead._id), brand };
    const { raw, sig } = sign(JSON.stringify(obj), SECRET);
    const response = await callRouter(router, {
      body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
    });
    assert.equal(response.code, 200);
    assert.equal(response.body?.idempotency, 'durable_applied');
  }

  assert.equal((await Lead.findOne({ brand: brandA, _id: leadA._id }).lean()).deal_weight, 45);
  assert.equal((await Lead.findOne({ brand: brandB, _id: leadB._id }).lean()).deal_weight, 65);
  assert.equal(await DocsViewReceipt.countDocuments({ brand: brandA, event_id: eventId }), 1);
  assert.equal(await DocsViewReceipt.countDocuments({ brand: brandB, event_id: eventId }), 1);
});

await test('an explicitly invalid brand is rejected instead of falling into the default tenant', async () => {
  await clearTestDb();
  const lead = await makeLead({ deal_weight: 40 });
  const obj = {
    event_id: 'docs_evt_bad_brand_0001',
    event: 'pricing_page_viewed',
    lead_id: String(lead._id),
    brand: 'NOT A VALID BRAND',
  };
  const { raw, sig } = sign(JSON.stringify(obj), SECRET);
  const response = await callRouter(router, {
    body: obj, rawBody: raw, headers: { 'x-docs-portal-signature': sig },
  });
  assert.equal(response.code, 400);
  const fresh = await Lead.findOne({ brand: BRAND, _id: lead._id }).lean();
  assert.equal(fresh.deal_weight, 40);
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
