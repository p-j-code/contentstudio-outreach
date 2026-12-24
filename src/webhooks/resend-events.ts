/**
 * Resend webhook event handler.
 *
 * POST /webhook/resend-events — receives Resend delivery events.
 * Hard bounces and spam complaints mark lead.channels.email.verified = false.
 *
 * Signature verification via Svix (Resend's webhook signing library).
 * - No secret configured: 200-no-action (backward compat for unconfigured deploys)
 * - Secret set, bad/missing signature: 400 (do not process, Resend won't retry 4xx)
 * - Verified, processing succeeds: 200, svix-id marked consumed (dedup)
 * - Verified, processing throws (e.g. a Mongo write error): 500, svix-id is
 *   NOT marked consumed so Svix's at-least-once redelivery reprocesses it
 */

import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import type { HydratedDocument } from 'mongoose';
import type { Redis } from 'ioredis';
import { Webhook } from 'svix';
import { createLogger } from '../utils/logger.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { EmailSuppression } from '../db/models/email-suppression.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { bullmqConnection } from '../jobs/connection.js';
import { randomUUID } from 'node:crypto';

const log = createLogger('resend-events-webhook');

// After N soft bounces for the same address we hard-suppress. Matches common
// ESP best-practice thresholds for transient failures. Config-keyed —
// see outreach.email.soft_bounce_suppress_threshold; falls back to this
// default when unset.
const DEFAULT_SOFT_BOUNCE_SUPPRESS_THRESHOLD = 3;

// Svix (Resend's webhook signer) redelivers at-least-once on any non-2xx or
// dropped connection, with a retry schedule that can span up to ~24h. A
// redelivery of an already-processed event must be a no-op — the soft-bounce
// path below uses $inc, which is atomic (safe under concurrent calls) but NOT
// idempotent (safe under repeated calls), so an undeduped redelivery would
// inflate soft_bounce_count and could hit the suppression threshold on fewer
// than N real distinct bounces.
//
// the dedup marker is now only WRITTEN after processing succeeds — a
// throw during processing (e.g. a Mongo write error) leaves no marker behind,
// so the handler responds non-2xx and Svix's redelivery reprocesses the event
// from scratch instead of it being silently dropped forever.
const RESEND_DEDUP_TTL_SECS = 86400;

// Test seam — override so unit tests don't hit real Redis.
let _redis: Redis | null = null;
export function __setResendWebhookRedis(client: Redis | null): void { _redis = client; }
function getRedis(): Redis { return _redis ?? bullmqConnection(); }

type EventClaim =
  | { state: 'claimed'; token: string }
  | { state: 'done' | 'busy' | 'unavailable' };

const RESEND_PROCESSING_LEASE_SECS = 300;

/** Atomically lease one svix-id. Concurrent deliveries never both execute the
 * soft-bounce `$inc`; a busy/unavailable claim receives non-2xx so Svix retries. */
async function claimEvent(key: string): Promise<EventClaim> {
  const token = randomUUID();
  try {
    const claimed = await getRedis().set(
      key,
      `processing:${token}`,
      'EX',
      RESEND_PROCESSING_LEASE_SECS,
      'NX',
    );
    if (claimed === 'OK') return { state: 'claimed', token };
    const current = await getRedis().get(key);
    if (current === 'done' || current === '1') return { state: 'done' };
    return { state: 'busy' };
  } catch (err) {
    log.error({ key, err: (err as Error).message }, 'Resend event lease unavailable — requesting retry');
    return { state: 'unavailable' };
  }
}

async function markEventProcessed(key: string, ttlSecs: number): Promise<void> {
  await getRedis().set(key, 'done', 'EX', ttlSecs);
}

async function releaseEventClaim(key: string, token: string): Promise<void> {
  try {
    const current = await getRedis().get(key);
    if (current === `processing:${token}`) await getRedis().del(key);
  } catch (err) {
    log.warn({ key, err: (err as Error).message }, 'Could not release failed Resend event lease; TTL will recover it');
  }
}

interface ResendEmailEvent {
  type: string;
  data: {
    to?: string[];
    email_id?: string;
    bounce?: {
      type?: 'hard' | 'soft' | null;
    };
    /** Echoed back from the tags the sender attached. email-adapter.ts only
     *  sets `[{name:'brand', value:<brand>}]` when outreach.email.
     *  warm_from_split_enabled is true (tagging is gated behind the same
     *  flag as the warm/cold split, so a default-config send stays
     *  byte-identical to pre-phase behavior) — with the flag off, tags is
     *  absent and extractEventBrand() below falls back to defaultBrand().
     *  Resend's webhook payload shape for this isn't strictly pinned, so
     *  both the send-side array-of-{name,value} and a plain object map are
     *  accepted. */
    tags?: Array<{ name?: string; value?: string }> | Record<string, unknown>;
    [key: string]: unknown;
  };
}

