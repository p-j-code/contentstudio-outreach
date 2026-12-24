/**
 * WhatsApp Cloud API webhook receiver.
 *
 *   GET  /webhook/whatsapp — Meta verification handshake (one-time, at setup).
 *   POST /webhook/whatsapp — inbound messages + delivery statuses.
 *
 * Security
 * --------
 * POST verifies the `X-Hub-Signature-256` HMAC-SHA256 of the RAW request body
 * with `WHATSAPP_APP_SECRET`. Without that secret set, the endpoint refuses to
 * process POSTs entirely (returns 200 but logs) — defense against an attacker
 * who guesses the URL and tries to inject fake leads.
 *
 * The raw body is stashed onto `req.rawBody` by the global express.json verify
 * callback (mounted in src/index.ts). Without that callback the HMAC can't be
 * computed (express.json consumes the stream).
 *
 * Two event shapes we care about
 * ------------------------------
 *   value.messages[]  → inbound chat messages (text / interactive / media).
 *                       Built into an InboundMessage and enqueued to
 *                       `inbound-messages` for orchestrator.handleInbound.
 *   value.statuses[]  → delivery events (sent / delivered / read / failed) for
 *                       OUR outbound messages, keyed by `wamid` we stored as
 *                       Message.provider_message_id at send time. Each status
 *                       carries `pricing.category` which is the authoritative
 *                       per-conversation cost — we overwrite the conservative
 *                       placeholder the adapter stored at send time.
 *
 * Always returns 200. Meta retries on non-2xx and we never want a retry storm.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { Types } from 'mongoose';
import type { Redis } from 'ioredis';
import { enqueue } from '../jobs/queue.js';
import { Message } from '../db/models/message.js';
import { Account } from '../db/models/account.js';
import { MONITORED_FIELDS } from '../platform-monitor/event-router.js';
import { platformMonitorConfig, primaryPhoneNumberId, wabaId } from '../platform-monitor/config.js';
import { recordInboundWindow } from '../platform-monitor/limits.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { bullmqConnection } from '../jobs/connection.js';
import { WA_CATEGORY_COST_INR } from '../channels/whatsapp-pricing.js';
import { withBrand } from '../db/brand-scope.js';
import { brandForAccount } from '../config/registry.js';
import { stableWebhookJobId } from './job-id.js';

const log = createLogger('whatsapp-webhook');

// Test seam — override so unit tests don't hit real Redis.
let _redis: Redis | null = null;
export function __setWebhookRedis(client: Redis | null): void { _redis = client; }
function getRedis(): Redis { return _redis ?? bullmqConnection(); }

/**
 * Returns true if this is a new event (safe to process).
 * Returns false if already seen within the TTL window (replay — skip).
 * Fails open on Redis error (processes the event anyway).
 */
export async function deduplicateEvent(key: string, ttlSecs: number): Promise<boolean> {
  try {
    const result = await getRedis().set(key, '1', 'EX', ttlSecs, 'NX');
    return result === 'OK';
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Replay dedup Redis error — failing open');
    return true;
  }
}

/** Read/write helpers for webhook operations whose replay response must contain
 * the original result (for example Vapi create_meeting tool calls). */
export async function readReplayResult(key: string): Promise<string | null> {
  try {
    return await getRedis().get(key);
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Replay result Redis GET failed');
    return null;
  }
}

export async function writeReplayResult(key: string, result: string, ttlSecs: number): Promise<void> {
  try {
    await getRedis().set(key, result, 'EX', ttlSecs);
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Replay result Redis SET failed');
  }
}

// Module augmentation so we can read the raw body the express.json verify hook
// stashed on the request. (See src/index.ts.)
declare module 'express-serve-static-core' {
  interface Request {
    rawBody?: Buffer;
  }
}

interface WaWebhookEnvelope {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{ field?: string; value?: WaChangeValue }>;
  }>;
}

interface WaChangeValue {
  messaging_product?: string;
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
  messages?: WaInboundMessage[];
  statuses?: WaStatus[];
}

