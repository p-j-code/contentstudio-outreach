/**
 * SMS delivery-receipt webhook receiver.
 *
 *   POST /webhook/sms/exotel-status — Exotel SMS delivery-receipt callback
 *   (form-urlencoded), the receiver sms-adapter.ts's doc comments promised.
 *
 * Mirrors voice.ts's /exotel-status leg exactly: ALWAYS returns 200 (Exotel
 * retries aggressively on non-2xx — we never want a retry storm), verifies the
 * canonical Basic Authorization header first (with a deprecated `?secret=`
 * fallback for already-provisioned callbacks), and writes the matching Message
 * row DIRECTLY (a single updateOne, no queue, no AI call) — mirroring
 * whatsapp.ts's handleStatus(). SMS rides the same Exotel account as voice, so
 * both share VOICE_TELEPHONY_WEBHOOK_SECRET rather than growing a second secret.
 *
 * Correlation: by `{brand, provider_message_id}` — sms-adapter.ts supplies a
 * per-send StatusCallback carrying the originating brand, while SMSMessage.Sid
 * is persisted by executeDispatch's post-send update. Exact match, no fuzzy
 * correlation. Missing brand falls back only to defaultBrand() for callbacks
 * issued before this contract; a supplied invalid brand fails closed. Mock
 * sends produce `mock_sms_*` ids no real callback will ever name, so this route
 * is inert until real SMS sending is configured.
 *
 * Replay dedup: SETNX on brand + Exotel EventId + resolved status (falling back
 * to SmsSid when EventId is absent) via whatsapp.ts's deduplicateEvent — a
 * replayed receipt is a strict no-op (no duplicate write, no error).
 *
 * ⚠️ The provider payload field names below are BEST-EFFORT (not live-verified
 * against a real Exotel sandbox — same caveat as voice.ts /
 * buildExotelSmsRequest). The one parse point (parseExotelSmsStatusBody) is
 * isolated so it can be corrected against real docs/creds later without
 * reworking the flow.
 */

import type { Router, Request, Response, RequestHandler } from 'express';
import { Router as createRouter, urlencoded } from 'express';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand, isValidBrandSlug } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
// Reuse the WA webhook's exact SETNX+TTL replay-dedup helper (and its injectable
// Redis test seam `__setWebhookRedis`) and voice.ts's constant-time secret
// compare rather than inventing second copies of either.
import { deduplicateEvent } from './whatsapp.js';
import { timingSafeStrEqual } from './voice.js';
import { expectedExotelStatusAuthHeader } from '../channels/voice-adapter.js';

const log = createLogger('sms-webhook');

/** Replay-dedup TTL for SMS delivery receipts (1h — mirrors voice.ts's
 *  VOICE_REPLAY_TTL_SECS; Exotel retries within minutes). */
const SMS_REPLAY_TTL_SECS = 3600;
const SMS_CALLBACK_WINDOW_MS = 60_000;
const SMS_CALLBACK_MAX_PER_WINDOW = 120;

interface RateBucket {
  started_at_ms: number;
  count: number;
}

/**
 * Bound callback traffic before either body parsing or database work. This is
 * deliberately per-router/process: the agent runs as one process on one server,
 * and the limit is only the cheap HTTP abuse floor—not the replay/idempotency
 * mechanism. Legitimate authenticated receipts above the generous burst cap
 * receive 429 so Exotel can retry after the window.
 */
function smsCallbackRateLimiter(): RequestHandler {
  const buckets = new Map<string, RateBucket>();
  return (req, res, next) => {
    const now = Date.now();
    const remote = req.ip || req.socket?.remoteAddress || 'unknown';
    const current = buckets.get(remote);
    if (!current || now - current.started_at_ms >= SMS_CALLBACK_WINDOW_MS) {
      buckets.set(remote, { started_at_ms: now, count: 1 });
      if (buckets.size > 5_000) {
        for (const [key, bucket] of buckets) {
          if (now - bucket.started_at_ms >= SMS_CALLBACK_WINDOW_MS) buckets.delete(key);
        }
      }
      next();
      return;
    }
    current.count += 1;
    if (current.count > SMS_CALLBACK_MAX_PER_WINDOW) {
      log.warn({ remote }, 'sms exotel-status callback rate limit exceeded');
      res.status(429).json({ ok: false, error: 'rate_limited' });
      return;
    }
    next();
  };
}

