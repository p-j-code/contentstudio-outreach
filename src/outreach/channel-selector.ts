/**
 * Channel selector — picks which channel to use for an outbound touch.
 *
 * Inputs: the lead, the strategy step's `channel_priority`, the channels already
 * used in the current sequence. Logic:
 *   1. Walk channel_priority in order.
 *   2. Skip channels the lead is not validated/contactable on
 *      (enrichment_data.channel_validation, set by channel_validator.ts).
 *   3. Skip channels whose adapter isn't wired yet (whatsapp/instagram throw in
 *      channels/registry.ts until you implement them; respect that).
 *   4. Skip channels already used (unless step.allow_repeat_channel).
 *   5. Among remaining candidates, prefer the one with the best historical
 *      first-reply rate from opener-variant aggregations (small win — falls back
 *      to first-in-priority if there's no signal yet).
 *
 * Returns a `ChannelHold` (never throws) when nothing fits right now — e.g. an
 * email-less lead validated only on WhatsApp, which isn't a live adapter until
 * A later. Caller should park/hold the touch, not treat it as a failure.
 */

import type { HydratedDocument, Types } from 'mongoose';
import type { LeadDoc } from '../db/models/lead.js';
import { OpenerVariant } from '../db/models/opener-variant.js';
import { Message } from '../db/models/message.js';
import { canSend } from '../platform-monitor/can-send.js';
import { getWhatsAppTemplateForAngle } from '../channels/whatsapp-templates.js';
import { platformMonitorConfig, primaryPhoneNumberId } from '../platform-monitor/config.js';
import { isPhoneSuppressed } from '../db/models/phone-suppression.js';
import { config } from '../config/loader.js';
import { isWithinCallWindow, type WorkingHoursLike } from '../engagement/account-selector.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('outreach:channel-selector');

export type ChannelKind = 'whatsapp' | 'instagram' | 'email' | 'voice';

type LeadHydrated = HydratedDocument<LeadDoc>;

export interface ChannelChoice {
  hold: false;
  channel: ChannelKind;
  reason: 'only_option' | 'best_reply_rate' | 'priority_default' | 'whatsapp_first';
  reply_rate_hint?: number;
}

/**
 * A first-class "nothing to send right now" outcome — NOT an error. Returned
 * when every priority channel is either unvalidated on this lead or validated
 * but not yet a live adapter (WhatsApp/voice land in a later; see the
 *). Callers must park the touch, never throw or treat this as a bug.
 */
export interface ChannelHold {
  hold: true;
  channel: null;
  /** 'awaiting_live_channel:<channel>' — the lead IS validated on that channel,
   *  it just isn't wired live yet (the graceful-degradation case). Any other
   *  value means no priority channel validated on this lead at all, or the
   *  only validated ones were already used this sequence. */
  reason: string;
}

export type ChannelSelection = ChannelChoice | ChannelHold;

interface SelectInput {
  lead: LeadHydrated;
  brand: string;
  priority: ChannelKind[];
  used: ChannelKind[];
  allowRepeat?: boolean;
  /** Which channel adapters are actually live in your env. Default: the ones
   *  `channels/registry.ts` doesn't throw on (email today). */
  liveAdapters?: ChannelKind[];
  /** Strategy angle for this step — used to resolve the WhatsApp template for
   *  the platform-state preflight (cold/template path). */
  whatsappAngle?: string;
  /** WA-first sequencing: when true (the default), a phone-validated
   *  lead (channels.whatsapp.number + channel_validation.phone_valid===true)
   *  whose WhatsApp survived every eligibility gate is preferred over email/IG.
   *  This is a preference layered ON TOP of eligibility — a held/suppressed/
   *  not-live WhatsApp simply never enters `eligible`, so selection falls
   *  through to the normal path (existing ChannelHold behaviour, no new failure
   *  mode). Set false to disable and use plain priority/reply-rate selection. */
  whatsappFirst?: boolean;
  /** Voice eligibility's call-time-window input — the SAME
   *  WorkingHoursLike shape voice-compliance.ts's pre-dial gate checks via
   *  isWithinCallWindow(). Real account resolution for voice is deferred to a
   *  later phase (touch-runner doesn't select a voice account yet); unset means
   *  "no restriction" (isWithinCallWindow(undefined) === true), matching every
   *  other channel's config-absent-means-permissive default. */
  voiceWorkingHours?: WorkingHoursLike;
}

