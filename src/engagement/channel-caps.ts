/**
 * Per-CHANNEL daily + weekly send ceilings.
 *
 * The third and coarsest of three independent send ceilings. All three must
 * admit a send:
 *
 *   1. `agent.daily_send_cap`        — env-global, ALL channels share one number
 *                                      (canary 5, prod 200). Applied via Math.min
 *                                      inside account-selector's effectiveDailyCap.
 *   2. `accounts.yaml daily_cap`     — per ACCOUNT (wa_official 80, ig_brand 12…),
 *                                      warmup-curve aware.
 *   3. `outreach.channel_caps`       — THIS module. Per (brand, channel), daily
 *                                      AND weekly.
 *
 * Why (3) is not expressible with (1) or (2): the env cap is one number across
 * every channel, so "2 WhatsApp but 40 email a day" cannot be said with it; and
 * two WhatsApp accounts capped at 2 each still permit 4 WA sends a day, so the
 * account cap cannot bound the *platform* either. Meta bans the account, not the
 * phone number id — the ceiling that matters is per channel.
 *
 * Weekly exists because the ban-risk platforms are watched over days, not hours:
 * "2 a day" is still 14 a week on a cold IG account. `weekly` is the lever for
 * "1–2 a WEEK" pacing that `daily` alone cannot express.
 *
 * COLD/PROACTIVE SENDS ONLY. `reserveSendCounter` charges this cap only when
 * called with `cold_outbound: true` — sequence touches and outbound dials.
 * Replies, booking confirmations, payment links, proposals and demo reminders
 * are exempt, because the cap bounds *unsolicited* volume and answering someone
 * who messaged us carries none of that risk. See ReserveSendCounterOptions.
 *
 * OFF BY DEFAULT. An unconfigured channel (or a cap <= 0, mirroring cost-rungs'
 * convention) reserves as a no-op with zero DB work, so every existing send path
 * is byte-identical until an operator writes a number into agent.yaml.
 *
 * This module is the ONLY writer of ChannelSendCounter — the same
 * single-owner rule account-selector.ts has over the Account daily counter.
 */

import { ChannelSendCounter } from '../db/models/channel-send-counter.js';
import { config } from '../config/loader.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';
import { startOfDayIST, startOfWeekIST } from '../utils/ist-time.js';
import type { ChannelKind } from './types.js';

const log = createLogger('channel-caps');

export interface ChannelCaps {
  daily?: number;
  weekly?: number;
}

/** A consumed period slot, carrying the EXACT period it was taken from so a
 *  release straddling an IST boundary refunds the period that was actually
 *  charged rather than the new one. */
export interface ChannelSlot {
  brand: string;
  channel: string;
  period_kind: 'day' | 'week';
  period_start: Date;
}

export type ChannelSlotReservation =
  | { ok: true; slots: ChannelSlot[] }
  | { ok: false; scope: 'day' | 'week'; cap: number };

/**
 * Configured caps for a (brand, channel), or null when this channel is not
 * capped at all. A cap <= 0 is treated as "not set" for that period, matching
 * `checkIntakeCaps`'s convention — so `{ daily: 2 }` alone is a valid,
 * daily-only cap.
 */
export function channelCapsFor(brand: string, channel: ChannelKind): ChannelCaps | null {
  const caps = config().forBrand(brand).agent.outreach?.channel_caps;
  const entry = caps?.[channel as keyof typeof caps] as ChannelCaps | undefined;
  if (!entry) return null;
  const daily = typeof entry.daily === 'number' && entry.daily > 0 ? entry.daily : undefined;
  const weekly = typeof entry.weekly === 'number' && entry.weekly > 0 ? entry.weekly : undefined;
  if (daily === undefined && weekly === undefined) return null;
  return { daily, weekly };
}

/**
 * Consume one slot against every configured period for this channel.
 *
 * Atomicity: each period is a two-step CAS — (a) ensure the row exists with an
 * upsert that only ever `$setOnInsert`s, (b) `$inc` under a `count < cap`
 * filter with NO upsert. Step (b) cannot over-admit under concurrency (Mongo
 * serialises single-document updates) and cannot duplicate-key (no upsert on
 * the conditional write). Doing it in one upserting conditional write instead
 * would E11000 the moment the row exists AND is at cap — the classic trap.
 *
 * Partial-failure: if the weekly slot is refused after the daily slot was
 * taken, the daily slot is released before returning, so a denial never leaks
 * consumed capacity.
 */
