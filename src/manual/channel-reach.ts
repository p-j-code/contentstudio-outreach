/**
 * Per-channel reachability — "which doors does this baker actually have, and
 * which ones have we already knocked on?"
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 * Everything about a lead's channels was scattered across four places that
 * never met: the identifiers on `lead.channels`, the suppression flags beside
 * them, the touch history in `Message`, and the ownership rules in
 * `outreach_control`. So the questions an operator asks constantly —
 *
 *   "have I tried them on Instagram?"        "did they ever reply on email?"
 *   "how long since anyone contacted them?"  "can the agent send this, or is it mine?"
 *
 * — had no single answer anywhere, and the channel dropdown on the log-touch
 * form was happy to let you record a WhatsApp message to a lead with no number.
 *
 * This module is the join. One call returns, per channel: the identifier, why it
 * is unusable if it is, who owns it, whether the agent could send on it unattended,
 * and the real touch/reply history from the timeline.
 *
 * ── Where the numbers come from ────────────────────────────────────────────
 * Touch and reply counts are aggregated from `Message` on demand rather than
 * denormalised onto the lead. That is a deliberate trade of a little read cost
 * for correctness: manual touches, agent touches, inbound replies and
 * marked-sent-by-hand drafts all already land in `Message`, so an aggregate is
 * true by construction, whereas a counter would need every one of those writers
 * to remember to increment it — and the one that forgets is exactly the manual
 * path this whole feature exists to make visible.
 *
 * A touch is an OUTBOUND message that actually went (`approval.status: 'sent'`).
 * A pending draft is not a touch; counting it would report outreach that never
 * happened and stop the ladder ever escalating.
 */

import { Types } from 'mongoose';
import { Message } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { isPhoneSuppressed } from '../db/models/phone-suppression.js';
import { isEmailSuppressed } from '../db/models/email-suppression.js';
import { resolveChannelPolicy, type ChannelPolicy } from './ownership-state.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('manual:channel-reach');

/**
 * The channels reachability has an opinion about.
 *
 * `call` and `voice` are separate rungs sharing one phone number: `call` is the
 * operator picking up the phone, `voice` is the agent's AI voice agent. They have
 * different owners, different costs and different failure modes, and collapsing
 * them would make "The agent may not cold-call my leads, but I will" impossible to
 * express — which is the most common rule anyone actually has about phones.
 *
 * `meeting` / `walk_in` / `linkedin` / `other` are loggable touches but not
 * reachability: there is no identifier to hold and nothing to escalate to.
 */
export const REACH_CHANNELS = ['whatsapp', 'instagram', 'email', 'call', 'voice', 'sms'] as const;
export type ReachChannel = (typeof REACH_CHANNELS)[number];

/** Channels the agent has a working adapter for. `call` is never here — a human
 *  phone call has no adapter and never will (see MANUAL_TOUCH_CHANNELS). */
const ADAPTER_CHANNELS = new Set<ReachChannel>(['whatsapp', 'instagram', 'email', 'voice', 'sms']);

export interface ChannelReach {
  channel: ReachChannel;
  /** The number / handle / address, redaction-free (this is an operator console). */
  identifier: string | null;
  /** False when there is nothing to reach them on — no number, no handle, no
   *  address. The single most useful field: it is why "try Instagram" is not
   *  always an option. */
  available: boolean;
  /** Set when an identifier EXISTS but must not be used, with the reason:
   *  'unsubscribed' | 'hard_bounce' | 'suppressed' | 'do_not_call' |
   *  'policy_off' | 'needs_inbound_first'. Distinct from `available: false` —
   *  "they asked us to stop" and "we never found an address" look identical in
   *  a boolean and demand opposite responses. */
  blocked_reason: string | null;
  /** Who may act on this channel for this lead. */
  policy: ChannelPolicy;
  /** True when the agent could send here unattended right now: adapter exists, policy
   *  is 'agent', nothing blocks it. What the escalation ladder consults. */
  agent_can_send: boolean;
  /** Outbound messages that actually went out on this channel. */
  touches: number;
  /** Inbound messages received on it. The only real evidence a channel WORKS. */
  replies: number;
  last_touch_at: string | null;
  last_reply_at: string | null;
  /** Whole days since the last outbound touch here. Null = never touched. */
  silent_days: number | null;
}