const DEFAULT_LIVE: ChannelKind[] = ['email'];

/** True if the lead has DM'd us on Instagram in the last 24 hours AND we have
 *  their IGSID stored. Both conditions are necessary: the window is Meta's
 *  hard send constraint, the IGSID is our routing constraint. */
async function isInInstagramWindow(
  leadId: Types.ObjectId,
  channels: { instagram?: { igsid?: string } } | undefined,
): Promise<boolean> {
  if (!channels?.instagram?.igsid) return false;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const inbound = await Message.findOne({
    lead_id: leadId,
    channel: 'instagram',
    direction: 'inbound',
    createdAt: { $gt: since },
  })
    .select('_id')
    .lean();
  return Boolean(inbound);
}

/** True if the lead has WhatsApp-messaged us in the last 24h (the customer-
 *  service window). Outside it, the only legal WA send is an approved template. */
async function isInWhatsAppWindow(leadId: Types.ObjectId): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const inbound = await Message.findOne({
    lead_id: leadId,
    channel: 'whatsapp',
    direction: 'inbound',
    createdAt: { $gt: since },
  })
    .select('_id')
    .lean();
  return Boolean(inbound);
}

/**
 * Platform-state preflight for a COLD WhatsApp touch (template path). Returns a
 * skip reason when local state says the send would be refused by Meta
 * (template not approved, number RED, restriction, tier cap) — so the selector
 * degrades to the next channel instead of failing at send time. Returns null
 * (do not skip) when the monitor is disabled, the lead is inside the 24h
 * window (freeform reply, handled at the adapter), or we lack enough context
 * to evaluate (never block on missing config).
 */
async function whatsAppPlatformSkipReason(
  lead: LeadHydrated,
  angle: string | undefined,
  waNumber: string | undefined,
): Promise<string | null> {
  if (!platformMonitorConfig().enabled) return null;
  // In-window → freeform reply path; the adapter backstop gates that, not the
  // cold-outreach selector.
  const inWindow = await isInWhatsAppWindow(lead._id as Types.ObjectId);
  if (inWindow) return null;

  const spec = angle ? getWhatsAppTemplateForAngle(angle) : null;
  const phoneNumberId = primaryPhoneNumberId();
  if (!spec || !phoneNumberId || !waNumber) return null; // not enough context to judge

  const gate = await canSend({
    template: spec.name,
    language: spec.language,
    phoneNumberId,
    recipient: waNumber,
  });
  return gate.allow ? null : (gate.reason ?? 'platform_denied');
}

/**
 * True when the lead has at least one CONFIRMED-sent outbound touch on a
 * channel other than voice that has not yet drawn an inbound reply — voice's
 * `selector_policy.requires_prior_non_response` gate. Mirrors
 * isInWhatsAppWindow/isInInstagramWindow's shape: one indexed lookup for the
 * most recent qualifying outbound, one for a reply after it. `approval.status
 * === 'sent'` matches the SAME "only a confirmed dispatch counts" rule
 * established for bandit/reply crediting — a still-pending or
 * failed draft must not count as a real prior touch.
 */
async function hasPriorNonResponseTouch(leadId: Types.ObjectId): Promise<boolean> {
  const lastOutbound = await Message.findOne({
    lead_id: leadId,
    direction: 'outbound',
    channel: { $ne: 'voice' },
    'approval.status': 'sent',
  })
    .sort({ createdAt: -1 })
    .select('createdAt')
    .lean();
  if (!lastOutbound) return false;
  const repliedSince = await Message.findOne({
    lead_id: leadId,
    direction: 'inbound',
    createdAt: { $gt: lastOutbound.createdAt as Date },
  })
    .select('_id')
    .lean();
  return !repliedSince;
}

