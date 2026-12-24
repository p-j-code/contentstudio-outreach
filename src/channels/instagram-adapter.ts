/**
 * Instagram DM adapter (Graph API).
 *
 * Implements ChannelAdapter for the `instagram` channel via Meta's Graph API.
 *
 * COMPLIANCE — the parts that get accounts banned if you cut corners:
 *   1. **There is no cold-outreach path on Instagram DM.** Meta enforces a
 *      24-hour customer-service window opened ONLY by the lead messaging YOU
 *      first. Unlike WhatsApp there is no approved-template escape hatch.
 *      The adapter refuses sends that aren't in-window (canSend → false), and
 *      the channel-selector double-checks via isInInstagramWindow.
 *   2. **Rate limit: 200/hr per IG account** (cut from 5,000 in Oct 2024).
 *      See instagram-rate-limiter.ts. Self-throttle below the cap to avoid
 *      tripping `4 / 2018028` errors which freeze the channel for an hour.
 *   3. **Identifier is IGSID, not @handle.** The @handle alone is useless for
 *      sending. We learn the IGSID from the inbound webhook payload's
 *      `sender.id` field and persist it onto `lead.channels.instagram.igsid`.
 *      If we don't have it, we can't send — which is fine, because if we don't
 *      have it the lead hasn't DM'd us, which means we're outside the 24h
 *      window anyway.
 *
 * Account resolution: each sending IG account has its own access token and
 * account_id (IG_BRAND_*, IG_FOUNDER_*, IG_SPECIALIST_*). We resolve the right
 * Account record from the OutboundMessage.account_id (set by the orchestrator's
 * account-selector); if no Account is resolved we fall back to IG_BRAND_*.
 *
 * Inbound webhook is in src/webhooks/instagram.ts — separate file because the
 * payload shape is materially different from WhatsApp's (entry[].messaging[]
 * not entry[].changes[].value).
 */

import { Types } from 'mongoose';
import type {
  ChannelAdapter,
  ChannelKind,
  CanSendOptions,
  InboundMessage,
  OutboundMessage,
  SendResult,
} from '../engagement/types.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { isChannelHeldInShadow } from '../engagement/whitelist-guard.js';
import { logShadowSend } from '../engagement/dry-run.js';
import { Account } from '../db/models/account.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';
import { checkAndConsumeIgQuota } from './instagram-rate-limiter.js';

const log = createLogger('instagram-adapter');

// Test seam (mirrors __setWhatsAppFetch).
let igFetch: typeof fetch = fetch;
export function __setInstagramFetch(f: typeof fetch): void {
  igFetch = f;
}

const GRAPH_BASE = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';
const SEND_TIMEOUT_MS = 15000;
const WINDOW_MS = 24 * 60 * 60 * 1000;

// IG text DMs are capped at ~1000 chars by Meta. We truncate conservatively
// to leave room for any signature the operator might paste in.
const IG_TEXT_MAX_CHARS = 1000;

export class InstagramAdapter implements ChannelAdapter {
  readonly kind: ChannelKind = 'instagram';
  // Per-instance accountId is meaningless at the adapter level (we resolve per
  // OutboundMessage.account_id); kept to satisfy the interface.
  accountId = '';

  private inboundHandler: ((msg: InboundMessage) => Promise<void>) | null = null;

