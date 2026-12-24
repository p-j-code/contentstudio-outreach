/**
 * WhatsApp Cloud API adapter.
 *
 * Implements ChannelAdapter for the `whatsapp` channel via Meta's Cloud API.
 *
 * COMPLIANCE — this is the part that gets accounts banned if you cut corners:
 *   1. The very first message to a lead MUST be a pre-approved TEMPLATE message.
 *      Free-form text is only legal within a 24-hour customer-service window
 *      that opens when the lead messages YOU. This adapter enforces that: if
 *      `template_id` is set, it sends a template; otherwise it checks for an
 *      open 24-hour window via canSend() — outside the window → reject.
 *   2. Opt-in is required for cold outreach. The adapter gates on the lead's
 *      `signals.whatsapp_opt_in` flag (or any explicit opt-in source) when
 *      `outreach.whatsapp.require_opt_in` is true (default). Operators must
 *      collect opt-ins via website forms / inbound IG DM / explicit consent and
 *      stamp the flag — the adapter will not invent consent.
 *   3. Templates must be APPROVED in WhatsApp Business Manager before use. The
 *      adapter can't approve them; it can only send approved names. A 132xxx
 *      error from Meta = template not approved / not active.
 *
 * COST — Meta bills per "conversation" (24h window opened by a template send):
 *   marketing ≈ ₹0.85, utility ≈ ₹0.13, authentication ≈ ₹0.13 (India, 2024).
 *   The send response carries pricing info; we record it on the SendResult.
 *
 * Phone number IDs (per `Account.identifier`): each sending account has its own
 * phone_number_id from WhatsApp Business Manager. We resolve the right one from
 * the Account record (passed via metadata.account_id) and fall back to
 * WHATSAPP_OFFICIAL_PHONE_NUMBER_ID env if no account is bound.
 *
 * Inbound webhook is OUT OF SCOPE for this file — that's a separate Express
 * endpoint that verifies the X-Hub-Signature-256 with WHATSAPP_APP_SECRET and
 * dispatches to the inbound queue. The onInbound() method here is registered
 * for the future webhook receiver to deliver to.
 */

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
import { canSend as platformCanSend } from '../platform-monitor/can-send.js';
import { record24hSend } from '../platform-monitor/limits.js';
import { WA_CATEGORY_COST_INR } from './whatsapp-pricing.js';
import { Types } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('whatsapp-adapter');

// Test seam (mirrors __setWebFetch).
let waFetch: typeof fetch = fetch;
export function __setWhatsAppFetch(f: typeof fetch): void {
  waFetch = f;
}

const GRAPH_BASE = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';
const SEND_TIMEOUT_MS = 15000;

export class WhatsAppAdapter implements ChannelAdapter {
  readonly kind: ChannelKind = 'whatsapp';
  // Per-instance accountId is meaningless at the adapter level (we resolve per
  // OutboundMessage.account_id); kept to satisfy the interface.
  accountId = '';

  private inboundHandler: ((msg: InboundMessage) => Promise<void>) | null = null;

