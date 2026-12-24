/**
 * upgrade-nudge message generation off an
 * `expansion_ready` detection. Updated for the
 * nudge now also sends an approval card, and `nudge_sent_at` is stamped on a
 * confirmed SEND, not on the atomic claim — see tests/unit/expansion-nudge-card.test.mjs
 * for the dedicated card-surfacing/claim-vs-send test.
 *
 * Proves:
 *   Section 1 — kbIntentKeyForNudge: resolves to the SAME candidate KB intent
 *     key (upsell_responding_to_module_interest) regardless of which trigger
 *     fired, or no trigger at all.
 *   Section 2 — draftExpansionNudgeMessage: neither
 *     upsell_module_heavy_use nor upsell_responding_to_module_interest exists
 *     under config/kb/intents/ yet, so the draft always falls back to a
 *     planner-generated body (source:'ai', variant_label 'AI:<key>') without
 *     throwing.
 *   Section 3 — end-to-end via runNewModuleSignalDetectionForLead: a
 *     healthy lead's matching inbound message CASes to expansion_ready AND
 *     produces exactly one review-gated, price-guarded upgrade-nudge Message
 *     with variant_label persisted; Lead.expansion.nudge_sent_at is stamped
 *     once the (spied) approval card send succeeds.
 *   Section 4 — price-guard positive case: a seeded wrong-price mock AI
 *     response is caught by runPriceGuard() inside createExpansionNudgeDraft,
 *     flagging hallucination_flags/hallucination_check on the Message (never
 *     blocking the review-gated draft itself).
 *   Section 5 — idempotency: createExpansionNudgeDraft called twice against
 *     an already-nudged lead (both the same in-memory doc and a freshly
 *     refetched one) produces no second Message.
 *
 * Run: tsc && node tests/unit/onboarding-expansion-nudge.test.mjs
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

const {
  MODULE_HEAVY_USE_KB_INTENT_KEY,
  NEW_MODULE_INTEREST_KB_INTENT_KEY,
  kbIntentKeyForNudge,
  draftExpansionNudgeMessage,
  createExpansionNudgeDraft,
  runNewModuleSignalDetectionForLead,
} = await import('../../dist/onboarding/expansion-nudge.js');
const { getIntent } = await import('../../dist/conversation/kb-matcher.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-19T10:00:00.000Z');

await startTestMongo();
await clearTestDb();

// The bootstrap above sets DISABLE_TELEGRAM_SEND=1; drop it so
// createExpansionNudgeDraft's approval-card send reaches the spied Telegram
// method below instead of silently short-circuiting (mirrors
// tests/unit/whatsapp-voice-note-dispatch.test.mjs's precedent).
delete process.env.DISABLE_TELEGRAM_SEND;
const tg = bot();
const sentCards = [];
tg.telegram.sendMessage = async (chatId, text, opts) => {
  sentCards.push({ chatId, text, opts });
  return { message_id: sentCards.length };
};

await Account.create({
  account_key: `wa-expansion-nudge-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000098',
  display_name: 'WA Expansion-Nudge Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Expansion Nudge Bakes ${leadCounter}`,
    owner_name: 'Rakesh Doshi',
    pipeline_stage: 'healthy',
    won_at: new Date(NOW.getTime() - 120 * MS_PER_DAY),
    activated_at: new Date(NOW.getTime() - 110 * MS_PER_DAY),
    healthy_since: new Date(NOW.getTime() - 60 * MS_PER_DAY),
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

console.log('\n=== Section 1: kbIntentKeyForNudge ===');

await test('resolves to the same candidate key regardless of trigger (or none)', () => {
  assert.equal(kbIntentKeyForNudge('asks_about_new_module'), NEW_MODULE_INTEREST_KB_INTENT_KEY);
  assert.equal(kbIntentKeyForNudge('business_growth_mentioned'), NEW_MODULE_INTEREST_KB_INTENT_KEY);
  assert.equal(kbIntentKeyForNudge(undefined), NEW_MODULE_INTEREST_KB_INTENT_KEY);
});

console.log('\n=== Section 2: missing KB intent falls back to planner copy ===');

await test('neither upsell KB intent is loaded yet', () => {
  assert.equal(getIntent(MODULE_HEAVY_USE_KB_INTENT_KEY, BRAND), undefined);
  assert.equal(getIntent(NEW_MODULE_INTEREST_KB_INTENT_KEY, BRAND), undefined);
});

await test('draftExpansionNudgeMessage never throws and falls back to a planner draft', async () => {
  const lead = await makeLead();
  const draft = await draftExpansionNudgeMessage(lead, 'whatsapp', BRAND, 'asks_about_new_module');
  assert.equal(draft.source, 'ai');
  assert.equal(draft.variant_label, `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}`);
  assert.equal(draft.kb_intent_key, NEW_MODULE_INTEREST_KB_INTENT_KEY);
  assert.ok(draft.body.length > 0);
});

console.log('\n=== Section 3: end-to-end — expansion_ready detection drafts exactly one nudge ===');

await test('a healthy lead detected as expansion_ready gets exactly one review-gated, price-guarded, variant_label-persisted nudge Message', async () => {
  const lead = await makeLead();

  const cardsBefore = sentCards.length;
  const result = await runNewModuleSignalDetectionForLead(lead, { body: 'what modules do you have' }, NOW);
  assert.equal(result.transition, 'expansion_ready');
  assert.ok(result.nudge_message_id, 'expected a nudge_message_id on the detection result');

  const freshLead = await Lead.findById(lead._id).lean();
  assert.equal(freshLead.pipeline_stage, 'expansion_ready');
  assert.ok(freshLead.expansion.nudge_claimed_at, 'nudge_claimed_at should be stamped at claim time');
  assert.equal(freshLead.expansion.nudge_sent_at.getTime(), NOW.getTime(), 'nudge_sent_at stamped once the card send succeeds');
  assert.equal(sentCards.length, cardsBefore + 1, 'an approval card was sent to the operator');

  const msg = await Message.findById(result.nudge_message_id).lean();
  assert.ok(msg, 'expected the nudge Message to exist');
  assert.equal(msg.variant_label, `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}`);
  assert.equal(msg.approval.mode, 'review');
  assert.equal(msg.approval.status, 'pending');
  assert.equal(msg.hallucination_flags, 0, 'clean lead should have no price mismatches');

  const count = await Message.countDocuments({ lead_id: lead._id, variant_label: `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}` });
  assert.equal(count, 1, 'expected exactly one upgrade-nudge Message');
});

console.log('\n=== Section 4: price-guard catches a seeded wrong-price mock draft ===');

await test('a seeded bad-price business name is caught by runPriceGuard() inside createExpansionNudgeDraft', async () => {
  const lead = await makeLead({
    pipeline_stage: 'expansion_ready',
    expansion_ready_at: NOW,
    business_name: 'SEEDWRONGPRICE Bakes',
  });

  const result = await createExpansionNudgeDraft(lead, NOW);
  assert.equal(result.ok, true);
  assert.ok(result.price_mismatches.length >= 1, 'expected at least one seeded price mismatch');

  const msg = await Message.findById(result.message_id).lean();
  assert.ok(msg.hallucination_flags >= 1);
  assert.ok(msg.hallucination_check.price_mismatches.length >= 1);
  assert.equal(msg.approval.mode, 'review', 'still review-gated regardless of the mismatch');
});

console.log('\n=== Section 5: idempotency — a lead already nudged never gets a second nudge ===');

await test('createExpansionNudgeDraft on the same in-memory lead doc twice only drafts once', async () => {
  const lead = await makeLead({ pipeline_stage: 'expansion_ready', expansion_ready_at: NOW });

  const first = await createExpansionNudgeDraft(lead, NOW);
  assert.equal(first.ok, true);
  assert.ok(first.message_id);

  const countAfterFirst = await Message.countDocuments({ lead_id: lead._id });
  assert.equal(countAfterFirst, 1);

  // Second call reuses the SAME stale in-memory doc on purpose — the atomic
  // claim inside createExpansionNudgeDraft must not trust it: the DB-side
  // guard (pipeline_stage + 'expansion.nudge_claimed_at': {$exists:false} in
  // the filter) is what actually prevents a second draft, not the caller
  // passing a freshly-refetched object.
  const second = await createExpansionNudgeDraft(lead, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_nudged');
});

await test('a repeated detection/dispatch call against a freshly refetched, already-nudged lead is a strict no-op', async () => {
  const lead = await makeLead();

  const first = await runNewModuleSignalDetectionForLead(lead, { body: 'what modules do you have' }, NOW);
  assert.equal(first.transition, 'expansion_ready');
  assert.ok(first.nudge_message_id);

  const refetched = await Lead.findById(lead._id);
  assert.ok(refetched.expansion.nudge_sent_at, 'nudge_sent_at should already be stamped');

  const secondNudge = await createExpansionNudgeDraft(refetched, new Date(NOW.getTime() + MS_PER_DAY));
  assert.equal(secondNudge.ok, false);
  assert.equal(secondNudge.reason, 'already_nudged');

  const count = await Message.countDocuments({ lead_id: lead._id, variant_label: `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}` });
  assert.equal(count, 1, 'still exactly one nudge Message — no duplicate');

  // A duplicate re-run of the detection function itself is also a no-op
  // (pipeline_stage no longer 'healthy' after the first call transitioned it).
  const secondDetection = await runNewModuleSignalDetectionForLead(
    refetched,
    { body: 'what modules do you have' },
    new Date(NOW.getTime() + MS_PER_DAY),
  );
  assert.equal(secondDetection.transition, 'none');

  const countAfter = await Message.countDocuments({ lead_id: lead._id, variant_label: `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}` });
  assert.equal(countAfter, 1, 'still exactly one nudge Message after a duplicate detection re-run');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
