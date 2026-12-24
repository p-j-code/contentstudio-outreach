/**
 * Learned send-time placement — miner (Message history -> hour-of-week grid),
 * optimizer (grid -> per-lead delays), and the seed's fallback contract.
 *
 * Section 1 — rankSendSlots: shrinkage beats raw rate; ranking is deterministic
 * Section 2 — apportion: sums exactly, proportional, deterministic ties
 * Section 3 — Refusal cases return null so the fixed pacing window still owns scheduling
 * Section 4 — Placement lands inside allowed hours/days, ordered, deterministic
 * Section 5 — allowed_hours is a HARD bound: a top-scoring 03:00 is never used
 * Section 6 — Miner attributes replies to the sending hour, in IST, sent-only
 * Section 7 — Miner is an idempotent snapshot and ages stale buckets out
 * Section 8 — planTimedSeedDelays falls back to planSeedDelays on thin evidence
 *
 * Run: node tests/unit/send-time-learning.test.mjs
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { SendTimeStats } = await import('../../dist/db/models/send-time-stats.js');
const { mineSendTimes, loadSendTimeBuckets } = await import('../../dist/learning/send-time-miner.js');
const { sendTimingConfig } = await import('../../dist/config/send-timing.js');
const {
  rankSendSlots,
  planTimedSendSchedule,
  apportion,
  isAllowedSlot,
  slotPartsAt,
} = await import('../../dist/outreach/send-time-optimizer.js');
const { planSeedDelays, planTimedSeedDelays } = await import('../../dist/jobs/workers/outreach.js');

const BRAND = defaultBrand();

function setTiming(patch) {
  const cfg = config();
  cfg.agent.outreach = cfg.agent.outreach ?? {};
  cfg.agent.outreach.send_timing = patch;
}
function setPacing(pacing) {
  const cfg = config();
  cfg.agent.outreach = cfg.agent.outreach ?? {};
  cfg.agent.outreach.pacing = pacing;
}

/** A resolved timing config with the given overrides, bypassing YAML. */
function timing(over = {}) {
  return {
    enabled: true,
    tz: 'Asia/Kolkata',
    allowed_hours: { start: 9, end: 19 },
    allowed_weekdays: [1, 2, 3, 4, 5],
    min_observations: 100,
    prior_strength: 25,
    max_slots: 4,
    horizon_hours: 30,
    ...over,
  };
}
const PACING = { min_gap_seconds: 90, jitter_seconds: 45 };

// A Wednesday, 09:05 IST → 03:35 UTC.
const WED_0905_IST = new Date('2026-07-15T03:35:00.000Z');

// ============================================================
console.log('\nSection 1 — rankSendSlots shrinkage');
// ============================================================
{
  const buckets = [
    { weekday: 2, hour: 11, sends: 500, replies: 40 }, // 8.0% on real evidence
    { weekday: 2, hour: 15, sends: 1, replies: 1 },    // 100% on one send
    { weekday: 2, hour: 16, sends: 200, replies: 4 },  // 2.0%
  ];
  const ranked = rankSendSlots(buckets, 25);
  const at15 = ranked.find((r) => r.hour === 15);
  const at11 = ranked.find((r) => r.hour === 11);

  // This is the whole point of ranking on the posterior LOWER bound. Ranking on
  // the shrunk MEAN puts the 1/1 hour first (10.0% vs 7.9%) — evidence loses to
  // luck. The floor reverses it.
  ok('a proven 8% hour outranks a 1/1 "100%" hour', ranked[0].hour, 11);
  okTrue('the 1/1 hour still has the higher posterior MEAN', at15.mean_rate > at11.mean_rate);
  okTrue('...but the lower defensible floor', at15.score < at11.score);
  ok('raw_rate is reported unshrunk for display', at15.raw_rate, 1);
  ok('the genuinely bad hour ranks last', ranked[ranked.length - 1].hour, 16);
  okTrue('every score is a valid rate', ranked.every((r) => r.score >= 0 && r.score <= 1));

  const again = rankSendSlots(buckets, 25);
  ok('ranking is deterministic', JSON.stringify(again), JSON.stringify(ranked));

  // A never-tried hour must sit BETWEEN a proven-good and a proven-bad one, so
  // untried hours rotate in on their own without an explicit exploration term.
  const withUnseen = rankSendSlots([...buckets, { weekday: 2, hour: 12, sends: 0, replies: 0 }], 25);
  const unseen = withUnseen.find((r) => r.hour === 12);
  okTrue('an untried hour ranks below a proven-good one', unseen.score < withUnseen.find((r) => r.hour === 11).score);
  okTrue('an untried hour ranks above a proven-bad one', unseen.score > withUnseen.find((r) => r.hour === 16).score);

  // No evidence anywhere at all — must not throw or produce NaN.
  const cold = rankSendSlots([{ weekday: 1, hour: 10, sends: 0, replies: 0 }], 25);
  ok('a zero-send bucket with a zero prior scores 0, not NaN', cold[0].score, 0);

  // replies > sends is impossible but must not produce a >1 score if it happens.
  const dirty = rankSendSlots([{ weekday: 1, hour: 10, sends: 2, replies: 9 }], 0);
  okTrue('replies are clamped to sends', dirty[0].score <= 1);
}