export async function selectOutreachChannel(opts: SelectInput): Promise<ChannelSelection> {
  const live = new Set(opts.liveAdapters ?? DEFAULT_LIVE);
  const used = new Set(opts.used);

  const validation = (opts.lead.enrichment_data as
    | { channel_validation?: { phone_valid?: boolean; website_status?: string; email_valid?: boolean; ig_present?: boolean } }
    | undefined)?.channel_validation;
  const channels = (opts.lead.channels ?? {}) as {
    whatsapp?: { number?: string; verified?: boolean; opted_in?: boolean };
    instagram?: { handle?: string; igsid?: string };
    email?: { address?: string; verified?: boolean; unsubscribed?: boolean };
  };

  const validatedOn = (c: ChannelKind): boolean => {
    if (c === 'email')
      return (
        Boolean(channels.email?.address) &&
        (validation?.email_valid ?? true) &&
        channels.email?.verified !== false &&
        channels.email?.unsubscribed !== true
      );
    if (c === 'whatsapp')
      return (
        Boolean(channels.whatsapp?.number) &&
        (validation?.phone_valid ?? true) &&
        // NOT gated on `opted_in`. This gate used to hold WhatsApp whenever
        // opted_in was explicitly false, and discovery.ts stamps exactly that on
        // EVERY discovered lead by construction — so WhatsApp, the first rung of
        // the channel ladder and the highest-read channel for Indian retail, was
        // unreachable for the entire discovered book while looking merely
        // "not selected".
        //
        // Consent is still enforced, one layer down and at the right grain:
        // whatsapp-adapter.ts's canSend() applies the opt-in requirement to
        // FREE-FORM sends only. A cold first touch is an approved WABA template,
        // which is legal without a prior reply and is the only way to reach a
        // lead who has not yet opted in; once they reply, orchestrator.ts flips
        // opted_in true and free-form unlocks. Gating here as well meant the
        // template path could never be taken at all.
        //
        // `verified` stays: that is "this number is wrong", not "they didn't
        // agree". Suppression is enforced separately below (isPhoneSuppressed).
        channels.whatsapp?.verified !== false
      );
    if (c === 'instagram') return Boolean(channels.instagram?.handle) && (validation?.ig_present ?? true);
    if (c === 'voice')
      // Voice dials the SAME phone number WhatsApp uses (there is no separate
      // channels.voice block on Lead — voice-runner.ts reads channels.whatsapp.number
      // too) — so "validated phone" is the identical signal WhatsApp's case checks,
      // minus the opted_in/verified WA-specific flags voice has no analogue for.
      return Boolean(channels.whatsapp?.number) && (validation?.phone_valid ?? true);
    return false;
  };

  const eligible: ChannelKind[] = [];
  // Set when a WhatsApp candidate is skipped specifically because the number
  // is globally phone-suppressed — lets the eligible-length===0 branch
  // below report a precise hold reason instead of the generic fallback.
  let whatsappSuppressed = false;
  // Set when a voice candidate is skipped selector gate (below
  // the generic live/validated/used checks) — threaded into holdReason() so a
  // voice-only hold reports WHY, not just the generic no_validated_channel.
  let voiceHoldReason: string | undefined;
  for (const c of opts.priority) {
    if (!live.has(c)) continue;
    if (!validatedOn(c)) continue;
    if (used.has(c) && !opts.allowRepeat) continue;
    // Instagram has a stricter eligibility rule: the lead must have DM'd us
    // in the last 24h AND we must have their IGSID. Outside that window
    // there is no way to send, full stop — no template path like WhatsApp.
    if (c === 'instagram') {
      // Permanent block: lead blocked our IG page (Meta code 10903). Written by
      // markIgBlocked in instagram-adapter.ts. Check before the window query — a
      // blocked lead will never DM us back, so the window check would always be
      // false anyway; this guard is immediate and cheaper.
      const signals = opts.lead.signals as { ig_blocked?: boolean } | undefined;
      if (signals?.ig_blocked === true) {
        log.info(
          { lead_id: String(opts.lead._id), handle: channels.instagram?.handle },
          'Skipping instagram — ig_blocked signal set (Meta 10903)',
        );
        continue;
      }
      const inWindow = await isInInstagramWindow(opts.lead._id as Types.ObjectId, channels);
      if (!inWindow) {
        log.debug(
          { lead_id: String(opts.lead._id), handle: channels.instagram?.handle },
          'Skipping instagram — outside 24h window or no IGSID',
        );
        continue;
      }
    }
    // WhatsApp: ask local platform-state for permission before offering this
    // channel (cold/template path). On deny, skip → selector falls to the next
    // channel (e.g. email). Mirrors the IG window skip above.
    if (c === 'whatsapp') {
      const waNumber = channels.whatsapp?.number;
      // Global phone suppression (opt-out or admin-suppressed) — checked
      // unconditionally (not gated on platformMonitorConfig().enabled like the
      // preflight below) so a suppressed number is held in every env. Mirrors
      // the dispatch-time check in orchestrator.ts's recipientForChannel.
      if (waNumber && (await isPhoneSuppressed(waNumber))) {
        whatsappSuppressed = true;
        log.info(
          { lead_id: String(opts.lead._id), number: waNumber },
          'Skipping whatsapp — number is globally phone-suppressed',
        );
        continue;
      }
      const skip = await whatsAppPlatformSkipReason(opts.lead, opts.whatsappAngle, waNumber);
      if (skip) {
        log.info(
          { lead_id: String(opts.lead._id), reason: skip },
          'Skipping whatsapp — platform-state preflight denied; degrading to next channel',
        );
        continue;
      }
    }
    // Voice: gated ENTIRELY behind selector_enabled — when
    // false (every default env), this whole block is a no-op (voice can only
    // reach here at all if a caller also put it in liveAdapters, which no
    // shipped caller does yet — touch-runner integration is a later phase).
    // Cheapest-first, mirroring the WA preflight order above: config gate →
    // deal-weight floor → prior-non-response (DB) → call-window (in-memory).
    if (c === 'voice') {
      const voiceCfg = config().agent.outreach?.voice;
      if (!(voiceCfg?.selector_enabled ?? false)) {
        voiceHoldReason = 'selector_disabled';
        log.debug({ lead_id: String(opts.lead._id) }, 'Skipping voice — selector_enabled is false');
        continue;
      }
      const policy = voiceCfg?.selector_policy;
      const minDealWeight = policy?.min_deal_weight ?? 0;
      const dealWeight = opts.lead.deal_weight ?? 0;
      if (dealWeight < minDealWeight) {
        voiceHoldReason = 'below_min_deal_weight';
        log.debug(
          { lead_id: String(opts.lead._id), dealWeight, minDealWeight },
          'Skipping voice — below selector_policy.min_deal_weight',
        );
        continue;
      }
      const requiresPriorNonResponse = policy?.requires_prior_non_response ?? true;
      if (requiresPriorNonResponse && !(await hasPriorNonResponseTouch(opts.lead._id as Types.ObjectId))) {
        voiceHoldReason = 'no_prior_non_response';
        log.debug({ lead_id: String(opts.lead._id) }, 'Skipping voice — no prior non-response touch on another channel');
        continue;
      }
      if (!isWithinCallWindow(opts.voiceWorkingHours)) {
        voiceHoldReason = 'outside_call_window';
        log.debug({ lead_id: String(opts.lead._id) }, 'Skipping voice — outside call-time window');
        continue;
      }
    }
    eligible.push(c);
  }
  if (eligible.length === 0) {
    const reason = holdReason(opts.priority, validatedOn, live, used, opts.allowRepeat, whatsappSuppressed, voiceHoldReason);
    log.info(
      { lead_id: String(opts.lead._id), priority: opts.priority, reason },
      'No channel selected — holding touch (not an error)',
    );
    return { hold: true, channel: null, reason };
  }
  // WA-first: a phone-validated lead is preferentially sequenced onto
  // WhatsApp — the channel that actually matches the phone numbers discovery
  // gives us. Requires a STRICT phone_valid===true (not the lenient
  // `?? true` eligibility default), so a lead with no validation signal falls
  // through to the reply-rate tie-break unchanged. WhatsApp still had to clear
  // every eligibility gate to be in `eligible`; if it was held/suppressed/not
  // live it isn't here and we degrade to email exactly as before.
  const whatsappFirst = opts.whatsappFirst ?? true;
  if (
    whatsappFirst &&
    validation?.phone_valid === true &&
    Boolean(channels.whatsapp?.number) &&
    eligible.includes('whatsapp')
  ) {
    log.info(
      { lead_id: String(opts.lead._id), eligible },
      'WA-first: phone-validated lead → whatsapp preferred over email',
    );
    return { hold: false, channel: 'whatsapp', reason: 'whatsapp_first' };
  }

  if (eligible.length === 1) {
    return { hold: false, channel: eligible[0]!, reason: 'only_option' };
  }

  // Tie-break by historical first-reply rate aggregated across opener variants.
  // OpenerVariant is brand-scoped — aggregations aren't covered by
  // attachBrandGuard's find-only pre-hook, so this $match must carry brand
  // explicitly or the rate pools every brand's reply data.
  const stats = await OpenerVariant.aggregate<{ _id: string; replies: number; sent: number }>([
    { $match: { brand: opts.brand, channel: { $in: eligible }, sent_count: { $gt: 0 } } },
    {
      $group: {
        _id: '$channel',
        replies: { $sum: '$replies_7d' },
        sent: { $sum: '$sent_count' },
      },
    },
  ]);
  const rateByChannel = new Map<string, number>();
  for (const s of stats) {
    if (s.sent > 0) rateByChannel.set(s._id, s.replies / s.sent);
  }
  let best = eligible[0]!;
  let bestRate = rateByChannel.get(best) ?? -1;
  for (const c of eligible.slice(1)) {
    const r = rateByChannel.get(c) ?? -1;
    if (r > bestRate) {
      best = c;
      bestRate = r;
    }
  }
  log.info({ eligible, picked: best, hint: bestRate }, 'Channel selected');
  return {
    hold: false,
    channel: best,
    reason: bestRate >= 0 ? 'best_reply_rate' : 'priority_default',
    ...(bestRate >= 0 && { reply_rate_hint: Math.round(bestRate * 1000) / 1000 }),
  };
}