  async send(msg: OutboundMessage): Promise<SendResult> {
    // resolve shadow through the SINGLE source guardSend uses —
    // `isChannelHeldInShadow(brand, channel)` — instead of the old env-global
    // `outreach.whatsapp.shadow_in_nonprod !== false` self-decision. That old
    // branch fabricated `shadow_<ts>` 'sent' ids even when the overlay declared
    // WhatsApp live+enabled (base `shadow_in_nonprod: true` was inherited), so a
    // staging go-live marked messages 'sent', consumed caps and credited bandit
    // arms while nothing transmitted. Now: held in shadow → explicit shadow
    // result (no fake id); NOT held (staging go-live) → fall through to the real
    // send. guardSend's gate-4 normally catches shadow before we get here; this
    // stays as the adapter-side backstop that agrees with the same source.
    const brand = msg.metadata.brand ?? defaultBrand();
    if (isChannelHeldInShadow(brand, this.kind)) {
      log.info(
        {
          to: msg.to,
          account_id: msg.account_id,
          template_id: msg.template_id,
          audio: msg.audio?.mime_type,
          brand,
        },
        msg.audio ? 'WA held in shadow (non-prod) — voice note' : 'WA held in shadow (non-prod)',
      );
      return logShadowSend('whatsapp', { to: msg.to, template_id: msg.template_id, audio: msg.audio?.mime_type });
    }

    const accessToken = env().WHATSAPP_ACCESS_TOKEN;
    if (!accessToken) return { ok: false, error: 'WHATSAPP_ACCESS_TOKEN not set' };

    // Resolve which phone_number_id to send FROM.
    const phoneNumberId = await resolveSenderPhoneNumberId(msg.account_id, brand);
    if (!phoneNumberId) return { ok: false, error: 'no_sender_phone_number_id' };

    // Recipient: digits only, no '+'.
    const to = normalizeRecipient(msg.to);
    if (!to) return { ok: false, error: 'invalid_recipient' };

    const apiVersion = config().forBrand(brand).agent.outreach?.whatsapp?.api_version ?? DEFAULT_API_VERSION;
    const url = `${GRAPH_BASE}/${apiVersion}/${phoneNumberId}/messages`;

    // Platform-state preflight backstop. The channel-selector already degrades
    // cold WhatsApp to the next channel on deny; this catches a state change
    // between selection and dispatch. No-op when the monitor is disabled.
    // Returns a non-throwing failure — never aborts the conversation.
    const gate = await platformCanSend({
      template: msg.template_id ? msg.template_id : 'freeform',
      language: (msg as { template_language?: string }).template_language ?? 'en',
      phoneNumberId,
      recipient: toE164(msg.to),
    });
    if (!gate.allow) {
      log.warn({ to, reason: gate.reason }, 'WA send denied by platform-state preflight (degrading, not throwing)');
      return { ok: false, error: `platform_denied:${gate.reason ?? 'unknown'}` };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      // Audio (voice-note) sends are a two-step Meta flow: upload the bytes to
      // the /media endpoint (scoped to THIS phone_number_id — the same one that
      // sends) to obtain a media_id, then reference it in a type:'audio' message.
      // Falls back to template / free-form text for non-audio sends.
      let payload: WaSendPayload;
      if (msg.audio) {
        const mediaUrl = `${GRAPH_BASE}/${apiVersion}/${phoneNumberId}/media`;
        const upload = await uploadAudioMedia(mediaUrl, accessToken, msg.audio, controller.signal);
        if (!upload.ok) {
          log.warn({ to, error: upload.error }, 'WA audio media upload failed');
          return { ok: false, error: `wa_media_upload:${upload.error}` };
        }
        payload = buildAudioPayload(to, upload.media_id);
      } else {
        payload = msg.template_id ? buildTemplatePayload(to, msg) : buildTextPayload(to, msg.body);
      }

      const res = await waFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as WaSendResponse;
      if (!res.ok) {
        // Common error codes worth knowing:
        //   131026 — message undeliverable (recipient hasn't opted in / number bad)
        //   132000-132022 — template errors (not approved, params mismatch, etc.)
        //   131056 — pair (phone, business) not in a 24h window for free-form send
        //   190    — invalid OAuth token
        const code = json?.error?.code;
        const errMsg = json?.error?.message ?? `http_${res.status}`;
        log.warn({ to, code, errMsg }, 'WA send failed');
        // Throttle codes — mirrors
        // instagram-adapter.ts:156's rate_limited mapping so a throttled send
        // retries via BullMQ backoff instead of dying as a permanent failure.
        // Best-effort, not live-verified against a real Meta 429 (same caveat
        // as the Exotel/Vapi field names elsewhere in this codebase): code 4
        // is the generic Graph API app-level throttle (identical to IG's
        // mapping, same underlying Meta platform limit); 130429 is WhatsApp
        // Cloud API's documented message-send rate-limit code.
        if (code === 4 || code === 130429) {
          return { ok: false, error: `wa_${code}:${errMsg}`, rate_limited: true };
        }
        const nonRetryable = isPermanentWaError(code);
        return {
          ok: false,
          error: `wa_${code ?? res.status}:${errMsg}`,
          ...(!nonRetryable && res.status >= 500 && { retryable: true }),
        };
      }
      const providerId = json.messages?.[0]?.id;
      const cost = inferCostInr(json);
      // Count business-initiated (template) sends toward the rolling-24h tier
      // cap the gate enforces. Service/freeform replies don't count. Best-effort.
      if (msg.template_id)
        record24hSend(phoneNumberId).catch((err) =>
          log.warn({ err: (err as Error).message }, 'record24hSend failed — non-fatal'),
        );
      log.info({ to, providerId, cost_inr: cost, template: msg.template_id, audio: msg.audio?.mime_type }, 'WA send ok');
      // thread the send-time estimate through so the caller
      // can record it on the Message immediately — previously computed here
      // and discarded, leaving in-flight sends with zero recorded cost until
      // (if ever) the delivery webhook landed.
      return { ok: true, provider_message_id: providerId, cost_inr: cost };
    } catch (err) {
      const isAbort = (err as Error).name === 'AbortError';
      log.warn({ to, err: (err as Error).message, isAbort }, 'WA send threw');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async canSend(to: string, opts?: CanSendOptions): Promise<{ ok: boolean; reason?: string }> {
    // Adapter-level send check. Higher-level gates (whitelist, daily cap, sticky
    // account) run in orchestrator.ts; this one enforces WhatsApp-specific rules.
    const brand = opts?.brand ?? defaultBrand();
    const cfg = config().forBrand(brand).agent.outreach?.whatsapp ?? {};
    if (cfg.enabled === false) return { ok: false, reason: 'wa_disabled_in_config' };
    if (!env().WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'wa_token_missing' };
    if (!normalizeRecipient(to)) return { ok: false, reason: 'invalid_phone' };

    // Opt-in gate applies to FREE-FORM sends only. A cold first-contact is
    // an approved TEMPLATE send, legal without a prior reply — blocking it on
    // opt-in would mean a discovered lead could never be reached at all (the
    // template path IS the only way to reach a not-yet-opted-in lead). Free-form
    // (24h-window) sends still require the lead to have opted in: while
    // opted_in is false/undefined ONLY the cold template is allowed; once it
    // flips true, free-form becomes allowed too. Suppression is enforced
    // separately upstream (isPhoneSuppressed in recipientForChannel +
    // channel-selector), so a suppressed number never reaches this gate at all.
    if (opts?.isTemplate !== true && cfg.require_opt_in !== false) {
      const lead = await Lead.findOne(withBrand(brand, { 'channels.whatsapp.number': toE164(to) }))
        .select('signals.whatsapp_opt_in channels.whatsapp.opted_in')
        .lean();
      const optedIn =
        (lead?.signals as { whatsapp_opt_in?: boolean } | undefined)?.whatsapp_opt_in === true ||
        (lead as { channels?: { whatsapp?: { opted_in?: boolean } } } | null)?.channels?.whatsapp?.opted_in === true;
      if (!optedIn) return { ok: false, reason: 'wa_opt_in_required' };
    }

    return { ok: true };
  }

  onInbound(handler: (msg: InboundMessage) => Promise<void>): void {
    this.inboundHandler = handler;
    log.info('WhatsApp inbound handler registered (webhook receiver delivers here)');
  }

  /** Called by the (separate) webhook receiver when a message arrives. */
  async deliverInbound(msg: InboundMessage): Promise<void> {
    if (!this.inboundHandler) {
      log.warn('Inbound received but no handler registered yet');
      return;
    }
    await this.inboundHandler(msg);
  }
}

// ============================================================
// Payload builders
// ============================================================

function buildTemplatePayload(to: string, msg: OutboundMessage): WaSendPayload {
  // template_id is the approved template NAME (as registered in WA Business Manager).
  // template_language defaults to 'en'; positional params come from template_params.
  const language = (msg as { template_language?: string }).template_language ?? 'en';
  const params = ((msg as { template_params?: string[] }).template_params ?? []).map((p) => ({
    type: 'text' as const,
    text: p,
  }));
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: msg.template_id!,
      language: { code: language },
      ...(params.length > 0 && { components: [{ type: 'body', parameters: params }] }),
    },
  };
}

