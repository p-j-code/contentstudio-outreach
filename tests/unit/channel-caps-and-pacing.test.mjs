/**
 * Per-channel send caps (outreach.channel_caps) + first-touch pacing (outreach.pacing).
 *
 * Section 1 — An uncapped channel is a pure no-op (zero DB rows, zero cost)
 * Section 2 — Daily cap admits exactly `daily`, then refuses
 * Section 3 — Weekly cap refuses even when the daily period has headroom
 * Section 4 — A weekly denial REFUNDS the daily slot it already took
 * Section 5 — releaseChannelSlots refunds the exact period that was charged
 * Section 6 — A channel-cap denial rolls back the ACCOUNT daily counter
 * Section 7 — releaseSendCounter refunds account counter AND channel slots
 * Section 8 — planSeedDelays: off = zeros; on = ordered, bounded, deterministic
 *
 * Run: node tests/unit/channel-caps-and-pacing.test.mjs
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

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

function okTrue(label, value) {
  ok(label, Boolean(value), true);
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { ChannelSendCounter } = await import('../../dist/db/models/channel-send-counter.js');
const { Account } = await import('../../dist/db/models/account.js');
const { reserveChannelSlots, releaseChannelSlots, channelCapsFor, channelUsage } = await import(
  '../../dist/engagement/channel-caps.js'
);
const { reserveSendCounter, releaseSendCounter } = await import(
  '../../dist/engagement/account-selector.js'
);
const { planSeedDelays } = await import('../../dist/jobs/workers/outreach.js');

const BRAND = defaultBrand();

/** Replace channel_caps wholesale for one section. */
function setCaps(caps) {
  const cfg = config();
  cfg.agent.outreach = cfg.agent.outreach ?? {};
  cfg.agent.outreach.channel_caps = caps;
}
function setPacing(pacing) {
  const cfg = config();
  cfg.agent.outreach = cfg.agent.outreach ?? {};
  cfg.agent.outreach.pacing = pacing;
}

// ============================================================
// Section 1 — uncapped channel is a no-op
// ============================================================
console.log('\nSection 1 — uncapped channel is a pure no-op');
setCaps({});

ok('channelCapsFor returns null when unset', channelCapsFor(BRAND, 'whatsapp'), null);
ok(
  'a cap of 0 reads as uncapped (checkIntakeCaps convention)',
  (() => {
    setCaps({ whatsapp: { daily: 0, weekly: 0 } });
    const r = channelCapsFor(BRAND, 'whatsapp');
    setCaps({});
    return r;
  })(),
  null,
);

const noop = await reserveChannelSlots(BRAND, 'whatsapp');
okTrue('uncapped reserve is allowed', noop.ok);
ok('uncapped reserve consumes no slots', noop.slots.length, 0);
ok('uncapped reserve writes no rows', await ChannelSendCounter.countDocuments({}), 0);
ok('channelUsage is null for an uncapped channel', await channelUsage(BRAND, 'whatsapp'), null);

// ============================================================
// Section 2 — daily cap admits exactly `daily`
// ============================================================
console.log('\nSection 2 — daily cap admits exactly `daily`, then refuses');
await clearTestDb();
setCaps({ whatsapp: { daily: 2 } });

const d1 = await reserveChannelSlots(BRAND, 'whatsapp');
const d2 = await reserveChannelSlots(BRAND, 'whatsapp');
const d3 = await reserveChannelSlots(BRAND, 'whatsapp');
okTrue('1st send admitted', d1.ok);
okTrue('2nd send admitted', d2.ok);
ok('3rd send refused', d3.ok, false);
ok('refusal names the day scope', d3.scope, 'day');
ok('refusal reports the cap', d3.cap, 2);

const usage2 = await channelUsage(BRAND, 'whatsapp');
ok('usage reports 2 used', usage2.daily.used, 2);
ok('usage reports the cap', usage2.daily.cap, 2);
ok('exactly one day row exists (unique index holds)', await ChannelSendCounter.countDocuments({}), 1);

// Concurrency: 5 simultaneous reserves against a cap of 3 admit exactly 3.
await clearTestDb();
setCaps({ whatsapp: { daily: 3 } });
const raced = await Promise.all([
  reserveChannelSlots(BRAND, 'whatsapp'),
  reserveChannelSlots(BRAND, 'whatsapp'),
  reserveChannelSlots(BRAND, 'whatsapp'),
  reserveChannelSlots(BRAND, 'whatsapp'),
  reserveChannelSlots(BRAND, 'whatsapp'),
]);
ok('5 concurrent reserves against cap 3 admit exactly 3', raced.filter((r) => r.ok).length, 3);
const racedRow = await ChannelSendCounter.findOne({}).lean();
ok('count never exceeds the cap', racedRow.count, 3);

