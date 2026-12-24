/**
 * tests/unit/warm-transfer-alert.test.mjs 
 *
 * Voice go-live safety — warm-transfer alert hardening (voice-runner.ts
 * fireWarmTransferAlert). Proves, entirely in mock mode (no real Telegram, no
 * Redis):
 *
 *   TC1 — The alert routes through sendToOperatorCritical (retry + loud-fail),
 *         NOT the swallow-on-error sendToOperator. Injected via
 *         __setCriticalSendFnForTest, we see exactly one critical send and
 *         routed:'transferred'.
 *   TC2 — Every lead/AI-supplied string is escaped with escapeMarkdownLegacy: a
 *         business named `Crust *bold* ` + a summary carrying a backtick can never
 *         break the legacy-Markdown alert (the lead-derived text is escaped; the
 *         static template bold markers are the ONLY unescaped `*`).
 *   TC3 — The transfer_alerted CAS is durable only AFTER confirmed delivery: a
 *         delivery failure REVERTS the claim (transfer_alerted stays false) so a
 *         later event RE-FIRES the alert — a dropped warm transfer is never lost.
 *
 * Run: tsc && node tests/unit/warm-transfer-alert.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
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

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { processVoiceCallOutcome } = await import('../../dist/outreach/voice-runner.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();

await startTestMongo();
await clearTestDb();

const account = await Account.create({
  account_key: `voice-p6a-transfer-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000097',
  display_name: 'Test Warm Transfer Account',
  daily_cap: 100,
  status: 'active',
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Transfer Bakes ${leadCounter}`,
    owner_name: 'Rakesh Mehta',
    pipeline_stage: 'engaged',
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

async function makeCall(lead, callOutcome, extra = {}) {
  return CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    brand: BRAND,
    direction: 'outbound',
    to: lead.channels.whatsapp.number,
    status: 'completed',
    started_at: new Date(),
    mock: true,
    call_outcome: callOutcome,
    ...extra,
  });
}

// Capturing critical-send spy. `.mode` toggles delivery success; every call is
// recorded so we can assert routing + escaping + retry behaviour.
const critical = { calls: [], mode: 'ok' };
__setCriticalSendFnForTest(async (brand, message) => {
  critical.calls.push({ brand, message });
  return critical.mode === 'ok';
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: alert routes through sendToOperatorCritical ===');

await test('transfer_to_human → exactly one CRITICAL send, routed:transferred, CAS set', async () => {
  critical.calls.length = 0;
  critical.mode = 'ok';
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'not_now',
    summary: 'Lead asked to speak with a real person about pricing.',
    next_action: 'transfer_to_human',
    low_confidence: false,
  });

  const res = await processVoiceCallOutcome(call._id);
  assert.equal(res.routed, 'transferred', `expected transferred, got ${JSON.stringify(res)}`);
  assert.equal(critical.calls.length, 1, 'exactly one sendToOperatorCritical call');
  const msg = critical.calls[0].message;
  assert.ok(msg.includes('Transfer Bakes'), 'alert names the lead');
  assert.ok(msg.includes(lead.channels.whatsapp.number), 'alert includes the phone');
  assert.ok(msg.includes('speak with a real person'), 'alert includes the AI summary');
  assert.ok(/call back|call.*personally/i.test(msg), 'alert has a clear call-to-action');

  const reloaded = await CallLog.findById(call._id).lean();
  assert.equal(reloaded.call_outcome.transfer_alerted, true, 'CAS persisted after confirmed delivery');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: lead/AI strings are escaped (cannot break markdown) ===');

await test('a lead named *bold* with a backtick summary cannot break the alert', async () => {
  critical.calls.length = 0;
  critical.mode = 'ok';
  const lead = await makeLead({ business_name: 'Crust *bold* `code` Bakes', owner_name: 'A_B' });
  const call = await makeCall(lead, {
    outcome: 'interested',
    summary: 'wants a `demo` and _pricing_ *now*',
    next_action: 'transfer_to_human',
    low_confidence: false,
  });

  const res = await processVoiceCallOutcome(call._id);
  assert.equal(res.routed, 'transferred', `expected transferred, got ${JSON.stringify(res)}`);
  assert.equal(critical.calls.length, 1, 'exactly one critical send');
  const msg = critical.calls[0].message;

  // The lead-derived business name must be escaped — no RAW `*bold*` survives.
  assert.ok(!msg.includes('Crust *bold*'), 'raw *bold* must not appear (would break markdown)');
  assert.ok(msg.includes('Crust \\*bold\\* \\`code\\` Bakes'), 'business name escaped');
  assert.ok(msg.includes('A\\_B'), 'owner name underscore escaped');
  // The AI summary is escaped too.
  assert.ok(msg.includes('\\`demo\\`') && msg.includes('\\_pricing\\_') && msg.includes('\\*now\\*'), 'summary escaped');
  // The ONLY unescaped `*` are the two static bold markers around the heading.
  const unescapedStars = (msg.match(/(?<!\\)\*/g) || []).length;
  assert.equal(unescapedStars, 2, `only the static heading bold markers stay unescaped, got ${unescapedStars}`);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: CAS reverts on delivery failure → alert retries ===');

await test('a delivery failure reverts the claim (transfer_alerted stays false)', async () => {
  critical.calls.length = 0;
  critical.mode = 'fail'; // sendToOperatorCritical exhausts retries → returns false
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'not_now',
    summary: 'Please have someone call me.',
    next_action: 'transfer_to_human',
    low_confidence: false,
  });

  const res = await processVoiceCallOutcome(call._id);
  assert.notEqual(res.routed, 'transferred', 'a dropped alert must not report transferred');
  assert.ok(critical.calls.length >= 1, 'critical send was attempted');

  const reloaded = await CallLog.findById(call._id).lean();
  assert.notEqual(reloaded.call_outcome.transfer_alerted, true, 'CAS reverted — claim not durable on a dropped alert');

  // Now recovery succeeds: a later event RE-FIRES the alert (claim was reverted).
  critical.calls.length = 0;
  critical.mode = 'ok';
  const retry = await processVoiceCallOutcome(call._id);
  assert.equal(retry.routed, 'transferred', 'retry re-fires the alert once delivery recovers');
  assert.equal(critical.calls.length, 1, 'exactly one critical send on the successful retry');
  const after = await CallLog.findById(call._id).lean();
  assert.equal(after.call_outcome.transfer_alerted, true, 'CAS durable after the successful retry');
});

__setCriticalSendFnForTest(null);

console.log(`\n${failed === 0 ? '✅' : '❌'} warm-transfer alert: ${passed} passed, ${failed} failed`);
await stopTestMongo();
process.exit(failed === 0 ? 0 : 1);
