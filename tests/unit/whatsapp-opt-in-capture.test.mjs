/**
 * Smoke test: P2 — WhatsApp opt-in capture on reply + suppression
 * enforcement in channel selection.
 *
 * Section 1 — PhoneSuppression.isPhoneSuppressed() normalization + true/false.
 * Section 2 — orchestrator.maybeCaptureWhatsAppOptIn(): first-reply flip,
 *             idempotent no-op once opted_in, non-whatsapp no-op, and the
 *             safety-critical case — a phone-suppressed number does NOT flip.
 * Section 3 — channel-selector.selectOutreachChannel() holds (ChannelHold,
 *             never throws) for a phone-suppressed WhatsApp number, and still
 *             degrades gracefully to the next priority channel.
 * Section 4 — opt-out regression: STOP still suppresses end-to-end via the
 *             real handleInbound() pipeline, even though Step 1.5 (opt-in
 *             capture) runs first in the same call — the opt_out intent must
 *             win and leave opted_in=false.
 *
 * Run: npx tsc && node tests/unit/whatsapp-opt-in-capture.test.mjs
 * Requires: mongodb-memory-server or MONGODB_TEST_URI env var.
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DRY_RUN ||= 'true';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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

await startTestMongo();
await clearTestDb();

const { PhoneSuppression, isPhoneSuppressed } = await import('../../dist/db/models/phone-suppression.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { maybeCaptureWhatsAppOptIn } = await import('../../dist/conversation/orchestrator.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');

// ============================================================
// Section 1 — isPhoneSuppressed()
// ============================================================
console.log('\n=== Section 1: isPhoneSuppressed() ===');
await clearTestDb();

await test('non-suppressed number → false', async () => {
  assert.equal(await isPhoneSuppressed('+910000010112'), false);
});

await test('suppressed number → true, regardless of input format (E.164, spaced, bare digits)', async () => {
  await PhoneSuppression.create({ number: '910000012517', source: 'opt_out' });
  assert.equal(await isPhoneSuppressed('+910000012517'), true);
  assert.equal(await isPhoneSuppressed('+91 00000 12517'), true);
  assert.equal(await isPhoneSuppressed('910000012517'), true);
});

// ============================================================
// Section 2 — maybeCaptureWhatsAppOptIn()
// ============================================================
console.log('\n=== Section 2: maybeCaptureWhatsAppOptIn() ===');
await clearTestDb();

function makeLead(number, extra = {}) {
  return Lead.create({
    source: 'mock',
    business_name: `Opt-in Test ${Date.now()}-${Math.random()}`,
    pipeline_stage: 'touched',
    channels: { whatsapp: { number, opted_in: false } },
    engagement: { review_status: 'approved' },
    ...extra,
  });
}

await test('first inbound WA reply (opted_in not true, not suppressed) flips opted_in=true + stamps opted_in_at', async () => {
  const lead = await makeLead('+910000014182');
  await maybeCaptureWhatsAppOptIn(lead, 'whatsapp');
  assert.equal(lead.channels.whatsapp.opted_in, true);
  assert.ok(lead.channels.whatsapp.opted_in_at instanceof Date, 'opted_in_at should be stamped');
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels.whatsapp.opted_in, true, 'flip must be persisted');
  assert.ok(reloaded.channels.whatsapp.opted_in_at, 'opted_in_at must be persisted');
});

await test('already opted_in=true → no-op (idempotent; opted_in_at not overwritten)', async () => {
  const fixedAt = new Date('2026-01-01T00:00:00.000Z');
  const lead = await Lead.create({
    source: 'mock',
    business_name: 'Already opted-in biz',
    pipeline_stage: 'touched',
    channels: { whatsapp: { number: '+910000010815', opted_in: true, opted_in_at: fixedAt } },
    engagement: { review_status: 'approved' },
  });
  await maybeCaptureWhatsAppOptIn(lead, 'whatsapp');
  assert.equal(lead.channels.whatsapp.opted_in, true);
  assert.equal(lead.channels.whatsapp.opted_in_at.getTime(), fixedAt.getTime(), 'existing opted_in_at must not be touched');
});

await test('non-whatsapp channel (email) → no-op, whatsapp state untouched', async () => {
  const lead = await makeLead('+910000014219');
  await maybeCaptureWhatsAppOptIn(lead, 'email');
  assert.equal(lead.channels.whatsapp.opted_in, false);
  assert.equal(lead.channels.whatsapp.opted_in_at, undefined);
});

await test('SAFETY: reply from a phone-suppressed number does NOT flip opted_in', async () => {
  const number = '+910000014256';
  await PhoneSuppression.create({ number: number.replace(/\D/g, ''), source: 'opt_out' });
  const lead = await makeLead(number);
  await maybeCaptureWhatsAppOptIn(lead, 'whatsapp');
  assert.equal(lead.channels.whatsapp.opted_in, false, 'a suppressed number must never be silently re-opted-in');
  assert.equal(lead.channels.whatsapp.opted_in_at, undefined);
  const reloaded = await Lead.findById(lead._id).lean();
  assert.equal(reloaded.channels.whatsapp.opted_in, false);
});

// ============================================================
// Section 3 — channel-selector holds on phone suppression
// ============================================================
console.log('\n=== Section 3: channel-selector holds on phone suppression ===');
await clearTestDb();

function makeSelLead(overrides = {}) {
  return {
    _id: { toString: () => 'sel-lead-id' },
    channels: {},
    enrichment_data: {},
    ...overrides,
  };
}

await test('suppressed number → ChannelHold (never throws), reason names whatsapp', async () => {
  await PhoneSuppression.create({ number: '910000014293', source: 'opt_out' });
  const result = await selectOutreachChannel({
    lead: makeSelLead({ channels: { whatsapp: { number: '+910000014293', verified: true, opted_in: true } } }),
    priority: ['whatsapp'],
    used: [],
    liveAdapters: ['whatsapp'],
  });
  assert.equal(result.hold, true);
  assert.equal(result.channel, null);
  assert.equal(result.reason, 'phone_suppressed:whatsapp');
});

await test('non-suppressed number → whatsapp still selected normally (no regression)', async () => {
  const result = await selectOutreachChannel({
    lead: makeSelLead({ channels: { whatsapp: { number: '+910000014330', verified: true, opted_in: true } } }),
    priority: ['whatsapp'],
    used: [],
    liveAdapters: ['whatsapp'],
  });
  assert.equal(result.hold, false);
  assert.equal(result.channel, 'whatsapp');
});

await test('whatsapp suppressed but email eligible → degrades gracefully to email', async () => {
  await PhoneSuppression.create({ number: '910000014367', source: 'opt_out' });
  const result = await selectOutreachChannel({
    lead: makeSelLead({
      channels: {
        whatsapp: { number: '+910000014367', verified: true, opted_in: true },
        email: { address: 'a@b.com', verified: true, unsubscribed: false },
      },
    }),
    priority: ['whatsapp', 'email'],
    used: [],
    liveAdapters: ['whatsapp', 'email'],
  });
  assert.equal(result.hold, false);
  assert.equal(result.channel, 'email');
});

// ============================================================
// Section 4 — opt-out regression: STOP still suppresses end-to-end,
// unaffected by the new Step 1.5 opt-in-capture hook running first.
// ============================================================
console.log('\n=== Section 4: opt-out regression (STOP still suppresses across the full pipeline) ===');
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { handleInbound } = await import('../../dist/conversation/orchestrator.js');

await Account.create({
  account_key: 'opt-in-capture-test-wa',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: 'opt-in-capture-test-wa-id',
  display_name: 'Opt-in Capture Test WA',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const STOP_NUMBER = '+910000010889';
// Pre-existing, NOT-yet-opted-in lead (mirrors a real discovery-sourced lead
// who received a cold template and is now replying) — this is the scenario
// where Step 1.5 and opt_out handling can actually collide within one call.
const preLead = await Lead.create({
  source: 'mock',
  business_name: 'Pre-existing STOP Test Biz',
  channels: { whatsapp: { number: STOP_NUMBER, opted_in: false } },
  pipeline_stage: 'touched',
  tier: 'B',
  engagement: { review_status: 'approved' },
});

await test('STOP on a not-yet-opted-in lead: opt_out wins over Step 1.5 — net state is suppressed', async () => {
  await handleInbound({
    from: STOP_NUMBER,
    body: 'please stop messaging me', // proven opt_out trigger, see tests/unit/kb-intents.test.mjs
    channel: 'whatsapp',
    account_id: '',
    raw: {},
    received_at: new Date(),
  });
  const lead = await Lead.findById(preLead._id).lean();
  assert.ok(lead, 'lead should still resolve');
  assert.equal(lead.channels.whatsapp.opted_in, false, 'opted_in must end up false, not left true by Step 1.5');
  assert.equal(lead.pipeline_stage, 'do_not_contact');
  assert.equal(await isPhoneSuppressed(STOP_NUMBER), true, 'number must be globally suppressed');
  const outboundCount = await Message.countDocuments({ direction: 'outbound', lead_id: lead._id });
  assert.equal(outboundCount, 0, 'opt_out must not create an outbound draft');
});

await stopTestMongo();

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
