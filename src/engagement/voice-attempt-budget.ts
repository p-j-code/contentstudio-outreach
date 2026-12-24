import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { withBrand } from '../db/brand-scope.js';
import { CallLog } from '../db/models/call-log.js';
import { VoiceAttemptBudget } from '../db/models/voice-attempt-budget.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('voice-attempt-budget');

/** Long enough for DB writes and adapter validation, short enough to self-heal
 * after a process dies before the provider handoff. */
export const DEFAULT_VOICE_ATTEMPT_LEASE_MS = 2 * 60_000;

export interface VoiceAttemptReservation {
  brand: string;
  lead_id: Types.ObjectId;
  token: string;
  lease_expires_at: Date;
}

export type ReserveVoiceAttemptResult =
  | { ok: true; reservation: VoiceAttemptReservation | null }
  | { ok: false; reason: 'per_lead_attempt_cap' };

interface ReserveVoiceAttemptInput {
  brand: string;
  lead_id: string | Types.ObjectId;
  max_attempts: number;
  window_hours: number;
  now?: Date;
  lease_ms?: number;
}

interface ReservationIdentity {
  brand: string;
  lead_id: string | Types.ObjectId;
  token: string;
}

function objectId(value: string | Types.ObjectId): Types.ObjectId {
  return typeof value === 'string' ? new Types.ObjectId(value) : value;
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: number }).code === 11000;
}

/**
 * Create the serialization document once, seeding it with recent real CallLogs.
 * The seed preserves rolling-window consumption across deployment of this model;
 * mock rows are deliberately excluded. A unique-index race simply means another
 * process installed the same serialization point first.
 */
async function ensureBudget(
  brand: string,
  leadId: Types.ObjectId,
  cutoff: Date,
): Promise<void> {
  const exists = await VoiceAttemptBudget.exists(withBrand(brand, { lead_id: leadId }));
  if (exists) return;

  const recent = await CallLog.find(
    withBrand(brand, {
      lead_id: leadId,
      started_at: { $gte: cutoff },
      mock: { $ne: true },
      provider_attempted: { $ne: false },
    }),
  )
    .select({ _id: 1, started_at: 1 })
    .lean();

  const attempts = recent.flatMap((row) => {
    if (!row.started_at) return [];
    return [
      {
        token: `calllog:${String(row._id)}`,
        state: 'settled' as const,
        reserved_at: row.started_at,
        settled_at: row.started_at,
      },
    ];
  });

  try {
    await VoiceAttemptBudget.create({ brand, lead_id: leadId, attempts });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
}

/**
 * Atomically reserve one rolling-window real-call slot across every process.
 * Settled attempts inside the window and unexpired leases both consume a slot.
 * Expired leases and settled entries outside the window are compacted away in
 * the same atomic update that appends this reservation.
 *
 * `reservation:null` means the cap is disabled (`max_attempts <= 0`).
 */
export async function reserveVoiceAttempt(input: ReserveVoiceAttemptInput): Promise<ReserveVoiceAttemptResult> {
  const maxAttempts = Math.floor(input.max_attempts);
  if (maxAttempts <= 0) return { ok: true, reservation: null };

  const now = input.now ?? new Date();
  const windowMs = Math.max(0, input.window_hours) * 3_600_000;
  const cutoff = new Date(now.getTime() - windowMs);
  const leaseMs = Math.max(1, input.lease_ms ?? DEFAULT_VOICE_ATTEMPT_LEASE_MS);
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const leadId = objectId(input.lead_id);
  const token = randomUUID();

  await ensureBudget(input.brand, leadId, cutoff);

  const activeAttempts = {
    $filter: {
      input: { $ifNull: ['$attempts', []] },
      as: 'attempt',
      cond: {
        $or: [
          {
            $and: [
              { $eq: ['$$attempt.state', 'settled'] },
              { $gte: ['$$attempt.settled_at', cutoff] },
            ],
          },
          {
            $and: [
              { $eq: ['$$attempt.state', 'reserved'] },
              { $gt: ['$$attempt.lease_expires_at', now] },
            ],
          },
        ],
      },
    },
  };

  const claimed = await VoiceAttemptBudget.findOneAndUpdate(
    {
      ...withBrand(input.brand, { lead_id: leadId }),
      $expr: { $lt: [{ $size: activeAttempts }, maxAttempts] },
    },
    [
      {
        $set: {
          attempts: {
            $concatArrays: [
              activeAttempts,
              [
                {
                  token,
                  state: 'reserved',
                  reserved_at: now,
                  lease_expires_at: leaseExpiresAt,
                },
              ],
            ],
          },
          updatedAt: now,
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!claimed) return { ok: false, reason: 'per_lead_attempt_cap' };
  return {
    ok: true,
    reservation: {
      brand: input.brand,
      lead_id: leadId,
      token,
      lease_expires_at: leaseExpiresAt,
    },
  };
}

/**
 * Commit a still-live lease at the exact pre-provider boundary. A stale lease
 * cannot be committed: the adapter must abort instead of dialing after another
 * process has reclaimed that slot.
 */
export async function settleVoiceAttemptReservation(identity: ReservationIdentity, now = new Date()): Promise<boolean> {
  const leadId = objectId(identity.lead_id);
  const result = await VoiceAttemptBudget.updateOne(
    withBrand(identity.brand, {
      lead_id: leadId,
      attempts: {
        $elemMatch: {
          token: identity.token,
          state: 'reserved',
          lease_expires_at: { $gt: now },
        },
      },
    }),
    {
      $set: {
        'attempts.$.state': 'settled',
        'attempts.$.settled_at': now,
        updatedAt: now,
      },
      $unset: { 'attempts.$.lease_expires_at': 1 },
    },
  );
  return result.modifiedCount === 1;
}

/** Release only an uncommitted lease. Settled provider handoffs remain counted. */
export async function releaseVoiceAttemptReservation(identity: ReservationIdentity): Promise<boolean> {
  const result = await VoiceAttemptBudget.updateOne(
    withBrand(identity.brand, {
      lead_id: objectId(identity.lead_id),
      attempts: { $elemMatch: { token: identity.token, state: 'reserved' } },
    }),
    { $pull: { attempts: { token: identity.token, state: 'reserved' } } },
  );
  const released = result.modifiedCount === 1;
  if (released) {
    log.debug({ brand: identity.brand, lead_id: String(identity.lead_id) }, 'Released unused voice-attempt lease');
  }
  return released;
}

/**
 * Adapter-only compensation for a failure after commit but before the provider
 * request begins. The caller must never invoke this after fetch() starts.
 */
export async function rollbackVoiceAttemptBeforeProvider(identity: ReservationIdentity): Promise<boolean> {
  const result = await VoiceAttemptBudget.updateOne(
    withBrand(identity.brand, {
      lead_id: objectId(identity.lead_id),
      attempts: { $elemMatch: { token: identity.token } },
    }),
    { $pull: { attempts: { token: identity.token } } },
  );
  return result.modifiedCount === 1;
}
