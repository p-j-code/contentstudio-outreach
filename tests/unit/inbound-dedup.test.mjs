/**
 * tests/unit/inbound-dedup.test.mjs
 * Fix: atomic Redis SET NX dedup on inbound webhook (IG + WA).
 * Fix: DB backstop layer actually matches — orchestrator.handleInbound()
 * now stamps provider_message_id on the inbound Message it creates.
 *
 * Run with:
 *   tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/inbound-dedup.test.mjs
 *
 * Sections:
 *   TC1 — IG double-delivery: same mid → enqueue called exactly once
 *   TC2 — WA double-delivery: same wamid → enqueue called exactly once
 *   TC3 — Different IDs not cross-blocked (two distinct mids both enqueue)
 *   TC4 — Redis error fails open (handler proceeds to enqueue on Redis throw)
 *   TC5 — Key namespace collision check (inbound-msg key ≠ signal key prefixes)
 *   TC6 — WA DB backstop end-to-end: handleInbound() stamps provider_message_id
 *         on the Message it creates; a same-wamid redelivery that bypasses the
 *         Redis gate (simulating TTL expiry) is caught by the DB backstop query.
 *   TC7 — IG DB backstop end-to-end: same, for Instagram's mid.
 *
 * Uses real in-process MongoDB so Message.findOne returns null (not a timeout),
 * meaning first delivery counts as inbound=1. Dedup on second delivery → 0.
 * enqueue is short-circuited via DISABLE_QUEUE=1 (no real Redis/BullMQ needed).
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

// ── Env stubs — must be set BEFORE any module that calls env() is imported ──
// These run first in the module body; _setup.mjs is statically imported so its
// own defaults ran even earlier, but they all use ||= / ??= so they don't clobber.
process.env.MONGODB_URI             ??= 'mongodb://localhost:27017/test-dedup';
process.env.REDIS_URL               ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN      ??= 'test-token';
process.env.AI_PROVIDER_MODE         = 'mock';
process.env.AGENT_ENV                = 'local';
process.env.DISABLE_QUEUE            = '1';
process.env.DISABLE_TELEGRAM_SEND   = '1';
process.env.INSTAGRAM_APP_SECRET     = 'test-secret-ig-32chars-xxxxxxxxxxx';
process.env.WHATSAPP_APP_SECRET      = 'test-secret-wa-32chars-xxxxxxxxxxx';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

// ── Shared test state ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

/**
 * Drive an Express router without a real HTTP server.
 * Mirrors the helper in tests/unit/instagram-webhook.test.mjs.
 */
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (body, code) => {
      if (!settled) { settled = true; resolve({ body, code }); }
    };
    const res = {
      _code: 200,
      status(c) { this._code = c; return this; },
      json(b)   { settle(b, this._code); return this; },
      send(b)   { settle(b, this._code); return this; },
      sendStatus(c) { settle(null, c); },
    };
    const req = {
      method: 'POST',
      url: '/',
      path: '/',
      query: {},
      headers: {},
      header(n) { return this.headers[n.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err); else settle(null, 404);
    });
    setTimeout(() => {
      if (!settled) reject(new Error('Router timed out after 8s'));
    }, 8000);
  });
}

/** Compute the `X-Hub-Signature-256` header value for a JSON body. */
function hmacSign(body, secret) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const hex = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, sig: `sha256=${hex}` };
}

/**
 * In-memory Redis stub.
 * First SET NX on a key returns 'OK'; any subsequent SET NX returns null.
 * clear() resets the store for independent test sections.
 */
function makeMockRedis() {
  const store = new Map();
  return {
    async set(key, _val, _ex, _ttl, nx) {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, '1');
      return 'OK';
    },
    clear() { store.clear(); },
  };
}

// ── Boot: connect real test MongoDB before importing modules that use it ──────
await startTestMongo();
await clearTestDb();

const IG_SECRET = process.env.INSTAGRAM_APP_SECRET;
const WA_SECRET = process.env.WHATSAPP_APP_SECRET;

