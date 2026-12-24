/**
 * WhatsApp delivery/cost truth.
 *
 * The status-routing half of this FR (webhooks/whatsapp.ts's handleStatus
 * setting sent_at/delivered_at/read_at, write-once-guarded with Redis
 * replay-dedup) was ALREADY correct before this phase — not re-tested here
 * beyond the out-of-order regression check in Section C. The two real gaps
 * this phase closes:
 *
 *   1. whatsapp-adapter.ts's inferCostInr() computed a send-time cost
 *      estimate that SendResult discarded — outbound Message docs got ZERO
 *      cost recorded until (if ever) the delivery webhook landed. Fixed by
 *      threading SendResult.cost_inr through into
 *      Message.outreach_metadata.wa_delivery.cost_inr at send time.
 *   2. The webhook's authoritative post-delivery cost write
 *      (outreach_metadata.wa_delivery.cost_inr) was a dead write — no cost
 *      surface read it (getWhatsAppPanel summed Message.ai_cost_inr, an
 *      unrelated LLM-generation-cost field). Fixed in dashboard/api.ts
 *      (covered by tests/unit/dashboard-api.test.mjs Sections 8/9, not re-proven here).
 *
 * Section A — real WhatsAppAdapter.send(): a successful send threads the
 *   marketing-rate estimate through SendResult.cost_inr (no network beyond
 *   the mocked fetch).
 * Section B — executeDispatch (test-doubled adapter, mirrors
 *   tests/unit/whatsapp-voice-note-dispatch.test.mjs's harness): the adapter's
 *   cost_inr estimate lands on outreach_metadata.wa_delivery.cost_inr with
 *   cost_source:'estimate', MERGED onto (not clobbering) pre-existing
 *   outreach_metadata (wa_template); an adapter response with no cost_inr
 *   leaves wa_delivery unset (no fabricated zero).
 * Section C — webhooks/whatsapp.ts's handleStatus: a delivered event with
 *   Meta's real pricing.category OVERWRITES the send-time estimate with the
 *   authoritative per-category cost (cost_source:'authoritative'); a
 *   subsequent read event (no pricing on read) leaves that cost untouched;
 *   an out-of-order read-before-delivered sequence still sets delivered_at
 *   without regressing read_at (independent write-once guards, unchanged
 *   pre-existing behavior — verified to still hold).
 * Section D — drift guard: the two identical cost-rate tables that used to
 *   live separately in whatsapp-adapter.ts and webhooks/whatsapp.ts are now
 *   ONE shared constant (channels/whatsapp-pricing.ts), imported by both.
 *
 * Run: tsc && node tests/unit/whatsapp-delivery-cost-truth.test.mjs
 */

// ---- Staging env (mirrors tests/unit/whatsapp-voice-note-dispatch.test.mjs — WA
// resolves live + out of guardSend shadow under staging, the precedent) ----
process.env.AGENT_ENV = 'staging';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
process.env.WHATSAPP_ACCESS_TOKEN ||= 'placeholder-wa-token';
process.env.WHATSAPP_OFFICIAL_PHONE_NUMBER_ID ||= '910000000001';

