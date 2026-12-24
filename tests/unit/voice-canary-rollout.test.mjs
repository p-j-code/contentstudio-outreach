/**
 * Canary voice rollout MECHANISM test.
 * Updated — Section 4 now proves the isContactAllowed() 'voice'
 * whitelist fix instead of documenting the gap.
 *
 * Proves the shadow→canary staged-flip mechanism built for
 * email/WhatsApp (isChannelHeldInShadow(), outreach.<channel>.shadow_in_nonprod)
 * now extends correctly to `voice`, WITHOUT actually flipping the committed
 * canary overlay to real-dial (that stays a separate, explicit go-live decision
 * — see config/overlays/agent.canary.overlay.yaml's "VOICE GO-LIVE LEVER" block).
 *
 *   Section 1 — Shipped canary config: outreach.voice.shadow_in_nonprod is
 *               explicitly `true` (still shadowed) alongside the pre-existing
 *               email/WA/IG carve-out; daily_send_cap stays 5.
 *   Section 2 — isChannelHeldInShadow(brand,'voice') resolves `true` (shadowed)
 *               under the shipped config, exactly like the pre-flip WA/IG state.
 *   Section 3 — Simulating the flip (via the SAME __setAgentOverrideForTest seam
 *               tests use, NOT by editing the committed overlay):
 *               outreach.voice.shadow_in_nonprod:false → isChannelHeldInShadow
 *               resolves `false` (not shadowed) — proving the mechanism, while
 *               email stays autonomous and WA/IG stay shadowed. Reverted at the
 *               end of the section so Section 4 starts from the shipped baseline.
 *   Section 4 — guardSend() end-to-end, whitelist gate FIXED:
 *               isContactAllowed() now has a 'voice' case reading a new
 *               voice_numbers whitelist entry (via the test-only
 *               __setWhitelistOverrideForTest seam — canary's shipped
 *               voice_numbers ships empty by design, see contacts.canary.yaml).
 *               A number present in voice_numbers is NOT whitelist-blocked —
 *               it falls through to the shadow-mode gate (voice is still
 *               shadowed under the shipped, un-flipped config, so the send is
 *               still refused, reason 'shadow_mode' not 'whitelist_block'). A
 *               number NOT present in voice_numbers is still 'whitelist_block'.
 *               Also proves no other channel's whitelist behavior regressed.
 *   Section 5 — The 5/day canary cap already covers voice with NO new cap
 *               mechanism: a voice Account carrying accounts.yaml's real
 *               daily_cap (40) is still capped to 5 real increments by
 *               incrementSendCounter() under canary's daily_send_cap:5 floor
 *               (mirrors tests/unit/canary-email-send.test.mjs Section 2, voice channel).
 *
 * Runs under AGENT_ENV=canary against the REAL overlay file, with a
 * mongodb-memory-server DB and an in-memory halt connection (no Redis).
 * Wired into test:unit + test:compliance (mirrors tests/unit/canary-email-send.test.mjs).
 *
 * Run: node tests/unit/voice-canary-rollout.test.mjs
 */