export async function reserveChannelSlots(
  brand: string,
  channel: ChannelKind,
): Promise<ChannelSlotReservation> {
  const caps = channelCapsFor(brand, channel);
  if (!caps) return { ok: true, slots: [] };

  const periods: Array<{ kind: 'day' | 'week'; start: Date; cap: number }> = [];
  if (caps.daily !== undefined) periods.push({ kind: 'day', start: startOfDayIST(), cap: caps.daily });
  if (caps.weekly !== undefined) periods.push({ kind: 'week', start: startOfWeekIST(), cap: caps.weekly });

  const taken: ChannelSlot[] = [];
  for (const p of periods) {
    const slot = await consumeOne(brand, channel, p.kind, p.start, p.cap);
    if (!slot) {
      // Give back anything already taken for this send before denying.
      await releaseChannelSlots(taken);
      log.warn(
        { brand, channel, scope: p.kind, cap: p.cap },
        `Channel cap reached — send refused (outreach.channel_caps.${channel}.${p.kind === 'day' ? 'daily' : 'weekly'})`,
      );
      return { ok: false, scope: p.kind, cap: p.cap };
    }
    taken.push(slot);
  }
  return { ok: true, slots: taken };
}

async function consumeOne(
  brand: string,
  channel: ChannelKind,
  period_kind: 'day' | 'week',
  period_start: Date,
  cap: number,
): Promise<ChannelSlot | null> {
  const key = { brand, channel, period_kind, period_start };

  // (a) Ensure the row exists. $setOnInsert only — never disturbs a live count.
  try {
    await ChannelSendCounter.updateOne(
      withBrand(brand, { channel, period_kind, period_start }),
      { $setOnInsert: { ...key, count: 0 } },
      { upsert: true },
    );
  } catch (err) {
    // A concurrent first-send won the unique index. The row exists now, which
    // is all step (a) was for; anything else is a real error.
    if ((err as { code?: number }).code !== 11000) throw err;
  }

  // (b) Conditional increment. No upsert → at-cap is a clean null, not E11000.
  const updated = await ChannelSendCounter.findOneAndUpdate(
    withBrand(brand, { channel, period_kind, period_start, count: { $lt: cap } }),
    { $inc: { count: 1 } },
    { returnDocument: 'after' },
  );
  return updated ? key : null;
}

/**
 * Refund slots consumed by a send that did not go out.
 *
 * Period-matched on purpose: a failure that lands after IST midnight refunds
 * the period the send was actually charged to, never today's legitimate
 * traffic. `count > 0` floors the decrement without a pipeline update.
 * Never throws — a failed refund must not mask the send failure that caused it.
 */
export async function releaseChannelSlots(slots: ChannelSlot[]): Promise<void> {
  for (const s of slots) {
    try {
      await ChannelSendCounter.updateOne(
        withBrand(s.brand, {
          channel: s.channel,
          period_kind: s.period_kind,
          period_start: s.period_start,
          count: { $gt: 0 },
        }),
        { $inc: { count: -1 } },
      );
    } catch (err) {
      log.warn(
        { ...s, err: (err as Error).message },
        'Channel slot refund failed — this period may over-report by one',
      );
    }
  }
}

export interface ChannelUsage {
  channel: string;
  daily?: { used: number; cap: number };
  weekly?: { used: number; cap: number };
}

/**
 * Current consumption for a channel, for operator surfaces (`/status`, digests).
 * Read-only; returns null when the channel is uncapped.
 */
export async function channelUsage(brand: string, channel: ChannelKind): Promise<ChannelUsage | null> {
  const caps = channelCapsFor(brand, channel);
  if (!caps) return null;

  const usage: ChannelUsage = { channel };
  if (caps.daily !== undefined) {
    usage.daily = { used: await readCount(brand, channel, 'day', startOfDayIST()), cap: caps.daily };
  }
  if (caps.weekly !== undefined) {
    usage.weekly = { used: await readCount(brand, channel, 'week', startOfWeekIST()), cap: caps.weekly };
  }
  return usage;
}

async function readCount(
  brand: string,
  channel: ChannelKind,
  period_kind: 'day' | 'week',
  period_start: Date,
): Promise<number> {
  const row = await ChannelSendCounter.findOne(
    withBrand(brand, { channel, period_kind, period_start }),
  ).lean();
  return row?.count ?? 0;
}