// ============================================================
console.log('\nSection 2 — apportion');
// ============================================================
{
  const a = apportion(10, [3, 1]);
  ok('apportion sums to the total', a[0] + a[1], 10);
  okTrue('apportion is proportional', a[0] > a[1]);
  ok('all-zero weights split evenly', JSON.stringify(apportion(4, [0, 0])), JSON.stringify([2, 2]));
  ok('empty weights → empty', apportion(5, []).length, 0);
  ok('zero total → all zeros', JSON.stringify(apportion(0, [1, 2])), JSON.stringify([0, 0]));
  // Largest-remainder must not drop or invent a lead: 7 across 3 equal slots.
  const even = apportion(7, [1, 1, 1]);
  ok('7 across 3 equal slots sums to 7', even.reduce((x, y) => x + y, 0), 7);
  ok('the spare goes to the earlier slot', even[0], 3);
  // A single lead lands somewhere, exactly once.
  ok('one lead across four slots is placed once', apportion(1, [1, 2, 3, 4]).reduce((x, y) => x + y, 0), 1);
}

// ============================================================
console.log('\nSection 3 — refusal cases fall back to fixed pacing');
// ============================================================
{
  const rich = [{ weekday: 3, hour: 11, sends: 500, replies: 40 }];
  const base = { leadIds: ['a', 'b'], now: WED_0905_IST, buckets: rich, pacing: PACING };

  ok('disabled → null', planTimedSendSchedule({ ...base, timing: timing({ enabled: false }) }), null);
  ok('empty batch → null', planTimedSendSchedule({ ...base, leadIds: [], timing: timing() }), null);
  ok(
    'grid thinner than min_observations → null',
    planTimedSendSchedule({ ...base, buckets: [{ weekday: 3, hour: 11, sends: 5, replies: 1 }], timing: timing() }),
    null,
  );
  ok(
    'no eligible slot inside the horizon → null',
    planTimedSendSchedule({ ...base, timing: timing({ allowed_weekdays: [0], horizon_hours: 2 }) }),
    null,
  );
  okTrue('with evidence and a slot, it does steer', planTimedSendSchedule({ ...base, timing: timing() }) !== null);
}

// ============================================================
console.log('\nSection 4 — placement is in-window, ordered, deterministic');
// ============================================================
{
  const buckets = [
    { weekday: 3, hour: 11, sends: 400, replies: 60 },
    { weekday: 3, hour: 16, sends: 400, replies: 40 },
    { weekday: 3, hour: 9, sends: 400, replies: 5 },
  ];
  const ids = Array.from({ length: 12 }, (_, i) => `lead-${i}`);
  const t = timing();
  const plan = planTimedSendSchedule({ leadIds: ids, now: WED_0905_IST, buckets, timing: t, pacing: PACING });

  ok('one delay per lead', plan.delays.length, ids.length);
  okTrue('no negative delays', plan.delays.every((d) => d >= 0));
  ok('every lead is placed', plan.slots.reduce((n, s) => n + s.count, 0), ids.length);

  // Every scheduled instant must land inside the configured window, in IST.
  const allInWindow = plan.delays.every((d) => {
    const at = new Date(WED_0905_IST.getTime() + d);
    const { weekday, hour } = slotPartsAt(at, 'Asia/Kolkata');
    return isAllowedSlot(weekday, hour, t);
  });
  okTrue('every placed touch lands inside allowed hours AND days', allInWindow);

  okTrue('delays are non-decreasing (batch order preserved)', plan.delays.every((d, i) => i === 0 || d >= plan.delays[i - 1]));
  okTrue('nothing is pushed past the horizon', Math.max(...plan.delays) <= t.horizon_hours * 3600_000);
  okTrue('at most max_slots slots are used', plan.slots.filter((s) => s.count > 0).length <= t.max_slots);
  okTrue('the proven-bad 09:00 hour is not chosen at all', plan.slots.every((s) => s.hour !== 9));
  okTrue('the best-scoring hour IS chosen', plan.slots.some((s) => s.hour === 11));
  // Volume follows score: the best-scoring chosen slot never gets less than the worst.
  const byScore = [...plan.slots].sort((a, b) => b.score - a.score);
  okTrue('the best chosen slot gets at least as many touches as the worst', byScore[0].count >= byScore[byScore.length - 1].count);

  const again = planTimedSendSchedule({ leadIds: ids, now: WED_0905_IST, buckets, timing: t, pacing: PACING });
  ok('same inputs → same schedule (no Math.random)', JSON.stringify(again.delays), JSON.stringify(plan.delays));

  // A single lead is a degenerate batch — it must still be placed, once, in-window.
  const solo = planTimedSendSchedule({ leadIds: ['solo'], now: WED_0905_IST, buckets, timing: t, pacing: PACING });
  ok('a one-lead batch is placed exactly once', solo.slots.reduce((n, s) => n + s.count, 0), 1);
  okTrue('the one-lead delay is non-negative', solo.delays[0] >= 0);
}