  async send(msg: OutboundMessage): Promise<SendResult> {
    const brand = msg.metadata.brand ?? defaultBrand();
    const cfg = config().forBrand(brand).agent.outreach?.instagram ?? {};

    // Shadow path FIRST — matches whatsapp-adapter.ts. Send truth: shadow
    // is resolved through the SINGLE source guardSend uses,
    // `isChannelHeldInShadow(brand, channel)`, NOT the old env-global
    // `cfg.shadow_in_nonprod !== false` self-decision that fabricated
    // `shadow_ig_<ts>` 'sent' ids independently of the guard. Held in shadow →
    // explicit shadow result (no fake id); NOT held → fall through to the real
    // send. guardSend's gate-4 normally catches shadow first; this is the
    // adapter-side backstop that agrees with the same source.
    if (isChannelHeldInShadow(brand, this.kind)) {
      log.info({ to: msg.to, account_id: msg.account_id, brand }, 'IG held in shadow (non-prod)');
      return logShadowSend('instagram', { to: msg.to, account_id: msg.account_id });
    }

    if (cfg.enabled === false) {
      return { ok: false, error: 'ig_disabled_in_config' };
    }

    // 1. Resolve sender account → access token + IG account id.
    const sender = await resolveSender(msg.account_id, brand);
    if (!sender) return { ok: false, error: 'ig_no_sender_account' };
    if (!sender.access_token) return { ok: false, error: 'ig_access_token_missing' };
    if (!sender.account_id) return { ok: false, error: 'ig_account_id_missing' };

    // 2. Resolve recipient IGSID FIRST. This is a local, deterministic Mongo
    //    lookup — cheaper and side-effect-free compared to quota consumption,
    //    so we check it before spending any of the scarce 200/hr Meta quota.
    //    The `msg.to` here is the IG @handle (set by the orchestrator when
    //    channel = 'instagram'); we need the IGSID for the Graph API call.
    //    The webhook persists IGSID on first inbound.
    const igsid = await resolveRecipientIgsid(msg.to, brand);
    if (!igsid) {
      // Failing here means the channel-selector's isInInstagramWindow let us
      // through but we don't have an IGSID — usually means data drift, e.g.
      // the lead's handle was rewritten without re-running the webhook. Log
      // loudly; this is non-retryable for this draft. Quota is untouched —
      // we never got far enough to consider spending it.
      log.warn({ to: msg.to }, 'IG send aborted — no IGSID for recipient (handle has not DM\'d us)');
      return { ok: false, error: 'ig_no_igsid_for_handle' };
    }

    // 3. Rate limit gate. Now that we know the send can actually be attempted,
    //    burn one quota slot — unconditionally on the EXTERNAL Graph API
    //    call's outcome even if that call later fails — see
    //    instagram-rate-limiter.ts header for rationale (avoids double-spend
    //    on BullMQ retry of a failed external POST).
    const quota = await checkAndConsumeIgQuota(sender.account_id);
    if (!quota.ok) {
      log.warn({ to: msg.to, retry_after_ms: quota.retry_after_ms }, 'IG rate-limited; deferring');
      return { ok: false, error: 'ig_rate_limited', rate_limited: true };
    }

    // 4. POST to Graph API.
    const apiVersion = cfg.api_version ?? DEFAULT_API_VERSION;
    const url = `${GRAPH_BASE}/${apiVersion}/${sender.account_id}/messages`;
    const body = truncateForIg(msg.body);
    const payload: IgSendPayload = {
      recipient: { id: igsid },
      message: { text: body },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await igFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sender.access_token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as IgSendResponse;
      if (!res.ok) {
        const code = json?.error?.code;
        const subcode = json?.error?.error_subcode;
        const errMsg = json?.error?.message ?? `http_${res.status}`;
        log.warn({ to: msg.to, code, subcode, errMsg }, 'IG send failed');
        const permanent = isPermanentIgError(code, subcode);
        // For the "user blocked" case, mark the lead so future sequences skip
        // this channel. Best-effort — failure here is non-fatal.
        if (code === 10903) {
          await markIgBlocked(msg.to, brand).catch((e) => log.warn({ err: (e as Error).message }, 'markIgBlocked failed'));
        }
        // The rate-limited error code (Meta-side, not ours) — surface as rate_limited.
        if (code === 4 || (code === 100 && subcode === 2018028)) {
          return { ok: false, error: `ig_${code}:${errMsg}`, rate_limited: true };
        }
        return {
          ok: false,
          error: `ig_${code ?? res.status}:${errMsg}`,
          ...(!permanent && res.status >= 500 && { retryable: true }),
        };
      }
      const providerId = json.message_id;
      log.info({ to: msg.to, providerId, account_id: sender.account_id }, 'IG send ok');
      return { ok: true, ...(providerId && { provider_message_id: providerId }) };
    } catch (err) {
      const isAbort = (err as Error).name === 'AbortError';
      log.warn({ to: msg.to, err: (err as Error).message, isAbort }, 'IG send threw');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async canSend(to: string, opts?: CanSendOptions): Promise<{ ok: boolean; reason?: string }> {
    const brand = opts?.brand ?? defaultBrand();
    const cfg = config().forBrand(brand).agent.outreach?.instagram ?? {};
    if (cfg.enabled === false) return { ok: false, reason: 'ig_disabled_in_config' };

    // Token check is environment-aware: a channel held in shadow doesn't need a
    // real token, so we only require IG_BRAND_ACCESS_TOKEN when NOT shadowed.
    // resolve shadow through the same single source as send()/guardSend
    // (isChannelHeldInShadow) rather than the old env-global cfg read. canSend()
    // has no per-message brand, so it resolves against defaultBrand() (the
    // single-brand path; matches guardSend's default when no brand rides).
    const shadow = isChannelHeldInShadow(brand, this.kind);
    if (!shadow && !env().IG_BRAND_ACCESS_TOKEN) {
      return { ok: false, reason: 'ig_token_missing' };
    }

    if (!to || to.trim().length === 0) {
      return { ok: false, reason: 'invalid_ig_handle' };
    }

    // 24-hour-window check — the channel's defining constraint. The lead
    // must have sent us an inbound IG message in the last 24h.
    const lead = await Lead.findOne(withBrand(brand, { 'channels.instagram.handle': normalizeIgHandle(to) }))
      .select('_id channels.instagram.igsid')
      .lean();
    if (!lead) {
      // No lead with this handle → we definitely haven't been DM'd.
      return { ok: false, reason: 'ig_no_lead_for_handle' };
    }
    const hasIgsid = Boolean((lead as { channels?: { instagram?: { igsid?: string } } }).channels?.instagram?.igsid);
    if (!hasIgsid) {
      // No IGSID stored → either the lead has never DM'd us, or we have
      // structural data drift. Either way: not safe to send.
      return { ok: false, reason: 'ig_no_igsid_for_handle' };
    }

    const since = new Date(Date.now() - WINDOW_MS);
    const recentInbound = await Message.findOne(withBrand(brand, {
      lead_id: lead._id,
      channel: 'instagram',
      direction: 'inbound',
      createdAt: { $gt: since },
    }))
      .select('_id')
      .lean();
    if (!recentInbound) return { ok: false, reason: 'ig_outside_24h_window' };

    return { ok: true };
  }

  onInbound(handler: (msg: InboundMessage) => Promise<void>): void {
    this.inboundHandler = handler;
    log.info('IG inbound handler registered (webhook receiver delivers here)');
  }

  /** Called by the (separate) webhook receiver when a message arrives. */
  async deliverInbound(msg: InboundMessage): Promise<void> {
    if (!this.inboundHandler) {
      log.warn('IG inbound received but no handler registered yet');
      return;
    }
    await this.inboundHandler(msg);
  }
}

// ============================================================
// Helpers
// ============================================================

interface ResolvedSender {
  access_token: string;
  account_id: string;
}

async function resolveSender(accountId: string, brand: string): Promise<ResolvedSender | null> {
  // 1. Try to resolve by Account record (the orchestrator's selector picks
  //    one of the configured IG accounts per send).
  if (accountId) {
    if (!Types.ObjectId.isValid(accountId)) return null;
    const acct = await Account.findOne(withBrand(brand, { _id: accountId }))
      .select('identifier channel status account_key')
      .lean();
    if (
      acct &&
      acct.channel === 'instagram' &&
      acct.identifier &&
      (acct.status === 'active' || acct.status === 'warming_up')
    ) {
      // The IG account_key (e.g. 'ig_brand') maps to IG_<KEY>_ACCESS_TOKEN.
      // Until we add per-account token vaulting, derive from the env slots.
      const token = tokenForAccountKey(acct.account_key as string | undefined);
      if (token) return { access_token: token, account_id: acct.identifier };
    }
    return null;
  }
  // 2. Env fallback — single-IG-account setups.
  const e = env();
  if (e.IG_BRAND_ACCESS_TOKEN && e.IG_BRAND_ACCOUNT_ID) {
    return { access_token: e.IG_BRAND_ACCESS_TOKEN, account_id: e.IG_BRAND_ACCOUNT_ID };
  }
  return null;
}

function tokenForAccountKey(key?: string): string | null {
  const e = env();
  switch (key) {
    case 'ig_brand':
      return e.IG_BRAND_ACCESS_TOKEN ?? null;
    case 'ig_founder':
      return e.IG_FOUNDER_ACCESS_TOKEN ?? null;
    case 'ig_specialist':
      return e.IG_SPECIALIST_ACCESS_TOKEN ?? null;
    default:
      return null;
  }
}

async function resolveRecipientIgsid(handleOrId: string, brand: string): Promise<string | null> {
  // If the caller already passed an IGSID (purely numeric, ≥10 digits), use it.
  if (/^\d{10,}$/.test(handleOrId)) return handleOrId;
  const normalized = normalizeIgHandle(handleOrId);
  const lead = await Lead.findOne(withBrand(brand, { 'channels.instagram.handle': normalized }))
    .select('channels.instagram.igsid')
    .lean();
  const igsid = (lead as { channels?: { instagram?: { igsid?: string } } } | null)
    ?.channels?.instagram?.igsid;
  return igsid ?? null;
}

/** Strip leading '@', whitespace, and case-fold. IG handles are case-insensitive. */
export function normalizeIgHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function truncateForIg(body: string): string {
  if (body.length <= IG_TEXT_MAX_CHARS) return body;
  // Reserve a few chars for an ellipsis so the truncation is visible to the
  // operator on the approval card and in logs.
  return body.slice(0, IG_TEXT_MAX_CHARS - 1) + '…';
}

async function markIgBlocked(handle: string, brand: string): Promise<void> {
  const normalized = normalizeIgHandle(handle);
  // Best-effort: set a signal that the lead has blocked our IG. The selector
  // can read this in a future enhancement; today the canSend gate will simply
  // never let us through again because the lead won't DM us back.
  await Lead.updateOne(
    withBrand(brand, { 'channels.instagram.handle': normalized }),
    { $set: { 'signals.ig_blocked': true } },
  );
}

/**
 * IG error code reference (Meta Graph API, 2026):
 *   190        → invalid OAuth token (re-do permanent-token setup)
 *   100/2018278 → outside the 24h window (permanent for this conversation)
 *   100/2018028 → application request limit reached (rate-limited)
 *   551/2534001 → recipient unavailable
 *   551/2018028 → message too long (we pre-truncate, so this is defensive)
 *   10903      → recipient has blocked the page
 *   4          → application request limit reached (generic rate limit)
 */
function isPermanentIgError(code?: number, subcode?: number): boolean {
  if (code === undefined) return false;
  if (code === 190) return true;
  if (code === 10903) return true;
  if (code === 100 && subcode === 2018278) return true;
  if (code === 551) return true;
  return false;
}

// ============================================================
// Wire types (minimal — only what we send/parse)
// ============================================================
interface IgSendPayload {
  recipient: { id: string };
  message: { text: string } | {
    attachment: {
      type: 'image' | 'video' | 'audio' | 'file';
      payload: { url: string; is_reusable?: boolean };
    };
  };
}

interface IgSendResponse {
  recipient_id?: string;
  message_id?: string;
  error?: {
    code?: number;
    error_subcode?: number;
    message?: string;
    type?: string;
    fbtrace_id?: string;
  };
}

// Singleton
let instance: InstagramAdapter | null = null;
export function getInstagramAdapter(): InstagramAdapter {
  if (!instance) instance = new InstagramAdapter();
  return instance;
}

/** Reset the singleton — for tests only. */
export function __resetInstagramAdapter(): void {
  instance = null;
}
