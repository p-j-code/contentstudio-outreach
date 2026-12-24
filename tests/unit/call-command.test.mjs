/**
 * Voice ignition: `/call <lead_id>` operator command +
 * voice-booking brand/contact_id.
 *
 * Coverage:
 *   Section 1 — booking-flow.ts's bookDemoForVoiceCall (~:561): the confirmation
 *       conversation it reuses/creates now carries `brand` AND `contact_id` (when
 *       a primary Contact exists), instead of just `{lead_id, channel}` — so a
 *       voice booking stays brand-scoped and is attributed to the
 *       right person. A lead with NO primary Contact still gets a brand-stamped
 *       conversation, keyed by (lead_id, channel) as before.
 *   Section 2 — registerCallCommand() registers a 'call' handler distinct from
 *       'calls' (does not break /calls).
 *   Section 3 — `/call` end to end via a fake Telegraf (no network), driven the
 *       SAME way tests/unit/calls-command.test.mjs drives /calls:
 *         - usage on no args / an invalid lead id
 *         - unknown lead_id -> "not found", nothing dialed
 *         - lead exists but no usable voice account for its brand -> blocked,
 *           reason told, nothing dialed
 *         - happy path: real voice account + non-suppressed lead -> the call is
 *           placed through the REAL gauntlet (voicePreDialCheck -> guardSend ->
 *           daily-cap increment -> adapter.send), a CallLog row is created
 *           (mock:true — AI_PROVIDER_MODE=mock), and the reply surfaces the
 *           `/calls <id>` lookup command
 *         - an immediate second /call for the SAME lead is blocked by the
 *           per-lead attempt cap (voicePreDialCheck gate #4) — proves /call
 *           enters the real gate, not a shortcut
 *         - a DND-registered number is blocked (voicePreDialCheck gate #1)
 *         - a suppressed number is blocked (voicePreDialCheck gate #3)
 *         - a lead with no phone number is blocked (placeCallForLead's own
 *           no_recipient check, reached only after gate resolution)
 *       In every blocked case: zero new CallLog rows for that lead, and the
 *       reply names the specific reason (never a generic failure).
 *
 * Section 1 runs under AGENT_ENV=local: bookSlotForLead fails CLOSED (throws) in
 * prod with no Google Calendar OAuth configured (by design — "real booking off
 * in local"), so proving the brand/contact_id fix needs the same non-prod mock-
 * booking branch tests/unit/voice-booking-handoff.test.mjs uses. Sections 2-3 then flip to
 * AGENT_ENV=prod (voice has no whitelist case — a non-prod env would whitelist-
 * block every dial and mask the gates under test, same technique as
 * tests/unit/voice-compliance-gates.test.mjs / tests/unit/voice-adapter-mock.test.mjs) via
 * clearEnvCache(), which is safe here: neither the local nor prod agent.yaml
 * overlay touches outreach.voice.* or shadow_mode, and the whitelist/dry-run
 * checks read env() live on every call — see clearEnvCache()'s call site below
 * for the mechanics. AI_PROVIDER_MODE=mock throughout (deterministic mock dial,
 * no real telephony/voice-agent keys anywhere in this file); mongodb-memory-server DB.
 *
 * Run: npx tsc && npm run build && node tests/unit/call-command.test.mjs
 */

process.env.AGENT_ENV = 'local';
process.env.DRY_RUN = 'true';
process.env.AI_PROVIDER_MODE = 'mock';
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
// Keep the deterministic mock branch — no real voice provider keys anywhere.
delete process.env.VOICE_TELEPHONY_PROVIDER;
delete process.env.VOICE_TELEPHONY_API_KEY;
delete process.env.VOICE_AGENT_PROVIDER;
delete process.env.VOICE_AGENT_API_KEY;

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const mongoose = (await import('mongoose')).default;
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { suppressPhone } = await import('../../dist/db/models/phone-suppression.js');
const { __setDndProviderForTest } = await import('../../dist/engagement/voice-compliance.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { getSlotsForLead, bookDemoForVoiceCall } = await import('../../dist/conversation/booking-flow.js');
const { registerCallsCommand, registerCallCommand } = await import('../../dist/telegram/commands/calls.js');

__setHaltConnectionForTest(makeHaltConn());

function oid() {
  return new mongoose.Types.ObjectId();
}

const BRAND = defaultBrand();

async function makeVoiceAccount(key, brand, overrides = {}) {
  return Account.create({
    account_key: key,
    channel: 'voice',
    persona: 'brand_team',
    identifier: 'voice-caller-id',
    display_name: 'Voice caller',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    // 24/7 window — never itself the reason a gate blocks in this file.
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
    brand,
    ...overrides,
  });
}

async function makeVoiceLead(number, brand, overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: number ? { whatsapp: { number, opted_in: true, opted_in_at: new Date() } } : {},
    ...overrides,
  });
}

