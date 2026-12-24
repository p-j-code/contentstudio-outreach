/**
 * Docs-portal engagement webhook — the docs-portal engagement →
 * deal-weight bridge the design promises (`tracking.webhook_url:
 * https://agent.example.test/webhook/docs-view`) and `index.ts` stubbed as a TODO.
 *
 *   POST /webhook/docs-view — the docs portal reports a lead's engagement event
 *                             (`pricing_page_viewed`, `session_over_15min`, ...
 *                             The `signals_to_deal_weight` table).
 *
 * Security
 * --------
 * POST verifies an HMAC-SHA256 of the RAW request body (`req.rawBody`) using
 * `DOCS_PORTAL_WEBHOOK_SECRET` — SAME construction as content-posted.ts's
 * verifySignature (createHmac('sha256', secret).update(rawBody).digest('hex')
 * + timingSafeEqual with a length pre-check), header format `sha256=<hex>`.
 * The raw body is read off `req.rawBody`, stashed by the single global
 * `express.json({ verify })` capture in src/index.ts (NFR — we REUSE it, we
 * do NOT add a second body capture).
 *
 * UNLIKE content-posted/razorpay (always 2xx — those senders are third
 * parties that retry aggressively on non-2xx), this is our own docs-portal
 * asset, so a bad/missing signature is a real 401 and a malformed payload a
 * real 400 — honest status codes the portal's own client can act on. Missing
 * secret still fails closed with a 200-drop (mirrors razorpay.ts's
 * "unconfigured = inert, not an auth failure" convention), not a 401.
 *
 * Deal-weight
 * -----------
 * A known event name is looked up in
 * `config().agent.docs_portal.signals_to_deal_weight` (the table,
 * mirrored into `config/agent.yaml`) and applied via `deal-weight.ts`'s
 * `applyDealWeightSignal()` seam — the SAME field-scoped write convention
 * `recalcDealWeight()` uses, not a parallel scoring path. An unmapped event
 * name or an unresolvable lead_id is a 200 no-op — never a crash, never a
 * silent full recalc.
 *
 * Idempotency
 * -----------
 * Senders should include a stable `event_id`. A `{brand,event_id}` receipt and
 * the Lead mutation then commit in one Mongo transaction, making replays and
 * concurrent copies exactly-once. Legacy payloads without `event_id` remain
 * accepted, but responses explicitly label that compatibility path
 * `non_idempotent` because indistinguishable retries cannot be deduplicated.
 * Processing failures truthfully return 500 on both paths; senders must adopt
 * `event_id` before retrying can be safe.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import mongoose, { Types } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand, isValidBrandSlug } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { DOCS_VIEW_EVENT_ID_RE, DocsViewReceipt } from '../db/models/docs-view-receipt.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { applyDealWeightSignal, type DealWeightSignalResult } from '../conversation/deal-weight.js';

const log = createLogger('docs-view-webhook');

// Express's `req.rawBody` augmentation lives in webhooks/whatsapp.ts (module
// augmentation merges across files). No need to redeclare it here.

const SIGNATURE_HEADER = 'x-docs-portal-signature';

interface DocsViewWebhookBody {
  event?: unknown;
  lead_id?: unknown;
  brand?: unknown;
  event_id?: unknown;
  [key: string]: unknown;
}

interface ParsedDocsViewPayload {
  event: string;
  lead_id: string;
  brand: string;
  event_id?: string;
}

/**
 * THE ONE PLACE the raw body contract is read. Besides the legacy required
 * fields, explicit brands must be valid tenant slugs and an optional event_id
 * must satisfy the stable provider-id grammar. Returns null on malformed input
 * (→ 400).
 */