// ============================================================
console.log('\nSection 5 — allowed_hours is a hard bound');
// ============================================================
{
  // 03:00 has a spectacular record. It must still never be used, because it is
  // outside the window — this is the guard against a small-sample fluke sending
  // cold mail at 3am.
  const buckets = [
    { weekday: 3, hour: 3, sends: 400, replies: 380 },
    { weekday: 3, hour: 11, sends: 400, replies: 20 },
  ];
  const t = timing();
  const plan = planTimedSendSchedule({ leadIds: ['a', 'b', 'c'], now: WED_0905_IST, buckets, timing: t, pacing: PACING });
  okTrue('the 3am hour is never scheduled', plan.slots.every((s) => s.hour !== 3));
  okTrue('every touch still lands in the 9-19 window', plan.slots.every((s) => s.hour >= 9 && s.hour < 19));
  ok('an out-of-window hour is not an allowed slot', isAllowedSlot(3, 3, t), false);
  ok('the window end is exclusive', isAllowedSlot(3, 19, t), false);
  ok('the window start is inclusive', isAllowedSlot(3, 9, t), true);
  ok('a disallowed weekday is refused whatever the hour', isAllowedSlot(0, 11, t), false);
}

// ============================================================
console.log('\nSection 6 — the miner reads real Message history');
// ============================================================
setTiming({ enabled: true, window_days: 90, attribution_hours: 72, min_observations: 1 });

const CONV_A = new Types.ObjectId();
const CONV_B = new Types.ObjectId();
const CONV_C = new Types.ObjectId();
const LEAD = new Types.ObjectId();
const ACCT = new Types.ObjectId();

/** A cold outbound that really dispatched. */
async function coldSend(conv, sentAt, over = {}) {
  return Message.create({
    brand: BRAND,
    conversation_id: conv,
    lead_id: LEAD,
    account_id: ACCT,
    channel: 'email',
    direction: 'outbound',
    body: 'hello',
    sent_at: sentAt,
    approval: { mode: 'auto', status: 'sent' },
    outreach_metadata: { cold_outbound: true },
    ...over,
  });
}
async function inboundAt(conv, at) {
  const m = await Message.create({
    brand: BRAND,
    conversation_id: conv,
    lead_id: LEAD,
    account_id: ACCT,
    channel: 'email',
    direction: 'inbound',
    body: 'interested',
  });
  // createdAt is stamped by `timestamps: true` and Mongoose marks it immutable,
  // so a Model.updateOne($set createdAt) is silently stripped to an empty update
  // (acknowledged:false). Backdate through the raw driver instead.
  await Message.collection.updateOne({ _id: m._id }, { $set: { createdAt: at } });
  return m;
}

{
  // 05:30 UTC = 11:00 IST on a Wednesday. Replied within the window.
  await coldSend(CONV_A, new Date('2026-07-15T05:30:00.000Z'));
  await inboundAt(CONV_A, new Date('2026-07-15T09:00:00.000Z'));

  // Same 11:00 IST Wednesday hour, no reply at all.
  await coldSend(CONV_B, new Date('2026-07-15T05:45:00.000Z'));

  // 10:30 UTC = 16:00 IST Wednesday. Reply arrives 8 days later — OUTSIDE the
  // 72h attribution window, so it must not be credited.
  await coldSend(CONV_C, new Date('2026-07-15T10:30:00.000Z'));
  await inboundAt(CONV_C, new Date('2026-07-23T10:30:00.000Z'));

  const res = await mineSendTimes({ brand: BRAND, now: new Date('2026-07-24T00:00:00.000Z') });
  ok('every dispatched cold send is counted', res.sends, 3);
  ok('only in-window replies are credited', res.replies, 1);

  const grid = await loadSendTimeBuckets(BRAND, 'email');
  const at11 = grid.find((g) => g.hour === 11);
  ok('sends bucket by IST hour, not UTC', at11 !== undefined, true);
  ok('Wednesday is weekday 3', at11.weekday, 3);
  ok('both 11:00 sends land in one bucket', at11.sends, 2);
  ok('the 11:00 bucket carries its one reply', at11.replies, 1);
  const at16 = grid.find((g) => g.hour === 16);
  ok('the late-reply bucket counts the send', at16.sends, 1);
  ok('...but credits no reply', at16.replies, 0);
}

