/**
 * Whitelist + shadow_mode guards for channel adapters.
 *
 * Every channel adapter calls guardSend() before any actual dispatch.
 * The guard enforces:
 *   1. Whitelist (non-prod envs only) — refuse if recipient not whitelisted
 *   2. Shadow mode — refuse and push draft to Telegram for manual sending
 *   3. Dry-run mode — refuse and log
 *
 * Returns { allowed: true } if the adapter should proceed,
 * or { allowed: false, reason } if blocked. In the blocked case,
 * the guard has already done the right thing (logged, alerted, queued
 * for manual send) — adapter should just return early.
 */

import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { isDryRun, logDryRun } from './dry-run.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { sanitizeFenceBody } from '../telegram/escape.js';
import { isHalted } from './halt-flag.js';
import type { ChannelKind, OutboundMessage } from './types.js';

const log = createLogger('guard');

// the whitelist-block alert used to name only the fixture
// filename, leaving the operator to open it and hunt for the right key. Maps
// each channel to its config/whitelist/contacts.<env>.yaml key so the alert
// can point at the exact field to edit. Applies to all 5 channels, not just
// the sms addition this phase brings — see isContactAllowed's switch (loader.ts).
const WHITELIST_KEY_BY_CHANNEL: Record<string, string> = {
  whatsapp: 'whatsapp_numbers',
  instagram: 'instagram_handles',
  email: 'email_addresses',
  voice: 'voice_numbers',
  sms: 'sms_numbers',
};

// ============================================================
// per-channel shadow resolution (canary email-autonomous-send).
//
// Legacy behaviour was a single global `shadow_mode` boolean that shadowed EVERY
// channel. Canary needs EMAIL to really send while WhatsApp/IG stay in shadow, so
// the shadow gate is now resolved per (brand, channel). A channel is "autonomous"
// when its `outreach.<channel>.shadow_in_nonprod` is EXPLICITLY false — today only
// email, set in the canary overlay. This lever is non-prod only (prod always
// really sends), and it leaves staging/beta/prod/local byte-identical: none of
// them mark any channel autonomous, so `isChannelHeldInShadow` collapses to the
// exact original `isShadowMode()` check.
//
// The SAME mechanism covers `voice`: the canary overlay
// documents (but does not flip) `outreach.voice.shadow_in_nonprod: false` as the
// go-live lever for real dialing — see the overlay file's comment block for the
// preconditions (compliance gates + human transcript review) before
// anyone flips it.
// ============================================================

/** The channel's per-channel `shadow_in_nonprod` flag, read through the brand
 *  view so a brand overlay could scope it. undefined = not configured. */
function channelShadowInNonprod(brand: string, channel: ChannelKind): boolean | undefined {
  const outreach = config().forBrand(brand).agent.outreach;
  if (channel === 'email') return outreach?.email?.shadow_in_nonprod;
  if (channel === 'whatsapp') return outreach?.whatsapp?.shadow_in_nonprod;
  if (channel === 'instagram') return outreach?.instagram?.shadow_in_nonprod;
  // voice joins the same per-channel carve-out. Unset/true
  // (every shipped overlay today) keeps voice in shadow; only an explicit
  // `false` (canary-only, not flipped by this phase) makes it autonomous.
  if (channel === 'voice') return outreach?.voice?.shadow_in_nonprod;
  // sms joins the same carve-out. Unset/true (every shipped
  // overlay today) keeps sms in shadow; only an explicit `false` makes it
  // autonomous.
  if (channel === 'sms') return outreach?.sms?.shadow_in_nonprod;
  return undefined;
}

/** A channel is autonomous-send-enabled when its shadow_in_nonprod is EXPLICITLY
 *  false. Unknown channels are never autonomous (fail-safe → held in shadow). */
function channelAutonomousEnabled(brand: string, channel: ChannelKind): boolean {
  return channelShadowInNonprod(brand, channel) === false;
}

/** True when SOME channel has been explicitly opted into autonomous send. When
 *  this holds in a non-prod env, the NON-autonomous channels are held in shadow
 *  so autonomy is strictly opt-in per channel (email-only in canary). */
function perChannelAutonomyActive(brand: string): boolean {
  return (
    channelAutonomousEnabled(brand, 'email') ||
    channelAutonomousEnabled(brand, 'whatsapp') ||
    channelAutonomousEnabled(brand, 'instagram') ||
    channelAutonomousEnabled(brand, 'voice') ||
    channelAutonomousEnabled(brand, 'sms')
  );
}

/**
 * Whether this (brand, channel) is held in shadow at the send chokepoint.
 *   - Brand global shadow_mode shadows EVERY channel (legacy all-channels kill),
 *     EXCEPT one explicitly opted into autonomous send.
 *   - When global shadow is lifted but some channel is autonomous (canary email),
 *     the non-autonomous channels are still held in shadow — defense so autonomous
 *     real-send is strictly the opted-in channel(s) and nothing else.
 *   - Otherwise (nothing autonomous, or prod) → not shadowed here: byte-identical
 *     to the original `isShadowMode()` gate.
 */
