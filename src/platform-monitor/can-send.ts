/**
 * canSend() — the preflight gate the WhatsApp send path asks for permission
 * BEFORE every send. Reads local platform_state (kept current by the webhook
 * worker + reconcile job) so a Meta-side change (template paused, number gone
 * RED, account restricted, tier cap hit) is caught locally instead of as a
 * mid-conversation send failure.
 *
 * `decideCanSend` is a PURE function over a state snapshot — no Mongo, no Redis
 * — so the truth table is unit-testable in isolation. `canSend` is the async
 * wrapper that loads the snapshot and applies it.
 *
 * Returns `{ allow, reason }`. On deny the caller (channel-selector / adapter)
 * degrades gracefully: skip this angle/channel, fall to the next channel. It
 * MUST NOT throw.
 */

import { createLogger } from '../utils/logger.js';
import {
  isKnownTier,
  platformMonitorConfig,
  primaryPhoneNumberId,
  tierLimitFor,
  UNKNOWN_TIER_DEFAULT_LIMIT,
  wabaId,
} from './config.js';
import { get24hSendCount, isWindowOpen } from './limits.js';
import { getPhoneNumberState, getTemplateState, getWabaState } from './store.js';
import { PhoneSuppression } from '../db/models/phone-suppression.js';

const log = createLogger('platform-monitor:can-send');

interface Restriction {
  type: string;
  expiration?: Date | null;
}

export interface GateSnapshot {
  path: 'template' | 'freeform';
  /** null = no local record (unknown template). */
  template: { status?: string | null } | null;
  number: {
    quality_rating?: string | null;
    number_status?: string | null;
    flagged?: boolean | null;
    restrictions?: Restriction[] | null;
  } | null;
  waba: { account_review_status?: string | null; restrictions?: Restriction[] | null } | null;
  windowOpen: boolean;
  send24hCount: number;
  tierLimit: number;
  bufferPct: number;
  pauseQualityThreshold: 'RED' | 'YELLOW';
  now?: number;
}

export interface GateResult {
  allow: boolean;
  reason?: string;
}

function isActive(r: Restriction, now: number): boolean {
  if (!r.expiration) return true; // indefinite
  return new Date(r.expiration).getTime() > now;
}

function activeRestrictions(list: Restriction[] | null | undefined, now: number): Restriction[] {
  return (list ?? []).filter((r) => isActive(r, now));
}

function isBizInitiatedRestriction(r: Restriction): boolean {
  const t = (r.type ?? '').toUpperCase();
  return t.includes('BIZ_INITIATED') || t.includes('BUSINESS_INITIATED');
}

function qualityBlocks(rating: string | null | undefined, threshold: 'RED' | 'YELLOW'): boolean {
  const q = (rating ?? '').toUpperCase();
  if (threshold === 'YELLOW') return q === 'YELLOW' || q === 'RED';
  return q === 'RED';
}

/**
 * Pure decision over a state snapshot. Order matters: account-level blocks
 * first (they kill everything), then path-specific rules.
 */
export function decideCanSend(s: GateSnapshot): GateResult {
  const now = s.now ?? Date.now();

  // ---- WABA-level (kills both paths) ----
  const reviewStatus = (s.waba?.account_review_status ?? '').toUpperCase();
  if (reviewStatus === 'DISABLED' || reviewStatus === 'REJECTED') {
    return { allow: false, reason: `waba_review_${reviewStatus.toLowerCase()}` };
  }
  const wabaRestr = activeRestrictions(s.waba?.restrictions, now);
  if (wabaRestr.length > 0) {
    return { allow: false, reason: `waba_restricted:${wabaRestr[0]!.type}` };
  }

  // ---- Number connectivity (kills both paths) ----
  const numStatus = (s.number?.number_status ?? '').toUpperCase();
  if (numStatus && numStatus !== 'CONNECTED') {
    return { allow: false, reason: `number_${numStatus.toLowerCase()}` };
  }

  if (s.path === 'template') {
    // Template must be APPROVED. Unknown (no record) → deny (caller reconciles
    // on demand + alerts before falling back).
    if (!s.template) return { allow: false, reason: 'template_unknown' };
    const status = (s.template.status ?? '').toUpperCase();
    if (status !== 'APPROVED') {
      return { allow: false, reason: `template_${(status || 'unknown').toLowerCase()}` };
    }

    // Number quality: deny at/above the configured pause threshold. Unknown /
    // GREEN / never-flagged → allow (cold-start safe default).
    if (qualityBlocks(s.number?.quality_rating, s.pauseQualityThreshold)) {
      return { allow: false, reason: `number_quality_${String(s.number?.quality_rating).toLowerCase()}` };
    }
    // Business-initiated restriction on the number blocks template (cold) sends.
    const numRestr = activeRestrictions(s.number?.restrictions, now).filter(isBizInitiatedRestriction);
    if (numRestr.length > 0) {
      return { allow: false, reason: `number_restricted:${numRestr[0]!.type}` };
    }

    // Tier cap: stop within the buffer of the rolling-24h limit.
    const effectiveCap =
      s.tierLimit === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.floor(s.tierLimit * (s.bufferPct / 100));
    if (s.send24hCount >= effectiveCap) {
      return { allow: false, reason: 'tier_cap' };
    }
    return { allow: true };
  }

  // ---- freeform (service reply) ----
  // Only legal inside the 24h customer-service window. Quality / biz-initiated
  // restrictions do NOT block a service reply (they target business-initiated
  // messaging); account-level blocks above already covered the hard stops.
  if (!s.windowOpen) return { allow: false, reason: 'window_closed' };
  return { allow: true };
}