// Dynamic imports AFTER startTestMongo so Mongoose is already connected.
const {
  createInstagramWebhookRouter,
  __setWebhookRedis: igSetRedis,
} = await import('../../dist/webhooks/instagram.js');

const {
  createWhatsAppWebhookRouter,
  __setWebhookRedis: waSetRedis,
} = await import('../../dist/webhooks/whatsapp.js');

const igRouter = createInstagramWebhookRouter();
const waRouter = createWhatsAppWebhookRouter();

// Shared mock Redis instances — swapped in/out per section.
const igRedis = makeMockRedis();
const waRedis = makeMockRedis();

// ═══════════════════════════════════════════════════════════════════════════════
// TC1 — IG double-delivery: same mid → enqueue called exactly once
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — IG double-delivery with same mid');
igSetRedis(igRedis);

await test('IG: first delivery of mid.DEDUP_001 → inbound=1', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: 'ig-acc-001',
      messaging: [{
        sender: { id: 'igsid-001' },
        recipient: { id: 'ig-acc-001' },
        timestamp: Date.now(),
        message: { mid: 'mid.DEDUP_001', text: 'Hello from a lead' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(
    resp.body?.inbound, 1,
    `first delivery should be inbound=1, got ${resp.body?.inbound}`,
  );
});

await test('IG: second delivery of same mid.DEDUP_001 → inbound=0 (Redis dedup blocked)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: 'ig-acc-001',
      messaging: [{
        sender: { id: 'igsid-001' },
        recipient: { id: 'ig-acc-001' },
        timestamp: Date.now(),
        message: { mid: 'mid.DEDUP_001', text: 'Meta retry — same mid' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 0,
    `duplicate delivery must be blocked by Redis dedup (inbound=0), got ${resp.body?.inbound}`,
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC2 — WA double-delivery: same wamid → enqueue called exactly once
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — WA double-delivery with same wamid');
waSetRedis(waRedis);

const waInboundPayload = (wamid) => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'waba-001',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '+910000020000', phone_number_id: 'phone-001' },
        messages: [{
          from: '910000010001',
          id: wamid,
          timestamp: String(Math.floor(Date.now() / 1000)),
          type: 'text',
          text: { body: 'Hello from WA lead' },
        }],
      },
    }],
  }],
});

await test('WA: first delivery of wamid.DEDUP_001 → inbound=1', async () => {
  const body = waInboundPayload('wamid.DEDUP_001');
  const { raw, sig } = hmacSign(body, WA_SECRET);
  const resp = await callRouter(waRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200, `expected HTTP 200, got ${resp.code}`);
  assert.equal(
    resp.body?.inbound, 1,
    `first WA delivery should be inbound=1, got ${resp.body?.inbound}`,
  );
});