export interface LeadReach {
  lead_id: string;
  business_name: string | null;
  channels: ChannelReach[];
  /** Channel of the most recent outbound touch on any channel — what the ladder
   *  treats as "the one we're currently on" absent an explicit `current_channel`. */
  active_channel: ReachChannel | null;
  /** Days since the last outbound touch on ANY channel. Null = never touched. */
  silent_days: number | null;
  /** Days since their last inbound on any channel. Null = they have never
   *  replied, which is a different and much worse state than "replied a while
   *  ago" — the ladder treats them differently. */
  days_since_reply: number | null;
  /** True when they have replied on at least one channel, ever. */
  ever_replied: boolean;
  preferred_channel: string | null;
  best_time: string | null;
}

interface LeadLike {
  _id: unknown;
  business_name?: string;
  channels?: {
    whatsapp?: { number?: string; opted_in?: boolean };
    instagram?: { handle?: string; igsid?: string };
    email?: { address?: string; verified?: boolean; unsubscribed?: boolean };
    website?: string;
  };
  outreach_control?: Record<string, unknown> | null;
}

const DAY_MS = 86_400_000;

function wholeDaysSince(d: Date | null | undefined, now: Date): number | null {
  if (!d) return null;
  return Math.floor((now.getTime() - new Date(d).getTime()) / DAY_MS);
}

interface ChannelAgg {
  touches: number;
  replies: number;
  last_touch_at: Date | null;
  last_reply_at: Date | null;
}

/**
 * Fold a lead's whole message history into per-channel counters in one pass.
 *
 * One aggregation, grouped by (channel, direction), rather than a query per
 * channel: six round trips per lead would make the console's per-lead panel and
 * the ladder sweep both quadratic in channel count for no benefit.
 */
async function aggregateByChannel(brand: string, leadId: Types.ObjectId): Promise<Map<string, ChannelAgg>> {
  const rows = await Message.aggregate<{
    _id: { channel: string; direction: string };
    n: number;
    last: Date;
  }>([
    {
      $match: withBrand(brand, {
        lead_id: leadId,
        $or: [
          // Outbound only counts once it actually left. A pending draft is not
          // a touch — see the file header.
          { direction: 'outbound', 'approval.status': 'sent' },
          { direction: 'inbound' },
        ],
      }),
    },
    {
      $group: {
        _id: { channel: '$channel', direction: '$direction' },
        n: { $sum: 1 },
        // `sent_at` is the truth for outbound (a manual touch backdated to when
        // the call actually happened), `createdAt` the fallback for inbound.
        last: { $max: { $ifNull: ['$sent_at', '$createdAt'] } },
      },
    },
  ]);

  const out = new Map<string, ChannelAgg>();
  for (const row of rows) {
    const key = row._id.channel;
    const cur = out.get(key) ?? { touches: 0, replies: 0, last_touch_at: null, last_reply_at: null };
    if (row._id.direction === 'outbound') {
      cur.touches += row.n;
      cur.last_touch_at = row.last ?? null;
    } else {
      cur.replies += row.n;
      cur.last_reply_at = row.last ?? null;
    }
    out.set(key, cur);
  }
  return out;
}

/**
 * Resolve the identifier and any hard block for one channel.
 *
 * Ordering matters: an explicit `'off'` policy is reported ahead of a
 * suppression flag, because "I told the system never to DM this lead" is a
 * decision the operator made and should see reflected back, whereas a
 * suppression is a fact about the recipient. Both stop the send.
 */
