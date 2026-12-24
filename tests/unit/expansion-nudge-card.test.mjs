/**
 * Expansion-nudge drafts become visible:
 * the daily sweep's `createExpansionNudgeDraft()` now sends an operator-facing
 * Telegram approval card (reusing orchestrator.ts's `sendApprovalCard` — the
 * SAME build-and-send path an inbound-reply draft uses), and
 * `Lead.expansion.nudge_sent_at` is stamped on a CONFIRMED SEND, not at claim
 * time. Before this phase, `createExpansionNudgeDraft` silently created a
 * Message draft with no card ever reaching the operator — reachable only via
 * a manual `/draft pending` check.
 *
 * Proves:
 *   Section 1 — happy path: the card is built + sent (spied Telegram
 *     sendMessage), `nudge_claimed_at` and `nudge_sent_at` are BOTH stamped,
 *     and the card text carries the 'Upgrade Nudge' stage label + the drafted
 *     body + variant_label.
 *   Section 2 — claim vs send split: when the Telegram send fails, the
 *     Message draft still exists (reachable via /draft) and
 *     `nudge_claimed_at` is still stamped (the atomic guard fired), but
 *     `nudge_sent_at` is LEFT UNSET — proving the stamp happens on send, not
 *     on claim.
 *   Section 3 — the claim (not the send outcome) is what prevents a second
 *     draft: a lead whose card-send failed is never re-nudged by a second
 *     call, even though nudge_sent_at never got set.
 *   Section 4 — DISABLE_TELEGRAM_SEND=1 (the default test/integration
 *     posture) makes sendApprovalCard a no-op (mirrors notify()/
 *     sendToOperatorCritical()'s existing guard) — the draft is still
 *     created, but card_sent is false and nudge_sent_at is never stamped.
 *
 * Run: tsc && node tests/unit/expansion-nudge-card.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

const { createExpansionNudgeDraft } = await import('../../dist/onboarding/expansion-nudge.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
const NOW = new Date('2026-07-27T10:00:00.000Z');
let leadCounter = 0;

await startTestMongo();
await clearTestDb();

await Account.create({
  account_key: `wa-expansion-nudge-card-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000099',
  display_name: 'WA Expansion-Nudge-Card Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

async function makeExpansionReadyLead() {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Nudge Card Bakes ${leadCounter}`,
    owner_name: 'Rakesh Doshi',
    pipeline_stage: 'expansion_ready',
    expansion_ready_at: NOW,
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
  });
}

// This test file deliberately drives DISABLE_TELEGRAM_SEND itself per-section
// (unlike most tests, which just delete it once) to prove the boolean
// send-outcome propagation through createExpansionNudgeDraft.
delete process.env.DISABLE_TELEGRAM_SEND;
const tg = bot();
let sendBehavior = 'succeed'; // 'succeed' | 'throw'
const sentCards = [];
tg.telegram.sendMessage = async (chatId, text, opts) => {
  if (sendBehavior === 'throw') throw new Error('simulated Telegram API failure');
  sentCards.push({ chatId, text, opts });
  return { message_id: sentCards.length };
};

try {
  console.log('\n=== Section 1: happy path — card sent, both claim + send timestamps stamped ===');
  await test('createExpansionNudgeDraft sends an approval card and stamps nudge_claimed_at + nudge_sent_at', async () => {
    sendBehavior = 'succeed';
    const lead = await makeExpansionReadyLead();
    const cardsBefore = sentCards.length;

    const result = await createExpansionNudgeDraft(lead, NOW);
    assert.equal(result.ok, true);
    assert.equal(result.card_sent, true, 'card_sent must report a confirmed send');
    assert.ok(result.message_id);

    assert.equal(sentCards.length, cardsBefore + 1, 'exactly one approval card was sent');
    const card = sentCards[cardsBefore];
    assert.ok(card.text.includes('Upgrade Nudge'), 'card renders the upgrade_nudge stage label');
    assert.ok(card.text.includes(result.variant_label), 'card renders the variant_label');
    assert.ok(card.opts?.reply_markup, 'card keeps the approval keyboard (Send/Edit/Reject)');

    const freshLead = await Lead.findById(lead._id).lean();
    assert.ok(freshLead.expansion.nudge_claimed_at, 'nudge_claimed_at must be stamped (atomic claim)');
    assert.equal(freshLead.expansion.nudge_sent_at.getTime(), NOW.getTime(), 'nudge_sent_at stamped on confirmed send');

    const msg = await Message.findById(result.message_id).lean();
    assert.equal(msg.approval.status, 'pending');
    assert.equal(msg.approval.mode, 'review');
  });

  console.log('\n=== Section 2: claim vs send — a failed card send leaves nudge_sent_at UNSET ===');
  let failedLeadId;
  await test('a Telegram send failure claims the lead (nudge_claimed_at set) but never stamps nudge_sent_at', async () => {
    sendBehavior = 'throw';
    const lead = await makeExpansionReadyLead();
    failedLeadId = lead._id;

    const result = await createExpansionNudgeDraft(lead, NOW);
    assert.equal(result.ok, true, 'the draft itself is still created even though the card send failed');
    assert.equal(result.card_sent, false, 'card_sent must report the failure');
    assert.ok(result.message_id, 'the Message draft still exists (reachable via /draft pending)');

    const msg = await Message.findById(result.message_id).lean();
    assert.equal(msg.approval.status, 'pending', 'draft is unaffected by the card-send failure');

    const freshLead = await Lead.findById(lead._id).lean();
    assert.ok(freshLead.expansion.nudge_claimed_at, 'claim still fires regardless of send outcome');
    assert.equal(freshLead.expansion.nudge_sent_at, undefined, 'nudge_sent_at must NOT be stamped when the send fails');
  });

  console.log('\n=== Section 3: the CLAIM (not the send outcome) prevents a second draft ===');
  await test('a second call against the same (claimed-but-not-sent) lead is a no-op', async () => {
    sendBehavior = 'succeed';
    const lead = await Lead.findById(failedLeadId);
    const before = await Message.countDocuments({ lead_id: failedLeadId });

    const second = await createExpansionNudgeDraft(lead, new Date(NOW.getTime() + 1000));
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'already_nudged');

    const after = await Message.countDocuments({ lead_id: failedLeadId });
    assert.equal(after, before, 'no second Message was created');
  });

  console.log('\n=== Section 4: DISABLE_TELEGRAM_SEND=1 — sendApprovalCard is a no-op, draft still created ===');
  await test('with DISABLE_TELEGRAM_SEND=1, card_sent is false and nudge_sent_at is never stamped', async () => {
    process.env.DISABLE_TELEGRAM_SEND = '1';
    sendBehavior = 'succeed'; // irrelevant — the gate fires before sendMessage is ever called
    const cardsBefore = sentCards.length;
    const lead = await makeExpansionReadyLead();

    const result = await createExpansionNudgeDraft(lead, NOW);
    assert.equal(result.ok, true);
    assert.equal(result.card_sent, false);
    assert.equal(sentCards.length, cardsBefore, 'sendMessage must never be reached while disabled');

    const freshLead = await Lead.findById(lead._id).lean();
    assert.ok(freshLead.expansion.nudge_claimed_at);
    assert.equal(freshLead.expansion.nudge_sent_at, undefined);

    delete process.env.DISABLE_TELEGRAM_SEND;
  });
} finally {
  delete process.env.DISABLE_TELEGRAM_SEND;
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