function parseDocsViewPayload(body: unknown): ParsedDocsViewPayload | null {
  const b = (body ?? {}) as DocsViewWebhookBody;
  if (typeof b.event !== 'string' || !b.event.trim()) return null;
  if (typeof b.lead_id !== 'string' || !Types.ObjectId.isValid(b.lead_id)) return null;
  if (b.brand !== undefined && !isValidBrandSlug(b.brand)) return null;
  const hasEventId = Object.prototype.hasOwnProperty.call(b, 'event_id');
  if (hasEventId && (typeof b.event_id !== 'string' || !DOCS_VIEW_EVENT_ID_RE.test(b.event_id))) return null;
  return {
    event: b.event,
    // Canonicalize case so semantically identical ObjectIds hash identically
    // when a sender retries with uppercase versus lowercase hex.
    lead_id: new Types.ObjectId(b.lead_id).toHexString(),
    brand: b.brand === undefined ? defaultBrand() : b.brand,
    ...(hasEventId ? { event_id: b.event_id as string } : {}),
  };
}

type DurableOutcome = 'applied' | 'unmapped_event' | 'lead_not_found';

interface DurableProcessedResult {
  conflict: false;
  outcome: DurableOutcome;
  duplicate: boolean;
  event_id: string;
  configured_delta?: number;
  old_weight?: number;
  new_weight?: number;
  applied_delta?: number;
}

interface DurableConflictResult {
  conflict: true;
  duplicate: true;
  event_id: string;
}

type DurableDocsViewResult = DurableProcessedResult | DurableConflictResult;

type AfterWeightAppliedHook = (result: DealWeightSignalResult) => void | Promise<void>;
let afterWeightAppliedForTest: AfterWeightAppliedHook | null = null;

/** Test-only fault injection: production never sets this hook. */
export function __setDocsViewAfterWeightAppliedForTest(hook: AfterWeightAppliedHook | null): void {
  afterWeightAppliedForTest = hook;
}

function payloadHash(payload: ParsedDocsViewPayload): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, brand: payload.brand, lead_id: payload.lead_id, event: payload.event }))
    .digest('hex');
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 11000;
}