try {
  // ============================================================
  // Section 1 — booking-flow.ts: voice-booked conversation carries brand + contact_id
  // ============================================================
  console.log('\nSection 1 — bookDemoForVoiceCall stamps brand + contact_id on the conversation');

  const BOOK_BRAND = 'p6b-booking-brand';
  const bookAccount = await makeVoiceAccount('voice-booking-account', BOOK_BRAND);

  {
    const lead = await makeVoiceLead('+910000011000', BOOK_BRAND);
    const contact = await Contact.create({
      business_id: lead._id,
      // brand MUST match the booking brand. bookDemoForVoiceCall's primary-contact
      // lookup is now brand-scoped (withBrand; no
      // unscoped brand reads); without this the contact fell back to the schema
      // default ('acme'), the scoped lookup found nothing, and the booking
      // keyed its conversation by lead_id instead of contact_id.
      brand: BOOK_BRAND,
      name: 'Rakesh',
      is_primary: true,
      channels: { whatsapp: { number: '+910000011000' } },
      first_seen_via: 'manual',
    });
    const now = new Date();
    const slots = await getSlotsForLead(lead, { now, limit: 1 });
    okTrue('precondition: at least one bookable slot', slots.length >= 1);

    const result = await bookDemoForVoiceCall({
      lead_id: lead._id,
      account_id: bookAccount._id,
      slot: slots[0],
      brand: BOOK_BRAND,
      now,
    });
    okTrue('bookDemoForVoiceCall succeeded', result.ok === true);

    const conv = await Conversation.findOne({ contact_id: contact._id, channel: 'whatsapp' }).lean();
    okTrue('a conversation was created keyed by contact_id', !!conv);
    ok('conversation.brand is the booking brand (not the schema default)', conv?.brand, BOOK_BRAND);
    ok('conversation.contact_id is the lead primary contact', String(conv?.contact_id), String(contact._id));
    ok('conversation.lead_id is still stamped (business-level rollups)', String(conv?.lead_id), String(lead._id));
  }

  {
    // No primary Contact -> falls back to (lead_id, channel), but brand still stamped.
    const lead = await makeVoiceLead('+910000012147', BOOK_BRAND);
    const now = new Date();
    const slots = await getSlotsForLead(lead, { now, limit: 1 });
    const result = await bookDemoForVoiceCall({
      lead_id: lead._id,
      account_id: bookAccount._id,
      slot: slots[0],
      brand: BOOK_BRAND,
      now,
    });
    okTrue('bookDemoForVoiceCall succeeded (no contact)', result.ok === true);

    const conv = await Conversation.findOne({ lead_id: lead._id, channel: 'whatsapp' }).lean();
    okTrue('a conversation was created keyed by lead_id (no contact)', !!conv);
    ok('conversation.brand is still the booking brand', conv?.brand, BOOK_BRAND);
    okTrue('conversation.contact_id is unset (no primary contact found)', conv?.contact_id === undefined || conv?.contact_id === null);
  }

  // Flip to AGENT_ENV=prod for Sections 2-3 (the /call gauntlet needs voice's
  // whitelist-free path — see the file-header note). clearEnvCache() forces the
  // next env() call anywhere to re-read process.env instead of returning the
  // memoized 'local' snapshot from Section 1's module imports above.
  process.env.AGENT_ENV = 'prod';
  process.env.DRY_RUN = 'false';
  clearEnvCache();

  // ============================================================
  // Section 2 — registerCallCommand() registers 'call' distinct from 'calls'
  // ============================================================
  console.log('\nSection 2 — /call is registered, does not clobber /calls');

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

  const tg = fakeTelegraf();
  registerCallsCommand(tg);
  registerCallCommand(tg);
  okTrue('registerCallsCommand registered a "calls" handler', typeof tg._handlers.calls === 'function');
  okTrue('registerCallCommand registered a "call" handler', typeof tg._handlers.call === 'function');
  okTrue('"call" and "calls" are distinct handlers', tg._handlers.call !== tg._handlers.calls);

  async function invokeCall(text) {
    const ctx = { message: { text } };
    ctx.reply = async (msg, opts) => {
      ctx.replied = { msg, opts };
      return ctx.replied;
    };
    await tg._handlers.call(ctx);
    return ctx.replied;
  }

  // ============================================================
  // Section 3 — /call end to end
  // ============================================================
  console.log('\nSection 3 — /call <lead_id>: usage, not-found, no-account, and the real gauntlet');

  {
    const reply = await invokeCall('/call');
    okTrue('/call (no args) -> usage', reply.msg.includes('Usage'));
  }
  {
    const reply = await invokeCall('/call not-an-object-id');
    okTrue('/call <invalid id> -> usage (falls back, does not crash)', reply.msg.includes('Usage'));
  }
  {
    const missing = oid();
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(missing)}`);
    okTrue('/call <unknown lead_id> -> not dialing, lead not found', reply.msg.includes('Not dialing') && reply.msg.includes('Lead not found'));
    ok('no CallLog row created for an unknown lead', await CallLog.countDocuments({}), before);
  }

  const NOACCT_BRAND = 'p6b-call-no-account-brand';
  {
    const lead = await makeVoiceLead('+910000012184', NOACCT_BRAND);
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(lead._id)}`);
    okTrue(
      '/call <lead with no voice account for its brand> -> not dialing, reason told',
      reply.msg.includes('Not dialing') && reply.msg.includes('No active, in-hours voice account'),
    );
    ok('no CallLog row created when no voice account is usable', await CallLog.countDocuments({}), before);
  }

  const CALL_BRAND = 'p6b-call-happy-brand';
  const callAccount = await makeVoiceAccount('voice-call-happy-account', CALL_BRAND);

  // Happy path — passes voicePreDialCheck -> guardSend -> daily-cap -> adapter.send.
  const happyLead = await makeVoiceLead('+910000012221', CALL_BRAND);
  {
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(happyLead._id)}`);
    okTrue('/call happy path -> "Call placed"', reply.msg.includes('Call placed'));
    okTrue('/call happy path -> shows business name', reply.msg.includes('Wheatleaf Bakers'));
    okTrue('/call happy path -> shows the /calls <id> lookup command', reply.msg.includes('/calls '));
    const after = await CallLog.countDocuments({});
    ok('exactly one CallLog row created', after - before, 1);

    const row = await CallLog.findOne({ lead_id: happyLead._id }).sort({ createdAt: -1 }).lean();
    okTrue('CallLog row is the mock branch (mock:true, AI_PROVIDER_MODE=mock)', row?.mock === true);
    ok('CallLog row is for the resolved voice account', String(row?.account_id), String(callAccount._id));
    okTrue('the reply id matches the persisted CallLog id', reply.msg.includes(String(row?._id)));
  }

  // Per-lead attempt cap (voicePreDialCheck gate #4, default max_attempts=1/24h)
  // blocks a lead that already has a REAL (mock:false) dial within the window.
  // Seeded directly rather than dialed twice via /call: countRecentCallsForLead
  // deliberately excludes mock:true rows (AI_PROVIDER_MODE=mock never counts
  // against a real lead's attempt budget — see call-log.ts), so two mock /call
  // invocations would never trip this gate.
  {
    const capLead = await makeVoiceLead('+910000012258', CALL_BRAND);
    await CallLog.create({
      brand: CALL_BRAND,
      lead_id: capLead._id,
      account_id: callAccount._id,
      direction: 'outbound',
      to: '+910000012258',
      status: 'completed',
      started_at: new Date(),
      mock: false,
    });
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(capLead._id)}`);
    okTrue(
      '/call <lead already dialed for real within the window> -> blocked by the per-lead attempt cap',
      reply.msg.includes('Not dialing') && reply.msg.includes('Per-lead voice attempt cap'),
    );
    ok('no additional CallLog row created (not dialed twice)', await CallLog.countDocuments({}), before);
  }

  // DND-registered number -> blocked (voicePreDialCheck gate #1), reason told.
  {
    const dndLead = await makeVoiceLead('+910000012295', CALL_BRAND);
    __setDndProviderForTest((normalized) => normalized === '910000012295');
    try {
      const before = await CallLog.countDocuments({});
      const reply = await invokeCall(`/call ${String(dndLead._id)}`);
      okTrue(
        '/call <DND-registered number> -> blocked, DND reason told',
        reply.msg.includes('Not dialing') && reply.msg.includes('DND registry'),
      );
      ok('no CallLog row created for a DND-registered number', await CallLog.countDocuments({}), before);
    } finally {
      __setDndProviderForTest(null);
    }
  }

  // Suppressed number -> blocked (voicePreDialCheck gate #3), reason told.
  {
    const supLead = await makeVoiceLead('+910000012332', CALL_BRAND);
    await suppressPhone('+910000012332', 'opt_out');
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(supLead._id)}`);
    okTrue(
      '/call <suppressed number> -> blocked, suppression reason told',
      reply.msg.includes('Not dialing') && reply.msg.includes('suppression list'),
    );
    ok('no CallLog row created for a suppressed number', await CallLog.countDocuments({}), before);
  }

  // No phone number on the lead -> blocked by placeCallForLead's own check
  // (only reached after an account was resolved — proves the handoff to the
  // real gauntlet, not a pre-check reimplementation).
  {
    const noPhoneLead = await makeVoiceLead(undefined, CALL_BRAND);
    const before = await CallLog.countDocuments({});
    const reply = await invokeCall(`/call ${String(noPhoneLead._id)}`);
    okTrue(
      '/call <lead with no phone number> -> blocked, no_recipient reason told',
      reply.msg.includes('Not dialing') && reply.msg.includes('no phone number'),
    );
    ok('no CallLog row created for a lead with no phone number', await CallLog.countDocuments({}), before);
  }
} finally {
  __setHaltConnectionForTest(null);
  __setDndProviderForTest(null);
  await stopTestMongo();
}

console.log(`\nPassed: ${pass}  Failed: ${fail}`);
if (fail > 0) process.exit(1);
process.exit(0);
