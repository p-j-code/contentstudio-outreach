/**
 * Resolved platform_monitor config — centralizes the defaults so every layer
 * (gate, worker, reconcile, alerts) reads the same effective values.
 */

import { config } from '../config/loader.js';
import { env } from '../utils/env.js';

export interface ResolvedPlatformMonitorConfig {
  enabled: boolean;
  reconcileInterval: string;
  pauseQualityThreshold: 'RED' | 'YELLOW';
  tierCapBufferPct: number;
  alertChatId: string | undefined;
  shadowInNonprod: boolean;
  templateResubmitMode: 'off' | 'operator_confirm' | 'auto_draft_approve' | 'auto';
  templateResubmitMaxAttempts: number;
  templateResubmitAutoBudget: number;
}

export function platformMonitorConfig(): ResolvedPlatformMonitorConfig {
  const pm = config().agent.platform_monitor ?? {};
  return {
    enabled: pm.enabled === true,
    reconcileInterval: pm.reconcile_interval ?? '0 * * * *',
    pauseQualityThreshold: pm.pause_quality_threshold ?? 'RED',
    tierCapBufferPct: typeof pm.tier_cap_buffer_pct === 'number'
      ? Math.max(1, Math.min(100, pm.tier_cap_buffer_pct))
      : 90,
    alertChatId: pm.alert_chat_id ?? env().TELEGRAM_DEFAULT_CHAT_ID,
    shadowInNonprod: pm.shadow_in_nonprod !== false,
    templateResubmitMode: pm.template_resubmit_mode ?? 'operator_confirm',
    templateResubmitMaxAttempts:
      typeof pm.template_resubmit_max_attempts === 'number' ? pm.template_resubmit_max_attempts : 3,
    templateResubmitAutoBudget:
      typeof pm.template_resubmit_auto_budget === 'number' ? pm.template_resubmit_auto_budget : 5,
  };
}

/** WhatsApp Business Account (WABA) id used by the reconcile job. */
export function wabaId(): string | undefined {
  return env().WHATSAPP_BUSINESS_ACCOUNT_ID;
}

/** The single-tenant primary WhatsApp phone_number_id (used to resolve state
 *  when a send hasn't bound an Account yet). */
export function primaryPhoneNumberId(): string | undefined {
  return env().WHATSAPP_OFFICIAL_PHONE_NUMBER_ID;
}

/**
 * Numeric send ceiling per 24h for a messaging-limit tier. Meta's tiers are
 * business-initiated-conversation limits per rolling 24h. UNLIMITED tiers
 * return Infinity (no cap enforced locally).
 */

/** Conservative cap applied when the tier is unrecognized or unset.
 *  Prevents an Infinity gap while the operator investigates. */
export const UNKNOWN_TIER_DEFAULT_LIMIT = 1_000;

export function tierLimitFor(tier: string | undefined | null): number {
  switch ((tier ?? '').toUpperCase()) {
    case 'TIER_50':        return 50;
    case 'TIER_250':       return 250;
    case 'TIER_1K':        return 1_000;
    case 'TIER_10K':       return 10_000;
    case 'TIER_100K':      return 100_000;
    case 'TIER_UNLIMITED': return Number.POSITIVE_INFINITY;
    default:
      return UNKNOWN_TIER_DEFAULT_LIMIT;
  }
}

/** True if the tier string is a recognized Meta messaging-limit tier value. */
export function isKnownTier(tier: string | undefined | null): boolean {
  const t = (tier ?? '').toUpperCase();
  return ['TIER_50', 'TIER_250', 'TIER_1K', 'TIER_10K', 'TIER_100K', 'TIER_UNLIMITED'].includes(t);
}