/**
 * Classify why nothing was eligible, so callers/logs can tell "wait for a
 * future wave's channel" apart from "this lead has no usable channel data".
 * Pure — no I/O.
 */
function holdReason(
  priority: ChannelKind[],
  validatedOn: (c: ChannelKind) => boolean,
  live: Set<ChannelKind>,
  used: Set<ChannelKind>,
  allowRepeat: boolean | undefined,
  whatsappSuppressed: boolean,
  voiceHoldReason?: string,
): string {
  // Most specific reason first: a globally-suppressed number is a stronger
  // signal than "not validated"/"not live" — surface it distinctly so callers
  // (and tests) can tell it apart from the generic no-channel-data case.
  if (whatsappSuppressed) return 'phone_suppressed:whatsapp';
  // Voice: the eligibility loop skipped voice for a reason more
  // specific than "not validated"/"not live" (selector disabled, below the
  // deal-weight floor, no prior non-response touch, or outside the call
  // window) — surface it distinctly, same treatment as whatsappSuppressed.
  if (voiceHoldReason) return `voice_ineligible:${voiceHoldReason}`;
  const awaitingLive = priority.find((c) => validatedOn(c) && !live.has(c));
  if (awaitingLive) return `awaiting_live_channel:${awaitingLive}`;
  const exhausted = priority.find((c) => validatedOn(c) && live.has(c) && used.has(c) && !allowRepeat);
  if (exhausted) return 'channel_exhausted';
  return 'no_validated_channel';
}
