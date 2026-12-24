/**
 * Integration test — /audit Telegram command
 * (src/telegram/commands/audit.ts)
 *
 * Coverage:
 *   Section 1 — registerAuditCommand() registers a handler; usage / invalid
 *       id / not-found id branches.
 *   Section 2 — full audit trail: discovery (Lead's own denormalized fields),
 *       enrichment (AiCallLog filtered to the AI-driven enrichment tasks —
 *       a non-enrichment task, e.g. `planner`, is proven EXCLUDED), message
 *       timeline, score history, and the mechanical turning_points section.
 *   Section 3 — static check: audit.ts imports no aiClient (Mongo-only,
 *       zero-AI read command, matching the /score / /calls / /sources
 *       convention).
 *
 * Run: npx tsc && node tests/unit/audit-command.test.mjs
 */

import { readFileSync } from 'node:fs';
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { registerAuditCommand } = await import('../../dist/telegram/commands/audit.js');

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
registerAuditCommand(tg);
const handler = tg._handlers.audit;
okTrue('registerAuditCommand registered an "audit" handler', typeof handler === 'function');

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
  const reply = await invoke('/audit');
  okTrue('/audit (no args) → usage text', reply.msg.includes('Usage'));
}

{
  const reply = await invoke('/audit not-an-object-id');
  okTrue('/audit <invalid id> reports invalid', reply.msg.includes('Invalid lead ID'));
}

{
  const missingId = oid();
  const reply = await invoke(`/audit ${String(missingId)}`);
  okTrue('/audit <unknown id> reports not found', reply.msg.includes('No lead with id'));
}

// ============================================================
// Section 2 — full audit trail
// ============================================================
console.log('\n=== Section 2 — full audit trail ===');

const AUDIT_BRAND = 'audit-brand-a';
const runId = oid();

const lead = await Lead.create({
  brand: AUDIT_BRAND, source: 'gmaps', business_name: 'Audit Trail Bakers',
  first_discovered_via: 'gmaps', first_discovered_strategy: 'geo_sweep',
  first_discovery_run_id: runId, deal_weight: 62,
  discovered_via_attempts: [{ source: 'gmaps', run_id: runId, ts: new Date() }],
  turning_points: [{ turn: 3, event: 'Asked pricing then went quiet', delta: -25, at: new Date() }],
});

const conversation = await Conversation.create({
  brand: AUDIT_BRAND, lead_id: lead._id, channel: 'whatsapp',
});

await Message.create({
  brand: AUDIT_BRAND, conversation_id: conversation._id, lead_id: lead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'Namaste! Acme se bol raha hoon.',
  variant_label: 'KB:opener/a',
});
await Message.create({
  brand: AUDIT_BRAND, conversation_id: conversation._id, lead_id: lead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'inbound', body: 'haan bolo',
});

await ConversationScore.create({
  brand: AUDIT_BRAND, lead_id: lead._id, conversation_id: conversation._id, quality_score: 71,
});

// Enrichment: one AI-driven provider call (should appear) + one unrelated
// planner call (should NOT appear — audit's enrichment section is scoped to
// the AI-driven enrichment tasks only).
await AiCallLog.create({
  brand: AUDIT_BRAND, task: 'llm_signal_extraction', provider: 'google', model: 'mock-gemini-flash',
  mode: 'mock', lead_id: lead._id, cost_inr: 0.01, succeeded: true,
});
await AiCallLog.create({
  brand: AUDIT_BRAND, task: 'planner', provider: 'anthropic', model: 'mock-claude-sonnet',
  mode: 'mock', lead_id: lead._id, cost_inr: 0.3, succeeded: true,
});

{
  const reply = await invoke(`/audit ${String(lead._id)}`);

  okTrue('shows the business name + brand', reply.msg.includes('Audit Trail Bakers') && reply.msg.includes(AUDIT_BRAND));
  okTrue('shows deal weight', reply.msg.includes('Deal weight: `62`'));

  okTrue('Discovery section: shows first source', reply.msg.includes('First source: `gmaps`'));
  okTrue('Discovery section: shows the strategy', reply.msg.includes('geo_sweep'));

  okTrue('Enrichment section: includes the AI-driven provider call', reply.msg.includes('llm_signal_extraction'));
  okTrue('Enrichment section: EXCLUDES the unrelated planner call', !reply.msg.includes('planner'));

  okTrue('Message timeline: shows the outbound variant label', reply.msg.includes('KB:opener/a'));
  okTrue('Message timeline: shows both directions', reply.msg.includes('→') && reply.msg.includes('←'));

  okTrue('Score history: shows the quality score', reply.msg.includes('quality=`71`'));

  okTrue('Turning points: shows the mechanical swing', reply.msg.includes('Asked pricing then went quiet') && reply.msg.includes('-25'));
}

// ============================================================
// Section 3 — static check: zero-AI-cost convention
// ============================================================
console.log('\n=== Section 3 — zero-AI-cost convention ===');

{
  const src = readFileSync('./src/telegram/commands/audit.ts', 'utf8');
  okTrue('audit.ts does not import aiClient (Mongo-only read command)', !src.includes('aiClient'));
  okTrue('audit.ts does not import ai-client.js', !src.includes('ai-client.js'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
