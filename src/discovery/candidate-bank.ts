/**
 * Candidate bank operations.
 *
 * The worker uses this module to:
 *   1. drainBank()     — claim up to N freshest banked candidates BEFORE paying
 *                        for a provider call (the money-saver).
 *   2. bankCandidates() — store every verified candidate a provider returned,
 *                        deduped against existing Leads and the bank itself.
 *   3. markPromoted/markDuplicate — finalize a claimed candidate after the
 *                        worker tries to turn it into a Lead.
 *   4. expireStale()   — flip past-TTL banked rows to 'expired' so they stop
 *                        being drained.
 *
 * Concurrency: discovery worker concurrency can be > 1, so drain claims each
 * candidate atomically (findOneAndUpdate banked→promoting). A claimed candidate
 * is invisible to other drainers. If promotion later fails or the candidate
 * turns out to be a duplicate, we flip it to 'duplicate' rather than leaking a
 * 'promoting' row.
 */

import { Types } from 'mongoose';
import { DiscoveryCandidate } from '../db/models/discovery-candidate.js';
import type { CandidateLead, DiscoverySource } from './types.js';
import { bankDedupOr, findDuplicateLeadId, hasIdentifier, identifiersFor } from './dedup.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('discovery:bank');

export interface BankContext {
  origin_run_id?: Types.ObjectId;
  source: DiscoverySource;
  strategy_name?: string;
  geo: { city: string; area?: string };
  /** Brand scoping — stamped onto the banked DiscoveryCandidate
   *  row and used to scope the bank/Lead/Contact dedup checks so a candidate
   *  banked for one brand never dedupes against another brand's data.
   *  Optional; falls back to DiscoveryCandidate's own schema-default thunk
   *  (defaultBrand()) when omitted, preserving prior single-brand behavior. */
  brand?: string;
}

export interface BankResult {
  banked: number;
  dup_lead: number; // skipped — already a Lead
  dup_bank: number; // skipped — already banked
  no_identifier: number; // skipped — uncontactable, can't dedup
}

/** A claimed (status='promoting') candidate ready for the worker to persist. */
export interface ClaimedCandidate {
  _id: Types.ObjectId;
  candidate: CandidateLead;
  origin_run_id?: Types.ObjectId;
  origin_source?: string;
  origin_strategy?: string;
}

// ============================================================
// Config
// ============================================================
export function bankEnabled(): boolean {
  return config().agent.discovery?.bank?.enabled !== false; // default on
}

function ttlDays(): number {
  return config().agent.discovery?.bank?.ttl_days ?? 14;
}

// ============================================================
// Drain (claim freshest banked, before paying for a provider call)
// ============================================================

/**
 * Atomically claim up to `n` freshest non-expired banked candidates for the
 * given source+geo. Each returned candidate is now status='promoting' and will
 * not be handed to any other drainer. The caller MUST finalize each with
 * markPromoted() or markDuplicate().
 */
export async function drainBank(
  source: DiscoverySource,
  geo: { city: string; area?: string },
  n: number,
  brand?: string,
): Promise<ClaimedCandidate[]> {
  if (!bankEnabled() || n <= 0) return [];
  await expireStale(); // cheap; keeps drains from handing out stale rows

  const claimed: ClaimedCandidate[] = [];
  const now = new Date();
  // Claim one-at-a-time so concurrent workers can't double-claim. n is small
  // (<= max_results, typically <= 30) so the round-trips are acceptable.
  for (let i = 0; i < n; i++) {
    const doc = await DiscoveryCandidate.findOneAndUpdate(
      {
        ...(brand && { brand }),
        status: 'banked',
        source,
        geo_city: geo.city,
        // Scope to the same ICP area when the caller specified one (go-live P1 —
        // discovery is geo-scoped per icp.geo_priority). Without this, a nightly
        // "Pune/Kothrud" sweep could silently drain candidates banked for
        // "Pune/Baner" — same city, wrong ICP sub-area. City-only callers
        // (area omitted) keep the pre-existing behavior unchanged.
        ...(geo.area && { geo_area: geo.area }),
        $or: [{ expires_at: null }, { expires_at: { $gt: now } }],
      },
      { $set: { status: 'promoting' } },
      { sort: { banked_at: -1 }, returnDocument: 'after' }, // freshest first
    ).lean();
    if (!doc) break; // bank drained
    claimed.push({
      _id: doc._id as Types.ObjectId,
      candidate: doc.candidate as CandidateLead,
      origin_run_id: doc.origin_run_id as Types.ObjectId | undefined,
      origin_source: doc.origin_source ?? undefined,
      origin_strategy: doc.origin_strategy ?? undefined,
    });
  }
  if (claimed.length > 0) {
    log.info({ source, geo_city: geo.city, claimed: claimed.length, requested: n }, 'Drained bank');
  }
  return claimed;
}

