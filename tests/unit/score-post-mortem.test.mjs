/**
 * Integration test for /score <conv_id> post-mortem rendering
 * (src/telegram/commands/score.ts).
 *
 * Coverage:
 *   Section 1 — /score <conv_id> renders the *Post-mortem* section
 *       (hypothesis_if_lost + key_turning_points) when ConversationScore.post_mortem
 *       is populated for a lost conversation.
 *   Section 2 — /score <conv_id> renders winning_signals_if_won for a won
 *       conversation's populated post_mortem.
 *   Section 3 — /score <conv_id> renders cleanly (no "Post-mortem" header, no
 *       error) when post_mortem is entirely absent (non-terminal conversation).
 *
 * Run: npx tsc && node tests/unit/score-post-mortem.test.mjs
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

function okFalse(label, value) {
  if (!value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected falsy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { registerScoreCommand } = await import('../../dist/telegram/commands/score.js');

function oid() {
  return new mongoose.Types.ObjectId();
}

// ============================================================
// Fake Telegraf — mirrors tests/unit/calls-command.test.mjs's convention.
// ============================================================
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
okTrue('registerScoreCommand registered a "score" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = { message: { text } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

async function makeLeadAndConversation({ business_name, pipeline_stage, brand = 'acme' }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name,
    pipeline_stage,
    tier: 'B',
    deal_weight: pipeline_stage === 'won' || pipeline_stage === 'lost' ? 0 : 30,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: new Date(),
    last_activity_at: new Date(),
    total_turns: 2,
    total_outbound: 1,
    total_inbound: 1,
  });
  return { lead, conv };
}

// ============================================================
// Section 1 — lost conversation: hypothesis_if_lost + key_turning_points render
// ============================================================
console.log('\n=== Section 1 — /score <conv_id> renders post_mortem (lost) ===');

{
  const { conv } = await makeLeadAndConversation({
    business_name: 'Lost Bakers Co',
    pipeline_stage: 'lost',
  });

  // Pre-seed ConversationScore with a post-mortem already generated — mirrors
  // what generateAndPersistPostMortem() would have written via its
  // dot-notation $set. scoreConversation() (called inside the /score handler)
  // only ever dot-sets post_mortem.generated_at/.verdict for a terminal stage —
  // it must NOT clobber these fields (that clobber bug was fixed).
  await ConversationScore.create({
    brand: 'acme',
    lead_id: conv.lead_id,
    conversation_id: conv._id,
    quality_score: 20,
    post_mortem: {
      generated_at: new Date(),
      verdict: 'lost',
      hypothesis_if_lost: 'Lead stalled once pricing was named — cost sensitivity.',
      key_turning_points: [
        { turn: 1, event: 'Pricing shared, no reply after', deal_weight_delta: -8 },
      ],
    },
  });

  const reply = await invoke(`/score ${String(conv._id)}`);
  okTrue('/score <conv_id> reply present', !!reply?.msg);
  okTrue('renders *Post-mortem* header', reply.msg.includes('Post-mortem'));
  okTrue(
    'renders hypothesis_if_lost text',
    reply.msg.includes('Lead stalled once pricing was named'),
  );
  okTrue('renders key_turning_points turn + event', reply.msg.includes('Turn 1') && reply.msg.includes('Pricing shared'));
  okFalse('does NOT render a winning-signals section for a lost verdict', reply.msg.includes('Winning signals'));
}

// ============================================================
// Section 2 — won conversation: winning_signals_if_won renders
// ============================================================
console.log('\n=== Section 2 — /score <conv_id> renders post_mortem (won) ===');

{
  const { conv } = await makeLeadAndConversation({
    business_name: 'Won Bakers Co',
    pipeline_stage: 'won',
  });

  await ConversationScore.create({
    brand: 'acme',
    lead_id: conv.lead_id,
    conversation_id: conv._id,
    quality_score: 88,
    post_mortem: {
      generated_at: new Date(),
      verdict: 'won',
      winning_signals_if_won: ['Fast reply times', 'Unprompted pricing question'],
      key_turning_points: [{ turn: 0, event: 'Demo confirmed same day', deal_weight_delta: 12 }],
    },
  });

  const reply = await invoke(`/score ${String(conv._id)}`);
  okTrue('renders *Post-mortem* header', reply.msg.includes('Post-mortem'));
  okTrue('renders winning_signals_if_won entries', reply.msg.includes('Fast reply times'));
  okTrue('renders second winning signal', reply.msg.includes('Unprompted pricing question'));
  okFalse('does NOT render a hypothesis line for a won verdict', reply.msg.includes('Hypothesis (lost)'));
}

// ============================================================
// Section 3 — non-terminal conversation: no post_mortem, section omitted cleanly
// ============================================================
console.log('\n=== Section 3 — /score <conv_id> omits post_mortem section when absent ===');

{
  const { conv } = await makeLeadAndConversation({
    business_name: 'Ongoing Bakers Co',
    pipeline_stage: 'engaged',
  });
  // No pre-existing ConversationScore — scoreConversation() will create one via
  // upsert, but 'engaged' is not in TERMINAL_STAGES so post_mortem stays unset.

  const reply = await invoke(`/score ${String(conv._id)}`);
  okTrue('/score <conv_id> reply present, no crash', !!reply?.msg);
  okFalse('does NOT render *Post-mortem* header when post_mortem is absent', reply.msg.includes('Post-mortem'));
  okTrue('still renders the base score card', reply.msg.includes('Conversation score'));

  const scoreDoc = await ConversationScore.findOne({ conversation_id: conv._id }).lean();
  okTrue('ConversationScore was persisted by the command', !!scoreDoc);
  okFalse(
    'persisted post_mortem has no hypothesis/signals for a non-terminal stage',
    !!scoreDoc.post_mortem?.hypothesis_if_lost || !!scoreDoc.post_mortem?.winning_signals_if_won?.length,
  );
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