// ============================================================
// Section 3 — weekly cap refuses despite daily headroom
// ============================================================
console.log('\nSection 3 — weekly cap refuses even with daily headroom');
await clearTestDb();
setCaps({ instagram: { daily: 10, weekly: 2 } });

const w1 = await reserveChannelSlots(BRAND, 'instagram');
const w2 = await reserveChannelSlots(BRAND, 'instagram');
const w3 = await reserveChannelSlots(BRAND, 'instagram');
okTrue('1st admitted', w1.ok);
okTrue('2nd admitted', w2.ok);
ok('3rd refused by the WEEKLY cap while daily has 8 left', w3.ok, false);
ok('refusal names the week scope', w3.scope, 'week');
ok('refusal reports the weekly cap', w3.cap, 2);
ok('an admitted reserve consumes both periods', w1.slots.length, 2);

// ============================================================
// Section 4 — weekly denial refunds the daily slot
// ============================================================
console.log('\nSection 4 — a weekly denial refunds the daily slot it already took');
const dayRow4 = await ChannelSendCounter.findOne({ period_kind: 'day' }).lean();
const weekRow4 = await ChannelSendCounter.findOne({ period_kind: 'week' }).lean();
ok('daily count is 2, not 3 — the denied send leaked nothing', dayRow4.count, 2);
ok('weekly count is 2', weekRow4.count, 2);

// ============================================================
// Section 5 — release refunds the exact period charged
// ============================================================
console.log('\nSection 5 — releaseChannelSlots refunds the charged period');
await releaseChannelSlots(w2.slots);
const dayRow5 = await ChannelSendCounter.findOne({ period_kind: 'day' }).lean();
const weekRow5 = await ChannelSendCounter.findOne({ period_kind: 'week' }).lean();
ok('daily refunded to 1', dayRow5.count, 1);
ok('weekly refunded to 1', weekRow5.count, 1);

const afterRefund = await reserveChannelSlots(BRAND, 'instagram');
okTrue('the refunded capacity is reusable', afterRefund.ok);

// Refund floors at 0 — a double release can't drive the counter negative.
await releaseChannelSlots(afterRefund.slots);
await releaseChannelSlots(afterRefund.slots);
await releaseChannelSlots(afterRefund.slots);
const flooredDay = await ChannelSendCounter.findOne({ period_kind: 'day' }).lean();
okTrue('counter floors at 0 under repeated refunds', flooredDay.count >= 0);

// ============================================================
// Section 6 — channel-cap denial rolls back the ACCOUNT counter
// ============================================================
console.log('\nSection 6 — a channel-cap denial rolls back the account counter');
await clearTestDb();
setCaps({ whatsapp: { daily: 1 } });