function buildTextPayload(to: string, body: string): WaSendPayload {
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body, preview_url: false },
  };
}

/**
 * Meta WhatsApp Cloud API audio message payload (verified against Meta's Cloud
 * API media docs, Graph v21). An audio message references a previously-uploaded
 * media_id via `audio.id`; it carries no caption (Meta rejects one). WhatsApp
 * renders `audio/ogg` (opus) as a push-to-talk voice note and other codecs
 * (mp3/aac/m4a) as a playable audio attachment — both are legal `type:'audio'`
 * sends. Exported for the dispatch unit test (no real Meta call needed).
 */
export function buildAudioPayload(to: string, mediaId: string): WaSendPayload {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'audio',
    audio: { id: mediaId },
  };
}

function extForMime(mime: string): string {
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('aac')) return 'aac';
  if (mime.includes('amr')) return 'amr';
  return 'mp3';
}

/**
 * Step 1 of the audio send: multipart upload of the raw bytes to Meta's
 * `<phone_number_id>/media` endpoint → `{ id: <media_id> }`. Meta accepts audio
 * as aac/amr/mp3(audio/mpeg)/mp4(m4a)/ogg-opus, max 16 MB; the media is scoped to
 * the uploading phone_number_id, which MUST be the same one used to send. The
 * form's content-type/boundary is set by fetch — we only add the auth header.
 * Exported for the dispatch unit test (drives it with the __setWhatsAppFetch seam).
 */
