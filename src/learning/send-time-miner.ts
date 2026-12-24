/**
 * Send-time miner — turns raw Message history into the hour-of-week reply grid
 * the outreach seed schedules against.
 *
 * One question, mined from data we already write: for every cold outbound touch
 * that actually dispatched, did an inbound reply land within `attribution_hours`?
 * Bucket both counts by the IST weekday + hour the touch went out in, and the
 * grid is the answer to "when do we get replies most".
 *
 * Runs nightly (`send_time_mining` on the analytics queue) as a full RECOMPUTE
 * over a rolling window — see the SendTimeStats model header for why a snapshot
 * beats an incremental counter here. Idempotent: re-running it over the same
 * window produces the same grid, so a failed run costs nothing but a day of
 * freshness, and the optimizer keeps using the previous snapshot meanwhile.
 *
 * Deliberately zero AI calls and zero writes outside SendTimeStats.
 */

import type { Types } from 'mongoose';
import { Message } from '../db/models/message.js';
import { SendTimeStats } from '../db/models/send-time-stats.js';
import { withBrand } from '../db/brand-scope.js';
import { slotPartsAt } from '../outreach/send-time-optimizer.js';
import { sendTimingConfig } from '../config/send-timing.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('send-time-miner');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface MineSendTimesResult {
  brand: string;
  /** Cold outbound touches examined. */
  sends: number;
  /** How many drew a reply inside the attribution window. */
  replies: number;
  /** Distinct (channel, weekday, hour) buckets written with a non-zero count. */
  buckets: number;
  /** Per-channel totals, for the operator-facing summary. */
  per_channel: Array<{ channel: string; sends: number; replies: number }>;
  window_days: number;
  attribution_hours: number;
}

/**
 * Recompute one brand's send-time grid.
 *
 * The reply join is done in memory rather than as an aggregation `$lookup`:
 * the window is bounded by cold-send volume (the email channel is capped at
 * 40/day, so ~3.6k rows at the default 90-day window), and an in-memory join
 * keeps the "earliest inbound strictly after this send, within the attribution
 * window" rule readable and directly testable. If cold volume ever grows by an
 * order of magnitude this is the function to revisit — nothing else depends on
 * the join being in memory.
 */