async function resolveOne(
  channel: ReachChannel,
  lead: LeadLike,
  policy: ChannelPolicy,
  doNotCall: boolean,
): Promise<{ identifier: string | null; blocked: string | null }> {
  const ch = lead.channels ?? {};
  const off = policy === 'off' ? 'policy_off' : null;

  switch (channel) {
    case 'whatsapp':
    case 'sms':
    case 'call':
    case 'voice': {
      const number = ch.whatsapp?.number?.trim() || null;
      if (!number) return { identifier: null, blocked: null };
      if (off) return { identifier: number, blocked: off };
      // A phone request to stop covers every voice rung — the AI agent calling
      // instead of the operator is not a loophole in "don't phone me".
      if (doNotCall && (channel === 'call' || channel === 'voice')) {
        return { identifier: number, blocked: 'do_not_call' };
      }
      if (await isPhoneSuppressed(number)) return { identifier: number, blocked: 'suppressed' };
      return { identifier: number, blocked: null };
    }
    case 'instagram': {
      const handle = ch.instagram?.handle?.trim() || null;
      if (!handle) return { identifier: null, blocked: null };
      if (off) return { identifier: handle, blocked: off };
      // The @handle alone cannot be DM'd through the Graph API — an IGSID only
      // exists once they have messaged us first. Surfacing this as its own
      // reason is the difference between "try Instagram" being an actionable
      // suggestion for the OPERATOR (who can DM from the app) and a rung the
      // agent will silently fail on.
      if (!ch.instagram?.igsid) return { identifier: handle, blocked: 'needs_inbound_first' };
      return { identifier: handle, blocked: null };
    }
    case 'email': {
      const address = ch.email?.address?.trim() || null;
      if (!address) return { identifier: null, blocked: null };
      if (off) return { identifier: address, blocked: off };
      if (ch.email?.verified === false) return { identifier: address, blocked: 'hard_bounce' };
      if (ch.email?.unsubscribed === true) return { identifier: address, blocked: 'unsubscribed' };
      if (await isEmailSuppressed(address.toLowerCase())) return { identifier: address, blocked: 'suppressed' };
      return { identifier: address, blocked: null };
    }
    default:
      return { identifier: null, blocked: null };
  }
}

/**
 * Build the full reachability picture for one lead.
 *
 * Never throws: a suppression-list lookup that fails is reported as "not
 * blocked" rather than taking down the console panel, because the actual send
 * paths re-check suppression anyway (guardedEmailRecipient, guardSend). This is
 * a VIEW — it must be robust, and it is never the last line of defence.
 */
