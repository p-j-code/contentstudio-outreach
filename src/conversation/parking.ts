/**
 * Parked-inbound service — the "parked for retry" state that
 * makes a planner-failed conversation resumable.
 *
 * Background: `handleInbound` banks the inbound as its idempotency claim
 * BEFORE planning. When the planner then dies (provider outage, tool-requiring
 * fail-fast), the claim stays and every later attempt short-circuits on it, so
 * the conversation is stuck forever with only a Telegram card as evidence.
 * `parkFailedInbound` records enough to replay; `resumeParkedInbound` does the
 * replay when the OPERATOR asks (never a cron — see the model docstring).
 *
 * The orchestrator import is dynamic on purpose: orchestrator.ts imports
 * `parkFailedInbound` from here, so a static `import { handleInbound }` back the
 * other way would be a module cycle.
 */

import { randomUUID } from 'node:crypto';
import type { QueryFilter, Types } from 'mongoose';
import { ParkedInbound, type ParkedInboundDoc } from '../db/models/parked-inbound.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import type { InboundMessage } from '../engagement/types.js';

const log = createLogger('parking');

/** A replay normally completes in seconds. Fifteen minutes leaves ample room
 * for provider latency while ensuring a process death is recoverable without a
 * Mongo intervention. Exported so the lease boundary is regression-testable. */
export const RESUME_LEASE_MS = 15 * 60 * 1000;

export interface ParkFailedInboundInput {
  brand: string;
  lead_id: Types.ObjectId;
  conversation_id: Types.ObjectId;
  inbound_message_id: Types.ObjectId;
  msg: InboundMessage;
  error: string;
}

/**
 * Record (or refresh) the parked row for an inbound whose planner call failed.
 *
 * Upserts on `inbound_message_id` so a resume that fails again UPDATES the row
 * — one parked row per stuck inbound, never a pile of one-per-attempt rows.
 * Re-parking resets `status` to 'parked' so the row is resumable again, and
 * carries the newest error (a retry usually fails for the same reason, but when
 * it changes that is the most diagnostic field the operator has).
 */