interface WaInboundMessage {
  from?: string;
  id?: string;          // wamid
  timestamp?: string;   // epoch seconds (stringified)
  type?: 'text' | 'interactive' | 'button' | 'image' | 'video' | 'audio' | 'document' | 'location' | 'contacts' | 'reaction' | 'sticker' | 'unknown';
  text?: { body?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
  button?: { text?: string; payload?: string };
  reaction?: { emoji?: string; message_id?: string };
  image?: { caption?: string; mime_type?: string };
  video?: { caption?: string; mime_type?: string };
  audio?: { mime_type?: string };
  document?: { caption?: string; filename?: string; mime_type?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
}

interface WaStatus {
  id?: string;          // wamid of OUR outbound message
  status?: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp?: string;
  recipient_id?: string;
  conversation?: { id?: string; origin?: { type?: string } };
  pricing?: { billable?: boolean; pricing_model?: string; category?: string };
  errors?: Array<{ code?: number; title?: string; message?: string }>;
}

export function createWhatsAppWebhookRouter(): Router {
  const router = createRouter();

  // ----- GET: Meta verification handshake -----
  router.get('/', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

    if (mode === 'subscribe' && typeof token === 'string' && expected && token === expected) {
      log.info('WhatsApp webhook verification handshake succeeded');
      res.status(200).send(typeof challenge === 'string' ? challenge : '');
      return;
    }
    log.warn({ mode, hasToken: !!token, configured: !!expected }, 'WhatsApp webhook verification rejected');
    res.sendStatus(403);
  });

  // ----- POST: real events -----
  router.post('/', async (req: Request, res: Response) => {
    // Always 200 by the end — Meta retries aggressively on non-2xx.
    try {
      const appSecret = process.env.WHATSAPP_APP_SECRET;
      if (!appSecret) {
        const agentEnv = env().AGENT_ENV;
        if (agentEnv === 'canary' || agentEnv === 'prod') {
          log.error(
            { AGENT_ENV: agentEnv },
            '[SECRET MISSING] WHATSAPP_APP_SECRET is not set in canary/prod — ALL WA inbound events are being DROPPED',
          );
          // Routed through the resolving seam (falls back to TELEGRAM_DEFAULT_CHAT_ID).
          // The old `operator_chat_ids` config key was never defined anywhere, so
          // this alert was dead code in every env.
          sendToOperatorCritical(defaultBrand(), '⚠️ CRITICAL: WHATSAPP_APP_SECRET is not set — all WhatsApp inbound events are being dropped silently. Check your .env / overlay immediately.')
            .catch(() => { /* alert failure is non-fatal */ });
        } else {
          log.warn('WHATSAPP_APP_SECRET not set — refusing to process WhatsApp webhook POST');
        }
        res.status(200).json({ ok: true, skipped: 'no_app_secret' });
        return;
      }
      const sigHeader = req.header('x-hub-signature-256') ?? '';
      if (!verifySignature(req.rawBody, sigHeader, appSecret)) {
        log.warn({ sigHeader: sigHeader.slice(0, 20) }, 'WhatsApp webhook signature mismatch');
        res.status(200).json({ ok: true, skipped: 'bad_signature' });
        return;
      }

      const envelope = req.body as WaWebhookEnvelope;
      if (envelope?.object !== 'whatsapp_business_account') {
        log.debug({ object: envelope?.object }, 'Ignoring non-WA webhook event');
        res.status(200).json({ ok: true, skipped: 'wrong_object' });
        return;
      }

      let inboundCount = 0;
      let statusCount = 0;
      let platformCount = 0;
      let transientFailures = 0;
      for (const entry of envelope.entry ?? []) {
        for (const change of entry.changes ?? []) {
          // ----- Inbound messages + delivery statuses (UNCHANGED path) -----
          if (change.field === 'messages') {
            if (!change.value) continue;
            const value = change.value;
            // Inbound messages
            for (const msg of value.messages ?? []) {
              try {
                const handled = await handleInboundMessage(msg, value);
                if (handled) inboundCount++;
              } catch (err) {
                log.error({ wamid: msg.id, err: (err as Error).message }, 'Inbound handling threw');
                transientFailures += 1;
              }
            }
            // Delivery statuses
            for (const status of value.statuses ?? []) {
              try {
                const handled = await handleStatus(status, value.metadata?.phone_number_id);
                if (handled) statusCount++;
              } catch (err) {
                log.error({ wamid: status.id, err: (err as Error).message }, 'Status handling threw');
                transientFailures += 1;
              }
            }
            continue;
          }

          // ----- Account-level platform events (ADDITIVE) -----
          // Fan out to the platform-events queue and return 200 immediately —
          // a worker upserts platform_state + alerts. Never blocks the response
          // and never affects the inbound `messages` path above.
          if (change.field && MONITORED_FIELDS.has(change.field)) {
            try {
              const routed = await routePlatformEvent(change.field, change.value, entry.id);
              if (routed) platformCount++;
            } catch (err) {
              log.warn({ field: change.field, err: (err as Error).message }, 'Platform event routing threw');
              transientFailures += 1;
            }
          }
        }
      }

      if (inboundCount > 0 || statusCount > 0 || platformCount > 0) {
        log.info({ inbound: inboundCount, statuses: statusCount, platform: platformCount }, 'WhatsApp webhook processed');
      }
      if (transientFailures > 0) {
        res.status(503).json({
          ok: false,
          error: 'transient_processing_failure',
          inbound: inboundCount,
          statuses: statusCount,
          platform: platformCount,
        });
        return;
      }
      res.status(200).json({ ok: true, inbound: inboundCount, statuses: statusCount, platform: platformCount });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'WhatsApp webhook handler threw — requesting provider retry');
      res.status(503).json({ ok: false, error: 'transient_processing_failure' });
    }
  });

