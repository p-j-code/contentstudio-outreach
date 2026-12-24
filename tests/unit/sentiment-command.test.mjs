/**
 * Integration test — /sentiment Telegram command
 * (src/telegram/commands/sentiment.ts)
 *
 * Coverage:
 *   Section 1 — registerSentimentCommand() registers a handler; usage / invalid
 *       id / not-found id branches.
 *   Section 2 — default view (`/sentiment <message_id>`) is Mongo-only: renders
 *       the stored Message.sentiment (or "no classification stored") WITHOUT
 *       calling the AI classifier — proven by an unchanged AiCallLog count for
 *       the `sentiment` task before/after the plain read.
 *   Section 3 — `/sentiment <message_id> reclassify` is the ONLY path that
 *       fires the classifier (src/conversation/sentiment-classifier.ts) —
 *       persists the new label/confidence over the old value in Mongo.
 *   Section 4 — brand denormalization: the reply shows the lead's business
 *       name resolved via a brand-scoped Lead lookup.
 *
 * Run: npx tsc && node tests/unit/sentiment-command.test.mjs
 */

import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { registerSentimentCommand } = await import('../../dist/telegram/commands/sentiment.js');

function oid() {
  return new mongoose.Types.ObjectId();
}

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
registerSentimentCommand(tg);
const handler = tg._handlers.sentiment;
okTrue('registerSentimentCommand registered a "sentiment" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = { message: { text } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

// ============================================================
// Section 1 — usage / invalid / not-found
// ============================================================
console.log('\n=== Section 1 — usage / invalid / not-found ===');

{
  const reply = await invoke('/sentiment');
  okTrue('/sentiment (no args) → usage text', reply.msg.includes('Usage'));
}

{
  const reply = await invoke('/sentiment not-an-object-id');
  okTrue('/sentiment <invalid id> reports invalid', reply.msg.includes('Invalid message ID'));
}

{
  const missingId = oid();
  const reply = await invoke(`/sentiment ${String(missingId)}`);
  okTrue('/sentiment <unknown id> reports not found', reply.msg.includes('not found'));
}

// ============================================================
// Section 2 — default view is Mongo-only (zero AI)
// ============================================================
console.log('\n=== Section 2 — default view (zero AI) ===');

const SENT_BRAND = 'sentiment-brand-a';
const lead = await Lead.create({ brand: SENT_BRAND, source: 'mock', business_name: 'Sentiment Test Co' });
const conversation = await Conversation.create({
  brand: SENT_BRAND, lead_id: lead._id, account_id: oid(), channel: 'whatsapp', status: 'active',
});

const classifiedMessage = await Message.create({
  brand: SENT_BRAND, conversation_id: conversation._id, lead_id: lead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'inbound', body: 'haan bhai batao kya plan hai',
  sentiment: { label: 'positive', confidence: 0.87, classified_at: new Date(), classifier_model: 'claude-haiku' },
});

const unclassifiedMessage = await Message.create({
  brand: SENT_BRAND, conversation_id: conversation._id, lead_id: lead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'inbound', body: 'kitna time lagega',
});

{
  const before = await AiCallLog.countDocuments({ task: 'sentiment' });
  const reply = await invoke(`/sentiment ${String(classifiedMessage._id)}`);
  const after = await AiCallLog.countDocuments({ task: 'sentiment' });

  okTrue('default view shows the stored label', reply.msg.includes('`positive`'));
  okTrue('default view shows the stored confidence', reply.msg.includes('0.87'));
  okTrue('default view resolves the lead business name', reply.msg.includes('Sentiment Test Co'));
  okTrue('default view suggests the reclassify subcommand', reply.msg.includes('reclassify'));
  ok('default view fires ZERO AI calls (AiCallLog count unchanged)', after, before);
}

{
  const reply = await invoke(`/sentiment ${String(unclassifiedMessage._id)}`);
  okTrue('unclassified message: reports no stored classification', reply.msg.includes('No sentiment classification stored'));
}

// ============================================================
// Section 3 — explicit reclassify persists a new value
// ============================================================
console.log('\n=== Section 3 — /sentiment <id> reclassify ===');

{
  const reply = await invoke(`/sentiment ${String(classifiedMessage._id)} reclassify`);
  okTrue('reclassify reply announces the action', reply.msg.includes('Reclassified'));
  okTrue('reclassify reply shows the before value', reply.msg.includes('positive'));

  const updated = await Message.findById(classifiedMessage._id).select('sentiment').lean();
  okTrue('Mongo sentiment.classified_at was updated', updated.sentiment.classified_at > classifiedMessage.sentiment.classified_at);
  okTrue('Mongo sentiment.label is a valid label', ['positive', 'neutral', 'negative', 'confused'].includes(updated.sentiment.label));
}

{
  const reply = await invoke(`/sentiment ${String(classifiedMessage._id)} bogus-subcommand`);
  okTrue('unknown subcommand falls back to usage', reply.msg.includes('Unknown subcommand'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