const { readFileSync } = await import('node:fs');
const { Types } = (await import('mongoose')).default;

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
function okTruthy(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

// ---- Mongo (in-memory) ----
const { randomMobile } = await import('../helpers/phone.mjs');
const MOBILE = randomMobile();
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

// ---- Under-test modules ----
const { defaultBrand } = await import('../../dist/config/brand.js');
const { WhatsAppAdapter, __setWhatsAppFetch } = await import('../../dist/channels/whatsapp-adapter.js');
const { WA_CATEGORY_COST_INR } = await import('../../dist/channels/whatsapp-pricing.js');
const { handleStatus, __setWebhookRedis } = await import('../../dist/webhooks/whatsapp.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { __setPlatformLimitsRedis, recordInboundWindow } = await import('../../dist/platform-monitor/limits.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');

const BRAND = defaultBrand();

// executeDispatch's guardSend() calls isHalted(brand), which needs Redis —
// inject an in-memory fake so it never touches the placeholder REDIS_URL
// (mirrors tests/unit/whatsapp-voice-note-dispatch.test.mjs's makeHaltConn()).
function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}
__setHaltConnectionForTest(makeHaltConn());

// The real WhatsAppAdapter's send() also consults platformCanSend() (platform
// monitor is enabled under staging — golive precedent), which needs Redis for
// its 24h-send-count zset AND the 24h customer-service window (get/set). A
// real in-memory k/v + zset fake so it never touches the placeholder
// REDIS_URL (mirrors tests/unit/whatsapp-staging-golive.test.mjs's MemRedis, extended
// with working get/set since window-open state is read back, not just written).
class MemRedis {
  zsets = new Map();
  kv = new Map();
  zremrangebyscore() { return Promise.resolve(0); }
  zcard(key) { return Promise.resolve((this.zsets.get(key) ?? []).length); }
  zadd(key, score, member) {
    const set = this.zsets.get(key) ?? [];
    set.push(member);
    this.zsets.set(key, set);
    return Promise.resolve(1);
  }
  pexpire() { return Promise.resolve(1); }
  del(key) { this.kv.delete(key); return Promise.resolve(1); }
  get(key) { return Promise.resolve(this.kv.has(key) ? this.kv.get(key) : null); }
  set(key, value) { this.kv.set(key, value); return Promise.resolve('OK'); }
}
__setPlatformLimitsRedis(new MemRedis());

// A number present in the shipped staging whatsapp whitelist (config/whitelist/
// contacts.staging.yaml) — same placeholder tests/unit/whatsapp-voice-note-dispatch.test.mjs uses.
const WHITELISTED_WA = '+91XXXXXXXXXX';

async function makeWaAccount(key) {
  return Account.create({
    account_key: key,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '123456789012345',
    display_name: 'WA sender',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
}

async function makeWaLead(number) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
  });
}

