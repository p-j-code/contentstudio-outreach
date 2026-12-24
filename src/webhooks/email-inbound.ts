/**
 * Inbound email webhook for Google Workspace routing.
 *
 * POST /webhook/email-inbound — receives parsed inbound emails forwarded by
 * Google Workspace mail routing rules. Parses the payload and enqueues an
 * inbound-messages job for the orchestrator.
 *
 * Body schema: { from, to, message_id?, subject?, body_text?, body_html?, received_at? }
 *
 * Idempotency
 * -----------
 * Two-layer dedup mirroring the WA/IG webhook pattern:
 *   Layer 1: Redis SET NX keyed on RFC 2822 Message-Id (or content hash fallback).
 *   Layer 2: Message.findOne DB backstop — catches replays after Redis TTL expires.
 * Dedup hits return HTTP 200 (never 4xx) so GWS doesn't retry or bounce the mail.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import type { Redis } from 'ioredis';
import { enqueue } from '../jobs/queue.js';
import { Message } from '../db/models/message.js';
import { bullmqConnection } from '../jobs/connection.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { withBrand } from '../db/brand-scope.js';
import { brandForAccount } from '../config/registry.js';
import { stableWebhookJobId } from './job-id.js';

const log = createLogger('email-inbound-webhook');

// Test seam — override so unit tests don't hit real Redis.
let _redis: Redis | null = null;
export function __setEmailWebhookRedis(client: Redis | null): void { _redis = client; }
function getRedis(): Redis { return _redis ?? bullmqConnection(); }

/**
 * Returns true if this is a new event (safe to process).
 * Returns false if already seen within the TTL window (replay — skip).
 * Fails open on Redis error (processes the event anyway).
 * Mirrors the identical implementation in src/webhooks/whatsapp.ts.
 */
async function deduplicateEvent(key: string, ttlSecs: number): Promise<boolean> {
  try {
    const result = await getRedis().set(key, '1', 'EX', ttlSecs, 'NX');
    return result === 'OK';
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Replay dedup Redis error — failing open');
    return true;
  }
}

interface EmailInboundPayload {
  from: string;
  to: string;
  /** Email RFC 2822 Message-Id header value, forwarded by the Google Workspace
   *  routing rule in the JSON body. Used as the idempotency key. */
  message_id?: string;
  subject?: string;
  body_text?: string;
  body_html?: string;
  received_at?: string;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function verifyInboundSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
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

function isValidEmailAddress(addr: string): boolean {
  if (typeof addr !== 'string') return false;
  const at = addr.indexOf('@');
  if (at < 1) return false;
  if (at === addr.length - 1) return false;
  if (addr.includes(' ')) return false;
  const domain = addr.slice(at + 1);
  if (!domain.includes('.')) return false;
  if (domain.startsWith('.') || domain.endsWith('.')) return false;
  return true;
}

const EMAIL_DEDUP_TTL_SECS = 3600; // 1 hour — covers GWS retry window

/**
 * Build a stable dedup key for an inbound email.
 *
 * Primary: the RFC 2822 Message-Id value (globally unique per message).
 * Fallback: sha256 of from+to+subject+received_at (for forwarders that strip
 * Message-Id). The fallback is stable across re-deliveries of the same email
 * IF the forwarder preserves the received_at timestamp.
 *
 * The key is prefixed with the Redis namespace and tagged 'email:inbound-msg'
 * to avoid collisions with WA/IG dedup keys.
 */
export function emailDedupKey(
  messageId: string | undefined,
  from: string,
  to: string,
  subject: string | undefined,
  receivedAt: Date,
): { key: string; isFallback: boolean } {
  const prefix = `${env().REDIS_KEY_PREFIX}replay:email:inbound-msg:`;

  const raw = (messageId ?? '').trim();
  if (raw) {
    // Normalize: Message-Id is case-insensitive; strip surrounding angle brackets.
    const normalized = raw.replace(/^<|>$/g, '').toLowerCase();
    return { key: `${prefix}${normalized}`, isFallback: false };
  }

  // Fallback: deterministic hash over identifying fields.
  const fallbackPrefix = `${env().REDIS_KEY_PREFIX}replay:email:inbound-fallback:`;
  const seed = `${from.toLowerCase()}:${to.toLowerCase()}:${(subject ?? '').trim()}:${receivedAt.toISOString()}`;
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 40);
  return { key: `${fallbackPrefix}${hash}`, isFallback: true };
}

