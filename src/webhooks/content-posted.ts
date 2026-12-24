/**
 * Social poster `content-posted` webhook receiver — O4 (the attribution bridge) INGEST
 * ENDPOINT.
 *
 *   POST /webhook/content-posted — the social poster reports content it has posted.
 *
 * This is the RECEIVING half of the storage/worker. A verified delivery is
 * handed straight to the `content-posted` queue; the worker owns per-entry
 * mapping + idempotent upsert. The attribution matcher is NOT built here.
 *
 * Security
 * --------
 * POST verifies an HMAC-SHA256 of the RAW request body (`req.rawBody`) using
 * `CONTENT_POSTED_WEBHOOK_SECRET`. The digest is computed over the EXACT bytes the
 * sender signed — never `JSON.stringify(req.body)` (re-serialization can reorder
 * keys / change whitespace, breaking the comparison or, worse, making signatures
 * forgeable). The raw body is stashed onto `req.rawBody` by the single global
 * `express.json({ verify })` capture mounted in src/index.ts (we REUSE it,
 * we do NOT add a second body capture). Without that secret set the endpoint
 * refuses to process POSTs entirely (fail-closed 200-drop + canary/prod alert).
 *
 * PROVISIONAL on: the cross-repo `content-posted` contract is not frozen.
 * Exactly two things change if D3 freezes differently, and each lives in ONE place:
 *   1. the signature header name + encoding  → `SIGNATURE_HEADER` + `verifySignature`
 *   2. the raw body → { posts, delivery_id } → `parseContentPostedPayload`
 * The per-`posts[]`-entry → ContentPost field map is the worker's one place
 * (`mapEntryToContentPost` in jobs/workers/content-posted.ts) — the router only
 * needs `posts` to enqueue.
 *
 * Authentication rejects remain indistinguishable 200 no-ops. A verified delivery
 * receives 200 only after BullMQ durably accepts it; queue failures return 503 so a
 * cooperative sender can retry without losing attribution.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { enqueue, type JobPayloads } from '../jobs/queue.js';
import type { ContentPostedEntry } from '../jobs/workers/content-posted.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { stableWebhookJobId } from './job-id.js';

const log = createLogger('content-posted-webhook');

// Express's `req.rawBody` augmentation lives in webhooks/whatsapp.ts (module
// augmentation merges across files — see instagram.ts). No need to redeclare it.

// PROVISIONAL: the signature header NAME. A dedicated header (not Meta's
// `X-Hub-Signature-256`) so a social poster delivery is unambiguous. A frozen-D3 rename is a
// one-line edit here; the `sha256=<lowercase hex>` ENCODING is parsed in
// verifySignature() (also one place). Matches the header the social poster actually
// sends — `X-ContentStudio-Signature` (HTTP header names are case-insensitive).
const SIGNATURE_HEADER = 'x-contentstudio-signature';

// Test seam — override the producer so unit tests can assert the enqueue payload
// (and non-enqueue on reject) without standing up BullMQ/Redis. Defaults to the
// real enqueue() — the ONLY production producer path, never bypassed at runtime.
type ContentPostedEnqueue = (
  name: 'content-posted',
  payload: JobPayloads['content-posted'],
  opts?: { jobId?: string },
) => Promise<string>;
let _enqueueOverride: ContentPostedEnqueue | null = null;
export function __setEnqueue(fn: ContentPostedEnqueue | null): void {
  _enqueueOverride = fn;
}

/** The shape of the parsed webhook body we read. PROVISIONAL D3 — kept loose. */
interface ContentPostedWebhookBody {
  posts?: unknown;
  delivery_id?: unknown;
  [key: string]: unknown;
}

/**
 * THE ONE PLACE the raw body → { posts, delivery_id } contract is read. [PROVISIONAL
 * Q3] The router does only LIGHT validation (`posts` is a non-empty array);
 * per-entry field mapping + idempotency belong to the worker
 * (`mapEntryToContentPost` throws → DLQs a malformed entry). Returns null when there
 * is nothing to enqueue (→ 200-drop, no empty queue work).
 */
function parseContentPostedPayload(
  body: unknown,
): JobPayloads['content-posted'] {
  const b = (body ?? {}) as ContentPostedWebhookBody;
  const delivery_id = typeof b.delivery_id === 'string' ? b.delivery_id : undefined;
  if (!Array.isArray(b.posts) || b.posts.length === 0) {
    return {
      posts: [],
      ...(delivery_id ? { delivery_id } : {}),
      rejection_reason: 'posts_missing_or_empty',
      raw_payload: body,
    };
  }
  // The social poster sends the shared piece fields (brand/content_id/cta_token/pillar/
  // format/account_key) at the TOP LEVEL of the delivery and only post-specifics per
  // posts[] entry; the worker's mapEntryToContentPost reads them PER ENTRY. Hoist the
  // top-level shared fields onto each entry (a per-entry value wins if ever present)
  // and normalize the social poster's `permalink` → the worker's `platform_permalink`. Without this,
  // content_id/cta_token/pillar/format never reach ContentPost and every entry DLQs.
  const shared = {
    brand: b.brand,
    account_key: b.account_key,
    content_id: b.content_id,
    cta_token: b.cta_token,
    pillar: b.pillar,
    format: b.format,
  };
  const posts = (b.posts as Record<string, unknown>[]).map((entry) => ({
    ...shared,
    ...entry,
    platform_permalink:
      (entry as { platform_permalink?: unknown }).platform_permalink ??
      (entry as { permalink?: unknown }).permalink ??
      null,
    // Cast crosses the unfrozen contract boundary; the worker validates/maps each
    // entry downstream (throws/DLQs a malformed one). Sanctioned widening here.
  })) as unknown as ContentPostedEntry[];
  return { posts, delivery_id };
}

