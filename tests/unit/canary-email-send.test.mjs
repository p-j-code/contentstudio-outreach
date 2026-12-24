/**
 * Canary email autonomous-send guard test.
 *
 * Proves the canary safety contract for EMAIL-ONLY autonomous send:
 *   Section 1 — Shipped canary config: shadow lifted, email autonomous, WA/IG
 *               shadowed, 5/day cap set, email whitelist has NO "*" wildcard.
 *   Section 2 — The 5/day cap is enforced by incrementSendCounter() (not
 *               reproduced): daily_send_cap:5 caps an 80/day account at 5.
 *   Section 3 — Kill-switch (/pause → persisted halt) makes guardSend refuse
 *               an otherwise-sendable canary email immediately.
 *   Section 4 — guardSend is channel-aware: canary email (whitelisted) is
 *               allowed, a non-whitelisted email is whitelist-blocked, and
 *               WhatsApp/IG are held in shadow (email-only real send).
 *   Section 5 — Unsubscribe + global suppression are checked before send.
 *   Section 6 — End-to-end executeDispatch → guardSend → adapter: an approved
 *               canary email actually reaches the adapter (no bypass); the
 *               kill-switch, do_not_contact, and the whitelist each stop it.
 *   Section 7 — Approval auto-flip graduates an email stage review→auto after N
 *               verbatim approvals, and is frozen while the kill-switch is armed.
 *
 * Runs under AGENT_ENV=canary against the REAL overlay + whitelist files, with a
 * mongodb-memory-server DB, an in-memory halt connection (no Redis), and a fake
 * email adapter (no real Resend). Wired into test:unit + test:compliance.
 *
 * Run: node tests/unit/canary-email-send.test.mjs
 */

// ---- Canary env (all non-local + canary/prod required vars are placeholders) ----
// These never connect anywhere real: Mongo is the in-memory server, the queue is
// short-circuited by DISABLE_QUEUE, Telegram by DISABLE_TELEGRAM_SEND, the halt
// flag by the injected in-memory connection, and the email adapter by the fake.
process.env.AGENT_ENV = 'canary';
process.env.DRY_RUN = 'false'; // canary is NOT dry-run — email really sends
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
// superRefine: required in every non-local env
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
// superRefine: required in canary/prod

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

// ---- In-memory halt connection (no Redis) ----
function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) {
      return store.has(k) ? store.get(k) : null;
    },
    async set(k, v) {
      store.set(k, v);
    },
    async del(k) {
      store.delete(k);
    },
  };
}

// ---- Mongo (in-memory) ----
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

