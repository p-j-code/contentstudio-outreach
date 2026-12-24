/**
 * Smoke test: channel-selector consent/verification gating
 *
 * Verifies that selectOutreachChannel respects:
 *   - email.unsubscribed === true   → email not selected
 *   - email.verified === false      → email not selected
 *   - whatsapp.opted_in === false   → whatsapp STILL selected (cold template is
 *                                     the only way to reach a lead who has not
 *                                     opted in; free-form is gated in the
 *                                     adapter, not here — see Section 3)
 *   - whatsapp.verified === false   → whatsapp not selected
 *   - happy path (all flags ok)     → channel selected
 *   - absent flags (undefined)      → channel selected (no false positive)
 *
 * Run: node tests/unit/channel-selector-consent.test.mjs
 *
 * every WhatsApp candidacy check now runs a real PhoneSuppression
 * lookup (isPhoneSuppressed()) unconditionally, so this file now bootstraps a
 * test Mongo (mongodb-memory-server) — it is no longer Mongo-free. The
 * suppressed-number-holds scenario itself is covered in
 * tests/unit/whatsapp-opt-in-capture.test.mjs; here we just keep the DB reachable so these
 * pre-existing (unsuppressed) scenarios don't hang/timeout on the new lookup.
 */

import assert from 'node:assert/strict';

// Minimal env so modules don't crash on import
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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

await startTestMongo();
await clearTestDb();

const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');

/** Minimal lead-like object that satisfies HydratedDocument<LeadDoc> structurally */
function makeLead(overrides = {}) {
  return {
    _id: { toString: () => 'test-lead-id' },
    channels: {
      email: { address: 'test@example.com', verified: true, unsubscribed: false },
      whatsapp: { number: '+910000010001', verified: true, opted_in: true },
    },
    enrichment_data: {},
    ...overrides,
  };
}

// ============================================================
// Section 1 — Email consent gate
// ============================================================
console.log('\nSection 1 — Email consent gate');

// unsubscribed=true → hold (graceful, not null — see ChannelHold)
const r1 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: 'a@b.com', verified: true, unsubscribed: true } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('unsubscribed=true → hold', r1?.hold, true);
ok('unsubscribed=true → channel null', r1?.channel, null);

// verified=false (hard bounce) → hold
const r2 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: 'a@b.com', verified: false, unsubscribed: false } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('verified=false → hold', r2?.hold, true);

// both bad → hold
const r3 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: 'a@b.com', verified: false, unsubscribed: true } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('verified=false + unsubscribed=true → hold', r3?.hold, true);

// ============================================================
// Section 2 — Email happy path (including absent flags)
// ============================================================
console.log('\nSection 2 — Email happy path');

// verified=true, unsubscribed=false → email selected
const r4 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: 'a@b.com', verified: true, unsubscribed: false } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('verified=true + unsubscribed=false → email', r4?.channel, 'email');

// absent flags (undefined) → email selected (no false positive)
const r5 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: 'a@b.com' } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('absent flags (undefined) → email (no false positive)', r5?.channel, 'email');

// no address → hold (pre-existing "nothing eligible" behaviour, now explicit)
const r6 = await selectOutreachChannel({
  lead: makeLead({ channels: { email: { address: '', verified: true, unsubscribed: false } } }),
  priority: ['email'],
  used: [],
  liveAdapters: ['email'],
});
ok('empty address → hold', r6?.hold, true);

// ============================================================
// Section 3 — WhatsApp: bad number holds, missing consent does not
// ============================================================
console.log('\nSection 3 — WhatsApp: bad number holds, missing consent does not');

// opted_in=false → whatsapp STILL selected (the cold-template path).
//
// This assertion was inverted on 2026-08-20. It used to require a hold, which
// read as consent enforcement but wasn't: discovery.ts stamps opted_in:false on
// every discovered lead by construction, so the gate silently made WhatsApp
// unreachable for the entire discovered book — including via an approved WABA
// template, which is legal without a prior reply and is the ONLY way to reach a
// lead who has not yet opted in.
//
// Consent is still enforced where the distinction actually exists:
// whatsapp-adapter.ts's canSend() requires opt-in for FREE-FORM sends and
// returns 'wa_opt_in_required' without it. Selecting the channel here is not
// the same as sending free-form on it.
const r7 = await selectOutreachChannel({
  lead: makeLead({ channels: { whatsapp: { number: '+910000010001', opted_in: false, verified: true } } }),
  priority: ['whatsapp'],
  used: [],
  liveAdapters: ['whatsapp'],
});
ok('opted_in=false → whatsapp (cold template path)', r7?.channel, 'whatsapp');

// verified=false → hold
const r8 = await selectOutreachChannel({
  lead: makeLead({ channels: { whatsapp: { number: '+910000010001', opted_in: true, verified: false } } }),
  priority: ['whatsapp'],
  used: [],
  liveAdapters: ['whatsapp'],
});
ok('whatsapp verified=false → hold', r8?.hold, true);

// ============================================================
// Section 4 — WhatsApp happy path
// ============================================================
console.log('\nSection 4 — WhatsApp happy path');

// opted_in=true + verified=true → whatsapp selected
// Note: whatsAppPlatformSkipReason returns null when platformMonitorConfig().enabled=false (local default)
const r9 = await selectOutreachChannel({
  lead: makeLead({ channels: { whatsapp: { number: '+910000010001', opted_in: true, verified: true } } }),
  priority: ['whatsapp'],
  used: [],
  liveAdapters: ['whatsapp'],
});
ok('opted_in=true + verified=true → whatsapp', r9?.channel, 'whatsapp');

// absent opted_in → whatsapp selected (no false positive)
const r10 = await selectOutreachChannel({
  lead: makeLead({ channels: { whatsapp: { number: '+910000010001' } } }),
  priority: ['whatsapp'],
  used: [],
  liveAdapters: ['whatsapp'],
});
ok('absent opted_in (undefined) → whatsapp (no false positive)', r10?.channel, 'whatsapp');

// ============================================================
// Section 5 — P5 graceful degradation: validated-but-not-live channel holds
// (the "phone-only lead, WA not live yet" case) instead of erroring.
// ============================================================
console.log('\nSection 5 — graceful degradation: validated channel not yet live → hold, not error');

// Lead has ONLY a validated phone (no email at all); email is the only live
// adapter today — must hold for a future WA/voice wave, not throw.
const r11 = await selectOutreachChannel({
  lead: makeLead({
    channels: { whatsapp: { number: '+910000010001', verified: true, opted_in: true } },
  }),
  priority: ['email', 'whatsapp'],
  used: [],
  liveAdapters: ['email'],
});
ok('phone-only lead, email-only live_adapters → hold (not thrown, not selected)', r11?.hold, true);
ok('phone-only lead → hold reason names the pending channel', r11?.reason, 'awaiting_live_channel:whatsapp');

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
