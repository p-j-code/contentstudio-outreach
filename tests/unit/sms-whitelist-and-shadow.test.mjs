/**
 * SMS whitelist category + shadow→live progression.
 *
 * Mirrors tests/unit/voice-canary-rollout.test.mjs's structure (the precedent
 * for a channel joining guardSend's per-channel shadow lever + whitelist gate),
 * adapted for sms: sms_numbers joins isContactAllowed(), outreach.sms.shadow_in_nonprod
 * joins isChannelHeldInShadow(), and the whitelist-block alert now names the
 * specific list key (sms_numbers) instead of just the fixture filename.
 *
 * Runs under AGENT_ENV=canary (same precedent as the voice test): canary's
 * shipped overlay already makes EMAIL autonomous (shadow_mode:false +
 * outreach.email.shadow_in_nonprod:false), which is what keeps every OTHER
 * unflipped channel (whatsapp/instagram/voice/sms) genuinely held in shadow via
 * `perChannelAutonomyActive` — staging/local/beta have shadow_mode:true (or,
 * for staging, no channel autonomous) and so don't exercise this per-channel
 * gate the same way. See whitelist-guard.ts's isChannelHeldInShadow.
 *
 *   Section 1 — Shipped canary config: outreach.sms.shadow_in_nonprod is
 *               UNSET (inherits base agent.yaml's `true`) — still shadowed.
 *   Section 2 — isChannelHeldInShadow(brand, 'sms') resolves `true` under the
 *               shipped config.
 *   Section 3 — Simulating the flip (test-only __setAgentOverrideForTest seam,
 *               NOT by editing a committed overlay): outreach.sms.shadow_in_nonprod:false
 *               → isChannelHeldInShadow resolves `false`, other channels unaffected.
 *               Reverted at the end so Section 4 starts from the shipped baseline.
 *   Section 4 — guardSend() end-to-end: a whitelisted number falls through the
 *               whitelist gate to the shadow-mode gate (still refused, reason
 *               'shadow_mode' not 'whitelist_block'); an unlisted number is
 *               still 'whitelist_block', and the alert text names `sms_numbers`
 *               (not just the whitelist filename).
 *   Section 5 — shadow-off (test seam) + whitelisted → guardSend actually
 *               allows the send (proves flip+whitelist together is required).
 *   Section 6 — Every OTHER channel's whitelist-block alert also names its own
 *               specific key (whatsapp_numbers/instagram_handles/email_addresses/
 *               voice_numbers) — a small, provably non-breaking wording change.
 *
 * Runs against the REAL canary overlay file, with a mongodb-memory-server DB
 * and an in-memory halt connection (no Redis). Wired into test:compliance.
 *
 * Run: node tests/unit/sms-whitelist-and-shadow.test.mjs
 */

// ---- Canary env (mirrors tests/unit/voice-canary-rollout.test.mjs's placeholder block) ----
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
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
__setHaltConnectionForTest(makeHaltConn());

function outMsg(to) {
  return { to, body: 'sms whitelist test', account_id: 'acct', metadata: { lead_id: 'lead', draft_id: 'draft', brand: BRAND } };
}

// Capture the alert text without hitting real Telegram.
let lastAlert = null;
__setCriticalSendFnForTest(async (_brand, message) => {
  lastAlert = message;
  return true;
});