export function isChannelHeldInShadow(brand: string, channel: ChannelKind): boolean {
  const view = config().forBrand(brand);
  if (view.isShadowMode()) {
    return !channelAutonomousEnabled(brand, channel);
  }
  if (env().AGENT_ENV !== 'prod' && perChannelAutonomyActive(brand)) {
    return !channelAutonomousEnabled(brand, channel);
  }
  return false;
}

export type GuardResult =
  | { allowed: true }
  | { allowed: false; reason: 'dry_run' | 'halted' | 'whitelist_block' | 'shadow_mode' };

export async function guardSend(
  adapterName: string,
  channel: ChannelKind,
  msg: OutboundMessage
): Promise<GuardResult> {
  const e = env();

  // Brand of the originating draft. Drives which brand's flags the
  // shadow + pause gates resolve, so brands can sit at different rollout stages.
  // Absent (legacy/single-brand senders) → defaultBrand(): byte-identical to pre-35.
  const brand = msg.metadata.brand ?? defaultBrand();

  // 1. Dry-run — short-circuit.
  // Dry-run is an ENVIRONMENT switch ("this whole env never really sends"), not a
  // per-brand rollout stage, so it stays env-global (env().DRY_RUN). The testable
  // per-brand rollout levers are shadow_mode + pause (gates 2 and 4 below).
  if (isDryRun()) {
    logDryRun(adapterName, msg);
    return { allowed: false, reason: 'dry_run' };
  }

  // 2. Halt flag (persisted kill switch: paused / forced_shadow) — per brand.
  // isHalted(brand) blocks if the GLOBAL halt is set (all-brands kill switch) OR
  // this brand's own halt is set. So brand A can be paused while brand B sends,
  // and a global pause still halts everyone.
  if (await isHalted(brand)) {
    log.warn(
      { channel, to: msg.to, lead: msg.metadata.lead_id, brand },
      'HALT: dispatch blocked by persisted halt flag (paused or forced_shadow)',
    );
    return { allowed: false, reason: 'halted' };
  }

  // 3. Whitelist for non-prod envs.
  // The whitelist is a non-prod, per-ENV safety net (the shared env floor), not a
  // per-brand rollout stage — same reasoning as dry-run. `brand` is threaded
  // through the call so it CAN become brand-aware later, but matching defaults to
  // the shared env whitelist today (no per-brand whitelist file machinery).
  if (e.AGENT_ENV !== 'prod') {
    // channel is ChannelKind (= `string`); isContactAllowed keeps
    // its narrow whatsapp/instagram/email/voice/sms switch (a safety-floor,
    // don't-touch surface). Cast at the boundary — an unknown channel matches
    // no switch case and returns undefined → falsy → blocked, the correct
    // fail-safe.
    const allowed = config().isContactAllowed(
      channel as 'whatsapp' | 'instagram' | 'email' | 'voice' | 'sms',
      msg.to,
      brand,
    );
    if (!allowed) {
      log.warn(
        { env: e.AGENT_ENV, channel, to: msg.to, lead: msg.metadata.lead_id },
        'WHITELIST BLOCK: contact not allowed in this env',
      );
      // Names the specific list key (not just the filename) so the operator
      // doesn't have to go open the file to find which key to edit.
      const listKey = WHITELIST_KEY_BY_CHANNEL[channel] ?? `${channel}_numbers`;
      // Critical: this alert is the only way the operator learns a whitelisted-
      // looking send was refused (retried, loud on failure).
      await sendToOperatorCritical(
        brand,
        `🛑 *Whitelist block*\n\nEnv: \`${e.AGENT_ENV}\`\nChannel: \`${channel}\`\nTo: \`${msg.to}\`\nLead: \`${msg.metadata.lead_id}\`\n\nAdd to \`${listKey}\` in \`config/whitelist/contacts.${e.AGENT_ENV}.yaml\` if intentional.`,
      );
      return { allowed: false, reason: 'whitelist_block' };
    }
  }

  // 4. Shadow mode — queue for manual send instead of dispatching. Resolved PER
  // (BRAND, CHANNEL) via isChannelHeldInShadow: a brand's shadow_mode rides
  // on its overlay AND an explicitly-autonomous channel (canary email)
  // is carved out so it really sends while every other channel stays in shadow.
  // With no overlay + nothing autonomous the view collapses to the base config's
  // isShadowMode() — single-brand / original identical.
  if (isChannelHeldInShadow(brand, channel)) {
    log.info({ channel, to: msg.to, lead: msg.metadata.lead_id, brand }, 'SHADOW MODE: queuing draft for manual send');
    const previewBody = msg.body.length > 500 ? msg.body.slice(0, 500) + '...' : msg.body;
    // Critical: in shadow mode this Telegram card IS the delivery mechanism —
    // a swallowed send means the touch silently never happens.
    await sendToOperatorCritical(
      brand,
      `🌑 *Shadow Mode — would send:*\n\nTo: \`${msg.to}\` (${channel})\nLead: \`${msg.metadata.lead_id}\`\nAccount: \`${msg.account_id}\`\n\nDraft:\n\`\`\`\n${sanitizeFenceBody(previewBody)}\n\`\`\`\n\nCopy and send manually. Reply \`/shadow sent ${msg.metadata.draft_id}\` after sending so I can log it.`,
    );
    return { allowed: false, reason: 'shadow_mode' };
  }

  return { allowed: true };
}
