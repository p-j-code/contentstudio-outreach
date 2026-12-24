/**
 * The multi-channel manual loop — findings, reachability, the channel ladder,
 * and the stale-reachout escalation ladder.
 *
 * WHAT THIS PROTECTS. Two of these subsystems act on the operator's behalf
 * without being asked at the moment they act: escalation SENDS a message, and
 * the ladder MOVES a lead onto a channel nobody chose that day. Everything else
 * in this file is ordinary regression cover; those two are the reason it exists.
 *
 * The invariants asserted separately, because each one is a distinct way the
 * feature could quietly do damage:
 *
 *   1. Nothing is ever sent unwarned. Crossing the send threshold without a
 *      delivered warning must produce a WARNING, never a send.
 *   2. The deadline shown is the deadline that fires — a re-read of the config
 *      cannot bring a send forward.
 *   3. Guarded stages and operator-only channels never auto-send, however late.
 *   4. Findings never overwrite a contact detail already on file.
 *   5. The ladder never proposes a channel the lead is unreachable on, and never
 *      switches away from a channel they have actually replied on.
 *
 * Run: npx tsc && node tests/unit/manual-multichannel.test.mjs
 */

import '../helpers/env-preamble.mjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { randomMobile, spaced } from '../helpers/phone.mjs';

process.env.NODE_ENV = 'test';
process.env.MONGODB_DB_NAME ||= 'test_manual_multichannel';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
process.env.DRY_RUN = 'true';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_manual_multichannel' });

const { Lead } = await import('../../dist/db/models/lead.js');
const { LeadTask } = await import('../../dist/db/models/lead-task.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');

const { applyFindings, briefingFrom, isEmptyFindings } = await import('../../dist/manual/findings.js');
const { leadReach, channelStats, REACH_CHANNELS } = await import('../../dist/manual/channel-reach.js');
const { decideNextChannel } = await import('../../dist/manual/channel-ladder.js');
const { suggestNextStep } = await import('../../dist/manual/next-step.js');
const escalation = await import('../../dist/manual/escalation.js');
const { escalationPolicy, channelLadderPolicy, isGuardedStage } = await import('../../dist/manual/manual-config.js');
const ownershipState = await import('../../dist/manual/ownership-state.js');
const { logManualTouch } = await import('../../dist/manual/touch-log.js');

const BRAND = 'acme';
const ACTOR = { kind: 'web', id: 'alex', label: 'ops:alex' };
const HOUR = 3_600_000;
const DAY = 86_400_000;

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failures.push(name);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
}

let accountId;

/** Conversations are per-lead (the model requires a lead_id), so each fixture
 *  message gets one for its own lead rather than sharing a global. */
const convCache = new Map();
async function convFor(leadId, channel = 'whatsapp') {
  const key = `${String(leadId)}:${channel}`;
  if (!convCache.has(key)) {
    const c = await Conversation.create({ brand: BRAND, lead_id: leadId, channel, status: 'active' });
    convCache.set(key, c._id);
  }
  return convCache.get(key);
}

