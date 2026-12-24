/**
 * Integration test for P4 — scoring reads Message.hallucination_flags
 * (src/learning/score-conversation.ts's extractSignals) instead of the
 * hardcoded 0, persists it into ConversationScore.signals, surfaces it on
 * /score <conv_id>, and outcome-mining.ts folds a real hallucination-rate
 * figure into its lost-conversation analysis.
 *
 * Coverage:
 *   Section 1 — a conversation with Message.hallucination_flags > 0 on an
 *       outbound scores measurably lower (message_quality dimension, -20/flag,
 *       and the composite quality_score) than an otherwise-identical
 *       conversation with none.
 *   Section 2 — the persisted ConversationScore.signals.hallucination_flags
 *       reflects the real summed count, not a hardcoded 0.
 *   Section 3 — /score <conv_id> renders a nonzero "Hallucination flags" line
 *       when the underlying messages have them.
 *   Section 4 — outcome-mining.ts's mineOutcomes() includes a real, nonzero
 *       avg_hallucination_flags_lost for a lost conversation with flags,
 *       derived from persisted ConversationScore.signals (not hardcoded 0).
 *
 * Run: npx tsc && node tests/unit/hallucination-flags-scoring.test.mjs
 */

import assert from 'node:assert/strict';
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

function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okEqual(label, actual, expected) {
  if (actual === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { scoreConversation } = await import('../../dist/learning/score-conversation.js');
const { mineOutcomes } = await import('../../dist/learning/outcome-mining.js');
const { registerScoreCommand } = await import('../../dist/telegram/commands/score.js');

async function makeLeadAndConversation({ business_name, pipeline_stage, brand = 'acme' }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name,
    pipeline_stage,
    tier: 'B',
    deal_weight: 30,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: new Date(),
    last_activity_at: new Date(),
    total_turns: 1,
    total_outbound: 1,
    total_inbound: 0,
  });
  return { lead, conv };
}

async function makeOutboundMessage({ conv, lead, hallucination_flags }) {
  return Message.create({
    brand: lead.brand,
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: new mongoose.Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Test outbound draft',
    approval: { status: 'sent' },
    hallucination_flags,
    sent_at: new Date(),
  });
}

// ============================================================
// Section 1 — flagged conversation scores lower than a clean one
// ============================================================
console.log('\n=== Section 1 — hallucination_flags penalizes message_quality + quality_score ===');

let cleanResult;
let flaggedResult;

{
  const { lead, conv } = await makeLeadAndConversation({
    business_name: 'Clean Conversation Co',
    pipeline_stage: 'engaged',
  });
  await makeOutboundMessage({ conv, lead, hallucination_flags: 0 });
  cleanResult = await scoreConversation(conv._id);
  okTrue('clean conversation scored', !!cleanResult);
}

{
  const { lead, conv } = await makeLeadAndConversation({
    business_name: 'Flagged Conversation Co',
    pipeline_stage: 'engaged',
  });
  await makeOutboundMessage({ conv, lead, hallucination_flags: 2 });
  flaggedResult = await scoreConversation(conv._id);
  okTrue('flagged conversation scored', !!flaggedResult);
}

okEqual('clean conversation message_quality = 100 (no penalty)', cleanResult.dimensions.message_quality, 100);
okEqual(
  'flagged conversation message_quality = 60 (2 flags * -20)',
  flaggedResult.dimensions.message_quality,
  60,
);
okTrue(
  'flagged conversation composite quality_score is measurably lower than the clean one',
  flaggedResult.quality_score < cleanResult.quality_score,
);

// ============================================================
// Section 2 — persisted signals.hallucination_flags reflects the real count
// ============================================================
console.log('\n=== Section 2 — persisted ConversationScore.signals.hallucination_flags is real, not 0 ===');

{
  okEqual('scoreConversation() return signals.hallucination_flags = 2', flaggedResult.signals.hallucination_flags, 2);

  const persisted = await ConversationScore.findOne({ conversation_id: flaggedResult.conversation_id }).lean();
  okTrue('ConversationScore persisted', !!persisted);
  okEqual('persisted signals.hallucination_flags = 2', persisted.signals?.hallucination_flags, 2);

  const persistedClean = await ConversationScore.findOne({ conversation_id: cleanResult.conversation_id }).lean();
  okEqual('clean conversation persisted signals.hallucination_flags = 0', persistedClean.signals?.hallucination_flags, 0);
}

// ============================================================
// Section 3 — /score <conv_id> renders a nonzero hallucination-flags line
// ============================================================
console.log('\n=== Section 3 — /score <conv_id> shows a nonzero hallucination-flags count ===');

{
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
  registerScoreCommand(tg);
  const handler = tg._handlers.score;

  const ctx = { message: { text: `/score ${flaggedResult.conversation_id}` } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);

  okTrue('/score <conv_id> reply present', !!ctx.replied?.msg);
  okTrue('renders "Hallucination flags" line', ctx.replied.msg.includes('Hallucination flags'));
  okTrue('renders the nonzero count (2)', ctx.replied.msg.includes('Hallucination flags: `2`'));
}

// ============================================================
// Section 4 — outcome-mining folds a real hallucination rate into lost analysis
// ============================================================
console.log('\n=== Section 4 — mineOutcomes() includes real avg_hallucination_flags_lost ===');

{
  const { lead, conv } = await makeLeadAndConversation({
    business_name: 'Lost Flagged Bakers Co',
    pipeline_stage: 'lost',
  });
  await makeOutboundMessage({ conv, lead, hallucination_flags: 4 });
  const lostResult = await scoreConversation(conv._id);
  okTrue('lost+flagged conversation scored', !!lostResult);

  const scoreDoc = await ConversationScore.findOne({ conversation_id: lostResult.conversation_id }).lean();
  okTrue('post_mortem.verdict stamped lost (terminal stage)', scoreDoc?.post_mortem?.verdict === 'lost');

  const report = await mineOutcomes({ brand: 'acme' });
  okTrue('report includes a lost conversation', report.lost_count >= 1);
  okTrue(
    'avg_hallucination_flags_lost is a real, nonzero figure (not a hardcoded 0)',
    report.avg_hallucination_flags_lost > 0,
  );
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