export async function leadReach(brand: string, leadIdRaw: string, now = new Date()): Promise<LeadReach | null> {
  if (!Types.ObjectId.isValid(leadIdRaw)) return null;
  const leadId = new Types.ObjectId(leadIdRaw);

  const lead = (await Lead.findOne(withBrand(brand, { _id: leadId, deleted_at: null }))
    .select('business_name channels outreach_control')
    .lean()) as LeadLike | null;
  if (!lead) return null;

  const agg = await aggregateByChannel(brand, leadId).catch((err: Error) => {
    log.warn({ err: err.message, lead_id: leadIdRaw }, 'Channel aggregation failed — reporting zero history');
    return new Map<string, ChannelAgg>();
  });

  const control = (lead.outreach_control ?? {}) as {
    preferences?: { preferred_channel?: string; best_time?: string; do_not_call?: boolean };
  };
  const doNotCall = control.preferences?.do_not_call === true;

  const channels: ChannelReach[] = [];
  for (const channel of REACH_CHANNELS) {
    const policy = resolveChannelPolicy(lead as never, channel);
    const { identifier, blocked } = await resolveOne(channel, lead, policy, doNotCall).catch(() => ({
      identifier: null,
      blocked: null,
    }));

    const stats = agg.get(channel) ?? { touches: 0, replies: 0, last_touch_at: null, last_reply_at: null };
    // A human phone call is logged as `call`; the AI voice agent writes `voice`.
    // Neither should claim the other's history, so they stay separate here too.

    channels.push({
      channel,
      identifier,
      available: Boolean(identifier),
      blocked_reason: blocked,
      policy,
      agent_can_send:
        Boolean(identifier) && !blocked && policy === 'agent' && ADAPTER_CHANNELS.has(channel),
      touches: stats.touches,
      replies: stats.replies,
      last_touch_at: stats.last_touch_at ? new Date(stats.last_touch_at).toISOString() : null,
      last_reply_at: stats.last_reply_at ? new Date(stats.last_reply_at).toISOString() : null,
      silent_days: wholeDaysSince(stats.last_touch_at, now),
    });
  }

  // "Active" = most recent outbound anywhere, including channels with no
  // reachability entry (a meeting, a walk-in). Those still reset the clock: you
  // did contact them, and the ladder must not treat that as silence.
  let activeChannel: ReachChannel | null = null;
  let lastTouch: Date | null = null;
  let lastReply: Date | null = null;
  for (const [key, stats] of agg.entries()) {
    if (stats.last_touch_at && (!lastTouch || stats.last_touch_at > lastTouch)) {
      lastTouch = stats.last_touch_at;
      activeChannel = (REACH_CHANNELS as readonly string[]).includes(key) ? (key as ReachChannel) : activeChannel;
    }
    if (stats.last_reply_at && (!lastReply || stats.last_reply_at > lastReply)) lastReply = stats.last_reply_at;
  }

  return {
    lead_id: leadIdRaw,
    business_name: lead.business_name ?? null,
    channels,
    active_channel: activeChannel,
    silent_days: wholeDaysSince(lastTouch, now),
    days_since_reply: wholeDaysSince(lastReply, now),
    ever_replied: Boolean(lastReply),
    preferred_channel: control.preferences?.preferred_channel ?? null,
    best_time: control.preferences?.best_time ?? null,
  };
}

export interface ChannelStat {
  channel: string;
  touches: number;
  replies: number;
  /** Replies ÷ touches, as a percentage, rounded. Null when nothing was sent —
   *  0% and "never tried" are very different and must not render the same. */
  reply_rate: number | null;
  /** Distinct leads touched on this channel in the window. */
  leads: number;
  /** How many of those touches you logged by hand vs. the agent dispatched. The
   *  number that answers "what is this system actually doing for me". */
  manual_touches: number;
  agent_touches: number;
}

/**
 * Brand-level per-channel rollup for the dashboard.
 *
 * `days` windows on the SEND time, not on document creation: a manual touch
 * backdated to yesterday's call belongs in yesterday's numbers, and using
 * createdAt would credit it to the day the operator got round to typing it up.
 */
export async function channelStats(brand: string, days = 30, now = new Date()): Promise<ChannelStat[]> {
  const since = new Date(now.getTime() - Math.max(1, days) * DAY_MS);

  const rows = await Message.aggregate<{
    _id: string;
    touches: number;
    replies: number;
    manual: number;
    leads: string[];
  }>([
    {
      $match: withBrand(brand, {
        $or: [
          { direction: 'outbound', 'approval.status': 'sent', sent_at: { $gte: since } },
          { direction: 'inbound', createdAt: { $gte: since } },
        ],
      }),
    },
    {
      $group: {
        _id: '$channel',
        touches: { $sum: { $cond: [{ $eq: ['$direction', 'outbound'] }, 1, 0] } },
        replies: { $sum: { $cond: [{ $eq: ['$direction', 'inbound'] }, 1, 0] } },
        manual: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ['$direction', 'outbound'] }, { $eq: ['$source', 'manual'] }] },
              1,
              0,
            ],
          },
        },
        leads: { $addToSet: '$lead_id' },
      },
    },
    { $sort: { touches: -1 } },
  ]);

  return rows.map((r) => ({
    channel: r._id ?? 'unknown',
    touches: r.touches,
    replies: r.replies,
    reply_rate: r.touches > 0 ? Math.round((r.replies / r.touches) * 100) : null,
    leads: r.leads?.length ?? 0,
    manual_touches: r.manual,
    agent_touches: Math.max(0, r.touches - r.manual),
  }));
}