async function makeLead(overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Shop ${Math.random().toString(36).slice(2, 8)}`,
    tier: 'A',
    pipeline_stage: 'touched',
    channels: { whatsapp: { number: '+910000011296' }, email: { address: `a${Math.random().toString(36).slice(2, 7)}@b.test` } },
    signals: { contactable: true },
    engagement: { review_status: 'approved' },
    cold_touched_at: new Date(Date.now() - 10 * DAY),
    ...overrides,
  });
}

/** A real sent outbound / received inbound on the timeline. */
async function makeMessage(leadId, { channel, direction, at, status = 'sent' }) {
  return Message.create({
    conversation_id: await convFor(leadId, channel),
    lead_id: leadId,
    account_id: accountId,
    brand: BRAND,
    channel,
    direction,
    body: 'x',
    source: 'manual',
    ...(direction === 'outbound' && { approval: { mode: 'review', status }, sent_at: at }),
    createdAt: at,
  });
}

/** A pending draft — what a task attaches, and what escalation dispatches. */
async function makeDraft(leadId, channel = 'whatsapp') {
  return Message.create({
    conversation_id: await convFor(leadId, channel),
    lead_id: leadId,
    account_id: accountId,
    brand: BRAND,
    channel,
    direction: 'outbound',
    body: 'Following up on our chat about custom cake orders.',
    source: 'manual',
    approval: { mode: 'review', status: 'pending' },
  });
}

async function makeTask(leadId, overrides = {}) {
  return LeadTask.create({
    brand: BRAND,
    lead_id: leadId,
    kind: 'send',
    title: 'Follow up',
    owner: 'operator',
    status: 'open',
    channel: 'whatsapp',
    ...overrides,
  });
}

const account = await Account.create({
  brand: BRAND,
  account_key: 'wa_main',
  channel: 'whatsapp',
  persona: 'brand',
  identifier: '+911',
  display_name: 'Acme',
});
accountId = account._id;

// ============================================================
console.log('\n=== Findings: never clobber, always brief ===');
// ============================================================

await test('an empty findings block is recognised and writes nothing', () => {
  eq(isEmptyFindings(undefined), true, 'undefined is empty');
  eq(isEmptyFindings({}), true, '{} is empty');
  eq(isEmptyFindings({ objections: [] }), true, 'an empty array is still empty');
  eq(isEmptyFindings({ interest: 'hot' }), false, 'one field is not empty');
});

await test('a discovered channel fills a BLANK field', async () => {
  const lead = await makeLead({ channels: { whatsapp: { number: '+910000011296' } } });
  const res = await applyFindings(BRAND, lead, { discovered: { instagram: '@rakeshbakes' } }, ACTOR);
  assert(res.ok, 'apply succeeded');
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.channels.instagram.handle, 'rakeshbakes', 'handle written, @ stripped');
  eq(res.data.skipped.length, 0, 'nothing skipped');
});

await test('a discovered channel NEVER overwrites one already on file', async () => {
  const lead = await makeLead({
    channels: { whatsapp: { number: '+910000011333' }, instagram: { handle: 'therealshop' } },
  });
  const res = await applyFindings(BRAND, lead, { discovered: { instagram: '@someoneelse' } }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.channels.instagram.handle, 'therealshop', 'existing handle survives');
  eq(res.data.skipped.length, 1, 'the clash is reported, not swallowed');
  eq(res.data.skipped[0].had, 'therealshop', 'both values come back for the operator to resolve');
  eq(res.data.skipped[0].offered, 'someoneelse', 'the offered value too');
});

await test('the same phone number in a different format is not a conflict', async () => {
  const mobile = randomMobile();
  const lead = await makeLead({ channels: { whatsapp: { number: `+91 ${spaced(mobile)}` } } });
  const res = await applyFindings(BRAND, lead, { discovered: { whatsapp: mobile } }, ACTOR);
  eq(res.data.skipped.length, 0, 'digits-only comparison matched');
});

await test('a discovered email is never stamped unverified (that flag suppresses)', async () => {
  const lead = await makeLead({ channels: { whatsapp: { number: '+910000011370' } } });
  await applyFindings(BRAND, lead, { discovered: { email: 'Owner@Shop.test' } }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.channels.email.address, 'owner@shop.test', 'lower-cased and stored');
  assert(fresh.channels.email.verified !== false, 'verified must NOT be false — that is the suppression flag');
  eq(fresh.signals.email_unavailable, false, 'the "no email found" signal is cleared');
});

await test('preferences DO overwrite — they are the latest word, not an identifier', async () => {
  const lead = await makeLead();
  await applyFindings(BRAND, lead, { preferred_channel: 'email', best_time: 'after 6pm' }, ACTOR);
  const reloaded = await Lead.findById(lead._id);
  await applyFindings(BRAND, reloaded, { preferred_channel: 'whatsapp' }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.outreach_control.preferences.preferred_channel, 'whatsapp', 'newest preference wins');
  eq(fresh.outreach_control.preferences.best_time, 'after 6pm', 'unrelated preference untouched');
});

await test('a shop assistant\'s name does not become the owner name', async () => {
  const lead = await makeLead({ owner_name: undefined });
  await applyFindings(BRAND, lead, { contact_name: 'Kiran', contact_role: 'staff' }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  assert(!fresh.owner_name, 'staff name must not be written as the owner');
});

await test('an owner\'s name does', async () => {
  const lead = await makeLead({ owner_name: undefined });
  await applyFindings(BRAND, lead, { contact_name: 'Suresh', contact_role: 'owner' }, ACTOR);
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.owner_name, 'Suresh', 'owner name filled');
});

await test('findings leave exactly one operator briefing the planner can read', async () => {
  const lead = await makeLead();
  await applyFindings(
    BRAND,
    lead,
    { contact_name: 'Suresh', contact_role: 'owner', current_vendor: 'LedgerPro', objections: ['price'], interest: 'warm' },
    ACTOR,
  );
  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.operator_briefings.length, 1, 'one briefing appended');
  assert(fresh.operator_briefings[0].text.includes('LedgerPro'), 'the vendor made it into the prose');
  assert(fresh.operator_briefings[0].text.includes('price'), 'the objection did too');
});

await test('the briefing skips fields that would not change how you write', () => {
  const text = briefingFrom({ signals: { store_count: 3 } });
  eq(text, null, 'a store count is for the scorer, not the copywriter');
});

await test('an invalid email is rejected before anything is written', async () => {
  const lead = await makeLead();
  const res = await applyFindings(BRAND, lead, { discovered: { email: 'not-an-email' } }, ACTOR);
  eq(res.ok, false, 'rejected');
});

// ============================================================
console.log('\n=== Reachability: the join nothing else did ===');
// ============================================================

await test('a channel with no identifier reports unavailable, not blocked', async () => {
  const lead = await makeLead({ channels: { whatsapp: { number: '+910000011407' } } });
  const reach = await leadReach(BRAND, String(lead._id));
  const ig = reach.channels.find((c) => c.channel === 'instagram');
  eq(ig.available, false, 'no handle → unavailable');
  eq(ig.blocked_reason, null, '"never found one" is not a block');
});

await test('an unsubscribed email is AVAILABLE but blocked — the two are different states', async () => {
  const lead = await makeLead({
    channels: { email: { address: 'x@y.test', unsubscribed: true }, whatsapp: { number: '+910000011444' } },
  });
  const reach = await leadReach(BRAND, String(lead._id));
  const email = reach.channels.find((c) => c.channel === 'email');
  eq(email.available, true, 'we have an address');
  eq(email.blocked_reason, 'unsubscribed', 'and we must not use it');
  eq(email.agent_can_send, false, 'so the agent cannot send');
});

await test('an Instagram handle with no IGSID cannot be sent to by the agent', async () => {
  const lead = await makeLead({ channels: { instagram: { handle: 'shop' }, whatsapp: { number: '+910000011481' } } });
  const reach = await leadReach(BRAND, String(lead._id));
  const ig = reach.channels.find((c) => c.channel === 'instagram');
  eq(ig.blocked_reason, 'needs_inbound_first', 'the handle alone is not a send target');
});

await test('do-not-call blocks the phone rungs and ONLY the phone rungs', async () => {
  const lead = await makeLead({
    channels: { whatsapp: { number: '+910000011518' }, email: { address: 'z@y.test' } },
    outreach_control: { preferences: { do_not_call: true } },
  });
  const reach = await leadReach(BRAND, String(lead._id));
  eq(reach.channels.find((c) => c.channel === 'call').blocked_reason, 'do_not_call', 'human call blocked');
  eq(reach.channels.find((c) => c.channel === 'voice').blocked_reason, 'do_not_call', 'AI call blocked too');
  eq(reach.channels.find((c) => c.channel === 'whatsapp').blocked_reason, null, 'WhatsApp unaffected');
  eq(reach.channels.find((c) => c.channel === 'email').blocked_reason, null, 'email unaffected');
});

await test('touches count only what actually went out', async () => {
  const lead = await makeLead();
  const now = new Date();
  await makeMessage(lead._id, { channel: 'whatsapp', direction: 'outbound', at: new Date(now - 3 * DAY) });
  await makeMessage(lead._id, { channel: 'whatsapp', direction: 'outbound', at: new Date(now - 1 * DAY), status: 'pending' });
  await makeMessage(lead._id, { channel: 'whatsapp', direction: 'inbound', at: new Date(now - 2 * DAY) });
  const reach = await leadReach(BRAND, String(lead._id), now);
  const wa = reach.channels.find((c) => c.channel === 'whatsapp');
  eq(wa.touches, 1, 'a pending draft is not a touch');
  eq(wa.replies, 1, 'the inbound counted');
  eq(wa.silent_days, 3, 'silence measured from the SENT one');
  eq(reach.ever_replied, true, 'they have replied');
});

await test('per-channel policy resolves from the lead mode when unset, and the override wins', () => {
  eq(ownershipState.resolveChannelPolicy({}, 'whatsapp'), 'agent', 'absent → agent (fail open)');
  eq(
    ownershipState.resolveChannelPolicy({ outreach_control: { mode: 'manual' } }, 'whatsapp'),
    'operator',
    'a held lead is the operator\'s on every channel',
  );
  eq(
    ownershipState.resolveChannelPolicy(
      { outreach_control: { mode: 'manual', channel_policy: { whatsapp: 'agent' } } },
      'whatsapp',
    ),
    'agent',
    'a carve-out on a held lead lets the agent keep one channel',
  );
  eq(
    ownershipState.resolveChannelPolicy({ outreach_control: { mode: 'agent', channel_policy: { call: 'operator' } } }, 'call'),
    'operator',
    'and reserving one channel on an agent lead works too',
  );
});

await test('a Mongoose Map and a lean object read identically', () => {
  const asMap = { outreach_control: { mode: 'agent', channel_policy: new Map([['call', 'off']]) } };
  const asObj = { outreach_control: { mode: 'agent', channel_policy: { call: 'off' } } };
  eq(ownershipState.resolveChannelPolicy(asMap, 'call'), 'off', 'Map read');
  eq(ownershipState.resolveChannelPolicy(asObj, 'call'), 'off', 'lean object read');
});

await test('the brand rollup splits manual work from agent work', async () => {
  const stats = await channelStats(BRAND, 30);
  const wa = stats.find((s) => s.channel === 'whatsapp');
  assert(wa, 'whatsapp appears');
  assert(wa.manual_touches >= 1, 'manual touches counted');
  assert(wa.reply_rate !== null, 'a rate exists once something was sent');
});

// ============================================================
console.log('\n=== The channel ladder ===');
// ============================================================

const LADDER = channelLadderPolicy();

function reachFixture(overrides = {}) {
  const base = {
    lead_id: 'x',
    business_name: 'Shop',
    active_channel: 'whatsapp',
    silent_days: 9,
    days_since_reply: null,
    ever_replied: false,
    preferred_channel: null,
    best_time: null,
    channels: REACH_CHANNELS.map((channel) => ({
      channel,
      identifier: channel === 'instagram' ? 'shop' : '+91990',
      available: true,
      blocked_reason: null,
      policy: 'agent',
      agent_can_send: true,
      touches: channel === 'whatsapp' ? 3 : 0,
      replies: 0,
      last_touch_at: null,
      last_reply_at: null,
      silent_days: channel === 'whatsapp' ? 9 : null,
    })),
  };
  return { ...base, ...overrides };
}

await test('silence past the threshold proposes the next rung', () => {
  const d = decideNextChannel(reachFixture(), {}, LADDER);
  eq(d.from, 'whatsapp', 'from the channel we were on');
  eq(d.to, 'instagram', 'to the next rung');
  assert(d.reason.includes('never been tried'), 'and says why');
});

await test('not enough silence proposes nothing, and says how much is needed', () => {
  const reach = reachFixture({ silent_days: 1 });
  reach.channels.find((c) => c.channel === 'whatsapp').silent_days = 1;
  const d = decideNextChannel(reach, {}, LADDER);
  eq(d.to, null, 'too early');
  assert(d.reason.includes('1d'), 'quotes the actual silence');
});

await test('a lead who replied more recently than we wrote is owed a REPLY, not a channel switch', () => {
  const d = decideNextChannel(reachFixture({ days_since_reply: 2, silent_days: 9, ever_replied: true }), {}, LADDER);
  eq(d.to, null, 'no switch');
  assert(d.reason.includes('replied'), 'and the reason names it');
});

await test('a channel they have actually replied on wins over opening a new front', () => {
  const reach = reachFixture({ days_since_reply: 30, ever_replied: true });
  reach.channels.find((c) => c.channel === 'email').replies = 2;
  const d = decideNextChannel(reach, {}, LADDER);
  eq(d.to, 'email', 'go back to what worked');
});

await test('but a proven channel does NOT fire before the current one has gone quiet', () => {
  // Regression: ordered the other way, a lead contacted yesterday gets "switched"
  // to email on the strength of a reply from six months ago — a switch triggered
  // by ancient history rather than by any actual silence.
  const reach = reachFixture({ silent_days: 1, days_since_reply: 180, ever_replied: true });
  reach.channels.find((c) => c.channel === 'whatsapp').silent_days = 1;
  reach.channels.find((c) => c.channel === 'email').replies = 2;
  const d = decideNextChannel(reach, {}, LADDER);
  eq(d.to, null, 'one day of silence is not a reason to move anywhere');
});

await test('an unreachable or blocked rung is skipped, never proposed', () => {
  const reach = reachFixture();
  const ig = reach.channels.find((c) => c.channel === 'instagram');
  ig.available = false;
  const email = reach.channels.find((c) => c.channel === 'email');
  email.blocked_reason = 'unsubscribed';
  const d = decideNextChannel(reach, {}, LADDER);
  eq(d.to, 'call', 'skipped both and landed on the phone');
});

await test('with nothing left the ladder says exhausted rather than looping', () => {
  const reach = reachFixture();
  for (const c of reach.channels) if (c.channel !== 'whatsapp') c.available = false;
  const d = decideNextChannel(reach, {}, LADDER);
  eq(d.to, null, 'nothing to propose');
  eq(d.exhausted, true, 'and it is terminal');
});

await test('a rung already tried and gone quiet is not tried again', () => {
  const reach = reachFixture();
  const ig = reach.channels.find((c) => c.channel === 'instagram');
  ig.touches = 2;
  ig.silent_days = 30;
  const d = decideNextChannel(reach, { history: [{ to: 'instagram' }] }, LADDER);
  eq(d.to, 'email', 'moved past the dead rung');
});

await test('the ladder never walks backwards', () => {
  const reach = reachFixture({ active_channel: 'email', silent_days: 20 });
  reach.channels.find((c) => c.channel === 'email').silent_days = 20;
  const d = decideNextChannel(reach, { current_channel: 'email' }, LADDER);
  assert(d.to !== 'whatsapp' && d.to !== 'instagram', 'no oscillation back to an earlier rung');
});

// ============================================================
console.log('\n=== Escalation: the invariants ===');
// ============================================================

assert(escalationPolicy().enabled === false, 'sending on the operator\'s behalf ships switched off');
const { config: loadedConfig } = await import('../../dist/config/loader.js');
loadedConfig().__setAgentOverrideForTest({
  manual_outreach: {
    ...loadedConfig().agent.manual_outreach,
    escalation: { ...loadedConfig().agent.manual_outreach.escalation, enabled: true },
  },
});
const POLICY = escalationPolicy();

await test('config defaults keep the warning strictly before the send', () => {
  assert(POLICY.auto_send_after_hours > POLICY.warn_after_hours, 'you are always warned first');
  assert(!POLICY.auto_channels.includes('call'), 'a human phone call has no adapter and must never be auto-sent');
});

await test('an unknown stage is treated as guarded — the one fail-closed default', () => {
  eq(isGuardedStage(undefined), true, 'absent stage guards');
  eq(isGuardedStage('some_new_stage'), true, 'unknown stage guards');
  eq(isGuardedStage('touched'), false, 'a known prospecting stage does not');
});

await test('a task with no draft is blocked with the honest reason', async () => {
  const lead = await makeLead();
  const blocked = escalation.blockReason(
    { auto_send: 'allow', draft_message_id: null, channel: 'whatsapp' },
    { _id: lead._id, pipeline_stage: 'touched' },
    POLICY,
  );
  eq(blocked, 'no_draft', 'nothing to send');
});

await test('a guarded stage blocks even with a perfect draft', async () => {
  const lead = await makeLead({ pipeline_stage: 'negotiating' });
  const blocked = escalation.blockReason(
    { auto_send: 'allow', draft_message_id: lead._id, channel: 'whatsapp' },
    { _id: lead._id, pipeline_stage: 'negotiating' },
    POLICY,
  );
  eq(blocked, 'guarded_stage', 'price talk is never sent unattended');
});

await test('a channel the operator reserved blocks the send', async () => {
  const lead = await makeLead({ outreach_control: { mode: 'agent', channel_policy: { whatsapp: 'operator' } } });
  const leanLead = await Lead.findById(lead._id).lean();
  const blocked = escalation.blockReason(
    { auto_send: 'allow', draft_message_id: lead._id, channel: 'whatsapp' },
    leanLead,
    POLICY,
  );
  eq(blocked, 'channel_is_yours', 'the carve-out is honoured at send time');
});

await test('a phone task is blocked as operator-only however overdue it gets', async () => {
  const lead = await makeLead();
  const blocked = escalation.blockReason(
    { auto_send: 'allow', draft_message_id: lead._id, channel: 'call' },
    { _id: lead._id, pipeline_stage: 'touched' },
    POLICY,
  );
  eq(blocked, 'operator_only_channel', 'nobody can automate you picking up the phone');
});

await test('INVARIANT: crossing the send threshold unwarned produces a WARNING, never a send', async () => {
  const lead = await makeLead({ pipeline_stage: 'touched' });
  const draft = await makeDraft(lead._id);
  // Well past the send deadline, but never warned — the Telegram outage case.
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - (POLICY.auto_send_after_hours + 48) * HOUR),
    auto_send: 'allow',
    draft_message_id: draft._id,
  });

  const res = await escalation.sweepStaleTasks(BRAND);
  const row = res.rows.find((r) => r.task_id === String(task._id));
  assert(row, 'the task was scanned');
  assert(row.action !== 'auto_sent', `an unwarned task must never send (got ${row.action})`);

  const fresh = await LeadTask.findById(task._id).lean();
  assert(!fresh.escalation?.auto_sent_at, 'nothing was sent');
  const draftAfter = await Message.findById(draft._id).lean();
  eq(draftAfter.approval.status, 'pending', 'the draft is untouched');
});

await test('an UNDELIVERED warning is not stamped, so the next sweep retries it', async () => {
  // Telegram is disabled in this harness, which is exactly the outage case: the
  // warning cannot go out. The ladder must leave the task un-warned rather than
  // burning a rung — silently spending the operator's only notice and then
  // sending on the next pass is the worst available outcome.
  const lead = await makeLead({ pipeline_stage: 'touched' });
  const draft = await makeDraft(lead._id);
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - (POLICY.warn_after_hours + 2) * HOUR),
    auto_send: 'allow',
    draft_message_id: draft._id,
  });

  const res = await escalation.sweepStaleTasks(BRAND);
  const row = res.rows.find((r) => r.task_id === String(task._id));
  eq(row.action, 'deferred', 'deferred, not warned');
  eq(row.reason, 'warning_undelivered', 'and the reason is the undelivered warning');

  const fresh = await LeadTask.findById(task._id).lean();
  assert(!fresh.escalation?.warned_at, 'no warning stamp — the next sweep will try again');
  assert(!fresh.escalation?.auto_send_at, 'and no deadline was armed off an unseen warning');
});

await test('INVARIANT: the armed deadline is honoured, not recomputed', async () => {
  const lead = await makeLead({ pipeline_stage: 'touched' });
  const draft = await makeDraft(lead._id);
  const future = new Date(Date.now() + 6 * HOUR);
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - (POLICY.auto_send_after_hours + 48) * HOUR),
    auto_send: 'allow',
    draft_message_id: draft._id,
    escalation: { warned_at: new Date(Date.now() - 2 * HOUR), warn_count: 1, auto_send_at: future },
  });

  const res = await escalation.sweepStaleTasks(BRAND);
  const row = res.rows.find((r) => r.task_id === String(task._id));
  eq(row.action, 'noop', 'inside the grace it does nothing');
  eq(row.reason, 'within_grace', 'and says so');
  const draftAfter = await Message.findById(draft._id).lean();
  eq(draftAfter.approval.status, 'pending', 'still not sent');
});

await test('a warned task past its own deadline on a guarded stage still does NOT send', async () => {
  const lead = await makeLead({ pipeline_stage: 'negotiating' });
  const draft = await makeDraft(lead._id);
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - (POLICY.auto_send_after_hours + 72) * HOUR),
    auto_send: 'allow',
    draft_message_id: draft._id,
    escalation: { warned_at: new Date(Date.now() - 72 * HOUR), warn_count: 1, auto_send_at: new Date(Date.now() - HOUR) },
  });

  const res = await escalation.sweepStaleTasks(BRAND);
  const row = res.rows.find((r) => r.task_id === String(task._id));
  assert(row.action === 'blocked' || row.action === 'final_alerted', `guarded stage must not send (got ${row.action})`);
  const draftAfter = await Message.findById(draft._id).lean();
  eq(draftAfter.approval.status, 'pending', 'draft untouched');
});

await test('a task the operator kept is never scanned for sending', async () => {
  const lead = await makeLead();
  const draft = await makeDraft(lead._id);
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - 200 * HOUR),
    auto_send: 'never',
    draft_message_id: draft._id,
  });
  const res = await escalation.sweepStaleTasks(BRAND);
  assert(!res.rows.some((r) => r.task_id === String(task._id)), "'never' is excluded in the query, not filtered late");
});

await test('Hold moves the deadline AND re-arms both ladders', async () => {
  const lead = await makeLead();
  const draft = await makeDraft(lead._id);
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - 30 * HOUR),
    auto_send: 'allow',
    draft_message_id: draft._id,
    escalation: { warned_at: new Date(), warn_count: 1, auto_send_at: new Date(Date.now() + HOUR) },
    reminders: { notified_for: new Date(), overdue_notified_on: '2026-08-18' },
  });

  const held = await escalation.holdTask(BRAND, String(task._id), ACTOR, 12);
  assert(held.ok, 'hold succeeded');
  const fresh = await LeadTask.findById(task._id).lean();
  assert(new Date(fresh.due_at).getTime() > Date.now(), 'due date moved into the future');
  eq(fresh.escalation.holds, 1, 'the hold was counted');
  assert(!fresh.escalation.warned_at, 'the warning is re-armed');
  assert(!fresh.escalation.auto_send_at, 'and so is the deadline');
  assert(!fresh.reminders?.notified_for, 'the reminder digest re-arms too');
});

await test('holds are capped — an uncapped hold is just "never" with extra notifications', async () => {
  const lead = await makeLead();
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - 30 * HOUR),
    auto_send: 'allow',
    escalation: { holds: POLICY.max_holds },
  });
  const held = await escalation.holdTask(BRAND, String(task._id), ACTOR);
  eq(held.ok, false, 'refused');
  assert(held.reason.includes('yours now'), 'and explains that it is now the operator\'s');
});

await test('a HELD task resumes the ladder — a hold is "not yet", not "never"', async () => {
  // Regression: `hold` was read as a withdrawal of permission, so one tap on
  // Hold silently became Keep-it-mine and the task was stranded for good.
  const lead = await makeLead({ pipeline_stage: 'touched' });
  const draft = await makeDraft(lead._id);
  const leanLead = await Lead.findById(lead._id).lean();
  const blocked = escalation.blockReason(
    { auto_send: 'hold', draft_message_id: draft._id, channel: 'whatsapp' },
    leanLead,
    POLICY,
  );
  eq(blocked, null, 'a held task is still sendable once its new deadline passes');

  // …and the sweep still scans it.
  const task = await makeTask(lead._id, {
    due_at: new Date(Date.now() - (POLICY.warn_after_hours + 4) * HOUR),
    auto_send: 'hold',
    draft_message_id: draft._id,
  });
  const res = await escalation.sweepStaleTasks(BRAND);
  assert(
    res.rows.some((r) => r.task_id === String(task._id)),
    'a held task that came due again is back in the sweep',
  );
});

await test("'never' is terminal and only an explicit action undoes it", async () => {
  const lead = await makeLead();
  const task = await makeTask(lead._id, { due_at: new Date(Date.now() - 30 * HOUR), auto_send: 'allow' });
  await escalation.neverAutoSend(BRAND, String(task._id), ACTOR);
  eq((await LeadTask.findById(task._id).lean()).auto_send, 'never', 'kept by the operator');
  await escalation.allowAutoSend(BRAND, String(task._id), ACTOR);
  eq((await LeadTask.findById(task._id).lean()).auto_send, 'allow', 'and explicitly given back');
});

await test('every block reason has a sentence, not a code', () => {
  for (const r of ['not_permitted', 'no_draft', 'operator_only_channel', 'channel_is_yours', 'guarded_stage']) {
    const text = escalation.explainBlock(r);
    assert(text && text !== r && text.length > 12, `${r} needs a human explanation (got "${text}")`);
  }
});

// ============================================================
console.log('\n=== Next step: the outcome outranks the stage ===');
// ============================================================

await test('"asked for info" produces an urgent, sendable task even on a cold lead', () => {
  const s = suggestNextStep({ business_name: 'Shop', outcome: 'asked_for_info', channel: 'whatsapp', pipeline_stage: 'cold' });
  eq(s.owner, 'operator', 'a human checks a reply to a direct request');
  eq(s.kind, 'send', 'and it is a send');
  eq(s.auto_send, 'allow', 'The agent may send it if the operator is pulled away');
  assert(s.due_in_hours <= 6, 'today, not next week');
});

await test('a price objection is never offered for unattended sending', () => {
  const s = suggestNextStep({ outcome: 'price_objection', channel: 'call', pipeline_stage: 'negotiating' });
  eq(s.owner, 'operator', 'yours');
  eq(s.auto_send, 'never', 'and never automated');
});

await test('"no answer" proposes a DIFFERENT channel, not the same one again', () => {
  const reach = reachFixture();
  const s = suggestNextStep({ outcome: 'no_answer', channel: 'call', pipeline_stage: 'touched', reach });
  assert(s.channel !== 'call', `expected a switch away from call, got ${s.channel}`);
});

await test('a stated preference beats every other channel choice', () => {
  const reach = reachFixture({ preferred_channel: 'email' });
  const s = suggestNextStep({ outcome: 'no_answer', channel: 'call', pipeline_stage: 'touched', reach });
  eq(s.channel, 'email', 'we do what they asked for');
});

await test('"do not contact" proposes nothing at all', () => {
  const s = suggestNextStep({ outcome: 'do_not_contact', channel: 'call', pipeline_stage: 'touched' });
  eq(s.actionable, false, 'no next step is the right next step');
});

await test('a call task is downgraded when there is no number to call', () => {
  const reach = reachFixture();
  for (const c of reach.channels) if (c.channel === 'call' || c.channel === 'voice') c.available = false;
  const s = suggestNextStep({ outcome: 'callback_requested', channel: 'email', pipeline_stage: 'touched', reach });
  assert(s.kind !== 'call' || s.channel === 'call', 'never propose a call with nothing to call');
});

// ============================================================
console.log('\n=== End to end: one logged call carries all three ===');
// ============================================================

await test('a touch with findings and a next step writes the timeline, the lead AND the task', async () => {
  const lead = await makeLead({ channels: { whatsapp: { number: '+910000011555' } } });
  const res = await logManualTouch(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      channel: 'call',
      direction: 'outbound',
      body: 'Spoke to Suresh. They use LedgerPro, contract ends after Diwali.',
      outcome: 'interested',
      findings: {
        contact_name: 'Suresh',
        contact_role: 'owner',
        decision_maker: true,
        current_vendor: 'LedgerPro',
        timeline: 'after Diwali',
        objections: ['already_have_vendor'],
        discovered: { instagram: '@sureshbakes' },
        best_time: 'after 6pm',
      },
      next_step: {},
    },
    ACTOR,
  );

  assert(res.ok, `touch logged (${res.ok ? '' : res.reason})`);
  assert(res.data.message_id, 'a real Message exists');
  assert(res.data.next_task_id, 'and a next task was created');
  assert(res.data.findings.applied.length > 0, 'findings were applied');
  assert(res.data.suggested_next.title.length > 0, 'the suggestion came back for Telegram to reuse');

  const fresh = await Lead.findById(lead._id).lean();
  eq(fresh.channels.instagram.handle, 'sureshbakes', 'the handle from the call is on the lead');
  eq(fresh.owner_name, 'Suresh', 'so is the owner');
  eq(fresh.outreach_control.preferences.best_time, 'after 6pm', 'and the callback window');
  assert(fresh.operator_briefings.length >= 1, 'the planner has context');

  const task = await LeadTask.findById(res.data.next_task_id).lean();
  eq(task.status, 'open', 'the next step is live');
  assert(task.due_at, 'and dated');
});

await test('a bad findings block does not lose the touch', async () => {
  const lead = await makeLead();
  const res = await logManualTouch(
    {
      brand: BRAND,
      lead_id: String(lead._id),
      channel: 'call',
      direction: 'outbound',
      body: 'Called them.',
      findings: { discovered: { email: 'garbage' } },
    },
    ACTOR,
  );
  assert(res.ok, 'the touch still succeeded');
  eq(res.data.findings.applied.length, 0, 'and reported that nothing was applied');
});

// ============================================================

await mongoose.disconnect();
await mongod.stop();

console.log(`\n${passed + failures.length} assertions: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('FAILED:', failures.join(', '));
  process.exit(1);
}