/** Recover the brand a bounce/complaint event belongs to from its echoed
 *  tags. Returns undefined when absent (warm_from_split_enabled is off, older
 *  sends, or a malformed payload) — callers fall back to defaultBrand(). */
function extractEventBrand(event: ResendEmailEvent): string | undefined {
  const tags = event.data?.tags;
  if (!tags) return undefined;
  if (Array.isArray(tags)) {
    const hit = tags.find((t) => t?.name === 'brand');
    return typeof hit?.value === 'string' ? hit.value : undefined;
  }
  const value = (tags as Record<string, unknown>).brand;
  return typeof value === 'string' ? value : undefined;
}

export function createResendEventsRouter(): Router {
  const router = createRouter();

  router.post('/', async (req: Request, res: Response) => {
    const secret = process.env.RESEND_WEBHOOK_SECRET;

    if (!secret) {
      const agentEnv = env().AGENT_ENV;
      if (agentEnv === 'canary' || agentEnv === 'prod') {
        log.error(
          { AGENT_ENV: agentEnv },
          '[SECRET MISSING] RESEND_WEBHOOK_SECRET is not set in canary/prod — ALL Resend email events are being DROPPED',
        );
        // Routed through the resolving seam (falls back to TELEGRAM_DEFAULT_CHAT_ID).
        // The old `operator_chat_ids` config key was never defined anywhere, so
        // this alert was dead code in every env.
        sendToOperatorCritical(defaultBrand(), '⚠️ CRITICAL: RESEND_WEBHOOK_SECRET is not set — all Resend email events are being dropped silently. Check your .env / overlay immediately.')
          .catch(() => { /* alert failure is non-fatal */ });
      } else {
        log.warn('RESEND_WEBHOOK_SECRET not configured — Resend webhook events are UNAUTHENTICATED. Set this in prod.');
      }
      // Return 200 with no-action so Resend does not retry. Maintains backward
      // compatibility for deployments that haven't configured signing yet.
      res.status(200).json({ ok: true, verified: false, reason: 'secret_not_configured' });
      return;
    }

    // Verify Svix signature
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    const svixId = req.headers['svix-id'] as string | undefined;
    const svixTimestamp = req.headers['svix-timestamp'] as string | undefined;
    const svixSignature = req.headers['svix-signature'] as string | undefined;

    if (!rawBody || !svixId || !svixTimestamp || !svixSignature) {
      log.warn(
        { hasSvixId: !!svixId, hasSvixTimestamp: !!svixTimestamp, hasSvixSig: !!svixSignature, hasRawBody: !!rawBody },
        'Resend webhook: missing required Svix headers or body — rejecting',
      );
      res.status(400).json({ ok: false, error: 'missing_svix_headers' });
      return;
    }

    try {
      const wh = new Webhook(secret);
      wh.verify(rawBody, {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      });
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Resend webhook: Svix signature verification failed — rejecting');
      res.status(400).json({ ok: false, error: 'invalid_signature' });
      return;
    }

    // Signature verified. Atomically lease the svix-id so concurrent identical
    // deliveries cannot both mutate the soft-bounce counter.
    const dedupKey = `${env().REDIS_KEY_PREFIX}replay:resend:event:${svixId}`;
    const claim = await claimEvent(dedupKey);
    if (claim.state === 'done') {
      log.debug({ svixId }, 'Resend webhook: duplicate svix-id — skipping (already processed)');
      res.status(200).json({ ok: true, skipped: 'duplicate' });
      return;
    }
    if (claim.state !== 'claimed') {
      res.status(503).json({ ok: false, error: claim.state === 'busy' ? 'event_in_progress' : 'dedup_unavailable' });
      return;
    }

    // Process event. Only reached for a not-yet-processed svix-id.
    try {
      const event = req.body as ResendEmailEvent;
      log.debug({ event_type: event?.type }, 'Resend webhook event received');

      if (!event?.type) {
        log.warn({ body: req.body }, 'Received event with no type field — ignoring');
        await markEventProcessed(dedupKey, RESEND_DEDUP_TTL_SECS);
        res.status(200).json({ ok: true });
        return;
      }

      if (event.type === 'email.bounced' || event.type === 'email.complained') {
        const recipients: string[] = event.data?.to ?? [];
        // Brand-aware lookup: resolved from the tags the sender echoed
        // back (email-adapter.ts only tags `brand` when warm_from_split_enabled
        // is on — see the `tags` field comment above); falls back to
        // defaultBrand() when the flag is off, for sends that predate this, or
        // for a tag-less/malformed payload. Without this, two leads sharing one
        // address in different brands could have the WRONG brand's lead
        // suppressed by a bounce meant for the other (once tagging is live).
        const eventBrand = extractEventBrand(event) ?? defaultBrand();
        const softBounceThreshold =
          config().forBrand(eventBrand).agent.outreach?.email?.soft_bounce_suppress_threshold ??
          DEFAULT_SOFT_BOUNCE_SUPPRESS_THRESHOLD;

        for (const recipient of recipients) {
          if (!recipient || !recipient.includes('@')) continue;
          const normalized = recipient.toLowerCase().trim();

          // Determine severity BEFORE lead lookup so we can hard-suppress even when no lead exists.
          // Resend payload: event.data.bounce.type === 'hard' | 'soft'.
          // Unknown/null bounce type treated as hard for safety.
          const isComplaint = event.type === 'email.complained';
          const bounceKind = event.data?.bounce?.type ?? null; // 'hard' | 'soft' | null
          const isHard = isComplaint || bounceKind === 'hard' || bounceKind === null;

          const lead = (await Lead.findOne(
            withBrand(eventBrand, {
              'channels.email.address': { $regex: new RegExp(`^${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
            }),
          )) as HydratedDocument<LeadDoc> | null;

          if (isHard) {
            // Hard bounce or complaint → permanent suppression
            const suppressionSource = isComplaint ? 'complaint' : 'hard_bounce';

            if (!lead) {
              log.warn({ recipient, event_type: event.type }, 'No lead found for bounced/complained email — suppressing address globally');
              await EmailSuppression.updateOne(
                { address: normalized },
                { $set: { address: normalized, source: suppressionSource } },
                { upsert: true },
              );
              continue;
            }

            if (lead.channels?.email) {
              lead.channels.email.verified = false;
              lead.channels.email.unsubscribed = true;
              lead.channels.email.unsubscribedAt = new Date();
              lead.channels.email.bounceType = isComplaint ? 'complaint' : 'hard_bounce';
              lead.markModified('channels.email');
            }
            lead.pipeline_stage = 'do_not_contact' as LeadDoc['pipeline_stage'];
            await lead.save();
            await EmailSuppression.updateOne(
              { address: normalized },
              { $set: { address: normalized, source: suppressionSource, lead_id: lead._id } },
              { upsert: true },
            );
            log.warn(
              { recipient, lead_id: String(lead._id), event_type: event.type, bounceKind },
              'Lead email hard-suppressed after bounce/complaint: do_not_contact',
            );
          } else {
            // Soft bounce → atomic increment; suppress only after threshold
            if (!lead) {
              log.info({ recipient, event_type: event.type }, 'Soft bounce but no matching lead — no action');
              continue;
            }

            // Atomic $inc prevents concurrent webhook calls from both reading count=0
            // and both saving count=1 (lost-increment race).
            const updated = await Lead.findOneAndUpdate(
              withBrand(eventBrand, { _id: lead._id }),
              {
                $inc: { 'channels.email.soft_bounce_count': 1 } as Record<string, number>,
                $set: { 'channels.email.bounceType': 'soft_bounce' },
              },
              { returnDocument: 'after' },
            );
            if (!updated) {
              log.info({ recipient }, 'Soft bounce: lead disappeared after lookup — no action');
              continue;
            }
            const currentCount = updated.channels?.email?.soft_bounce_count ?? 1;

            if (currentCount >= softBounceThreshold) {
              await Lead.updateOne(
                withBrand(eventBrand, { _id: lead._id }),
                {
                  $set: {
                    'channels.email.verified': false,
                    'channels.email.unsubscribed': true,
                    'channels.email.unsubscribedAt': new Date(),
                    pipeline_stage: 'do_not_contact' as LeadDoc['pipeline_stage'],
                  },
                },
              );
              await EmailSuppression.updateOne(
                { address: normalized },
                { $set: { address: normalized, source: 'soft_bounce_threshold', lead_id: lead._id } },
                { upsert: true },
              );
              log.warn(
                { recipient, lead_id: String(lead._id), soft_bounce_count: currentCount, threshold: softBounceThreshold },
                'Lead email suppressed after repeated soft bounces — threshold reached',
              );
            } else {
              log.info(
                { recipient, lead_id: String(lead._id), soft_bounce_count: currentCount, threshold: softBounceThreshold },
                'Soft bounce recorded — below suppression threshold',
              );
            }
          }
        }
      } else {
        log.debug({ event_type: event.type }, 'Unhandled Resend event type — no action taken');
      }

      // Mark consumed ONLY now that every recipient/event branch above has
      // completed without throwing — a throw anywhere above skips this and
      // falls to the catch block, which does NOT mark the event consumed.
      await markEventProcessed(dedupKey, RESEND_DEDUP_TTL_SECS);
      res.status(200).json({ ok: true });
    } catch (err) {
      await releaseEventClaim(dedupKey, claim.token);
      log.error(
        { err: (err as Error).message },
        'Resend webhook: error processing event — NOT marking consumed so Svix redelivers',
      );
      // Non-2xx (not 200) so Svix's retry mechanism redelivers this event —
      // the dedup marker above was never written, so the redelivery is
      // processed as new, not skipped as a duplicate.
      res.status(500).json({ ok: false, error: 'processing_failed' });
    }
  });

  return router;
}