/** Count fresh banked candidates available for a source+geo (no claim). */
export async function bankSize(
  source: DiscoverySource,
  geo: { city: string },
): Promise<number> {
  if (!bankEnabled()) return 0;
  const now = new Date();
  return DiscoveryCandidate.countDocuments({
    status: 'banked',
    source,
    geo_city: geo.city,
    $or: [{ expires_at: null }, { expires_at: { $gt: now } }],
  });
}

// ============================================================
// Bank (store surplus, deduped)
// ============================================================

export async function bankCandidates(
  candidates: CandidateLead[],
  ctx: BankContext,
): Promise<BankResult> {
  const result: BankResult = { banked: 0, dup_lead: 0, dup_bank: 0, no_identifier: 0 };
  if (!bankEnabled() || candidates.length === 0) return result;

  const expires = new Date(Date.now() + ttlDays() * 24 * 60 * 60 * 1000);

  for (const c of candidates) {
    if (!hasIdentifier(c)) {
      result.no_identifier++;
      continue;
    }
    // Already a Lead (by its own OR any contact's identifiers)? Don't re-bank
    // something we've already promoted/imported. Brand-scoped — a
    // candidate must only dedupe against ITS OWN brand's Leads/bank rows.
    if (await findDuplicateLeadId(c, ctx.brand)) {
      result.dup_lead++;
      continue;
    }
    // Already banked (any non-terminal status)? Skip — first sighting wins.
    const bankOr = bankDedupOr(c);
    if (
      bankOr.length > 0 &&
      (await DiscoveryCandidate.exists({
        ...(ctx.brand && { brand: ctx.brand }),
        status: { $in: ['banked', 'promoting'] },
        $or: bankOr,
      }))
    ) {
      result.dup_bank++;
      continue;
    }

    const ids = identifiersFor(c);
    const verification = (c.source_metadata?.verification as unknown) ?? undefined;

    try {
      await DiscoveryCandidate.create({
        ...ids,
        ...(ctx.brand && { brand: ctx.brand }),
        source: ctx.source,
        geo_city: ctx.geo.city,
        geo_area: ctx.geo.area,
        candidate: c,
        origin_run_id: ctx.origin_run_id,
        origin_source: ctx.source,
        origin_strategy: ctx.strategy_name,
        verification,
        status: 'banked',
        banked_at: new Date(),
        expires_at: expires,
      });
      result.banked++;
    } catch (err) {
      // Unique-race or transient — log and continue; a lost bank insert is not fatal.
      log.warn({ err: (err as Error).message, handle: ids.ig_handle }, 'Bank insert failed');
    }
  }

  log.info({ ctx_source: ctx.source, geo_city: ctx.geo.city, ...result }, 'Banked candidates');
  return result;
}

// ============================================================
// Finalize claimed candidates
// ============================================================

export async function markPromoted(id: Types.ObjectId, leadId: Types.ObjectId): Promise<void> {
  await DiscoveryCandidate.updateOne(
    { _id: id },
    { $set: { status: 'promoted', promoted_at: new Date(), promoted_lead_id: leadId } },
  );
}

/** Claimed candidate turned out to be a duplicate at persist time (a Lead was
 *  created for the same business between bank and drain). Retire it. */
export async function markDuplicate(id: Types.ObjectId): Promise<void> {
  await DiscoveryCandidate.updateOne({ _id: id }, { $set: { status: 'duplicate' } });
}

/** Promotion failed (DB error etc.) — return the claim to the bank so a later
 *  run can retry it instead of losing a paid-for candidate. */
export async function releaseClaim(id: Types.ObjectId): Promise<void> {
  await DiscoveryCandidate.updateOne(
    { _id: id, status: 'promoting' },
    { $set: { status: 'banked' } },
  );
}

// ============================================================
// Expiry sweep
// ============================================================

export async function expireStale(): Promise<number> {
  const res = await DiscoveryCandidate.updateMany(
    { status: 'banked', expires_at: { $lte: new Date() } },
    { $set: { status: 'expired' } },
  );
  const n = res.modifiedCount ?? 0;
  if (n > 0) log.info({ expired: n }, 'Expired stale banked candidates');
  return n;
}