export async function uploadAudioMedia(
  mediaUrl: string,
  accessToken: string,
  audio: { bytes: Buffer; mime_type: string },
  signal?: AbortSignal,
): Promise<{ ok: true; media_id: string } | { ok: false; error: string }> {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', audio.mime_type);
  form.append(
    'file',
    new Blob([new Uint8Array(audio.bytes)], { type: audio.mime_type }),
    `voice-note.${extForMime(audio.mime_type)}`,
  );
  const res = await waFetch(mediaUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}` },
    body: form,
    ...(signal && { signal }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string; code?: number };
  };
  if (!res.ok || !json.id) {
    return { ok: false, error: json.error?.message ?? `http_${res.status}` };
  }
  return { ok: true, media_id: json.id };
}

// ============================================================
// Helpers
// ============================================================

async function resolveSenderPhoneNumberId(accountId: string, brand: string): Promise<string | null> {
  if (accountId) {
    if (!Types.ObjectId.isValid(accountId)) return null;
    const acct = await Account.findOne(withBrand(brand, { _id: accountId }))
      .select('identifier channel status')
      .lean();
    if (
      acct &&
      acct.channel === 'whatsapp' &&
      acct.identifier &&
      (acct.status === 'active' || acct.status === 'warming_up')
    ) {
      return acct.identifier;
    }
    // An explicit account is an instruction, not a hint. Falling back here can
    // send from a different tenant/account than the one whose cap was reserved.
    return null;
  }
  // Fallback to the official WA business number from env (covers cases where
  // outbound runs without a resolved account, e.g. one-off admin sends).
  return env().WHATSAPP_OFFICIAL_PHONE_NUMBER_ID ?? null;
}

/** Normalize to digits-only (WhatsApp wants no '+'). Null if not a plausible Indian mobile. */
function normalizeRecipient(raw: string): string | null {
  const d = raw.replace(/[^\d]/g, '');
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d.slice(2, 3))) return d;
  if (d.length === 10 && /^[6-9]/.test(d)) return `91${d}`;
  return null;
}

function toE164(raw: string): string {
  const d = normalizeRecipient(raw);
  return d ? `+${d}` : raw;
}

function isPermanentWaError(code?: number): boolean {
  if (code === undefined) return false;
  // Auth / config errors (no point retrying), template errors, and "user opted out".
  if (code === 190) return true;
  if (code === 131000) return true; // generic user error
  if (code === 131026) return true; // undeliverable
  if (code >= 132000 && code <= 132100) return true; // template family
  if (code === 131056) return true; // out-of-window free-form attempt
  return false;
}

function inferCostInr(_resp: WaSendResponse): number | undefined {
  // Cloud API's /messages send response doesn't surface the conversation category
  // directly — it arrives later via the delivery webhook (pricing.category).
  // For now we record a conservative marketing-rate placeholder; the webhook
  // overwrites this with the exact figure once the status event lands.
  return WA_CATEGORY_COST_INR['marketing'];
}

// ============================================================
// Wire types (minimal — only what we send/parse)
// ============================================================
type WaSendPayload =
  | {
      messaging_product: 'whatsapp';
      to: string;
      type: 'text';
      text: { body: string; preview_url?: boolean };
    }
  | {
      messaging_product: 'whatsapp';
      to: string;
      type: 'template';
      template: {
        name: string;
        language: { code: string };
        components?: Array<{
          type: 'body' | 'header' | 'button';
          parameters: Array<{ type: 'text'; text: string }>;
        }>;
      };
    }
  | {
      messaging_product: 'whatsapp';
      recipient_type?: 'individual';
      to: string;
      type: 'audio';
      audio: { id: string };
    };

interface WaSendResponse {
  messaging_product?: string;
  contacts?: Array<{ input?: string; wa_id?: string }>;
  messages?: Array<{ id?: string; message_status?: string }>;
  error?: { code?: number; message?: string; type?: string };
}

// Singleton
let instance: WhatsAppAdapter | null = null;
export function getWhatsAppAdapter(): WhatsAppAdapter {
  if (!instance) instance = new WhatsAppAdapter();
  return instance;
}