export async function mineSendTimes(opts: {
  brand: string;
  now?: Date;
}): Promise<MineSendTimesResult> {
  const cfg = sendTimingConfig(opts.brand);
  const now = opts.now ?? new Date();
  const windowStart = new Date(now.getTime() - cfg.window_days * MS_PER_DAY);
  const attributionMs = cfg.attribution_hours * 60 * 60 * 1000;

  // 1. Cold outbound touches that genuinely dispatched. `sent_at` (not
  //    createdAt) is the timing signal — a draft can sit in the approval queue
  //    for hours, and the hour it was DRAFTED teaches us nothing about when the
  //    recipient reads mail. Ghost drafts (pending/rejected/failed) are excluded
  //    by the same `approval.status:'sent'` rule the bandit's reply credit uses
  //    (touch-runner's creditReplyToLastTouch) — never learn from a send that
  //    did not happen.
  const sends = await Message.find(
    withBrand(opts.brand, {
      direction: 'outbound',
      'approval.status': 'sent',
      'outreach_metadata.cold_outbound': true,
      sent_at: { $gte: windowStart, $lte: now },
    }),
  )
    .select('channel sent_at conversation_id')
    .lean();

  if (sends.length === 0) {
    // Zero the grid rather than returning early. "No cold sends in the window"
    // is itself a result — leaving the previous snapshot in place would let a
    // grid that has entirely aged out keep steering the schedule with evidence
    // that no longer exists. Rows are zeroed, not deleted, so bucket identity
    // (and `/sendtime`'s row set) survives.
    const zeroed = await SendTimeStats.updateMany(withBrand(opts.brand, {}), {
      $set: { sends: 0, replies: 0, computed_at: now },
    });
    log.info(
      { brand: opts.brand, window_days: cfg.window_days, zeroed: zeroed.modifiedCount },
      'No cold sends in window — grid zeroed',
    );
    return {
      brand: opts.brand,
      sends: 0,
      replies: 0,
      buckets: 0,
      per_channel: [],
      window_days: cfg.window_days,
      attribution_hours: cfg.attribution_hours,
    };
  }

  // 2. Every inbound on those conversations, from the earliest send onward. The
  //    upper bound is `now + attribution` rather than `now` so a reply to a send
  //    near the end of the window is not silently dropped.
  const convIds = [...new Set(sends.map((s) => String(s.conversation_id)))];
  const earliestSend = sends.reduce(
    (min, s) => Math.min(min, (s.sent_at as Date).getTime()),
    Number.POSITIVE_INFINITY,
  );
  const inbound = await Message.find(
    withBrand(opts.brand, {
      direction: 'inbound',
      conversation_id: { $in: convIds as unknown as Types.ObjectId[] },
      createdAt: { $gte: new Date(earliestSend), $lte: new Date(now.getTime() + attributionMs) },
    }),
  )
    .select('conversation_id createdAt')
    .lean();

  // Sorted inbound timestamps per conversation — one pass, then a scan per send.
  const inboundByConv = new Map<string, number[]>();
  for (const m of inbound) {
    const key = String(m.conversation_id);
    const at = (m.createdAt as Date).getTime();
    const list = inboundByConv.get(key);
    if (list) list.push(at);
    else inboundByConv.set(key, [at]);
  }
  for (const list of inboundByConv.values()) list.sort((a, b) => a - b);

  // 3. Bucket by (channel, IST weekday, IST hour) of the SEND.
  const grid = new Map<string, { channel: string; weekday: number; hour: number; sends: number; replies: number }>();
  let totalReplies = 0;
  let unresolvableTz = 0;

  for (const s of sends) {
    const sentAt = s.sent_at as Date;
    const { weekday, hour } = slotPartsAt(sentAt, cfg.tz);
    if (weekday < 0) {
      unresolvableTz++;
      continue; // never guess a bucket — a wrong hour is worse than a missing one
    }
    const channel = String(s.channel);
    const key = `${channel}|${weekday}|${hour}`;
    let cell = grid.get(key);
    if (!cell) {
      cell = { channel, weekday, hour, sends: 0, replies: 0 };
      grid.set(key, cell);
    }
    cell.sends++;

    const at = sentAt.getTime();
    const replies = inboundByConv.get(String(s.conversation_id));
    // A reply counts for THIS send only if it is strictly after it and inside
    // the attribution window. Strictly-after matters: a conversation that was
    // already two-way would otherwise credit every prior inbound to a later
    // cold touch. Two touches on one conversation can both be credited by the
    // same reply if they fall inside each other's windows — that is intended,
    // since we are scoring the HOUR, not attributing a conversion to one message.
    if (replies?.some((r) => r > at && r - at <= attributionMs)) {
      cell.replies++;
      totalReplies++;
    }
  }

  if (unresolvableTz > 0) {
    log.warn(
      { brand: opts.brand, tz: cfg.tz, skipped: unresolvableTz },
      'Some sends skipped — timezone could not be resolved for their sent_at',
    );
  }

  // 4. Persist. Upsert every observed bucket, then zero out any bucket for the
  //    same (brand, channel) that has aged out of the window — a stale row would
  //    otherwise keep steering the schedule with evidence that no longer exists.
  const cells = [...grid.values()];
  if (cells.length > 0) {
    await SendTimeStats.bulkWrite(
      cells.map((c) => ({
        updateOne: {
          filter: { brand: opts.brand, channel: c.channel, weekday: c.weekday, hour: c.hour },
          update: {
            $set: {
              brand: opts.brand,
              channel: c.channel,
              weekday: c.weekday,
              hour: c.hour,
              slot_key: `${c.weekday}-${c.hour}`,
              sends: c.sends,
              replies: c.replies,
              tz: cfg.tz,
              window_days: cfg.window_days,
              attribution_hours: cfg.attribution_hours,
              computed_at: now,
            },
          },
          upsert: true,
        },
      })),
    );
  }

  const byChannel = new Map<string, { sends: number; replies: number; keys: string[] }>();
  for (const c of cells) {
    const agg = byChannel.get(c.channel) ?? { sends: 0, replies: 0, keys: [] };
    agg.sends += c.sends;
    agg.replies += c.replies;
    agg.keys.push(`${c.weekday}-${c.hour}`);
    byChannel.set(c.channel, agg);
  }
  for (const [channel, agg] of byChannel) {
    await SendTimeStats.updateMany(
      withBrand(opts.brand, { channel, slot_key: { $nin: agg.keys } }),
      { $set: { sends: 0, replies: 0, computed_at: now } },
    );
  }
  // A channel with NO sends left in the window has no entry in `byChannel` at
  // all, so the per-channel sweep above never reaches it. Zero it here, or a
  // retired channel's stale grid would outlive its evidence indefinitely.
  await SendTimeStats.updateMany(
    withBrand(opts.brand, { channel: { $nin: [...byChannel.keys()] } }),
    { $set: { sends: 0, replies: 0, computed_at: now } },
  );

  const result: MineSendTimesResult = {
    brand: opts.brand,
    sends: sends.length - unresolvableTz,
    replies: totalReplies,
    buckets: cells.length,
    per_channel: [...byChannel].map(([channel, agg]) => ({
      channel,
      sends: agg.sends,
      replies: agg.replies,
    })),
    window_days: cfg.window_days,
    attribution_hours: cfg.attribution_hours,
  };
  log.info(result, 'Send-time grid recomputed');
  return result;
}

/**
 * Load one brand+channel's learned grid for the optimizer. Zero-send buckets are
 * dropped — they carry no evidence, and `rankSendSlots` already scores an unseen
 * slot at the channel-wide prior, so filtering them here keeps the payload small
 * without changing any ranking.
 */
export async function loadSendTimeBuckets(
  brand: string,
  channel: string,
): Promise<Array<{ weekday: number; hour: number; sends: number; replies: number }>> {
  const rows = await SendTimeStats.find(withBrand(brand, { channel, sends: { $gt: 0 } }))
    .select('weekday hour sends replies')
    .lean();
  return rows.map((r) => ({
    weekday: r.weekday,
    hour: r.hour,
    sends: r.sends ?? 0,
    replies: r.replies ?? 0,
  }));
}