async function readExistingReceipt(brand: string, eventId: string) {
  // A duplicate-key insert waits for the winning transaction's unique-index
  // lock, so the row is normally visible immediately. A tiny bounded retry is
  // defensive for deployments with non-primary read preferences.
  for (let attempt = 0; attempt < 3; attempt++) {
    const receipt = await DocsViewReceipt.findOne(withBrand(brand, { event_id: eventId })).lean();
    if (receipt) return receipt;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

/**
 * Claim + apply + finalize in one transaction. The unique receipt insert is
 * intentionally first: concurrent copies block at the claim before either can
 * mutate the Lead. A crash/throw aborts both claim and weight change.
 */
async function processDurableDocsViewEvent(
  payload: ParsedDocsViewPayload & { event_id: string },
  configuredDelta: number | undefined,
): Promise<DurableDocsViewResult> {
  const hash = payloadHash(payload);
  const session = await mongoose.startSession();
  let completed: DurableDocsViewResult | undefined;
  try {
    await session.withTransaction(async () => {
      completed = undefined;
      const [claim] = await DocsViewReceipt.create(
        [{
          brand: payload.brand,
          event_id: payload.event_id,
          event: payload.event,
          lead_id: new Types.ObjectId(payload.lead_id),
          payload_hash: hash,
          outcome: 'processing',
          ...(configuredDelta === undefined ? {} : { configured_delta: configuredDelta }),
        }],
        { session },
      );
      if (!claim) throw new Error('docs_view_receipt_claim_failed');

      let outcome: DurableOutcome;
      let signal: DealWeightSignalResult | null = null;
      if (configuredDelta === undefined) {
        outcome = 'unmapped_event';
      } else {
        signal = await applyDealWeightSignal(
          payload.lead_id,
          payload.event,
          configuredDelta,
          payload.brand,
          { session, logResult: false },
        );
        outcome = signal ? 'applied' : 'lead_not_found';
        if (signal && afterWeightAppliedForTest) await afterWeightAppliedForTest(signal);
      }

      const finalized = await DocsViewReceipt.updateOne(
        withBrand(payload.brand, { _id: claim._id }),
        {
          $set: {
            outcome,
            processed_at: new Date(),
            ...(signal
              ? {
                  old_weight: signal.old_weight,
                  new_weight: signal.new_weight,
                  applied_delta: signal.delta,
                }
              : {}),
          },
        },
        { session },
      );
      if (finalized.modifiedCount !== 1) throw new Error('docs_view_receipt_finalize_failed');

      completed = {
        conflict: false,
        outcome,
        duplicate: false,
        event_id: payload.event_id,
        ...(configuredDelta === undefined ? {} : { configured_delta: configuredDelta }),
        ...(signal
          ? {
              old_weight: signal.old_weight,
              new_weight: signal.new_weight,
              applied_delta: signal.delta,
            }
          : {}),
      };
    }, {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
    });

    if (!completed) throw new Error('docs_view_transaction_completed_without_result');
    return completed;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const existing = await readExistingReceipt(payload.brand, payload.event_id);
    if (!existing) throw err;
    if (existing.payload_hash !== hash) {
      return {
        conflict: true,
        duplicate: true,
        event_id: payload.event_id,
      };
    }
    if (existing.outcome === 'processing') {
      // A committed processing row is impossible through this transaction path
      // and signals manual/corrupt state; fail loud rather than risk reapplying.
      throw new Error('docs_view_receipt_incomplete');
    }
    return {
      conflict: false,
      outcome: existing.outcome,
      duplicate: true,
      event_id: payload.event_id,
      ...(typeof existing.configured_delta === 'number' ? { configured_delta: existing.configured_delta } : {}),
      ...(typeof existing.old_weight === 'number' ? { old_weight: existing.old_weight } : {}),
      ...(typeof existing.new_weight === 'number' ? { new_weight: existing.new_weight } : {}),
      ...(typeof existing.applied_delta === 'number' ? { applied_delta: existing.applied_delta } : {}),
    };
  } finally {
    await session.endSession();
  }
}

export function createDocsViewWebhookRouter(): Router {
  const router = createRouter();

  // ----- POST: docs-portal engagement events -----
  router.post('/', async (req: Request, res: Response) => {
    try {
      const secret = env().DOCS_PORTAL_WEBHOOK_SECRET;
      if (!secret) {
        const agentEnv = env().AGENT_ENV;
        if (agentEnv === 'canary' || agentEnv === 'prod') {
          log.error(
            { AGENT_ENV: agentEnv },
            '[SECRET MISSING] DOCS_PORTAL_WEBHOOK_SECRET is not set in canary/prod — ALL docs-portal engagement events are being DROPPED (deal-weight signals blind)',
          );
          sendToOperatorCritical(
            defaultBrand(),
            // Backticked for the same reason as content-posted.ts: an odd
            // number of bare underscores 400s legacy Markdown and the alert is
            // never delivered.
            '⚠️ CRITICAL: `DOCS_PORTAL_WEBHOOK_SECRET` is not set — all docs-portal engagement events are being dropped silently (deal-weight signals will never arrive). Check your .env / overlay immediately.',
          ).catch(() => { /* alert failure is non-fatal */ });
        } else {
          log.warn('DOCS_PORTAL_WEBHOOK_SECRET not set — refusing to process docs-view webhook POST');
        }
        res.status(200).json({ ok: true, skipped: 'no_secret' });
        return;
      }

      const sigHeader = req.header(SIGNATURE_HEADER) ?? '';
      if (!verifySignature(req.rawBody, sigHeader, secret)) {
        log.warn({ sigHeader: sigHeader.slice(0, 20) }, 'docs-view webhook signature mismatch or missing — rejected');
        res.status(401).json({ ok: false, error: 'invalid_signature' });
        return;
      }

      const parsed = parseDocsViewPayload(req.body);
      if (!parsed) {
        log.warn('docs-view webhook payload malformed — missing/invalid event or lead_id');
        res.status(400).json({ ok: false, error: 'bad_payload' });
        return;
      }

      const delta = config().agent.docs_portal?.signals_to_deal_weight?.[parsed.event];

      if (parsed.event_id) {
        const durable = await processDurableDocsViewEvent(
          { ...parsed, event_id: parsed.event_id },
          typeof delta === 'number' ? delta : undefined,
        );
        if (durable.conflict) {
          log.warn(
            { brand: parsed.brand, event_id: parsed.event_id },
            'docs-view event_id reused for a different payload — rejected',
          );
          res.status(409).json({ ok: false, error: 'event_id_conflict', event_id: parsed.event_id });
          return;
        }

        const idempotency = durable.duplicate ? 'durable_replay' : 'durable_applied';
        if (durable.duplicate) {
          log.info(
            { brand: parsed.brand, event_id: parsed.event_id, outcome: durable.outcome },
            'docs-view webhook replay matched durable receipt — no mutation repeated',
          );
        }
        if (durable.outcome === 'unmapped_event') {
          res.status(200).json({
            ok: true,
            skipped: 'unmapped_event',
            event_id: parsed.event_id,
            idempotency,
          });
          return;
        }
        if (durable.outcome === 'lead_not_found') {
          res.status(200).json({
            ok: true,
            skipped: 'lead_not_found',
            event_id: parsed.event_id,
            idempotency,
          });
          return;
        }

        log.info(
          {
            brand: parsed.brand,
            event_id: parsed.event_id,
            replay: durable.duplicate,
            lead_id: parsed.lead_id,
            event: parsed.event,
            old_weight: durable.old_weight,
            new_weight: durable.new_weight,
            delta: durable.applied_delta,
          },
          durable.duplicate
            ? 'docs-portal engagement replay served from durable receipt'
            : 'docs-portal engagement event committed with durable receipt',
        );
        res.status(200).json({
          ok: true,
          event_id: parsed.event_id,
          idempotency,
          new_weight: durable.new_weight,
          delta: durable.applied_delta,
        });
        return;
      }

      // Backward-compatible legacy mode. Atomic Lead updates prevent LOST
      // increments, but without a stable sender id an indistinguishable replay
      // cannot be deduped. Make that limitation explicit in logs and responses;
      // a truthful 500 still means the sender cannot retry safely until it
      // adopts event_id.
      log.warn(
        { brand: parsed.brand, lead_id: parsed.lead_id, event: parsed.event },
        'docs-view webhook has no event_id — processing in non-idempotent compatibility mode',
      );
      if (typeof delta !== 'number') {
        log.debug({ event: parsed.event }, 'docs-view webhook — unmapped event, no deal-weight signal applied');
        res.status(200).json({ ok: true, skipped: 'unmapped_event', idempotency: 'non_idempotent' });
        return;
      }

      const result = await applyDealWeightSignal(parsed.lead_id, parsed.event, delta, parsed.brand);
      if (!result) {
        log.warn({ lead_id: parsed.lead_id, event: parsed.event }, 'docs-view webhook — lead not found');
        res.status(200).json({ ok: true, skipped: 'lead_not_found', idempotency: 'non_idempotent' });
        return;
      }

      log.info(
        {
          lead_id: result.lead_id,
          event: parsed.event,
          old_weight: result.old_weight,
          new_weight: result.new_weight,
          delta: result.delta,
        },
        'docs-portal engagement event applied to deal-weight',
      );
      res.status(200).json({
        ok: true,
        new_weight: result.new_weight,
        delta: result.delta,
        idempotency: 'non_idempotent',
      });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'docs-view webhook handler failed — requesting retry');
      res.status(500).json({ ok: false, error: 'processing_failed' });
    }
  });

  return router;
}

// ============================================================
// Signature verification (same shape as content-posted.ts / whatsapp.ts)
// ============================================================
/**
 * Verify an HMAC-SHA256 over the RAW request bytes. Header format
 * `sha256=<lowercase hex>` (WhatsApp/content-posted convention). Compares
 * with timingSafeEqual after a length pre-check. The digest is over
 * `rawBody` — the exact bytes the sender signed — never the re-serialized
 * object.
 */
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
