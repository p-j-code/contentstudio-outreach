/**
 * Instagram Graph API webhook receiver.
 *
 *   GET  /webhook/instagram — Meta verification handshake (one-time, at setup).
 *   POST /webhook/instagram — inbound DMs, reactions, story mentions, postbacks.
 *
 * Security
 * --------
 * POST verifies the `X-Hub-Signature-256` HMAC-SHA256 of the RAW request body
 * with `INSTAGRAM_APP_SECRET`. Without that secret set, the endpoint refuses
 * to process POSTs entirely (returns 200 but logs) — defense against an
 * attacker who guesses the URL and tries to inject fake leads.
 *
 * The raw body is stashed onto `req.rawBody` by the global express.json verify
 * callback (mounted in src/index.ts). Without that callback the HMAC can't be
 * computed (express.json consumes the stream).
 *
 * Payload shape — DIFFERENT from WhatsApp
 * ---------------------------------------
 * Where WA uses `entry[].changes[].value.messages[]`, IG uses
 * `entry[].messaging[]`. Each messaging entry has `sender.id` (IGSID of the
 * lead), `recipient.id` (our IG account), and one of:
 *   - message.text  → a real DM
 *   - message.attachments[] → media DM
 *   - message.is_echo → outbound message echoed back; we IGNORE these (our
 *     own sends would otherwise be re-ingested as inbound).
 *   - reaction → an emoji on one of our messages; engagement signal only.
 *   - postback → a quick-reply button tap.
 *   - read → delivery receipt; engagement signal only.
 *
 * IGSID persistence
 * -----------------
 * The first inbound from a lead is the moment we get their IGSID (the only
 * identifier the Graph API accepts for outbound sends). We persist it onto
 * `lead.channels.instagram.igsid` here, before enqueueing the orchestrator
 * job. After this point, the channel-selector / adapter / canSend can rely
 * on `igsid` being present whenever `isInInstagramWindow` is true.
 *
 * Always returns 200. Meta retries on non-2xx and we never want a retry storm.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { Types } from 'mongoose';
import type { Redis } from 'ioredis';
import { enqueue } from '../jobs/queue.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { Account } from '../db/models/account.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { withBrand } from '../db/brand-scope.js';
import { brandForAccount } from '../config/registry.js';
import { stableWebhookJobId } from './job-id.js';
import { bullmqConnection } from '../jobs/connection.js';

const log = createLogger('instagram-webhook');

// Test seam — override so unit tests don't hit real Redis.
let _redis: Redis | null = null;
export function __setWebhookRedis(client: Redis | null): void { _redis = client; }
function getRedis(): Redis { return _redis ?? bullmqConnection(); }

async function deduplicateEvent(key: string, ttlSecs: number): Promise<boolean> {
  try {
    const result = await getRedis().set(key, '1', 'EX', ttlSecs, 'NX');
    return result === 'OK';
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Replay dedup Redis error — failing open');
    return true;
  }
}

// Express's request type augmentation lives in webhooks/whatsapp.ts (module
// augmentation merges across files). No need to redeclare it here.

interface IgWebhookEnvelope {
  object?: string;
  entry?: Array<{
    id?: string;       // our IG business account id
    time?: number;
    messaging?: IgMessagingEvent[];
    // Some product paths (mentions, comments) come under `changes[]` instead
    // — we don't subscribe to those for the DM use case but parse defensively.
    changes?: Array<{ field?: string; value?: unknown }>;
  }>;
}

interface IgMessagingEvent {
  sender?: { id?: string };       // IGSID of the lead
  recipient?: { id?: string };    // our IG account id
  timestamp?: number;
  message?: IgInboundMessage;
  reaction?: { mid?: string; action?: 'react' | 'unreact'; emoji?: string };
  postback?: { mid?: string; payload?: string; title?: string };
  read?: { mid?: string };
  // The "messaging_referral" + "messaging_handover" event types exist but we
  // ignore them for now — niche, not needed for the reply-only flow.
}

interface IgInboundMessage {
  mid?: string;
  text?: string;
  is_echo?: boolean;        // echo of our OWN outbound — ignore!
  is_deleted?: boolean;
  is_unsupported?: boolean;
  attachments?: Array<{
    type?: 'image' | 'video' | 'audio' | 'file' | 'story_mention' | 'share' | 'ig_reel';
    payload?: { url?: string; sticker_id?: number };
  }>;
  quick_reply?: { payload?: string };
  // Replying to one of our messages → mid of the message being replied to.
  reply_to?: { mid?: string; story?: { id?: string; url?: string } };
}

export function createInstagramWebhookRouter(): Router {
  const router = createRouter();

  // ----- GET: Meta verification handshake -----
  router.get('/', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expected = process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;

    if (mode === 'subscribe' && typeof token === 'string' && expected && token === expected) {
      log.info('Instagram webhook verification handshake succeeded');
      res.status(200).send(typeof challenge === 'string' ? challenge : '');
      return;
    }
    log.warn(
      { mode, hasToken: !!token, configured: !!expected },
      'Instagram webhook verification rejected',
    );
    res.sendStatus(403);
  });

  // ----- POST: real events -----
  router.post('/', async (req: Request, res: Response) => {
    // Always 200 by the end — Meta retries aggressively on non-2xx.
    try {
      const appSecret = process.env.INSTAGRAM_APP_SECRET;
      if (!appSecret) {
        const agentEnv = env().AGENT_ENV;
        if (agentEnv === 'canary' || agentEnv === 'prod') {
          log.error(
            { AGENT_ENV: agentEnv },
            '[SECRET MISSING] INSTAGRAM_APP_SECRET is not set in canary/prod — ALL IG inbound events are being DROPPED',
          );
          // Routed through the resolving seam (falls back to TELEGRAM_DEFAULT_CHAT_ID).
          // The old `operator_chat_ids` config key was never defined anywhere, so
          // this alert was dead code in every env.
          sendToOperatorCritical(defaultBrand(), '⚠️ CRITICAL: INSTAGRAM_APP_SECRET is not set — all Instagram inbound events are being dropped silently. Check your .env / overlay immediately.')
            .catch(() => { /* alert failure is non-fatal */ });
        } else {
          log.warn('INSTAGRAM_APP_SECRET not set — refusing to process IG webhook POST');
        }
        res.status(200).json({ ok: true, skipped: 'no_app_secret' });
        return;
      }
      const sigHeader = req.header('x-hub-signature-256') ?? '';
      if (!verifySignature(req.rawBody, sigHeader, appSecret)) {
        log.warn({ sigHeader: sigHeader.slice(0, 20) }, 'Instagram webhook signature mismatch');
        res.status(200).json({ ok: true, skipped: 'bad_signature' });
        return;
      }

      const envelope = req.body as IgWebhookEnvelope;
      // Meta sends `object: 'instagram'` for IG webhooks (vs 'whatsapp_business_account' for WA).
      if (envelope?.object !== 'instagram') {
        log.debug({ object: envelope?.object }, 'Ignoring non-IG webhook event');
        res.status(200).json({ ok: true, skipped: 'wrong_object' });
        return;
      }

      let inboundCount = 0;
      let signalCount = 0;
      let transientFailures = 0;
      for (const entry of envelope.entry ?? []) {
        const ourAccountId = entry.id;
        for (const event of entry.messaging ?? []) {
          try {
            const handled = await handleMessagingEvent(event, ourAccountId);
            if (handled === 'inbound') inboundCount++;
            else if (handled === 'signal') signalCount++;
          } catch (err) {
            log.error({ err: (err as Error).message }, 'IG messaging event handler threw');
            transientFailures += 1;
          }
        }
      }

      if (inboundCount > 0 || signalCount > 0) {
        log.info({ inbound: inboundCount, signals: signalCount }, 'IG webhook processed');
      }
      if (transientFailures > 0) {
        res.status(503).json({
          ok: false,
          error: 'transient_processing_failure',
          inbound: inboundCount,
          signals: signalCount,
        });
        return;
      }
      res.status(200).json({ ok: true, inbound: inboundCount, signals: signalCount });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'IG webhook handler threw — requesting provider retry');
      res.status(503).json({ ok: false, error: 'transient_processing_failure' });
    }
  });

  return router;
}