  return router;
}

// ============================================================
// Account-level platform events → platform-events queue
// ============================================================
async function routePlatformEvent(
  field: string,
  value: WaChangeValue | undefined,
  entryWabaId?: string,
): Promise<boolean> {
  // Fully additive: only ingest when the monitor is enabled.
  if (!platformMonitorConfig().enabled) return false;

  const phoneHint = value?.metadata?.phone_number_id ?? primaryPhoneNumberId();
  const wabaHint = entryWabaId ?? wabaId();
  await enqueue('platform-events', {
    field,
    value: value ?? {},
    ...(phoneHint && { phone_number_id_hint: phoneHint }),
    ...(wabaHint && { waba_id_hint: wabaHint }),
  });
  log.debug({ field }, 'Platform event enqueued');
  return true;
}

// ============================================================
// Signature verification
// ============================================================
function verifySignature(rawBody: Buffer | undefined, signatureHeader: string, secret: string): boolean {
  if (!rawBody || !signatureHeader) return false;
  // Header format: "sha256=<hex>"
  const eq = signatureHeader.indexOf('=');
  if (eq < 0) return false;
  const algo = signatureHeader.slice(0, eq);
  const provided = signatureHeader.slice(eq + 1);
  if (algo !== 'sha256') return false;

  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  // Timing-safe compare — Buffers must be same length, so pre-check.
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ============================================================
// Inbound message → InboundMessage → enqueue
// ============================================================
async function handleInboundMessage(msg: WaInboundMessage, value: WaChangeValue): Promise<boolean> {
  const wamid = msg.id;
  const from = msg.from;
  if (!wamid || !from) {
    log.warn({ wamid, from }, 'Inbound WA message missing wamid or from — skipping');
    return false;
  }

  // The durable queue insertion is the idempotency boundary.  Do not claim a
  // Redis replay key before it: a crash/enqueue failure after such a claim
  // would make Meta's next delivery look consumed even though no job exists.
  const waMsgKey = `${env().REDIS_KEY_PREFIX}replay:wa:inbound-msg:${wamid}`;

  const phoneNumberId = value.metadata?.phone_number_id;
  const brand = brandForAccount(phoneNumberId ?? '');

  // Idempotency backstop: catches replays after Redis TTL expires but Message
  // doc already exists. Do not remove — complements the Redis guard above.
  const existing = await Message.findOne(withBrand(brand, { provider_message_id: wamid, direction: 'inbound' }))
    .select('_id')
    .lean();
  if (existing) {
    log.debug({ wamid }, 'Inbound WA message already recorded — skipping (idempotent)');
    return false;
  }

  const body = extractInboundBody(msg);
  const receivedAt = msg.timestamp ? new Date(parseInt(msg.timestamp, 10) * 1000) : new Date();
  if (Number.isNaN(receivedAt.getTime())) {
    log.warn({ wamid, ts: msg.timestamp }, 'Invalid timestamp on WA inbound — using now()');
  }

  // Resolve which OUR account this came TO, by phone_number_id.
  let accountId = '';
  if (phoneNumberId) {
    const acct = await Account.findOne(withBrand(brand, { channel: 'whatsapp', identifier: phoneNumberId }))
      .select('_id account_key')
      .lean();
    if (acct) accountId = String(acct._id);
    else log.warn({ phoneNumberId }, 'No Account found for inbound WA phone_number_id');
  }

  const fromE164 = from.startsWith('+') ? from : `+${from}`;
  // Additive: stamp the 24h customer-service window for the freeform gate.
  // Fire-and-forget — never alters or blocks the inbound messages path.
  if (platformMonitorConfig().enabled) {
    void recordInboundWindow(fromE164).catch(() => {});
  }
  await enqueue('inbound-messages', {
    from: fromE164,
    body,
    channel: 'whatsapp',
    account_id: accountId,
    // The RAW receiving id (phone_number_id) — what brandForAccount() keys on
    //. Distinct from account_id, which is the resolved
    // Account _id above (and is '' when no Account matched). Absent ⇒ defaultBrand().
    ...(phoneNumberId && { receiving_id: phoneNumberId }),
    provider_message_id: wamid,
    raw: { ...msg, _meta: value.metadata, _wamid: wamid },
    received_at: receivedAt,
  }, { jobId: stableWebhookJobId('whatsapp-inbound', wamid) });

  // Mark the short-lived fast-path only AFTER BullMQ durably accepted the
  // stable-id job. Concurrent deliveries are still coalesced by BullMQ; this
  // marker merely avoids repeat DB work and preserves truthful response counts.
  const firstReceipt = await deduplicateEvent(waMsgKey, 300);
  if (!firstReceipt) {
    log.debug({ wamid }, 'WA inbound replay coalesced by stable BullMQ job id');
    return false;
  }
  log.info({ wamid, from: fromE164, type: msg.type, len: body.length }, 'WA inbound enqueued');
  return true;
}

function extractInboundBody(msg: WaInboundMessage): string {
  switch (msg.type) {
    case 'text':
      return msg.text?.body ?? '';
    case 'interactive': {
      const i = msg.interactive;
      if (i?.button_reply) return `[button] ${i.button_reply.title ?? i.button_reply.id ?? ''}`;
      if (i?.list_reply) return `[list] ${i.list_reply.title ?? i.list_reply.id ?? ''}`;
      return '[interactive]';
    }
    case 'button':
      return msg.button?.text ?? msg.button?.payload ?? '[button]';
    case 'reaction':
      return `[reaction ${msg.reaction?.emoji ?? '?'}]`;
    case 'image':
      return `[image]${msg.image?.caption ? ` ${msg.image.caption}` : ''}`;
    case 'video':
      return `[video]${msg.video?.caption ? ` ${msg.video.caption}` : ''}`;
    case 'audio':
      return '[audio]';
    case 'document':
      return `[document ${msg.document?.filename ?? ''}]${msg.document?.caption ? ` ${msg.document.caption}` : ''}`;
    case 'location':
      return `[location ${msg.location?.name ?? ''} ${msg.location?.latitude},${msg.location?.longitude}]`;
    case 'contacts':
      return '[contacts]';
    case 'sticker':
      return '[sticker]';
    default:
      return `[${msg.type ?? 'unknown'}]`;
  }
}

// ============================================================
// Delivery status updates
// ============================================================
export async function handleStatus(status: WaStatus, receivingId?: string): Promise<boolean> {
  const wamid = status.id;
  if (!wamid || !status.status) return false;

  const brand = brandForAccount(receivingId ?? '');
  const draft = await Message.findOne(withBrand(brand, { provider_message_id: wamid, direction: 'outbound' }));
  if (!draft) {
    log.debug({ wamid, status: status.status }, 'Status for unknown wamid — skipping');
    return false;
  }

  const now = status.timestamp ? new Date(parseInt(status.timestamp, 10) * 1000) : new Date();
  const updates: Record<string, unknown> = {};

  if (status.status === 'sent' && !(draft as { sent_at?: Date }).sent_at) updates['sent_at'] = now;
  if (status.status === 'delivered' && !(draft as { delivered_at?: Date }).delivered_at) updates['delivered_at'] = now;
  if (status.status === 'read' && !(draft as { read_at?: Date }).read_at) updates['read_at'] = now;

  if (status.status === 'failed') {
    updates['approval.status'] = 'dispatch_failed';
    const firstErr = status.errors?.[0];
    if (firstErr) {
      log.warn({ wamid, code: firstErr.code, message: firstErr.message }, 'WhatsApp send failed (status webhook)');
    }
  }

  // Authoritative per-category cost — overwrite the adapter's send-time
  // estimate (whatsapp-adapter.ts's inferCostInr, recorded at the same
  // outreach_metadata.wa_delivery.cost_inr key by orchestrator.ts's
  // executeDispatch) with Meta's real conversation category.
  if (status.pricing?.category && WA_CATEGORY_COST_INR[status.pricing.category] !== undefined) {
    const cost = WA_CATEGORY_COST_INR[status.pricing.category];
    const om = ((draft as { outreach_metadata?: Record<string, unknown> }).outreach_metadata ?? {}) as Record<string, unknown>;
    const wa = (om['wa_delivery'] ?? {}) as Record<string, unknown>;
    wa['conversation_category'] = status.pricing.category;
    wa['cost_inr'] = cost;
    wa['cost_source'] = 'authoritative';
    wa['conversation_id'] = status.conversation?.id;
    om['wa_delivery'] = wa;
    updates['outreach_metadata'] = om;
  }

  if (Object.keys(updates).length === 0) return false;
  await Message.updateOne(
    withBrand(brand, { _id: (draft as { _id: Types.ObjectId })._id }),
    { $set: updates },
  );
  // Only mark consumed after the durable Mongo write. A transient write error
  // must leave the provider replay eligible for another attempt.
  const dedupeKey = `${env().REDIS_KEY_PREFIX}replay:wa:status:${wamid}:${status.status}`;
  await deduplicateEvent(dedupeKey, 300);
  log.debug({ wamid, status: status.status }, 'WA status applied');
  return true;
}
