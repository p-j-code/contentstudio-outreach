/**
 * Smoke test: conversation outbound counters advance on every successful send.
 *
 * Before this fix NO write path incremented `conversation.total_outbound` or set
 * `last_outbound_at`, which zeroed the engagement-score dimension (weight 0.20 of
 * the bandit credit signal), made the ghosting branch dead code, and excluded
 * outbound-only conversations from scoreActiveConversations' last_activity_at cutoff.
 *
 * Sections:
 *   1 — engagementScore is 0 at total_outbound===0 but nonzero once an outbound lands
 *   2 — executeDispatch SUCCESS path advances total_outbound/total_turns/last_*_at, direct call
 *   3 — a Conversation-update failure is non-fatal: dispatch still reported ok
 *   4 — same increments via dispatchDraft(), which calls
 *       executeDispatch() directly instead of enqueueing to 'outbound-sends' (AC4b)
 *   5 — scoreActiveConversations picks up a conversation whose only activity was an outbound
 *
 * This test drives executeDispatch all the way to the real success path, which only
 * runs when guardSend's dry-run gate is OFF — so DRY_RUN is forced false and the
 * channel adapter's network send is stubbed (recipient is whitelisted in local).
 *
 * Run: node tests/unit/outbound-conversation-counters.test.mjs
 */

// --- Env setup — MUST precede any dist import (env() memoizes on first read) ---
process.env.MONGODB_URI       ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME   ||= 'acme-test';
process.env.REDIS_URL         ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE  ||= 'mock';
process.env.AGENT_ENV         ||= 'local';
process.env.DISABLE_QUEUE     ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.RESEND_API_KEY    ||= 're_test_stub';
process.env.EMAIL_FROM_COLD   ||= 'cold@acme.example';
// CRITICAL: reach executeDispatch's SUCCESS path. guardSend short-circuits with
// reason 'dry_run' when DRY_RUN is on, so force it off. The local whitelist
// (allow_any_internal_domain) is the safety net; the adapter send is also stubbed.
process.env.DRY_RUN = 'false';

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

// ============================================================
// Section 1 — engagementScore: 0 at zero outbound, nonzero once an outbound lands
// ============================================================
console.log('\nSection 1 — engagementScore nonzero after >=1 outbound');

const { computeQualityScore } = await import('../../dist/learning/conversation-scoring.js');

const baseSignals = {
  demo_booked: false, demo_attended: false, deal_won: false, churned_within_60d: false, deal_value_inr: 0,
  total_outbound: 0, total_inbound: 0, avg_reply_length: 0, conversation_turn_count: 0,
  time_to_first_reply_minutes: 0,
  sentiment_first_msg: 'neutral', sentiment_last_msg: 'neutral',
  deal_weight_delta: 0, days_since_first_touch: 1, pipeline_stage_movement: 0,
  turn_count_to_next_stage: 0, dead_silence_periods: 0, ghosting_after_n_followups: 0,
  ai_cost_inr_total: 0, founder_minutes_involved: 0, approvals_required: 0,
  approval_first_pass_rate: 0.5, drafts_rejected: 0, drafts_edited: 0, hallucination_flags: 0,
};

ok(
  'engagement_score === 0 when total_outbound === 0 (the pre-fix state)',
  computeQualityScore(baseSignals).engagement_score,
  0,
);

const withOutbound = {
  ...baseSignals,
  total_outbound: 1, total_inbound: 1, avg_reply_length: 80, conversation_turn_count: 2,
  time_to_first_reply_minutes: 30,
};
const engAfter = computeQualityScore(withOutbound).engagement_score;
ok('engagement_score > 0 once >=1 outbound is recorded', engAfter > 0, true);

// ============================================================
// Mongo-backed sections
// ============================================================
const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

// isHalted() reads Redis via bullmqConnection() unless a test connection is
// injected — provide an in-memory stub that reports "not halted" (no Redis here).
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest({ get: async () => null, set: async () => {}, del: async () => {} });

// Stub the email adapter's network send so the success path is exercised without
// hitting Resend. Materialize the registry singleton first, then override .send.
const { getChannelAdapter } = await import('../../dist/channels/registry.js');
const emailAdapter = getChannelAdapter('email');
emailAdapter.send = async () => ({ ok: true, provider_message_id: 'mock-provider-msg-id' });

const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');