// ============================================================
// Signature verification (same shape as WhatsApp webhook)
// ============================================================
function verifySignature(
  rawBody: Buffer | undefined,
  signatureHeader: string,
  secret: string,
): boolean {
  if (!rawBody || !signatureHeader) return false;
  const eq = signatureHeader.indexOf('=');
  if (eq < 0) return false;
  const algo = signatureHeader.slice(0, eq);
  const provided = signatureHeader.slice(eq + 1);
  if (algo !== 'sha256') return false;

  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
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
// Per-event dispatch
// ============================================================

/** What happened with this event:
 *    'inbound' = a real lead DM that was enqueued for the orchestrator
 *    'signal'  = an engagement signal (reaction, read, postback) — recorded locally
 *    'skipped' = noise we deliberately ignore (echo, deleted, no sender, etc.)
 */
type EventResult = 'inbound' | 'signal' | 'skipped';

async function handleMessagingEvent(
  event: IgMessagingEvent,
  ourAccountId?: string,
): Promise<EventResult> {
  // Critical: ignore echoes of our OWN outbound messages. Without this guard
  // every send we make would come back through the webhook and be enqueued
  // as inbound, creating an infinite loop with the orchestrator.
  if (event.message?.is_echo === true) {
    log.debug({ mid: event.message.mid }, 'Ignoring IG echo of our outbound');
    return 'skipped';
  }
  if (event.message?.is_deleted === true) return 'skipped';

  const igsid = event.sender?.id;
  if (!igsid) {
    log.debug('IG messaging event without sender.id — skipping');
    return 'skipped';
  }
  const brand = brandForAccount(ourAccountId ?? '');

  // Engagement-only signals: reactions, reads, postbacks → record but don't
  // route through the orchestrator's planner. They're not "messages".
  if (event.reaction) {
    const mid = event.reaction.mid;
    if (mid) {
      const key = `${env().REDIS_KEY_PREFIX}replay:ig:signal:reaction:${mid}`;
      const isNew = await deduplicateEvent(key, 300);
      if (!isNew) return 'signal';
    }
    await recordIgSignal(brand, igsid, 'reaction', { emoji: event.reaction.emoji, action: event.reaction.action });
    return 'signal';
  }
  if (event.read) {
    const mid = event.read.mid;
    if (mid) {
      const key = `${env().REDIS_KEY_PREFIX}replay:ig:signal:read:${mid}`;
      const isNew = await deduplicateEvent(key, 300);
      if (!isNew) return 'signal';
    }
    // Read receipts are best-effort marked on the most recent outbound. We
    // skip the lookup churn for now — record only.
    await recordIgSignal(brand, igsid, 'read', {});
    return 'signal';
  }
  if (event.postback && !event.message) {
    const mid = event.postback.mid;
    if (mid) {
      const key = `${env().REDIS_KEY_PREFIX}replay:ig:signal:postback:${mid}`;
      const isNew = await deduplicateEvent(key, 300);
      if (!isNew) return 'signal';
    }
    await recordIgSignal(brand, igsid, 'postback', {
      payload: event.postback.payload,
      title: event.postback.title,
    });
    return 'signal';
  }

  // Actual inbound message.
  const message = event.message;
  if (!message) return 'skipped';

  const mid = message.mid;
  if (!mid) {
    log.warn({ igsid }, 'IG inbound message without mid — skipping (cannot dedupe)');
    return 'skipped';
  }

  // The durable queue insertion is the idempotency boundary. Never claim the
  // replay marker before BullMQ accepts the stable-id job.
  const igMsgKey = `${env().REDIS_KEY_PREFIX}replay:ig:inbound-msg:${mid}`;

  // Idempotency backstop: catches replays after Redis TTL expires but Message
  // doc already exists. Do not remove — complements the Redis guard above.
  const existing = await Message.findOne(withBrand(brand, { provider_message_id: mid, direction: 'inbound' }))
    .select('_id')
    .lean();
  if (existing) {
    log.debug({ mid }, 'IG inbound already recorded — skipping (idempotent)');
    return 'skipped';
  }

  // Resolve the lead. Two strategies:
  //   1. Look up by stored IGSID (fast path — repeat conversation)
  //   2. Fall back to recently-stored IG handle from discovery (slow path — first DM)
  // If neither finds a lead, we still enqueue so the inbound worker can
  // create one or escalate — better to capture the message than to drop it.
  const lead = await findLeadByIgsid(igsid, brand);

  // Persist the IGSID onto the lead the moment we have it. This unlocks
  // outbound sends; without this step the adapter would have no way to reach
  // the lead even though we have an open conversation.
  if (lead) {
    await Lead.updateOne(
      withBrand(brand, { _id: lead._id }),
      { $set: { 'channels.instagram.igsid': igsid } },
    );
  }

  // Resolve which OUR account the message came TO.
  const accountId = await resolveOurAccountId(ourAccountId, brand);

  const body = extractInboundBody(message);
  const receivedAt = event.timestamp ? new Date(event.timestamp) : new Date();

  await enqueue('inbound-messages', {
    from: lead ? igsid : `igsid:${igsid}`,
    body,
    channel: 'instagram',
    account_id: accountId,
    // The RAW receiving id (our IG account id, entry.id / recipient.id) — what
    // brandForAccount() keys on. Distinct from account_id,
    // which is the resolved Account _id above. Absent ⇒ defaultBrand().
    ...(ourAccountId && { receiving_id: ourAccountId }),
    provider_message_id: mid,
    raw: { ...event, _our_account: ourAccountId, _mid: mid },
    received_at: receivedAt,
  }, { jobId: stableWebhookJobId('instagram-inbound', mid) });
  const firstReceipt = await deduplicateEvent(igMsgKey, 300);
  if (!firstReceipt) {
    log.debug({ mid }, 'IG inbound replay coalesced by stable BullMQ job id');
    return 'skipped';
  }
  log.info({ mid, igsid, has_lead: !!lead, len: body.length }, 'IG inbound enqueued');
  return 'inbound';
}

/** Find a Lead by IGSID first, then fall back to any handle-match (legacy /
 *  discovery-seeded leads without an IGSID yet). */
async function findLeadByIgsid(igsid: string, brand: string): Promise<{ _id: Types.ObjectId } | null> {
  const byIgsid = await Lead.findOne(withBrand(brand, { 'channels.instagram.igsid': igsid }))
    .select('_id')
    .lean();
  if (byIgsid) return byIgsid as { _id: Types.ObjectId };
  // No handle-fallback at the webhook layer — we cannot derive a handle from
  // an IGSID, only the other direction. If this is a brand-new conversation
  // for an unknown lead, the inbound worker is responsible for creating a
  // Lead record (or routing it to a manual-review queue).
  return null;
}

async function resolveOurAccountId(igAccountId: string | undefined, brand: string): Promise<string> {
  if (!igAccountId) return '';
  const acct = await Account.findOne(withBrand(brand, { channel: 'instagram', identifier: igAccountId }))
    .select('_id')
    .lean();
  return acct ? String(acct._id) : '';
}

function extractInboundBody(msg: IgInboundMessage): string {
  if (msg.text) return msg.text;
  if (msg.is_unsupported) return '[unsupported]';
  if (msg.reply_to?.story) {
    // The lead replied to one of OUR stories. High-intent signal — call it
    // out so operators see it on the approval card.
    return '[story_reply]';
  }
  const attachments = msg.attachments ?? [];
  if (attachments.length > 0) {
    const first = attachments[0];
    switch (first?.type) {
      case 'image': return '[image]';
      case 'video': return '[video]';
      case 'audio': return '[audio]';
      case 'file': return '[file]';
      case 'ig_reel': return '[ig_reel]';
      case 'share': return '[share]';
      case 'story_mention':
        // The lead mentioned us in their story. Highest-intent signal — same
        // as story reply, treat as a warm engagement opener.
        return '[story_mention]';
      default: return '[attachment]';
    }
  }
  if (msg.quick_reply?.payload) {
    return `[quick_reply] ${msg.quick_reply.payload}`;
  }
  return '[empty]';
}

/** Record an engagement signal without spinning up the full orchestrator. */
async function recordIgSignal(
  brand: string,
  igsid: string,
  kind: 'reaction' | 'read' | 'postback',
  payload: Record<string, unknown>,
): Promise<void> {
  const lead = await Lead.findOne(withBrand(brand, { 'channels.instagram.igsid': igsid }))
    .select('_id signals')
    .lean();
  if (!lead) return;
  // For now, just bump a counter under signals. Future enhancement: feed
  // this into the conversation-score worker as a positive signal.
  const path = `signals.ig_${kind}_count`;
  await Lead.updateOne(withBrand(brand, { _id: lead._id }), { $inc: { [path]: 1 } });
  log.debug({ igsid, kind, payload }, 'IG engagement signal recorded');
}
