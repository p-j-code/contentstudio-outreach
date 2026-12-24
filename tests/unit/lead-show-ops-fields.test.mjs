/**
 * Integration test for the /lead show extension —
 * src/telegram/commands/lead.ts's `show` subcommand additionally renders
 * deal_weight, the bound sticky_account's Account.account_key, and the last
 * N ConversationScore entries for the lead.
 *
 * Coverage:
 *   Section 1 — a lead WITH a bound sticky_account and score history shows
 *       all three new fields, brand-scoped.
 *   Section 2 — a lead with no sticky_account and no scores renders the
 *       graceful "—" / "Not scored yet" fallbacks, never crashes.
 *
 * Run: npx tsc && node tests/unit/lead-show-ops-fields.test.mjs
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
const { Account } = await import('../../dist/db/models/account.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { registerLeadCommand } = await import('../../dist/telegram/commands/lead.js');

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      handlers[name] = handler;
    },
    catch() {},
    _handlers: handlers,
  };
}

const tg = fakeTelegraf();
registerLeadCommand(tg);
const handler = tg._handlers.lead;
okTrue('registerLeadCommand registered a "lead" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = {
    message: { text },
    from: { username: 'tester' },
  };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

// ============================================================
// Section 1 — bound sticky_account + score history
// ============================================================
console.log('\n=== Section 1 — sticky_account + score history ===');

// The command harness intentionally omits ctx.chat; operator-scope treats that
// hermetic shape as the default brand only. Use the real default tenant rather
// than relying on the old cross-brand findById behavior.
const LEAD_SHOW_BRAND = 'acme';

const account = await Account.create({
  brand: LEAD_SHOW_BRAND, account_key: 'wa_official_a', channel: 'whatsapp', persona: 'sales',
  identifier: '+910000020000', display_name: 'Acme WA',
});

const lead = await Lead.create({
  brand: LEAD_SHOW_BRAND, source: 'mock', business_name: 'Sticky Bound Co',
  deal_weight: 48, sticky_account: account._id,
});

await ConversationScore.create({ brand: LEAD_SHOW_BRAND, lead_id: lead._id, conversation_id: new mongoose.Types.ObjectId(), quality_score: 55 });
await ConversationScore.create({ brand: LEAD_SHOW_BRAND, lead_id: lead._id, conversation_id: new mongoose.Types.ObjectId(), quality_score: 63 });

{
  const reply = await invoke(`/lead show ${String(lead._id)}`);
  okTrue('shows deal_weight', reply.msg.includes('Deal weight: `48`'));
  okTrue('shows the bound sticky_account key', reply.msg.includes('Sticky account: `wa_official_a`'));
  okTrue('shows score history header', reply.msg.includes('Score history'));
  okTrue('shows a quality score from history', reply.msg.includes('quality=`63`') || reply.msg.includes('quality=`55`'));
}

// ============================================================
// Section 2 — no sticky_account, no scores — graceful fallback
// ============================================================
console.log('\n=== Section 2 — unbound lead, no scores ===');

const unboundLead = await Lead.create({ brand: LEAD_SHOW_BRAND, source: 'mock', business_name: 'Unbound Co' });

{
  const reply = await invoke(`/lead show ${String(unboundLead._id)}`);
  okTrue('unbound lead: sticky account renders as em-dash', reply.msg.includes('Sticky account: `—`'));
  okTrue('unbound lead: score history renders "Not scored yet"', reply.msg.includes('Not scored yet'));
}

// ============================================================
// Section 3 — signals (google_rating, custom_cake_specialist,
// bread_focus_vs_cake, target_demographic) surfaced
// ============================================================
console.log('\n=== Section 3 — signals block ===');

const signalLead = await Lead.create({
  brand: LEAD_SHOW_BRAND,
  source: 'mock',
  business_name: 'Signalled Co',
  signals: {
    celebration_focus: true,
    custom_cake_specialist: true,
    google_rating: 4.7,
    google_rating_count: 120,
    bread_focus_vs_cake: 'cake_focus',
    target_demographic: 'gift_buyers',
  },
});

{
  const reply = await invoke(`/lead show ${String(signalLead._id)}`);
  okTrue('shows Signals line', reply.msg.includes('🔖 Signals:'));
  okTrue('shows celebration signal', reply.msg.includes('celebration-cakes'));
  okTrue('shows custom-cake-specialist signal', reply.msg.includes('custom-cake-specialist'));
  okTrue('shows google rating + count', reply.msg.includes('★4.7(120)'));
  okTrue('shows bread_focus_vs_cake', reply.msg.includes('cake_focus'));
  okTrue('shows target_demographic', reply.msg.includes('demo:gift_buyers'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