export async function parkFailedInbound(input: ParkFailedInboundInput): Promise<void> {
  const { brand, lead_id, conversation_id, inbound_message_id, msg, error } = input;

  await ParkedInbound.findOneAndUpdate(
    withBrand(brand, { inbound_message_id }),
    {
      $set: {
        brand,
        lead_id,
        conversation_id,
        error,
        status: 'parked',
        parked_at: new Date(),
        resume_claimed_at: null,
        resume_claim_token: null,
        payload: {
          from: msg.from,
          body: msg.body,
          channel: msg.channel,
          account_id: msg.account_id,
          receiving_id: msg.receiving_id,
          provider_message_id: msg.provider_message_id,
          received_at: msg.received_at,
        },
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  log.warn(
    { lead_id: String(lead_id), inbound_message_id: String(inbound_message_id), channel: msg.channel, error },
    'Inbound PARKED after planner failure — resumable via /parked',
  );
}

/** A parked row as returned by the listing — lean, so `_id` must be explicit. */
export type ParkedInboundListRow = ParkedInboundDoc & { _id: Types.ObjectId };

function brandCondition(brand: string | readonly string[]): string | { $in: string[] } {
  return typeof brand === 'string' ? brand : { $in: [...brand] };
}

/** Parked rows for a brand, newest first. Read-only — powers `/parked` listing. */
export async function listParkedInbounds(
  brand: string | readonly string[] = defaultBrand(),
  limit = 10,
  skip = 0,
): Promise<ParkedInboundListRow[]> {
  return ParkedInbound.find({ brand: brandCondition(brand), status: { $in: ['parked', 'resuming'] } })
    .sort({ parked_at: -1 })
    .limit(limit)
    .skip(Math.max(0, skip))
    .lean<ParkedInboundListRow[]>();
}

export async function countParkedInbounds(brand: string | readonly string[] = defaultBrand()): Promise<number> {
  return ParkedInbound.countDocuments({ brand: brandCondition(brand), status: { $in: ['parked', 'resuming'] } });
}

/** Resolve a parked id only inside the caller's authorized brand set. */
export async function parkedInboundBrand(
  parkedId: string,
  allowedBrands: readonly string[],
): Promise<string | null> {
  if (allowedBrands.length === 0) return null;
  const row = await ParkedInbound.findOne({ _id: parkedId, brand: { $in: [...allowedBrands] } })
    .select('brand')
    .lean();
  return row?.brand ?? null;
}

/** Replay signature — matches `handleInbound`'s resume call shape. */
type HandleInboundFn = (
  msg: InboundMessage,
  opts?: { resumeInboundMessageId?: Types.ObjectId },
) => Promise<
  | { status: 'completed'; inbound_message_id: string; outcome: 'draft_routed' | 'suppressed'; draft_id?: string }
  | { status: 'duplicate'; inbound_message_id: string }
  | { status: 'parked'; inbound_message_id: string; error: string }
  | { status: 'busy'; inbound_message_id: string; retry_after_ms: number }
  | { status: 'blocked'; reason: 'no_account_available' }
>;

let _handleInboundOverride: HandleInboundFn | null = null;

/**
 * Test seam (mirrors `__setInstagramFetch` / `__setHaltConnectionForTest`).
 * The replay is reached via a dynamic `import('./orchestrator.js')` to avoid a
 * module cycle, and an ESM namespace object is frozen — so a test cannot patch
 * the export. This is the injection point instead. No-op in production: unset
 * means the real dynamic import runs.
 */
export function __setHandleInboundForTest(fn: HandleInboundFn | null): void {
  _handleInboundOverride = fn;
}

export type ResumeResult =
  | { ok: true; lead_id: string }
  | { ok: false; reason: 'not_found' | 'already_resolved' | 'claim_lost' | 'replay_failed'; error?: string };

export type DismissResult =
  | { ok: true; lead_id: string }
  | { ok: false; reason: 'not_found' | 'already_resolved' | 'claim_lost' };

/** Mark a manually-answered parked inbound resolved without replaying it. */
export async function dismissParkedInbound(
  parkedId: string,
  brand = defaultBrand(),
  operator = 'operator',
): Promise<DismissResult> {
  const dismissed = await ParkedInbound.findOneAndUpdate(
    withBrand(brand, { _id: parkedId, status: 'parked' }),
    {
      $set: {
        status: 'resolved',
        resolution: 'dismissed',
        resolved_at: new Date(),
        resolved_by: operator,
      },
      $unset: { resume_claimed_at: 1, resume_claim_token: 1 },
    },
    { returnDocument: 'after' },
  );
  if (dismissed) return { ok: true, lead_id: String(dismissed.lead_id) };

  const exists = await ParkedInbound.findOne(withBrand(brand, { _id: parkedId })).select('status').lean();
  if (!exists) return { ok: false, reason: 'not_found' };
  return exists.status === 'resolved'
    ? { ok: false, reason: 'already_resolved' }
    : { ok: false, reason: 'claim_lost' };
}

/**
 * Replay planning for one parked inbound, on operator demand.
 *
 * Concurrency: the row is CAS-claimed 'parked' → 'resuming' BEFORE any replay,
 * so two operators (or a double-tap) racing the same id yield exactly one
 * replay; the loser gets `claim_lost`. On success the row is marked 'resolved'.
 * On failure the row is released back to 'parked' — a failed resume must stay
 * resumable, otherwise a transient outage would consume the operator's only
 * recovery handle.
 *
 * The replayed draft goes through the SAME approval gate as any other turn — a
 * resume never bypasses `guardSend`/review, it just re-runs the planning that
 * died.
 */
export async function resumeParkedInbound(
  parkedId: string,
  brand = defaultBrand(),
): Promise<ResumeResult> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - RESUME_LEASE_MS);
  const claimToken = randomUUID();
  const claimable: QueryFilter<ParkedInboundDoc> = {
    _id: parkedId,
    $or: [
      { status: 'parked' },
      {
        status: 'resuming',
        $or: [
          { resume_claimed_at: { $lte: staleBefore } },
          { resume_claimed_at: { $exists: false } },
          { resume_claimed_at: null },
        ],
      },
    ],
  };
  const claimed = await ParkedInbound.findOneAndUpdate(
    withBrand(brand, claimable),
    {
      $set: {
        status: 'resuming',
        resumed_at: now,
        resume_claimed_at: now,
        resume_claim_token: claimToken,
      },
      $inc: { resume_attempts: 1 },
    },
    { returnDocument: 'after' },
  );

  if (!claimed) {
    // Distinguish "no such row for this brand" from "someone else has it" so the
    // operator sees an actionable message instead of a bare failure.
    const exists = await ParkedInbound.findOne(withBrand(brand, { _id: parkedId })).lean();
    if (!exists) return { ok: false, reason: 'not_found' };
    return exists.status === 'resolved'
      ? { ok: false, reason: 'already_resolved' }
      : { ok: false, reason: 'claim_lost' };
  }

  const payload = claimed.payload;
  if (!payload?.from || !payload.body || !payload.channel) {
    // Can only happen for a row written by an older/partial schema. Release the
    // claim rather than replaying a half-built InboundMessage into the planner.
    await ParkedInbound.updateOne(
      withBrand(brand, { _id: claimed._id, status: 'resuming', resume_claim_token: claimToken }),
      {
        $set: { status: 'parked', error: 'parked row has an incomplete payload — cannot replay' },
        $unset: { resume_claimed_at: 1, resume_claim_token: 1 },
      },
    );
    log.error({ parked_id: parkedId }, 'Parked row payload incomplete — cannot replay');
    return { ok: false, reason: 'replay_failed', error: 'parked row has an incomplete payload' };
  }

  const msg: InboundMessage = {
    from: payload.from,
    body: payload.body,
    channel: payload.channel as InboundMessage['channel'],
    account_id: payload.account_id ?? '',
    receiving_id: payload.receiving_id ?? undefined,
    provider_message_id: payload.provider_message_id ?? undefined,
    received_at: payload.received_at ?? new Date(),
    // `raw` is the channel-specific provider envelope, kept only for debugging.
    // We deliberately do NOT persist it on the parked row — it can be large and
    // carries provider PII we have no reason to duplicate. A replay marker is
    // more honest than a fabricated envelope: anything logging `raw` shows this
    // turn came from a resume, not a live webhook delivery.
    raw: { replayed_from_parked_inbound: parkedId },
  };

  try {
    // Dynamic import — see the file header (module cycle with orchestrator.ts).
    const handleInbound =
      _handleInboundOverride ?? (await import('./orchestrator.js')).handleInbound;
    const replay = await handleInbound(msg, {
      resumeInboundMessageId: claimed.inbound_message_id as Types.ObjectId,
    });
    if (replay.status === 'parked' || replay.status === 'busy' || replay.status === 'blocked') {
      // `parked` has already reset this row through parkFailedInbound(). For a
      // defensive busy/blocked result, release our operator lease here so the
      // row remains visible and another attempt can be made after remediation.
      if (replay.status !== 'parked') {
        await ParkedInbound.updateOne(
          withBrand(brand, {
            _id: claimed._id,
            status: 'resuming',
            resume_claim_token: claimToken,
          }),
          {
            $set: {
              status: 'parked',
              error:
                replay.status === 'busy'
                  ? 'inbound processing lease is still busy'
                  : replay.reason,
            },
            $unset: { resume_claimed_at: 1, resume_claim_token: 1 },
          },
        );
      }
      const error =
        replay.status === 'parked'
          ? replay.error
          : replay.status === 'busy'
            ? 'inbound processing lease is still busy'
            : replay.reason;
      return { ok: false, reason: 'replay_failed', error };
    }
  } catch (err) {
    // Release the claim so the operator can try again once the cause is fixed.
    await ParkedInbound.updateOne(
      withBrand(brand, { _id: claimed._id, status: 'resuming', resume_claim_token: claimToken }),
      {
        $set: { status: 'parked', error: (err as Error).message },
        $unset: { resume_claimed_at: 1, resume_claim_token: 1 },
      },
    );
    log.error(
      { parked_id: parkedId, err: (err as Error).message },
      'Resume replay failed — row released back to parked',
    );
    return { ok: false, reason: 'replay_failed', error: (err as Error).message };
  }

  // handleInbound re-parks (status → 'parked') if planning failed AGAIN, so only
  // mark resolved when the row is still the one we claimed. Without this guard a
  // second failure would be overwritten as 'resolved' and vanish from /resume —
  // the conversation would be stuck again, this time silently.
  const settled = await ParkedInbound.findOneAndUpdate(
    withBrand(brand, { _id: claimed._id, status: 'resuming', resume_claim_token: claimToken }),
    {
      $set: { status: 'resolved', resolution: 'resumed', resolved_at: new Date() },
      $unset: { resume_claimed_at: 1, resume_claim_token: 1 },
    },
    { returnDocument: 'after' },
  );
  if (!settled) {
    log.warn({ parked_id: parkedId }, 'Resume replanned but the inbound was re-parked — still failing');
    return { ok: false, reason: 'replay_failed', error: 'planner failed again — row remains parked' };
  }

  log.info({ parked_id: parkedId, lead_id: String(claimed.lead_id) }, 'Parked inbound resumed successfully');
  return { ok: true, lead_id: String(claimed.lead_id) };
}
