/**
 * Razorpay webhook receiver — the money-touching, security-critical
 * inbound endpoint.
 *
 *   POST /webhook/razorpay — Razorpay events; we act only on the "paid" ones
 *                            (`payment_link.paid`, `payment.captured`).
 *
 * Security
 * --------
 * POST verifies the `X-Razorpay-Signature` header — an HMAC-SHA256 of the RAW
 * request body with `RAZORPAY_WEBHOOK_SECRET` — using the SAME construction as
 * whatsapp.ts's verifySignature (createHmac('sha256', secret).update(rawBody)
 * .digest('hex') + timingSafeEqual with a length pre-check). The ONLY difference
 * from whatsapp/content-posted is the header ENCODING: Razorpay sends a BARE hex
 * digest (no `sha256=` prefix). An invalid or missing signature is rejected
 * BEFORE any state is touched — zero DB writes, zero enqueues. Without the secret
 * set the endpoint refuses to process POSTs entirely (fail-closed 200-drop +
 * canary/prod alert, mirroring whatsapp/content-posted).
 *
 * The raw body is read off `req.rawBody`, stashed by the single global
 * `express.json({ verify })` capture in src/index.ts — we REUSE it, never add a
 * second body capture. Computing the digest over the exact signed bytes (never
 * `JSON.stringify(req.body)`, which can reorder keys / change whitespace) is what
 * makes the comparison correct and non-forgeable.
 *
 * Idempotency: the actual won-advance + revenue-record is an atomic CAS in
 * won-reconciliation.ts (advanceLeadToWon), so a Razorpay retry / replayed
 * delivery advances the lead and records revenue exactly ONCE. This webhook stays
 * thin: verify → parse → hand to reconcilePaidPayment → 2xx.
 *
 * Authentication rejects and irrelevant events remain 2xx no-ops. Verified paid
 * events return 5xx on transient reconciliation failures so Razorpay redelivery
 * can recover them instead of silently losing revenue state.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { reconcilePaidPayment, type ReconcilePaidInput } from '../close/won-reconciliation.js';

const log = createLogger('razorpay-webhook');

// Express's `req.rawBody` augmentation lives in webhooks/whatsapp.ts (module
// augmentation merges across files). No need to redeclare it here.

/** The events we treat as "the customer paid". */
const PAID_EVENTS = new Set(['payment_link.paid', 'payment.captured']);

// Minimal Razorpay webhook envelope — only the fields we read.
interface RazorpayEntity {
  id?: string;
  amount?: number;        // paise
  amount_paid?: number;   // paise (payment_link entity)
  created_at?: number;    // epoch seconds
  status?: string;
  notes?: Record<string, unknown>;
}
interface RazorpayWebhookEnvelope {
  event?: string;
  payload?: {
    payment_link?: { entity?: RazorpayEntity };
    payment?: { entity?: RazorpayEntity };
  };
}

/**
 * Extract the paid-event facts we need from a verified envelope, or null when
 * this is not a paid event we act on. `amount`/`amount_paid` are PAISE → INR is
 * `/100`. `proposal_id` comes from the payment-link `notes` we stamped at link
 * creation (buildRazorpayPaymentLinkRequest), falling back to the payment
 * entity's notes. Nothing here is invented — every value is read off the payload.
 */
export function parseRazorpayPaidEvent(
  envelope: RazorpayWebhookEnvelope,
  receivedAt: Date,
): ReconcilePaidInput | null {
  if (!envelope.event || !PAID_EVENTS.has(envelope.event)) return null;

  const link = envelope.payload?.payment_link?.entity;
  const payment = envelope.payload?.payment?.entity;

  // Prefer the payment-link's own paid amount, then the payment's amount.
  const paise =
    (typeof link?.amount_paid === 'number' ? link.amount_paid : undefined) ??
    (typeof link?.amount === 'number' ? link.amount : undefined) ??
    (typeof payment?.amount === 'number' ? payment.amount : undefined);
  if (typeof paise !== 'number' || paise <= 0) {
    log.warn({ event: envelope.event }, 'Paid event carried no usable amount — skipping');
    return null;
  }
  const amount_inr = Math.round(paise) / 100;

  const notes = (link?.notes ?? payment?.notes ?? {}) as Record<string, unknown>;
  const proposal_id = typeof notes.proposal_id === 'string' ? notes.proposal_id : undefined;

  // Payment capture time (epoch seconds) → Date; fall back to webhook receipt.
  const createdAt = payment?.created_at ?? link?.created_at;
  const paid_at =
    typeof createdAt === 'number' && Number.isFinite(createdAt)
      ? new Date(createdAt * 1000)
      : receivedAt;

  return {
    amount_inr,
    paid_at,
    ...(proposal_id ? { proposal_id } : {}),
    ...(link?.id ? { payment_link_id: link.id } : {}),
    ...(payment?.id ? { payment_id: payment.id } : {}),
  };
}