try {
  // ============================================================
  // Section 1 — Shipped canary config
  // ============================================================
  console.log('\nSection 1 — Shipped canary config (real overlay): sms mechanism present, still shadowed by inheriting base agent.yaml default');
  const agent = config().agent;
  ok('outreach.sms.shadow_in_nonprod is unset in the canary overlay (inherits base true)', agent.outreach?.sms?.shadow_in_nonprod, true);
  ok('outreach.email.shadow_in_nonprod is still false (unaffected by the sms addition)', agent.outreach?.email?.shadow_in_nonprod, false);
  ok('outreach.voice.shadow_in_nonprod is still true (unaffected)', agent.outreach?.voice?.shadow_in_nonprod, true);

  // ============================================================
  // Section 2 — isChannelHeldInShadow resolves true under the shipped config
  // ============================================================
  console.log('\nSection 2 — isChannelHeldInShadow(brand, "sms") under the shipped (un-flipped) canary config');
  ok('sms is held in shadow by default', isChannelHeldInShadow(BRAND, 'sms'), true);
  ok('email stays NOT shadowed (the existing autonomous channel)', isChannelHeldInShadow(BRAND, 'email'), false);
  ok('voice stays shadowed', isChannelHeldInShadow(BRAND, 'voice'), true);

  // ============================================================
  // Section 3 — Simulating the flip via the test seam (NOT the committed file)
  // ============================================================
  console.log('\nSection 3 — Simulated flip (test seam only): outreach.sms.shadow_in_nonprod:false');
  config().__setAgentOverrideForTest({ outreach: { sms: { shadow_in_nonprod: false } } });
  ok('sms resolves NOT shadowed once flipped', isChannelHeldInShadow(BRAND, 'sms'), false);
  ok('email is still NOT shadowed (both channels can be autonomous together)', isChannelHeldInShadow(BRAND, 'email'), false);
  ok('voice is STILL shadowed (sms flip does not leak autonomy to other channels)', isChannelHeldInShadow(BRAND, 'voice'), true);
  ok('whatsapp is STILL shadowed', isChannelHeldInShadow(BRAND, 'whatsapp'), true);

  // Revert so Section 4 starts from the shipped (shadowed) baseline.
  config().__setAgentOverrideForTest({ outreach: { sms: { shadow_in_nonprod: true } } });
  ok('sms is held in shadow again after reverting the test-only override', isChannelHeldInShadow(BRAND, 'sms'), true);

  // ============================================================
  // Section 4 — guardSend() end-to-end: whitelist gate + alert copy
  // ============================================================
  console.log('\nSection 4 — guardSend("sms", ...): whitelisted number falls through to shadow, unlisted number blocked with alert naming sms_numbers');

  const ALLOWED_SMS = '+910000012406';
  const STRANGER_SMS = '+910000010149';
  // Canary's shipped sms_numbers ships empty by design (contacts.canary.yaml,
  // same posture as voice_numbers) — inject a test-only entry via the seam.
  config().__setWhitelistOverrideForTest({ sms_numbers: [ALLOWED_SMS] });

  const allowedSend = await guardSend('test', 'sms', outMsg(ALLOWED_SMS));
  ok('whitelisted sms number falls through the whitelist gate to the shadow-mode gate', allowedSend.reason, 'shadow_mode');
  ok('whitelisted sms number is still refused (sms stays shadowed — this phase does not flip go-live)', allowedSend.allowed, false);

  lastAlert = null;
  const strangerSend = await guardSend('test', 'sms', outMsg(STRANGER_SMS));
  ok('non-whitelisted sms number is whitelist-blocked', strangerSend.reason, 'whitelist_block');
  ok('non-whitelisted sms number is refused', strangerSend.allowed, false);
  ok('whitelist-block alert names the specific list key (sms_numbers), not just the filename', lastAlert?.includes('sms_numbers'), true);
  ok('whitelist-block alert still names the channel', lastAlert?.includes('`sms`'), true);

  // Regression: the sms list has no effect on WhatsApp.
  ok('whatsapp whitelist is still closed to an unlisted number', config().isContactAllowed('whatsapp', '+910000010149'), false);

  // ============================================================
  // Section 5 — shadow-off (test seam) + whitelisted → guardSend actually allows
  // ============================================================
  console.log('\nSection 5 — shadow-off (test seam) + whitelisted sms number → guardSend allows the send');
  config().__setAgentOverrideForTest({ outreach: { sms: { shadow_in_nonprod: false } } });
  const liveSend = await guardSend('test', 'sms', outMsg(ALLOWED_SMS));
  ok('whitelisted sms number is allowed once shadow is off', liveSend.allowed, true);
  const liveStrangerSend = await guardSend('test', 'sms', outMsg(STRANGER_SMS));
  ok('a non-whitelisted number is STILL blocked even with shadow off (whitelist gate runs first)', liveStrangerSend.reason, 'whitelist_block');
  config().__setAgentOverrideForTest({ outreach: { sms: { shadow_in_nonprod: true } } });

  // ============================================================
  // Section 6 — Every other channel's alert also names its own key
  // ============================================================
  console.log("\nSection 6 — every existing channel's whitelist-block alert now names its own key");
  config().__setWhitelistOverrideForTest({ whatsapp_numbers: [], instagram_handles: [], email_addresses: [], voice_numbers: [] });

  lastAlert = null;
  await guardSend('test', 'whatsapp', outMsg('+910000012443'));
  ok('whatsapp alert names whatsapp_numbers', lastAlert?.includes('whatsapp_numbers'), true);

  lastAlert = null;
  await guardSend('test', 'instagram', outMsg('a_stranger_handle'));
  ok('instagram alert names instagram_handles', lastAlert?.includes('instagram_handles'), true);

  lastAlert = null;
  await guardSend('test', 'email', outMsg('a_stranger@example.com'));
  ok('email alert names email_addresses', lastAlert?.includes('email_addresses'), true);

  lastAlert = null;
  await guardSend('test', 'voice', outMsg('+910000012480'));
  ok('voice alert names voice_numbers', lastAlert?.includes('voice_numbers'), true);
} finally {
  __setHaltConnectionForTest(null);
  __setCriticalSendFnForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