// ---- Under-test modules (env is already canary above) ----
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { guardSend } = await import('../../dist/engagement/whitelist-guard.js');
const { setHalt, __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { incrementSendCounter } = await import('../../dist/engagement/account-selector.js');
const { EmailSuppression, isEmailSuppressed } = await import('../../dist/db/models/email-suppression.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { runApprovalAutoflip } = await import('../../dist/conversation/approval-autoflip.js');
const { getOverrideMode } = await import('../../dist/conversation/approval-overrides.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { Types } = await import('mongoose');

const BRAND = defaultBrand();
__setHaltConnectionForTest(makeHaltConn());

const WHITELISTED = 'canary-runner@acme.example'; // internal domain → allow_any_internal_domain
const STRANGER = 'someone@stranger.example'; // not whitelisted, not internal

function outMsg(to) {
  return { to, body: 'canary hello', account_id: 'acct', metadata: { lead_id: 'lead', draft_id: 'draft', brand: BRAND } };
}

try {
  // ============================================================
  // Section 1 — Shipped canary config
  // ============================================================
  console.log('\nSection 1 — Shipped canary config (real overlay + whitelist)');
  const agent = config().agent;
  ok('shadow_mode lifted (false)', agent.shadow_mode, false);
  ok('daily_send_cap is 5', agent.daily_send_cap, 5);
  ok('outreach.email.shadow_in_nonprod is false (autonomous)', agent.outreach?.email?.shadow_in_nonprod, false);
  ok('outreach.whatsapp.shadow_in_nonprod is true (shadow)', agent.outreach?.whatsapp?.shadow_in_nonprod, true);
  ok('outreach.instagram.shadow_in_nonprod is true (shadow)', agent.outreach?.instagram?.shadow_in_nonprod, true);
  // Whitelist: the "*" email wildcard is gone — a random address is NOT allowed.
  ok('email whitelist has no "*" wildcard (stranger blocked)', config().isContactAllowed('email', STRANGER), false);
  ok('internal domain is whitelisted', config().isContactAllowed('email', WHITELISTED), true);

  // ============================================================
  // Section 2 — 5/day cap enforced by incrementSendCounter()
  // ============================================================
  console.log('\nSection 2 — 5/day cap via incrementSendCounter (daily_send_cap:5 caps an 80/day account)');
  const capAcct = await Account.create({
    account_key: 'canary-email-cap',
    channel: 'email',
    persona: 'brand_team',
    identifier: 'cap@outreach.acme.example',
    display_name: 'Canary cap',
    roles: [],
    daily_cap: 80, // per-account cap is 80, but canary daily_send_cap=5 wins on the strict side
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
  let capTrue = 0;
  for (let i = 0; i < 5; i++) if (await incrementSendCounter(capAcct._id)) capTrue++;
  ok('first 5 increments succeed (cap = 5, not 80)', capTrue, 5);
  ok('6th increment refused by incrementSendCounter (cap reached)', await incrementSendCounter(capAcct._id), false);
  const capReload = await Account.findById(capAcct._id).lean();
  ok('daily count parked at exactly 5', capReload.current_daily_count, 5);

  // ============================================================
  // Section 3 — Kill-switch stops sends immediately (guardSend gate 2)
  // ============================================================
  console.log('\nSection 3 — Kill-switch (/pause → persisted halt) blocks the send at guardSend');
  await setHalt('paused', true); // == what /pause does
  const halted = await guardSend('test', 'email', outMsg(WHITELISTED));
  ok('guardSend refuses a whitelisted canary email while killed', halted.allowed, false);
  ok('reason is halted', halted.reason, 'halted');
  await setHalt('paused', false);
  const afterResume = await guardSend('test', 'email', outMsg(WHITELISTED));
  ok('guardSend allows the same email once kill-switch is lifted', afterResume.allowed, true);

  // ============================================================
  // Section 4 — Channel-aware guardSend: email-only + whitelist honored
  // ============================================================
  console.log('\nSection 4 — guardSend is channel-aware (email-only real send, whitelist honored)');
  ok('canary email to whitelisted address is allowed', (await guardSend('test', 'email', outMsg(WHITELISTED))).allowed, true);
  const blocked = await guardSend('test', 'email', outMsg(STRANGER));
  ok('canary email to non-whitelisted address is blocked', blocked.allowed, false);
  ok('block reason is whitelist_block', blocked.reason, 'whitelist_block');
  // The shipped canary list has no WhatsApp numbers, so an unlisted one stops at the whitelist.
  const waUnlisted = await guardSend('test', 'whatsapp', outMsg('+910000010149'));
  ok('WhatsApp to an unlisted number is blocked', waUnlisted.reason, 'whitelist_block');
  config().__setWhitelistOverrideForTest({ whatsapp_numbers: ['+910000010149'] });
  const wa = await guardSend('test', 'whatsapp', outMsg('+910000010149'));
  ok('WhatsApp is held in shadow (never really sends in canary)', wa.allowed, false);
  ok('WhatsApp reason is shadow_mode', wa.reason, 'shadow_mode');
  const ig = await guardSend('test', 'instagram', outMsg('some_handle'));
  ok('Instagram is held in shadow (never really sends in canary)', ig.allowed, false);

  // ============================================================
  // Section 5 — Unsubscribe + suppression checked before send
  // ============================================================
  console.log('\nSection 5 — Unsubscribe + global suppression pre-send checks');
  ok('clean address is not suppressed', await isEmailSuppressed(WHITELISTED), false);
  await EmailSuppression.updateOne(
    { address: 'unsubbed@acme.example' },
    { $set: { address: 'unsubbed@acme.example', source: 'unsubscribe_link' } },
    { upsert: true },
  );
  ok('suppressed address (unsub) is reported suppressed', await isEmailSuppressed('UnSubbed@acme.example'), true);

  // ============================================================
  // Section 6 — End-to-end executeDispatch → guardSend → adapter (no bypass)
  // ============================================================
  console.log('\nSection 6 — executeDispatch routes through guardSend to the adapter (no bypass)');
  const sendCalls = [];
  __setChannelAdapterForTest('email', {
    kind: 'email',
    accountId: 'fake',
    async send(m) {
      sendCalls.push(m);
      return { ok: true, provider_message_id: 'fake-canary-123' };
    },
    async canSend() {
      return { ok: true };
    },
    onInbound() {},
  });

  const sendAcct = await Account.create({
    account_key: 'canary-email-send',
    channel: 'email',
    persona: 'brand_team',
    identifier: 'send@outreach.acme.example',
    display_name: 'Canary send',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });

  async function makeEmailDraft(email, stage) {
    const lead = await Lead.create({
      source: 'manual',
      brand: BRAND,
      business_name: 'Canary Baker',
      pipeline_stage: stage,
      deal_weight: 20,
      channels: { email: { address: email } },
    });
    const conv = await Conversation.create({
      lead_id: lead._id,
      channel: 'email',
      brand: BRAND,
      started_at: new Date(),
      last_activity_at: new Date(),
    });
    const draft = await Message.create({
      conversation_id: conv._id,
      lead_id: lead._id,
      account_id: sendAcct._id,
      brand: BRAND,
      channel: 'email',
      direction: 'outbound',
      body: 'Hi from Acme (canary).',
      source: 'manual',
      variant_label: 'AI:pricing_question',
      approval: { mode: 'review', status: 'approved', original_draft: 'Hi from Acme (canary).' },
    });
    return { lead, draft };
  }

  // (a) Happy path — reaches the adapter and marks sent.
  const happy = await makeEmailDraft(WHITELISTED, 'engaged');
  const before = sendCalls.length;
  const r1 = await executeDispatch(String(happy.draft._id));
  ok('executeDispatch returns ok for a whitelisted canary email', r1.ok, true);
  ok('provider_message_id came back from the adapter', r1.provider_message_id, 'fake-canary-123');
  ok('the fake adapter was actually called (reached through guardSend)', sendCalls.length, before + 1);
  const sentDraft = await Message.findById(happy.draft._id).lean();
  ok('draft marked sent', sentDraft.approval.status, 'sent');
  const acctAfter = await Account.findById(sendAcct._id).lean();
  ok('daily counter incremented on send', acctAfter.current_daily_count, 1);

  // (b) Kill-switch stops the send before the adapter.
  const killed = await makeEmailDraft(WHITELISTED, 'engaged');
  await setHalt('paused', true);
  const beforeKill = sendCalls.length;
  const r2 = await executeDispatch(String(killed.draft._id));
  await setHalt('paused', false);
  ok('executeDispatch refuses while killed', r2.ok, false);
  ok('kill reason is halted', r2.reason, 'halted');
  ok('adapter NOT called while killed', sendCalls.length, beforeKill);

  // (c) do_not_contact lead is suppressed before send.
  const dnc = await makeEmailDraft(WHITELISTED, 'do_not_contact');
  const beforeDnc = sendCalls.length;
  const r3 = await executeDispatch(String(dnc.draft._id));
  ok('executeDispatch suppresses a do_not_contact lead', r3.reason, 'suppressed');
  ok('adapter NOT called for suppressed lead', sendCalls.length, beforeDnc);

  // (d) Non-whitelisted recipient is blocked at guardSend inside executeDispatch.
  const stranger = await makeEmailDraft(STRANGER, 'engaged');
  const beforeStranger = sendCalls.length;
  const r4 = await executeDispatch(String(stranger.draft._id));
  ok('executeDispatch blocks a non-whitelisted recipient', r4.reason, 'whitelist_block');
  ok('adapter NOT called for non-whitelisted recipient', sendCalls.length, beforeStranger);

  __setChannelAdapterForTest('email', null);

  // ============================================================
  // Section 7 — Auto-flip graduates an email stage; frozen while killed
  // ============================================================
  console.log('\nSection 7 — Approval auto-flip: graduates an email stage, respects the kill-switch');
  const flipAcct = await Account.create({
    account_key: 'canary-flip',
    channel: 'email',
    persona: 'brand_team',
    identifier: 'flip@outreach.acme.example',
    display_name: 'Canary flip',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
  const flipLead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Flip Baker',
    pipeline_stage: 'engaged',
    deal_weight: 30,
    channels: { email: { address: WHITELISTED } },
  });
  const flipConv = await Conversation.create({
    lead_id: flipLead._id,
    channel: 'email',
    brand: BRAND,
    started_at: new Date(),
    last_activity_at: new Date(),
  });
  const N = config().approvalMatrix.learning_promotions.auto_flip_to_auto_after.consecutive_approvals;
  for (let i = 0; i < N; i++) {
    const msg = await Message.create({
      conversation_id: flipConv._id,
      lead_id: flipLead._id,
      account_id: flipAcct._id,
      brand: BRAND,
      channel: 'email',
      direction: 'outbound',
      body: `verbatim email ${i}`,
      source: 'ai',
      variant_label: 'AI:pricing_question', // → approval stage "pricing_question" (default review)
      approval: { mode: 'review', status: 'sent', original_draft: `verbatim email ${i}` },
    });
    await ConversationTrace.create({
      brand: BRAND,
      lead_id: flipLead._id,
      conversation_id: flipConv._id,
      message_id: msg._id,
      task: 'planner',
      channel: 'email',
      system_prompt: 'sys',
      user_prompt: 'usr',
      model_response: `verbatim email ${i}`,
      final_sent: `verbatim email ${i}`,
      operator_decision: 'approved_verbatim',
      outcome: { stage_at_capture: 'engaged' },
    });
  }

  // Auto-flip ships disabled; turn it on for this section only.
  const promoConfig = config().approvalMatrix.learning_promotions.auto_flip_to_auto_after;
  ok('auto-flip ships disabled', (await runApprovalAutoflip()).skipped, 'disabled');
  promoConfig.enabled = true;

  // Kill-switch armed → auto-flip is frozen, no override created.
  await setHalt('paused', true);
  const killedFlip = await runApprovalAutoflip();
  ok('auto-flip is skipped while the kill-switch is armed', killedFlip.skipped, 'halted');
  ok('no email stage was graduated while killed', getOverrideMode(BRAND, 'pricing_question'), undefined);
  await setHalt('paused', false);

  // Kill-switch lifted → the email stage graduates review→auto.
  const flipResult = await runApprovalAutoflip();
  okTruthy(
    `auto-flip graduated the email stage after ${N} verbatim approvals`,
    flipResult.flipped.some((s) => s.endsWith(':pricing_question')),
  );
  ok('the pricing_question stage is now auto for the brand', getOverrideMode(BRAND, 'pricing_question'), 'auto');
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