export function createRazorpayWebhookRouter(): Router {
  const router = createRouter();

  // ----- POST: Razorpay events -----
  router.post('/', async (req: Request, res: Response) => {
    // Only durable/terminal outcomes receive 2xx; transient reconciliation
    // failures intentionally request Razorpay redelivery.
    try {
      const secret = env().RAZORPAY_WEBHOOK_SECRET;
      if (!secret) {
        const agentEnv = env().AGENT_ENV;
        if (agentEnv === 'canary' || agentEnv === 'prod') {
          log.error(
            { AGENT_ENV: agentEnv },
            '[SECRET MISSING] RAZORPAY_WEBHOOK_SECRET is not set in canary/prod — ALL Razorpay paid events are being DROPPED (won reconciliation is blind)',
          );
          // Routed through the resolving seam (falls back to TELEGRAM_DEFAULT_CHAT_ID).
          // The old `operator_chat_ids` config key was never defined anywhere, so
          // this alert was dead code in every env.
          sendToOperatorCritical(
            defaultBrand(),
            '⚠️ CRITICAL: RAZORPAY_WEBHOOK_SECRET is not set — all Razorpay paid events are being dropped silently (deals will never reconcile to won). Check your .env / overlay immediately.',
          ).catch(() => { /* alert failure is non-fatal */ });
        } else {
          log.warn('RAZORPAY_WEBHOOK_SECRET not set — refusing to process Razorpay webhook POST');
        }
        const live = agentEnv === 'canary' || agentEnv === 'prod';
        res.status(live ? 503 : 200).json({
          ok: false,
          skipped: 'no_secret',
          ...(live ? { error: 'webhook_not_configured' } : {}),
        });
        return;
      }

      const sigHeader = req.header('x-razorpay-signature') ?? '';
      if (!verifySignature(req.rawBody, sigHeader, secret)) {
        log.warn({ sigHeader: sigHeader.slice(0, 20) }, 'Razorpay webhook signature mismatch — rejected (no state change)');
        res.status(200).json({ ok: true, skipped: 'bad_signature' });
        return;
      }

      const envelope = req.body as RazorpayWebhookEnvelope;
      const parsed = parseRazorpayPaidEvent(envelope, new Date());
      if (!parsed) {
        log.debug({ event: envelope?.event }, 'Razorpay webhook — not a paid event we act on; ignoring');
        res.status(200).json({ ok: true, skipped: 'ignored_event', event: envelope?.event });
        return;
      }

      const result = await reconcilePaidPayment(parsed);
      log.info(
        {
          event: envelope.event,
          status: result.status,
          lead_id: result.lead_id,
          proposal_id: result.proposal_id,
          revenue_inr: result.revenue_inr,
        },
        'Razorpay paid event reconciled',
      );
      res.status(200).json({ ok: true, status: result.status });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Razorpay reconciliation failed — requesting provider retry');
      res.status(500).json({ ok: false, error: 'reconciliation_failed' });
    }
  });

  return router;
}

// ============================================================
// Signature verification
// ============================================================
/**
 * Verify an HMAC-SHA256 over the RAW request bytes. SAME construction as
 * whatsapp.ts's verifySignature (createHmac('sha256', secret).update(rawBody)
 * .digest('hex') + timingSafeEqual after a length pre-check), differing only in
 * that Razorpay's `X-Razorpay-Signature` is a BARE hex digest (no `sha256=`
 * prefix). The digest is over `rawBody` — the exact bytes Razorpay signed —
 * never the re-serialized object.
 */
export function verifyRazorpaySignature(
  rawBody: Buffer | undefined,
  signatureHeader: string,
  secret: string,
): boolean {
  if (!rawBody || !signatureHeader) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  // Timing-safe compare — Buffers must be the same length, so pre-check.
  const a = Buffer.from(signatureHeader, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// Internal alias kept private-named to mirror whatsapp.ts's `verifySignature`
// call site inside the router without shadowing the exported name.
const verifySignature = verifyRazorpaySignature;