const acct = await Account.create({
  account_key: 'test-channel-cap-wa',
  brand: BRAND,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '910000010149',
  display_name: 'WA test',
  roles: [],
  daily_cap: 50, // account cap is generous — the CHANNEL cap is what must bind
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

// A NON-cold send (reply / booking / payment link) must not touch the channel
// cap at all — otherwise two cold templates would exhaust whatsapp.daily:1 and
// leave every inbound reply unanswered inside its 24h window.
const replyRes = await reserveSendCounter(acct._id, { brand: BRAND, channel: 'whatsapp' });
okTrue('a reply/transactional send is admitted', replyRes !== null);
ok('a non-cold send consumes NO channel slot', replyRes.channel_slots.length, 0);
ok('a non-cold send writes no channel counter row', await ChannelSendCounter.countDocuments({}), 0);
await releaseSendCounter(replyRes);

const r1 = await reserveSendCounter(acct._id, {
  brand: BRAND,
  channel: 'whatsapp',
  cold_outbound: true,
});
okTrue('1st reserve succeeds', r1 !== null);
ok('it carries the channel slot for release', r1.channel_slots.length, 1);

const afterFirst = await Account.findById(acct._id).lean();
ok('account counter incremented to 1', afterFirst.current_daily_count, 1);

const r2 = await reserveSendCounter(acct._id, { brand: BRAND, channel: 'whatsapp', cold_outbound: true });
ok('2nd reserve refused by the channel cap despite account cap 50', r2, null);

const afterDenial = await Account.findById(acct._id).lean();
ok(
  'account counter still 1 — the denied send did NOT burn account capacity',
  afterDenial.current_daily_count,
  1,
);
ok(
  'lifetime total also rolled back',
  afterDenial.total_sent_lifetime,
  1,
);

// ============================================================
// Section 7 — releaseSendCounter refunds BOTH ledgers
// ============================================================
console.log('\nSection 7 — releaseSendCounter refunds account counter AND channel slot');
await releaseSendCounter(r1);

const afterRelease = await Account.findById(acct._id).lean();
ok('account counter refunded to 0', afterRelease.current_daily_count, 0);

const chanAfterRelease = await ChannelSendCounter.findOne({ channel: 'whatsapp' }).lean();
ok('channel counter refunded to 0', chanAfterRelease.count, 0);

const r3 = await reserveSendCounter(acct._id, { brand: BRAND, channel: 'whatsapp', cold_outbound: true });
okTrue('capacity is genuinely reusable after a full release', r3 !== null);

// A channel cap is per CHANNEL, not per account: a second WA account shares it.
const acct2 = await Account.create({
  account_key: 'test-channel-cap-wa-2',
  brand: BRAND,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '910000010186',
  display_name: 'WA test 2',
  roles: [],
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});
const r4 = await reserveSendCounter(acct2._id, { brand: BRAND, channel: 'whatsapp', cold_outbound: true });
ok(
  'a SECOND account on the same channel is refused — the cap is per channel, not per account',
  r4,
  null,
);

// ============================================================
// Section 8 — seed pacing
// ============================================================
console.log('\nSection 8 — planSeedDelays');

const ids = Array.from({ length: 20 }, (_, i) => `65f0000000000000000000${String(i).padStart(2, '0')}`);

setPacing(undefined);
ok('pacing unset → every delay 0', planSeedDelays(ids, BRAND).every((d) => d === 0), true);

setPacing({ spread_minutes: 0, min_gap_seconds: 90, jitter_seconds: 45 });
ok('spread_minutes 0 disables pacing', planSeedDelays(ids, BRAND).every((d) => d === 0), true);

setPacing({ spread_minutes: 240, min_gap_seconds: 90, jitter_seconds: 45 });
const delays = planSeedDelays(ids, BRAND);
ok('one delay per lead', delays.length, ids.length);
okTrue(
  'job 0 is jittered too — no send lands exactly on the cron tick',
  delays[0] > 0 && delays[0] <= 45_000,
);
okTrue(
  'delays are non-decreasing — jitter never reorders the batch',
  delays.every((d, i) => i === 0 || d >= delays[i - 1]),
);
okTrue('last job lands inside the spread window', delays[delays.length - 1] <= 240 * 60_000);
okTrue(
  'consecutive gaps respect min_gap_seconds (minus clamped jitter)',
  delays.every((d, i) => i === 0 || d - delays[i - 1] >= 45_000),
);

const again = planSeedDelays(ids, BRAND);
ok('schedule is deterministic across runs', JSON.stringify(again), JSON.stringify(delays));
okTrue(
  'jitter actually varies (not a pure metronome)',
  new Set(delays.map((d, i) => d - i * 90_000)).size > 1,
);

// A batch too large for the window compresses the gap instead of overrunning it.
const bigIds = Array.from({ length: 500 }, (_, i) => `lead-${i}`);
setPacing({ spread_minutes: 60, min_gap_seconds: 90, jitter_seconds: 10 });
const bigDelays = planSeedDelays(bigIds, BRAND);
okTrue(
  'an oversized batch is compressed to fit the window, not run past it',
  bigDelays[bigDelays.length - 1] <= 60 * 60_000,
);
okTrue(
  'compressed batch stays ordered',
  bigDelays.every((d, i) => i === 0 || d >= bigDelays[i - 1]),
);

const singleton = planSeedDelays(['only-one'], BRAND);
ok('a single-lead batch still produces one delay', singleton.length, 1);
okTrue('a single lead gets jitter only, inside the window', singleton[0] >= 0 && singleton[0] <= 60 * 60_000);
ok('an empty batch is empty', planSeedDelays([], BRAND).length, 0);

// ============================================================
await stopTestMongo();

console.log(`\n${fail === 0 ? '✅' : '❌'} channel caps + pacing: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