export function createContentPostedRouter(): Router {
  const router = createRouter();

  // ----- POST: content-posted events -----
  router.post('/', async (req: Request, res: Response) => {
    // Authentication failures are quiet 200 no-ops; durable acceptance failures
    // are retryable 503 responses.
    try {
      const secret = env().CONTENT_POSTED_WEBHOOK_SECRET;
      if (!secret) {
        const agentEnv = env().AGENT_ENV;
        if (agentEnv === 'canary' || agentEnv === 'prod') {
          log.error(
            { AGENT_ENV: agentEnv },
            '[SECRET MISSING] CONTENT_POSTED_WEBHOOK_SECRET is not set in canary/prod — ALL content-posted events are being DROPPED',
          );
          // Routed through the resolving seam (falls back to TELEGRAM_DEFAULT_CHAT_ID).
          // The old `operator_chat_ids` config key was never defined anywhere, so
          // this alert was dead code in every env.
          sendToOperatorCritical(
            defaultBrand(),
            // Env var name MUST be backticked: notify() sends legacy Markdown,
            // where the three underscores in CONTENT_POSTED_WEBHOOK_SECRET are
            // an odd number of italic delimiters — Telegram 400s the whole
            // message and the alert is dropped. Which meant the alert warning
            // you that attribution had gone blind was itself going blind.
            '⚠️ CRITICAL: `CONTENT_POSTED_WEBHOOK_SECRET` is not set — all content-posted events are being dropped silently (attribution will be blind). Check your .env / overlay immediately.',
          ).catch(() => { /* alert failure is non-fatal */ });
        } else {
          log.warn('CONTENT_POSTED_WEBHOOK_SECRET not set — refusing to process content-posted webhook POST');
        }
        res.status(200).json({ ok: true, skipped: 'no_secret' });
        return;
      }

      const sigHeader = req.header(SIGNATURE_HEADER) ?? '';
      if (!verifySignature(req.rawBody, sigHeader, secret)) {
        log.warn({ sigHeader: sigHeader.slice(0, 20) }, 'content-posted webhook signature mismatch');
        res.status(200).json({ ok: true, skipped: 'bad_signature' });
        return;
      }

      const payload = parseContentPostedPayload(req.body);
      const produce: ContentPostedEnqueue = _enqueueOverride ?? enqueue;
      const receiptKey = payload.delivery_id ?? req.rawBody!.toString('base64');
      await produce(
        'content-posted',
        payload,
        { jobId: stableWebhookJobId('content-posted', receiptKey) },
      );

      log.info(
        {
          posts: payload.posts.length,
          delivery_id: payload.delivery_id,
          rejected: Boolean(payload.rejection_reason),
        },
        'content-posted delivery verified + enqueued',
      );
      res.status(200).json({
        ok: true,
        enqueued: payload.posts.length,
        ...(payload.rejection_reason ? { rejected: true } : {}),
      });
    } catch (err) {
      log.error(
        { err: (err as Error).message },
        'content-posted durable queue acceptance failed — requesting a retry',
      );
      res.status(503).json({ ok: false, error: 'durable_acceptance_failed' });
    }
  });

  return router;
}

// ============================================================
// Signature verification (same shape as whatsapp.ts / instagram.ts)
// ============================================================
/**
 * Verify an HMAC-SHA256 over the RAW request bytes. [PROVISIONAL D3 encoding]
 * Header format `sha256=<lowercase hex>` (WhatsApp convention). Compares with
 * timingSafeEqual after a length pre-check (timingSafeEqual throws on length
 * mismatch). The digest is over `rawBody` — the exact bytes the sender signed —
 * never the re-serialized object.
 */
function verifySignature(
  rawBody: Buffer | undefined,
  signatureHeader: string,
  secret: string,
): boolean {
  if (!rawBody || !signatureHeader) return false;
  // Encoding: "<algo>=<hex>".
  const eq = signatureHeader.indexOf('=');
  if (eq < 0) return false;
  const algo = signatureHeader.slice(0, eq);
  const provided = signatureHeader.slice(eq + 1);
  if (algo !== 'sha256') return false;

  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  // Timing-safe compare — Buffers must be the same length, so pre-check.
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