{
  // A draft that never dispatched must teach the grid nothing — the same
  // sent-only rule the bandit's reply credit uses.
  const CONV_D = new Types.ObjectId();
  await coldSend(CONV_D, new Date('2026-07-16T02:30:00.000Z'), { approval: { mode: 'review', status: 'pending' } });
  await inboundAt(CONV_D, new Date('2026-07-16T03:30:00.000Z'));
  // A warm/transactional send is not cold outreach and is not timed here.
  const CONV_E = new Types.ObjectId();
  await coldSend(CONV_E, new Date('2026-07-16T02:35:00.000Z'), { outreach_metadata: {} });

  const res = await mineSendTimes({ brand: BRAND, now: new Date('2026-07-24T00:00:00.000Z') });
  ok('an unsent draft is excluded', res.sends, 3);
  const grid = await loadSendTimeBuckets(BRAND, 'email');
  ok('no bucket was created for the 08:00 IST draft hour', grid.find((g) => g.hour === 8), undefined);
}

// ============================================================
console.log('\nSection 7 — the miner is an idempotent snapshot');
// ============================================================
{
  const before = await loadSendTimeBuckets(BRAND, 'email');
  await mineSendTimes({ brand: BRAND, now: new Date('2026-07-24T00:00:00.000Z') });
  const after = await loadSendTimeBuckets(BRAND, 'email');
  const key = (g) => `${g.weekday}-${g.hour}:${g.sends}/${g.replies}`;
  ok(
    're-mining the same window does not double-count',
    JSON.stringify(before.map(key).sort()),
    JSON.stringify(after.map(key).sort()),
  );

  // Slide the window past every send: aged-out buckets must be zeroed, not left
  // steering the schedule with evidence that no longer exists.
  setTiming({ enabled: true, window_days: 1, attribution_hours: 72, min_observations: 1 });
  await mineSendTimes({ brand: BRAND, now: new Date('2026-09-01T00:00:00.000Z') });
  const aged = await loadSendTimeBuckets(BRAND, 'email');
  ok('buckets outside the window carry no evidence', aged.length, 0);
  const rows = await SendTimeStats.find({ brand: BRAND, channel: 'email' }).lean();
  okTrue('the rows survive (zeroed, not deleted)', rows.length > 0);
  okTrue('every aged row reads zero sends', rows.every((r) => r.sends === 0));
}

// ============================================================
console.log('\nSection 8 — the seed falls back rather than failing');
// ============================================================
{
  setPacing({ spread_minutes: 240, min_gap_seconds: 90, jitter_seconds: 45 });
  const ids = ['x1', 'x2', 'x3', 'x4'];

  setTiming({ enabled: false });
  ok(
    'send_timing off → byte-identical to the fixed pacing window',
    JSON.stringify(await planTimedSeedDelays(ids, BRAND)),
    JSON.stringify(planSeedDelays(ids, BRAND)),
  );

  // On, but the grid was just zeroed by Section 7 — far below min_observations.
  setTiming({ enabled: true, min_observations: 150 });
  ok(
    'on but no evidence → still the fixed pacing window',
    JSON.stringify(await planTimedSeedDelays(ids, BRAND)),
    JSON.stringify(planSeedDelays(ids, BRAND)),
  );

  ok('an empty batch stays empty', (await planTimedSeedDelays([], BRAND)).length, 0);

  // Config defaults must be safe on their own: an absent block is "off".
  const cfg = config();
  delete cfg.agent.outreach.send_timing;
  ok('an absent send_timing block resolves disabled', sendTimingConfig(BRAND).enabled, false);
  ok(
    'no config → the fixed pacing window',
    JSON.stringify(await planTimedSeedDelays(ids, BRAND)),
    JSON.stringify(planSeedDelays(ids, BRAND)),
  );

  // A degenerate window (start === end) must not silently block every send.
  setTiming({ enabled: true, allowed_hours: { start: 11, end: 11 } });
  const resolved = sendTimingConfig(BRAND);
  okTrue('a zero-width window falls back to the default window', resolved.allowed_hours.start !== resolved.allowed_hours.end);
}

await stopTestMongo();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