export function createEmailInboundRouter(): Router {
  const router = createRouter();

  router.post('/', async (req: Request, res: Response) => {
    try {
      const body = req.body as Partial<EmailInboundPayload>;

    // Authenticate before any application logic.
    const secret = env().EMAIL_INBOUND_SECRET;
    if (!secret) {
      // No secret configured — 200-no-action. Google Workspace bounces email
      // back to sender on 4xx, so we must not return an error here in dev/local.
      log.warn('EMAIL_INBOUND_SECRET not set — accepting without signature check');
      res.status(200).json({ ok: true, skipped: 'no_secret' });
      return;
    }
    const sigHeader = req.header('x-inbound-secret');
    if (!verifyInboundSignature(req.rawBody, sigHeader ?? undefined, secret)) {
      log.warn({ sigHeader: sigHeader ? sigHeader.slice(0, 20) : 'missing' }, 'Email inbound signature invalid');
      res.status(401).json({ ok: false, error: 'invalid_signature' });
      return;
    }

    if (!body.from || !body.to) {
      log.warn({ fields: Object.keys(body) }, 'Email inbound missing required fields: from, to');
      res.status(400).json({ ok: false, error: 'missing required fields: from, to' });
      return;
    }

    if (!isValidEmailAddress(body.from)) {
      log.warn({ from: body.from }, 'Email inbound: invalid from address');
      res.status(400).json({ ok: false, error: 'invalid from address' });
      return;
    }

    const textBody = body.body_text?.trim() ?? (body.body_html ? stripHtml(body.body_html) : '');
    if (!textBody) {
      log.warn({ from: body.from }, 'Email inbound has no parseable body content');
      res.status(400).json({ ok: false, error: 'no parseable body content (body_text or body_html required)' });
      return;
    }

    const receivedAt = body.received_at ? new Date(body.received_at) : new Date();
    if (isNaN(receivedAt.getTime())) {
      res.status(400).json({ ok: false, error: 'invalid received_at timestamp' });
      return;
    }

    // Derive a stable provider key, but do not claim it before BullMQ accepts
    // the job. A pre-enqueue claim turns a transient queue failure into a
    // permanent loss when the forwarder retries the same Message-Id.
    const { key: dedupKey, isFallback } = emailDedupKey(body.message_id, body.from, body.to, body.subject, receivedAt);
    const brand = brandForAccount(body.to);

    // DB backstop: catches replays after the Redis TTL expires but the Message doc
    // already exists — orchestrator.handleInbound() stamps provider_message_id
    // (this dedupKey) on the inbound Message it creates, so this query matches.
    const existingMsg = await Message.findOne(withBrand(brand, { provider_message_id: dedupKey, direction: 'inbound' }))
      .select('_id')
      .lean();
    if (existingMsg) {
      log.debug({ dedupKey, from: body.from }, 'Email inbound already recorded — skipping (DB backstop)');
      res.status(200).json({ ok: true, skipped: 'duplicate' });
      return;
    }

    log.info(
      { from: body.from, to: body.to, subject: body.subject, body_preview: textBody.slice(0, 60) },
      'Inbound email received',
    );

    try {
      const jobId = await enqueue('inbound-messages', {
        from: body.from,
        body: textBody,
        channel: 'email',
        account_id: body.to,
        receiving_id: body.to,
        provider_message_id: dedupKey,
        raw: { ...body, _email_dedup_key: dedupKey },
        received_at: receivedAt,
      }, { jobId: stableWebhookJobId('email-inbound', dedupKey) });

      const firstReceipt = await deduplicateEvent(dedupKey, EMAIL_DEDUP_TTL_SECS);
      if (!firstReceipt) {
        log.debug(
          { dedupKey, isFallback, from: body.from },
          'Email inbound replay coalesced by stable BullMQ job id',
        );
        res.status(200).json({ ok: true, skipped: 'duplicate' });
        return;
      }

      res.json({ ok: true, queued: true, job_id: jobId });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Failed to enqueue inbound email');
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Email inbound handler failed before durable acceptance');
      res.status(500).json({ ok: false, error: 'processing_failed' });
    }
  });

  return router;
}