/** Authenticate from headers/query before `urlencoded()` consumes attacker
 * bytes. Basic auth is canonical; the query token is read-only migration
 * compatibility for already-provisioned callbacks. */
const authenticateSmsStatus: RequestHandler = (req, res, next) => {
  const configured = env().VOICE_TELEPHONY_WEBHOOK_SECRET;
  if (!configured) {
    log.debug('sms exotel-status: VOICE_TELEPHONY_WEBHOOK_SECRET not set — skipping');
    res.status(200).json({ ok: true, skipped: 'no_secret_configured' });
    return;
  }

  const authorization = req.header('authorization') ?? '';
  const headerAuthenticated = timingSafeStrEqual(
    authorization,
    expectedExotelStatusAuthHeader(configured),
  );
  const legacySecret = typeof req.query['secret'] === 'string' ? req.query['secret'] : '';
  const legacyAuthenticated = timingSafeStrEqual(legacySecret, configured);
  if (!headerAuthenticated && !legacyAuthenticated) {
    log.debug('sms exotel-status: secret mismatch — skipping');
    res.status(200).json({ ok: true, skipped: 'bad_secret' });
    return;
  }
  if (!headerAuthenticated) {
    log.warn('sms exotel-status authenticated with deprecated query token — rotate callback to Authorization: Basic');
  }
  next();
};

/** Normalized Exotel statuses that mean the SMS reached the handset (stamp
 *  delivered_at). Exotel's DLR vocabulary uses 'sent' for handset delivery
 *  ('submitted' is only carrier handoff); 'delivered' accepted defensively. */
const SMS_DELIVERED_STATUSES: ReadonlySet<string> = new Set(['sent', 'delivered']);

/** Normalized Exotel statuses that mean the SMS terminally failed (mark the
 *  Message dispatch_failed, mirroring whatsapp.ts's 'failed' handling). */
const SMS_FAILED_STATUSES: ReadonlySet<string> = new Set(['failed', 'failed_dnd', 'undelivered']);