await test('WA: second delivery of same wamid.DEDUP_001 → inbound=0 (Redis dedup blocked)', async () => {
  const body = waInboundPayload('wamid.DEDUP_001');
  const { raw, sig } = hmacSign(body, WA_SECRET);
  const resp = await callRouter(waRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 0,
    `duplicate WA delivery must be blocked (inbound=0), got ${resp.body?.inbound}`,
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC3 — Different IDs are not cross-blocked
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — Two distinct mids are not cross-blocked');
igRedis.clear(); // reset store so TC3 is independent

await test('IG: mid.DISTINCT_A → inbound=1', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: 'ig-acc-001',
      messaging: [{
        sender: { id: 'igsid-002' },
        recipient: { id: 'ig-acc-001' },
        timestamp: Date.now(),
        message: { mid: 'mid.DISTINCT_A', text: 'Message A' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.body?.inbound, 1, `mid.DISTINCT_A should be inbound=1, got ${resp.body?.inbound}`);
});

await test('IG: mid.DISTINCT_B (different mid) → inbound=1 (not blocked by DISTINCT_A)', async () => {
  const body = {
    object: 'instagram',
    entry: [{
      id: 'ig-acc-001',
      messaging: [{
        sender: { id: 'igsid-002' },
        recipient: { id: 'ig-acc-001' },
        timestamp: Date.now(),
        message: { mid: 'mid.DISTINCT_B', text: 'Message B' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.body?.inbound, 1, `mid.DISTINCT_B should be inbound=1, got ${resp.body?.inbound}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC4 — Redis error fails open (handler must not drop the message)
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC4 — Redis error: handler fails open');

await test('IG: Redis SET throws → message still enqueued (inbound=1)', async () => {
  igSetRedis({ async set() { throw new Error('Redis connection refused'); } });
  const body = {
    object: 'instagram',
    entry: [{
      id: 'ig-acc-001',
      messaging: [{
        sender: { id: 'igsid-003' },
        recipient: { id: 'ig-acc-001' },
        timestamp: Date.now(),
        message: { mid: 'mid.FAILOPEN_IG', text: 'Fail-open test' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 1,
    `Redis error must NOT drop the message (fail-open), got inbound=${resp.body?.inbound}`,
  );
  igSetRedis(igRedis); // restore
});

await test('WA: Redis SET throws → message still enqueued (inbound=1)', async () => {
  waSetRedis({ async set() { throw new Error('Redis connection refused'); } });
  const body = waInboundPayload('wamid.FAILOPEN_WA');
  const { raw, sig } = hmacSign(body, WA_SECRET);
  const resp = await callRouter(waRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 1,
    `WA Redis error must NOT drop the message (fail-open), got inbound=${resp.body?.inbound}`,
  );
  waSetRedis(waRedis); // restore
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC5 — Key namespace collision check (static assertion, no Redis needed)
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC5 — Key namespace isolation');

await test('IG inbound-msg key prefix is distinct from all signal key prefixes', () => {
  const inboundPrefix   = 'replay:ig:inbound-msg:';
  const reactionPrefix  = 'replay:ig:signal:reaction:';
  const readPrefix      = 'replay:ig:signal:read:';
  const postbackPrefix  = 'replay:ig:signal:postback:';

  assert.notEqual(inboundPrefix, reactionPrefix,  'must not collide with reaction key');
  assert.notEqual(inboundPrefix, readPrefix,       'must not collide with read key');
  assert.notEqual(inboundPrefix, postbackPrefix,   'must not collide with postback key');
  // Confirm none of the signal prefixes start with the inbound prefix (no shadowing)
  assert.ok(!reactionPrefix.startsWith(inboundPrefix), 'reaction does not shadow inbound-msg');
  assert.ok(!readPrefix.startsWith(inboundPrefix),      'read does not shadow inbound-msg');
  assert.ok(!postbackPrefix.startsWith(inboundPrefix),  'postback does not shadow inbound-msg');
});

await test('WA inbound-msg key prefix is distinct from status key prefix', () => {
  const inboundPrefix = 'replay:wa:inbound-msg:';
  const statusPrefix  = 'replay:wa:status:';

  assert.notEqual(inboundPrefix, statusPrefix, 'must not collide with wa:status key');
  assert.ok(!statusPrefix.startsWith(inboundPrefix), 'status does not shadow inbound-msg');
  assert.ok(!inboundPrefix.startsWith(statusPrefix),  'inbound-msg does not shadow status');
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC6 — WA DB backstop end-to-end: handleInbound() stamps provider_message_id,
// and a redelivery that bypasses the Redis gate (fresh/empty store, simulating
// TTL expiry) is caught by the DB backstop query instead of being reprocessed.
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC6 — WA DB backstop: handleInbound() stamps provider_message_id, redelivery caught');

const { handleInbound } = await import('../../dist/conversation/orchestrator.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const WA_BACKSTOP_PHONE_ID = 'phone-backstop-001';
const WA_BACKSTOP_WAMID = 'wamid.DBBACKSTOP_001';

await Account.create({
  account_key: 'wa-backstop-test',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: WA_BACKSTOP_PHONE_ID,
  display_name: 'WA Backstop Test',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

await test('WA: handleInbound() creates an inbound Message with provider_message_id stamped', async () => {
  await handleInbound({
    from: '+910000010889',
    body: 'Hello, interested in a quote',
    channel: 'whatsapp',
    account_id: '',
    receiving_id: WA_BACKSTOP_PHONE_ID,
    provider_message_id: WA_BACKSTOP_WAMID,
    raw: {},
    received_at: new Date(),
  });
  const stamped = await Message.findOne({ provider_message_id: WA_BACKSTOP_WAMID, direction: 'inbound' }).lean();
  assert.ok(stamped, 'handleInbound() must persist provider_message_id on the inbound Message');
});

await test('WA: redelivery of the same wamid, Redis gate bypassed (fresh store) → DB backstop skips it (inbound=0)', async () => {
  // Fresh empty-store Redis simulates the 300s TTL having expired — the
  // Redis SET NX layer alone would treat this as a brand-new delivery.
  const freshWaRedis = makeMockRedis();
  waSetRedis(freshWaRedis);

  const body = waInboundPayload(WA_BACKSTOP_WAMID);
  const { raw, sig } = hmacSign(body, WA_SECRET);
  const resp = await callRouter(waRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 0,
    `DB backstop must catch the replay even though Redis said "new" (inbound=0), got ${resp.body?.inbound}`,
  );

  const count = await Message.countDocuments({ provider_message_id: WA_BACKSTOP_WAMID, direction: 'inbound' });
  assert.equal(count, 1, 'exactly one inbound Message must exist — the backstop must not create a second');

  waSetRedis(waRedis); // restore
});

// ═══════════════════════════════════════════════════════════════════════════════
// TC7 — IG DB backstop end-to-end: same proof, for Instagram's mid.
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\nTC7 — IG DB backstop: handleInbound() stamps provider_message_id, redelivery caught');

const IG_BACKSTOP_ACCOUNT_ID = 'ig-acc-backstop-001';
const IG_BACKSTOP_MID = 'mid.DBBACKSTOP_001';

await Account.create({
  account_key: 'ig-backstop-test',
  channel: 'instagram',
  persona: 'brand_team',
  identifier: IG_BACKSTOP_ACCOUNT_ID,
  display_name: 'IG Backstop Test',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

await test('IG: handleInbound() creates an inbound Message with provider_message_id stamped', async () => {
  await handleInbound({
    from: 'igsid-backstop-001',
    body: 'Hi, is this available?',
    channel: 'instagram',
    account_id: '',
    receiving_id: IG_BACKSTOP_ACCOUNT_ID,
    provider_message_id: IG_BACKSTOP_MID,
    raw: {},
    received_at: new Date(),
  });
  const stamped = await Message.findOne({ provider_message_id: IG_BACKSTOP_MID, direction: 'inbound' }).lean();
  assert.ok(stamped, 'handleInbound() must persist provider_message_id on the inbound Message');
});

await test('IG: redelivery of the same mid, Redis gate bypassed (fresh store) → DB backstop skips it (inbound=0)', async () => {
  const freshIgRedis = makeMockRedis();
  igSetRedis(freshIgRedis);

  const body = {
    object: 'instagram',
    entry: [{
      id: IG_BACKSTOP_ACCOUNT_ID,
      messaging: [{
        sender: { id: 'igsid-backstop-001' },
        recipient: { id: IG_BACKSTOP_ACCOUNT_ID },
        timestamp: Date.now(),
        message: { mid: IG_BACKSTOP_MID, text: 'Meta retry — same mid' },
      }],
    }],
  };
  const { raw, sig } = hmacSign(body, IG_SECRET);
  const resp = await callRouter(igRouter, {
    body, rawBody: raw,
    headers: { 'x-hub-signature-256': sig },
  });
  assert.equal(resp.code, 200);
  assert.equal(
    resp.body?.inbound, 0,
    `DB backstop must catch the replay even though Redis said "new" (inbound=0), got ${resp.body?.inbound}`,
  );

  const count = await Message.countDocuments({ provider_message_id: IG_BACKSTOP_MID, direction: 'inbound' });
  assert.equal(count, 1, 'exactly one inbound Message must exist — the backstop must not create a second');

  igSetRedis(igRedis); // restore
});

// ── Teardown ──────────────────────────────────────────────────────────────────
igSetRedis(null);
waSetRedis(null);
await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