async function makeAccount(key) {
  return Account.create({
    account_key: key,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'cold@acme.example',
    display_name: 'Counter Test Account',
    roles: [],
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

async function makeLead() {
  return Lead.create({
    source: 'mock',
    business_name: 'Counter Test Bakes',
    channels: {
      // internal domain → allowed by local whitelist (allow_any_internal_domain)
      email: { address: 'founder@outreach.acme.example', verified: true, unsubscribed: false },
    },
  });
}

async function makeDraft(convId, leadId, acctId) {
  return Message.create({
    conversation_id: convId,
    lead_id: leadId,
    account_id: acctId,
    channel: 'email',
    direction: 'outbound',
    body: 'Hello from the conversation-counter test.',
    variant_label: 'AI:counter_test',
    approval: { mode: 'auto', status: 'approved', original_draft: 'Hello from the conversation-counter test.' },
  });
}

// ============================================================
// Section 2 — direct executeDispatch success path advances counters
// ============================================================
console.log('\nSection 2 — executeDispatch (direct) advances conversation counters');

const acct = await makeAccount('counter-direct');
const lead = await makeLead();
const conv = await Conversation.create({ lead_id: lead._id, channel: 'email', started_at: new Date() });
const draft = await makeDraft(conv._id, lead._id, acct._id);

const before = await Conversation.findById(conv._id).lean();
const result = await executeDispatch(String(draft._id));

ok('executeDispatch returns ok:true (success path reached)', result.ok, true);

const after = await Conversation.findById(conv._id).lean();
ok('total_outbound incremented by 1', after.total_outbound - (before.total_outbound ?? 0), 1);
ok('total_turns incremented by 1', after.total_turns - (before.total_turns ?? 0), 1);
ok(
  'last_outbound_at set (was unset before send)',
  before.last_outbound_at == null && after.last_outbound_at != null,
  true,
);
ok(
  'last_activity_at set (was unset before send)',
  before.last_activity_at == null && after.last_activity_at != null,
  true,
);

const sentMsg = await Message.findById(draft._id).lean();
ok('draft Message marked sent', sentMsg?.approval?.status, 'sent');

// ============================================================
// Section 3 — Conversation-update failure is non-fatal
// ============================================================
console.log('\nSection 3 — bookkeeping failure does not fail an already-delivered send');

await clearTestDb();

const acctF = await makeAccount('counter-nonfatal');
const leadF = await makeLead();
const convF = await Conversation.create({ lead_id: leadF._id, channel: 'email', started_at: new Date() });
const draftF = await makeDraft(convF._id, leadF._id, acctF._id);

const origUpdateOne = Conversation.updateOne.bind(Conversation);
let dispatchResultF;
try {
  // Force the (best-effort) counter update to throw AFTER the message is delivered + saved.
  Conversation.updateOne = () => {
    throw new Error('simulated bookkeeping failure');
  };
  dispatchResultF = await executeDispatch(String(draftF._id));
} finally {
  Conversation.updateOne = origUpdateOne;
}

ok('dispatch still reports ok:true when the counter update throws', dispatchResultF.ok, true);
const sentMsgF = await Message.findById(draftF._id).lean();
ok('message is still marked sent despite the bookkeeping failure', sentMsgF?.approval?.status, 'sent');
// Counters stayed at 0 because the update threw — proves the throw was swallowed, not the send.
const convFAfter = await Conversation.findById(convF._id).lean();
ok('total_outbound unchanged (update threw, non-fatally)', convFAfter.total_outbound, 0);

// ============================================================
// Section 4 — increments via dispatchDraft() (AC4b)
// ============================================================
console.log('\nSection 4 — dispatchDraft() calls executeDispatch() directly, advances counters');

await clearTestDb();

const acctQ = await makeAccount('counter-queue');
const leadQ = await makeLead();
const convQ = await Conversation.create({ lead_id: leadQ._id, channel: 'email', started_at: new Date() });
const draftQ = await makeDraft(convQ._id, leadQ._id, acctQ._id);

// touch-runner.dispatchDraft() calls executeDispatch() directly —
// no more enqueue-and-hope; the returned result IS the real provider outcome, and
// the counters land inside THIS call, not a separately-driven worker step.
const { dispatchDraft } = await import('../../dist/outreach/touch-runner.js');
const leadQHydrated = await Lead.findById(leadQ._id);
const beforeQ = await Conversation.findById(convQ._id).lean();
const dispatchQ = await dispatchDraft(draftQ._id, leadQHydrated, 'email');
ok('dispatchDraft returns ok:true', dispatchQ.ok, true);

const queuedDraft = await Message.findById(draftQ._id).lean();
ok('draft is marked sent after dispatchDraft (synchronous dispatch)', queuedDraft?.approval?.status, 'sent');

const afterQ = await Conversation.findById(convQ._id).lean();
ok('total_outbound incremented via dispatchDraft', afterQ.total_outbound - (beforeQ.total_outbound ?? 0), 1);
ok('total_turns incremented via dispatchDraft', afterQ.total_turns - (beforeQ.total_turns ?? 0), 1);
ok('last_outbound_at set via dispatchDraft', afterQ.last_outbound_at != null, true);
ok('last_activity_at set via dispatchDraft', afterQ.last_activity_at != null, true);

// ============================================================
// Section 5 — scoreActiveConversations picks up an outbound-only conversation
// ============================================================
console.log('\nSection 5 — outbound-only conversation enters the active-scoring cutoff');

await clearTestDb();

const acctS = await makeAccount('counter-scoring');
const leadS = await makeLead();
const convS = await Conversation.create({ lead_id: leadS._id, channel: 'email', started_at: new Date() });
const draftS = await makeDraft(convS._id, leadS._id, acctS._id);

// Negative control: a conversation with NO activity (last_activity_at unset) must be
// excluded by the `last_activity_at >= cutoff` filter — proving the fix's timestamp is
// what pulls the outbound-only conversation into the candidate set.
await Conversation.create({ lead_id: leadS._id, channel: 'whatsapp', started_at: new Date() });

const dispResultS = await executeDispatch(String(draftS._id));
ok('executeDispatch (scoring fixture) returns ok:true', dispResultS.ok, true);

const scoredConv = await Conversation.findById(convS._id).lean();
ok('outbound-only conversation now has last_activity_at', scoredConv.last_activity_at != null, true);

const { scoreActiveConversations } = await import('../../dist/learning/score-conversation.js');
const activeResult = await scoreActiveConversations(7);
// Exactly one conversation has recent activity (the outbound-only one); the untouched
// control is excluded. scored+failed counts every candidate that matched the cutoff.
ok(
  'scoreActiveConversations candidate set = 1 (outbound-only picked up, control excluded)',
  activeResult.scored + activeResult.failed,
  1,
);

// ============================================================
// Cleanup + summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