export interface CanSendInput {
  /** Approved template NAME, or the literal 'freeform'. */
  template: string | 'freeform';
  /** Template language (BCP-47). Ignored for freeform. Default 'en'. */
  language?: string;
  phoneNumberId: string;
  recipient: string;
}

/**
 * Async gate. Loads the snapshot from platform_state + Redis counters and
 * applies decideCanSend. Never throws — on internal error it denies with a
 * clear reason so the caller degrades rather than crashing.
 */
export async function canSend(input: CanSendInput): Promise<GateResult> {
  const cfg = platformMonitorConfig();

  // When the monitor is disabled, do not gate — preserve prior behavior.
  if (!cfg.enabled) return { allow: true };

  try {
    const path: 'template' | 'freeform' = input.template === 'freeform' ? 'freeform' : 'template';

    // Freeform path: backstop PhoneSuppression check.
    // Primary chokepoint is recipientForChannel (orchestrator.ts:1058).
    // This catches the case where canSend is invoked outside that path.
    if (path === 'freeform') {
      const normalizedPhone = input.recipient.replace(/\D/g, '');
      if (normalizedPhone) {
        const suppressed = await PhoneSuppression.exists({ number: normalizedPhone });
        if (suppressed) {
          log.info({ recipient: input.recipient }, 'canSend freeform denied — PhoneSuppression backstop');
          return { allow: false, reason: 'recipient_suppressed' };
        }
      }
    }

    const language = input.language ?? 'en';
    const now = Date.now();

    const wid = wabaId();
    const [numberDoc, wabaDoc] = await Promise.all([
      getPhoneNumberState(input.phoneNumberId),
      wid ? getWabaState(wid) : Promise.resolve(null),
    ]);

    let templateDoc =
      path === 'template' ? await getTemplateState(input.template, language) : null;

    // Cold start: unknown template → reconcile on demand once, then re-read.
    if (path === 'template' && !templateDoc) {
      await reconcileTemplateOnDemand(input.template, language);
      templateDoc = await getTemplateState(input.template, language);
    }

    const tierLimit = tierLimitFor(numberDoc?.messaging_limit_tier);
    if (!isKnownTier(numberDoc?.messaging_limit_tier)) {
      void alertUnknownTier(numberDoc?.messaging_limit_tier);
    }
    const send24hCount = path === 'template' ? await get24hSendCount(input.phoneNumberId, now) : 0;
    const windowOpen = path === 'freeform' ? await isWindowOpen(input.recipient, now) : false;

    const snapshot: GateSnapshot = {
      path,
      template: templateDoc ? { status: templateDoc.status } : null,
      number: numberDoc
        ? {
            quality_rating: numberDoc.quality_rating,
            number_status: numberDoc.number_status,
            flagged: numberDoc.flagged,
            restrictions: (numberDoc.restrictions ?? []) as Restriction[],
          }
        : null,
      waba: wabaDoc
        ? {
            account_review_status: wabaDoc.account_review_status,
            restrictions: (wabaDoc.restrictions ?? []) as Restriction[],
          }
        : null,
      windowOpen,
      send24hCount,
      tierLimit,
      bufferPct: cfg.tierCapBufferPct,
      pauseQualityThreshold: cfg.pauseQualityThreshold,
      now,
    };

    const result = decideCanSend(snapshot);

    // Unknown-template deny is an operational signal — alert once.
    if (!result.allow && result.reason === 'template_unknown') {
      void alertUnknownTemplate(input.template, language);
    }
    return result;
  } catch (err) {
    log.error(
      { template: input.template, phoneNumberId: input.phoneNumberId, err: (err as Error).message },
      'canSend threw — denying (caller degrades)',
    );
    return { allow: false, reason: 'platform_gate_error' };
  }
}

// Lazy imports below break the module cycle (reconcile/alerts → store → canSend).
async function reconcileTemplateOnDemand(name: string, language: string): Promise<void> {
  const cfg = platformMonitorConfig();
  const { env } = await import('../utils/env.js');
  if (cfg.shadowInNonprod && env().AGENT_ENV !== 'prod') return; // no live polling in non-prod
  try {
    const { reconcileSingleTemplate } = await import('./reconcile.js');
    await reconcileSingleTemplate(name, language);
  } catch (err) {
    log.warn({ name, language, err: (err as Error).message }, 'on-demand template reconcile failed');
  }
}

async function alertUnknownTemplate(name: string, language: string): Promise<void> {
  try {
    const { sendPlatformAlert } = await import('./alerts.js');
    await sendPlatformAlert(
      'warn',
      `Unknown WhatsApp template \`${name}\` (${language}) — denied send. Approve it in WBM or run \`/platform reconcile\`.`,
    );
  } catch {
    /* alerting is best-effort */
  }
}

// One-time alert per unrecognized tier (module-level dedup prevents log spam).
const alertedTiers = new Set<string>();

async function alertUnknownTier(tier: string | null | undefined): Promise<void> {
  const key = tier ?? '(unset)';
  if (alertedTiers.has(key)) return;
  alertedTiers.add(key);
  try {
    const { sendPlatformAlert } = await import('./alerts.js');
    await sendPlatformAlert(
      'warn',
      `Unknown WhatsApp messaging tier "${key}" — defaulting to ${UNKNOWN_TIER_DEFAULT_LIMIT} business-initiated messages/day. ` +
        `Check the number in WhatsApp Business Manager or set messaging_limit_tier in config.`,
    );
  } catch {
    /* alerting is best-effort */
  }
}