export function createSmsWebhookRouter(): Router {
  const router = createRouter();

  // ----- POST /exotel-status — form-urlencoded body -----
  // Rate-limit and authenticate BEFORE the route-scoped form parser so an
  // unauthenticated client cannot spend parsing memory/CPU. The global
  // express.json() does not consume this form-urlencoded request.
  router.post(
    '/exotel-status',
    smsCallbackRateLimiter(),
    authenticateSmsStatus,
    urlencoded({ extended: false, limit: '32kb', parameterLimit: 40 }),
    async (req: Request, res: Response) => {
    try {
      const parsed = parseExotelSmsStatusBody(req.body);
      if (!parsed.smsSid) {
        log.debug('sms exotel-status: no SmsSid — skipping');
        res.status(200).json({ ok: true, skipped: 'no_sms_sid' });
        return;
      }
      if (!parsed.status) {
        log.debug({ sms_sid: parsed.smsSid }, 'sms exotel-status: no Status — skipping');
        res.status(200).json({ ok: true, skipped: 'no_status' });
        return;
      }
      const status = normalizeSmsStatus(parsed.status);

      // New sends always carry brand in their per-send StatusCallback URL.
      // Missing brand is accepted only as the default tenant so callbacks
      // already provisioned before brand threading continue to resolve safely;
      // a supplied-but-invalid value fails closed instead of silently changing
      // tenant.
      const callbackBrand = req.query['brand'];
      if (callbackBrand !== undefined && !isValidBrandSlug(callbackBrand)) {
        log.debug({ callback_brand: callbackBrand }, 'sms exotel-status: invalid brand — skipping');
        res.status(200).json({ ok: true, skipped: 'bad_brand' });
        return;
      }
      const brand = isValidBrandSlug(callbackBrand) ? callbackBrand : defaultBrand();

      const row = await Message.findOne(withBrand(brand, {
        provider_message_id: parsed.smsSid,
        channel: 'sms',
        direction: 'outbound',
      }));
      if (!row) {
        log.debug(
          { brand, sms_sid: parsed.smsSid, status },
          'sms exotel-status: no Message matched — skipping',
        );
        res.status(200).json({ ok: true, skipped: 'no_match' });
        return;
      }

      // Replay dedup by provider event id (EventId + resolved status; SmsSid
      // fallback when Exotel omits EventId). A retried receipt for the same
      // (event, status) is a strict no-op — mirrors voice.ts's exotel leg.
      const eventId = parsed.eventId ?? parsed.smsSid;
      const dedupeKey = `${env().REDIS_KEY_PREFIX}replay:sms:exotel-status:${brand}:${eventId}:${status}`;
      if (!(await deduplicateEvent(dedupeKey, SMS_REPLAY_TTL_SECS))) {
        log.debug({ brand, sms_sid: parsed.smsSid, status }, 'sms exotel-status: replay — skipping');
        res.status(200).json({ ok: true, skipped: 'replay' });
        return;
      }

      // Merge into outreach_metadata.sms_delivery — same read-merge-$set shape
      // as whatsapp.ts's wa_delivery block (SMS has no dedicated cost field, so
      // the real per-message cost lands here for the cost rollups to find).
      const updates: Record<string, unknown> = {};
      const om = ((row as { outreach_metadata?: Record<string, unknown> }).outreach_metadata ?? {}) as Record<string, unknown>;
      const sms = (om['sms_delivery'] ?? {}) as Record<string, unknown>;
      sms['status'] = status;
      if (parsed.costInr !== undefined) sms['cost_inr'] = parsed.costInr;
      if (parsed.detailedStatus) sms['detailed_status'] = parsed.detailedStatus;
      if (parsed.eventId) sms['event_id'] = parsed.eventId;
      om['sms_delivery'] = sms;
      updates['outreach_metadata'] = om;

      if (SMS_DELIVERED_STATUSES.has(status) && !(row as { delivered_at?: Date }).delivered_at) {
        updates['delivered_at'] = new Date();
      }
      if (SMS_FAILED_STATUSES.has(status)) {
        updates['approval.status'] = 'dispatch_failed';
        log.warn(
          { brand, sms_sid: parsed.smsSid, status, detailed: parsed.detailedStatus },
          'SMS send failed (delivery-receipt webhook)',
        );
      }

      await Message.updateOne(withBrand(brand, { _id: row._id }), { $set: updates });
      log.info(
        { brand, sms_sid: parsed.smsSid, status, cost_inr: parsed.costInr },
        'sms exotel-status: Message sms_delivery updated',
      );
      res.status(200).json({ ok: true, status });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'sms exotel-status handler threw — returning 200 anyway');
      res.status(200).json({ ok: true, error: 'handler_threw' });
    }
  });

  return router;
}

// ============================================================
// Exotel SMS DLR parse (BEST-EFFORT field names)
// ============================================================
interface ExotelSmsStatusBody {
  smsSid?: string;
  status?: string;
  detailedStatus?: string;
  eventId?: string;
  /** Per-message price in INR when Exotel includes it (parsed from `Price`). */
  costInr?: number;
}

/** Isolates the best-effort Exotel SMS DLR form field names in one place. */
function parseExotelSmsStatusBody(body: unknown): ExotelSmsStatusBody {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const priceRaw = str(b['Price']);
  const price = priceRaw !== undefined ? Number.parseFloat(priceRaw) : NaN;
  return {
    smsSid: str(b['SmsSid']) ?? str(b['Sid']),
    status: str(b['Status']),
    detailedStatus: str(b['DetailedStatus']) ?? str(b['DetailedStatusCode']),
    eventId: str(b['EventId']),
    ...(Number.isFinite(price) && price >= 0 ? { costInr: price } : {}),
  };
}

/** Lowercase + collapse whitespace/hyphens to '_' so 'failed-dnd' and
 *  'Failed DND' both key the same set entries. Unrecognized values persist
 *  as-is in sms_delivery.status (never a throw, never default-to-failed —
 *  unlike a call, an SMS row loses nothing by carrying a raw status token). */
function normalizeSmsStatus(raw: string): string {
  return raw.toLowerCase().replace(/[\s-]+/g, '_');
}