try {
  // ============================================================
  // Section A — real WhatsAppAdapter.send() threads the send-time estimate
  // ============================================================
  console.log('\nSection A — WhatsAppAdapter.send() threads cost_inr through SendResult');
  {
    // Free-form send → platformCanSend requires an open 24h customer-service
    // window; stamp one so the preflight allows it (not the thing under test).
    await recordInboundWindow(`+91${MOBILE}`);
    __setWhatsAppFetch(async () => ({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid_estimate_1' }] }),
    }));
    const adapter = new WhatsAppAdapter();
    const res = await adapter.send({
      to: `91${MOBILE}`,
      body: 'Hi',
      account_id: '',
      metadata: { lead_id: 'l1', draft_id: 'd1', brand: BRAND },
    });
    ok('A1: send ok', res.ok, true);
    ok('A1: provider_message_id returned', res.provider_message_id, 'wamid_estimate_1');
    ok(
      'A2: cost_inr threaded through as the marketing-rate estimate (not discarded)',
      res.cost_inr,
      WA_CATEGORY_COST_INR.marketing,
    );
    __setWhatsAppFetch(fetch);
  }

  // ============================================================
  // Section B — executeDispatch records the estimate, merged onto existing
  // outreach_metadata, and never fabricates a cost when the adapter has none
  // ============================================================
  console.log('\nSection B — executeDispatch threads the estimate onto outreach_metadata.wa_delivery');
  const account = await makeWaAccount('wa-cost-truth');

  {
    const lead = await makeWaLead(WHITELISTED_WA);
    const draft = await Message.create({
      brand: BRAND,
      conversation_id: new Types.ObjectId(),
      lead_id: lead._id,
      account_id: account._id,
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'Namaste! Acme se.',
      source: 'manual',
      variant_label: 'opener:soft_intro/A',
      approval: { mode: 'auto', status: 'queued', original_draft: 'x' },
      // Pre-existing outreach_metadata (wa_template) — must survive the merge.
      outreach_metadata: { wa_template: { name: 'greeting_v1', language: 'en' } },
    });

    __setChannelAdapterForTest('whatsapp', {
      kind: 'whatsapp',
      accountId: 'fake',
      async send() {
        return { ok: true, provider_message_id: 'pmid_est_1', cost_inr: WA_CATEGORY_COST_INR.marketing };
      },
      async canSend() {
        return { ok: true };
      },
      onInbound() {},
    });

    const exec = await executeDispatch(String(draft._id));
    ok('B1: executeDispatch ok', exec.ok, true);

    const after = await Message.findById(draft._id).lean();
    ok('B2: approval.status sent', after.approval?.status, 'sent');
    ok(
      'B3: outreach_metadata.wa_delivery.cost_inr = send-time estimate (in-flight, no webhook yet)',
      after.outreach_metadata?.wa_delivery?.cost_inr,
      WA_CATEGORY_COST_INR.marketing,
    );
    ok('B4: cost_source marked estimate', after.outreach_metadata?.wa_delivery?.cost_source, 'estimate');
    ok(
      'B5: pre-existing outreach_metadata.wa_template survives the merge (not clobbered)',
      after.outreach_metadata?.wa_template?.name,
      'greeting_v1',
    );
  }

  {
    // Adapter returns no cost_inr (e.g. a hypothetical future SendResult
    // without one) — must NOT fabricate a zero/null wa_delivery entry.
    const lead2 = await makeWaLead(WHITELISTED_WA);
    const draft2 = await Message.create({
      brand: BRAND,
      conversation_id: new Types.ObjectId(),
      lead_id: lead2._id,
      account_id: account._id,
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'Namaste again!',
      source: 'manual',
      variant_label: 'opener:soft_intro/A',
      approval: { mode: 'auto', status: 'queued', original_draft: 'x' },
    });

    __setChannelAdapterForTest('whatsapp', {
      kind: 'whatsapp',
      accountId: 'fake',
      async send() {
        return { ok: true, provider_message_id: 'pmid_no_cost' };
      },
      async canSend() {
        return { ok: true };
      },
      onInbound() {},
    });

    const exec2 = await executeDispatch(String(draft2._id));
    ok('B6: executeDispatch ok (no cost_inr on the adapter result)', exec2.ok, true);
    const after2 = await Message.findById(draft2._id).lean();
    ok('B7: no fabricated wa_delivery when the adapter reports no cost', after2.outreach_metadata?.wa_delivery, undefined);
  }

  __setChannelAdapterForTest('whatsapp', null); // restore the real adapter

  // ============================================================
  // Section C — webhook handleStatus: authoritative overwrite + ordering
  // ============================================================
  console.log('\nSection C — handleStatus overwrites with the authoritative per-category cost');

  const seenKeys = new Set();
  __setWebhookRedis({
    async set(key) {
      if (seenKeys.has(key)) return null;
      seenKeys.add(key);
      return 'OK';
    },
  });

  {
    const draft = await Message.create({
      brand: BRAND,
      conversation_id: new Types.ObjectId(),
      lead_id: new Types.ObjectId(),
      account_id: new Types.ObjectId(),
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'Namaste!',
      provider_message_id: 'wamid_authoritative_1',
      approval: { mode: 'auto', status: 'sent' },
      sent_at: new Date(),
      outreach_metadata: { wa_delivery: { cost_inr: WA_CATEGORY_COST_INR.marketing, cost_source: 'estimate' } },
    });

    const deliveredResult = await handleStatus({
      id: 'wamid_authoritative_1',
      status: 'delivered',
      pricing: { category: 'utility' },
      conversation: { id: 'conv_1' },
    });
    ok('C1: delivered status processed', deliveredResult, true);

    const afterDelivered = await Message.findById(draft._id).lean();
    okTruthy('C2: delivered_at stamped', afterDelivered.delivered_at);
    ok(
      'C3: authoritative utility-rate cost OVERWRITES the marketing-rate estimate',
      afterDelivered.outreach_metadata?.wa_delivery?.cost_inr,
      WA_CATEGORY_COST_INR.utility,
    );
    ok('C4: cost_source flipped to authoritative', afterDelivered.outreach_metadata?.wa_delivery?.cost_source, 'authoritative');
    ok('C5: conversation_category recorded', afterDelivered.outreach_metadata?.wa_delivery?.conversation_category, 'utility');

    // A subsequent read event (Meta doesn't attach pricing to read events) —
    // the authoritative cost from the delivered event must NOT be touched.
    const readResult = await handleStatus({ id: 'wamid_authoritative_1', status: 'read' });
    ok('C6: read status processed', readResult, true);
    const afterRead = await Message.findById(draft._id).lean();
    okTruthy('C7: read_at stamped', afterRead.read_at);
    ok(
      'C8: cost from the delivered event is untouched by a pricing-less read event (not a dead write, not clobbered either)',
      afterRead.outreach_metadata?.wa_delivery?.cost_inr,
      WA_CATEGORY_COST_INR.utility,
    );
  }

  {
    // Out-of-order: read arrives BEFORE delivered. Each field is guarded
    // independently (only set if not already set) — pre-existing behavior,
    // verified here to still hold post-change.
    const draft2 = await Message.create({
      brand: BRAND,
      conversation_id: new Types.ObjectId(),
      lead_id: new Types.ObjectId(),
      account_id: new Types.ObjectId(),
      channel: 'whatsapp',
      direction: 'outbound',
      body: 'Namaste!',
      provider_message_id: 'wamid_ooo_1',
      approval: { mode: 'auto', status: 'sent' },
      sent_at: new Date(),
    });

    await handleStatus({ id: 'wamid_ooo_1', status: 'read' });
    const afterReadFirst = await Message.findById(draft2._id).lean();
    okTruthy('C9: read_at stamped on the (out-of-order) first event', afterReadFirst.read_at);
    ok('C10: delivered_at NOT set yet', afterReadFirst.delivered_at, undefined);
    const readAtBeforeDelivered = afterReadFirst.read_at.getTime();

    await handleStatus({ id: 'wamid_ooo_1', status: 'delivered', pricing: { category: 'marketing' } });
    const afterDeliveredSecond = await Message.findById(draft2._id).lean();
    okTruthy('C11: delivered_at now stamped', afterDeliveredSecond.delivered_at);
    ok(
      'C12: read_at is NOT regressed by the later-arriving delivered event',
      afterDeliveredSecond.read_at.getTime(),
      readAtBeforeDelivered,
    );
  }

  __setWebhookRedis(null);

  // ============================================================
  // Section D — drift guard: one shared cost table, not two forks
  // ============================================================
  console.log('\nSection D — shared WA_CATEGORY_COST_INR table (no duplicate rate tables)');
  {
    const adapterSrc = readFileSync('src/channels/whatsapp-adapter.ts', 'utf8');
    const webhookSrc = readFileSync('src/webhooks/whatsapp.ts', 'utf8');
    okTruthy(
      "D1: whatsapp-adapter.ts imports the shared table",
      adapterSrc.includes("import { WA_CATEGORY_COST_INR } from './whatsapp-pricing.js'"),
    );
    okTruthy(
      "D2: webhooks/whatsapp.ts imports the shared table",
      webhookSrc.includes("import { WA_CATEGORY_COST_INR } from '../channels/whatsapp-pricing.js'"),
    );
    ok('D3: adapter no longer defines its own rate table', /CATEGORY_COST_INR_FALLBACK/.test(adapterSrc), false);
    ok('D4: webhook no longer defines its own rate table', /const CATEGORY_COST_INR:/.test(webhookSrc), false);
    ok('D5: shared table has exactly the 4 known categories', Object.keys(WA_CATEGORY_COST_INR).length, 4);
  }
} finally {
  __setWhatsAppFetch(fetch);
  __setWebhookRedis(null);
  __setChannelAdapterForTest('whatsapp', null);
  __setHaltConnectionForTest(null);
  __setPlatformLimitsRedis(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