// ---- Canary env (mirrors tests/unit/canary-email-send.test.mjs's placeholder block) ----
process.env.AGENT_ENV = 'canary';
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
const { guardSend, isChannelHeldInShadow } = await import('../../dist/engagement/whitelist-guard.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { incrementSendCounter } = await import('../../dist/engagement/account-selector.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();
__setHaltConnectionForTest(makeHaltConn());

function outMsg(to) {
  return { to, body: 'canary voice test', account_id: 'acct', metadata: { lead_id: 'lead', draft_id: 'draft', brand: BRAND } };
}

try {
  // ============================================================
  // Section 1 — Shipped canary config
  // ============================================================
  console.log('\nSection 1 — Shipped canary config (real overlay): voice mechanism present, still shadowed');
  const agent = config().agent;
  ok('daily_send_cap is 5 (the env floor voice will inherit once flipped)', agent.daily_send_cap, 5);
  ok('outreach.voice.shadow_in_nonprod is explicitly true (still shadowed)', agent.outreach?.voice?.shadow_in_nonprod, true);
  ok('outreach.email.shadow_in_nonprod is still false (unaffected by the voice addition)', agent.outreach?.email?.shadow_in_nonprod, false);
  ok('outreach.whatsapp.shadow_in_nonprod is still true (unaffected)', agent.outreach?.whatsapp?.shadow_in_nonprod, true);

  // ============================================================
  // Section 2 — isChannelHeldInShadow resolves true under the shipped config
  // ============================================================
  console.log('\nSection 2 — isChannelHeldInShadow(brand, "voice") under the shipped (un-flipped) canary config');
  ok('voice is held in shadow (simulated call, no dial) by default', isChannelHeldInShadow(BRAND, 'voice'), true);
  ok('email stays NOT shadowed (the existing autonomous channel)', isChannelHeldInShadow(BRAND, 'email'), false);
  ok('whatsapp stays shadowed', isChannelHeldInShadow(BRAND, 'whatsapp'), true);
  ok('instagram stays shadowed', isChannelHeldInShadow(BRAND, 'instagram'), true);

  // ============================================================
  // Section 3 — Simulating the flip via the test seam (NOT the committed file)
  // ============================================================
  console.log('\nSection 3 — Simulated flip (test seam only): outreach.voice.shadow_in_nonprod:false');
  config().__setAgentOverrideForTest({ outreach: { voice: { shadow_in_nonprod: false } } });
  ok('voice resolves NOT shadowed once flipped', isChannelHeldInShadow(BRAND, 'voice'), false);
  ok('email is still NOT shadowed (both channels can be autonomous together)', isChannelHeldInShadow(BRAND, 'email'), false);
  ok('whatsapp is STILL shadowed (voice flip does not leak autonomy to other channels)', isChannelHeldInShadow(BRAND, 'whatsapp'), true);
  ok('instagram is STILL shadowed', isChannelHeldInShadow(BRAND, 'instagram'), true);

  // Revert the Section-3 shadow flip so this section proves the whitelist fix
  // in isolation, against the SAME still-shadowed baseline as the shipped
  // canary config (Section 1/2) — a whitelisted number should fall through the
  // (now-working) whitelist gate and get stopped by the (still-armed) shadow
  // gate, not the whitelist gate.
  config().__setAgentOverrideForTest({ outreach: { voice: { shadow_in_nonprod: true } } });
  ok('voice is held in shadow again after reverting the test-only override', isChannelHeldInShadow(BRAND, 'voice'), true);

  // ============================================================
  // Section 4 — guardSend() end-to-end: whitelist gate FIXED
  // ============================================================
  console.log('\nSection 4 — guardSend("voice", ...) whitelist gate: allow-listed number falls through to shadow, unlisted number still blocked');

  const ALLOWED_VOICE = '+910000012406';
  const STRANGER_VOICE = '+910000010149';
  // Canary's shipped voice_numbers ships empty by design (contacts.canary.yaml)
  // inject a test-only entry via the whitelist test seam rather
  // than committing a real number to the fixture file.
  config().__setWhitelistOverrideForTest({ voice_numbers: [ALLOWED_VOICE] });

  const allowedSend = await guardSend('test', 'voice', outMsg(ALLOWED_VOICE));
  ok('whitelisted voice number falls through the (now-working) whitelist gate to the shadow-mode gate', allowedSend.reason, 'shadow_mode');
  ok('whitelisted voice number is still refused (voice stays shadowed — this phase does not flip go-live)', allowedSend.allowed, false);

  const strangerSend = await guardSend('test', 'voice', outMsg(STRANGER_VOICE));
  ok('non-whitelisted voice number is still whitelist-blocked', strangerSend.reason, 'whitelist_block');
  ok('non-whitelisted voice number is refused', strangerSend.allowed, false);

  // Regression: the voice list has no effect on WhatsApp.
  ok('whatsapp whitelist is still closed to an unlisted number', config().isContactAllowed('whatsapp', '+910000010149'), false);

  // ============================================================
  // Section 5 — 5/day cap already covers voice, no new cap mechanism
  // ============================================================
  console.log('\nSection 5 — Canary 5/day cap covers voice via the SAME env-floor incrementSendCounter() enforces');
  const voiceAcct = await Account.create({
    account_key: 'canary-voice-cap',
    channel: 'voice',
    persona: 'brand_team',
    identifier: 'acme_voice_agent',
    display_name: 'Canary voice cap',
    roles: [],
    daily_cap: 40, // mirrors config/accounts.yaml's real voice_agent daily_cap
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
  let capTrue = 0;
  for (let i = 0; i < 5; i++) if (await incrementSendCounter(voiceAcct._id)) capTrue++;
  ok('first 5 increments succeed (cap = 5 via daily_send_cap, not the account\'s own 40)', capTrue, 5);
  ok('6th increment refused (canary cap reached)', await incrementSendCounter(voiceAcct._id), false);
  const voiceAcctReload = await Account.findById(voiceAcct._id).lean();
  ok('daily count parked at exactly 5 real calls/day', voiceAcctReload.current_daily_count, 5);
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
