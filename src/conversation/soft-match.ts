/**
 * Soft-match: "this is X from Y".
 *
 * When a brand-new inbound (e.g. a first-time IG DM from an unknown IGSID)
 * creates a provisional "Unknown (...)" Lead, but the sender explicitly says
 * which business they're from, the planner extracts `claimed_identity`. This
 * module fuzzy-matches that claimed business name against existing Leads and,
 * on a confident hit, lets the orchestrator PROPOSE a link to the operator.
 *
 * Hard rule: we NEVER auto-merge. The operator confirms via `/contact link`.
 * Auto-merging on a model's name guess would silently fuse two real businesses.
 */

import mongoose, { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Contact } from '../db/models/contact.js';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { nameTokens, normalizedName } from '../discovery/identity.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('soft-match');

/** Min token-overlap to propose a link. Looser than discovery's auto-merge
 *  threshold because a human confirms — but high enough to avoid noise. */
const MATCH_THRESHOLD = 0.5;
const MAX_CANDIDATES_SCANNED = 50;

/** Pure: Jaccard token overlap of two business names (bakery boilerplate /
 *  legal suffixes stripped by nameTokens). 0..1. */
export function scoreNameMatch(a: string, b: string): number {
  const sa = new Set(nameTokens(a));
  const sb = new Set(nameTokens(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

export interface BusinessMatch {
  lead_id: Types.ObjectId;
  business_name: string;
  score: number;
}

/**
 * Find the best existing Lead whose name matches `claimedName`, excluding the
 * current (provisional) lead. Returns null if nothing clears the threshold.
 * Name-only (no geo) because a fresh IG contact usually has no location yet.
 *
 * `brand` (brand scoping) scopes the candidate pool to the
 * provisional lead's own brand — without it, a cross-brand name collision
 * (two unrelated businesses in different brands sharing similar names) could
 * propose linking a lead to the WRONG brand's business. Defaults to
 * `defaultBrand()` so a caller that forgets to pass it still gets a scoped
 * (not accidentally cross-brand) search rather than silently degrading.
 */
export async function proposeBusinessMatch(
  claimedName: string,
  currentLeadId: Types.ObjectId,
  brand: string = defaultBrand(),
): Promise<BusinessMatch | null> {
  const tokens = nameTokens(claimedName);
  if (tokens.length === 0) return null;

  // Prefilter: leads whose name contains any distinctive token (longest first),
  // not deleted, not the current lead. Bounds the in-memory scoring scan.
  const probes = [...tokens].sort((a, b) => b.length - a.length).slice(0, 3);
  const regex = new RegExp(probes.map(escapeRegex).join('|'), 'i');
  const candidates = await Lead.find({
    brand,
    _id: { $ne: currentLeadId },
    deleted_at: null,
    business_name: regex,
  })
    .select('_id business_name')
    .limit(MAX_CANDIDATES_SCANNED)
    .lean();

  let best: BusinessMatch | null = null;
  for (const c of candidates) {
    const score = scoreNameMatch(claimedName, c.business_name as string);
    if (score >= MATCH_THRESHOLD && (!best || score > best.score)) {
      best = { lead_id: c._id as Types.ObjectId, business_name: c.business_name as string, score };
    }
  }
  if (best) {
    log.info(
      { claimed: normalizedName(claimedName), matched: best.business_name, score: best.score.toFixed(2) },
      'Soft-match candidate found',
    );
  }
  return best;
}

export interface RelinkResult {
  ok: boolean;
  reason?: string;
  contacts_moved?: number;
  conversations_moved?: number;
  messages_moved?: number;
}

/**
 * Re-parent everything under `sourceLeadId` to `targetLeadId`, then soft-delete
 * the source Lead. Operator-confirmed only (via `/contact link`). Source
 * contacts become non-primary under the target (which keeps its own primary).
 * Conversation (contact_id, channel) uniqueness is preserved because contact
 * ids are unchanged by the re-parent.
 */
export async function relinkBusiness(
  sourceLeadId: Types.ObjectId,
  targetLeadId: Types.ObjectId,
  operator: string,
  brand = defaultBrand(),
): Promise<RelinkResult> {
  if (String(sourceLeadId) === String(targetLeadId)) {
    return { ok: false, reason: 'source_and_target_identical' };
  }
  const session = await mongoose.startSession();
  let result: RelinkResult = { ok: false, reason: 'transaction_failed' };
  try {
    await session.withTransaction(async () => {
      // Authorization is part of the same snapshot as the writes. Treat a
      // foreign-brand id exactly like a missing id so callers cannot probe it.
      // One read at a time: MongoDB does not support parallel operations
      // inside a transaction.
      const source = await Lead.findOne(withBrand(brand, { _id: sourceLeadId })).select('_id deleted_at').session(session);
      const target = await Lead.findOne(withBrand(brand, { _id: targetLeadId })).select('_id deleted_at').session(session);
      if (!source) {
        result = { ok: false, reason: 'source_not_found' };
        return;
      }
      if (!target) {
        result = { ok: false, reason: 'target_not_found' };
        return;
      }
      if ((target as { deleted_at?: Date }).deleted_at) {
        result = { ok: false, reason: 'target_deleted' };
        return;
      }

      const contactsRes = await Contact.updateMany(
        withBrand(brand, { business_id: sourceLeadId }),
        { $set: { business_id: targetLeadId, is_primary: false } },
        { session },
      );
      const convRes = await Conversation.updateMany(
        withBrand(brand, { lead_id: sourceLeadId }),
        { $set: { lead_id: targetLeadId } },
        { session },
      );
      const msgRes = await Message.updateMany(
        withBrand(brand, { lead_id: sourceLeadId }),
        { $set: { lead_id: targetLeadId } },
        { session },
      );

      await Lead.updateOne(
        withBrand(brand, { _id: sourceLeadId }),
        { $set: { deleted_at: new Date(), deleted_by: operator, pipeline_stage: 'do_not_contact' } },
        { session },
      );

      result = {
        ok: true,
        contacts_moved: contactsRes.modifiedCount ?? 0,
        conversations_moved: convRes.modifiedCount ?? 0,
        messages_moved: msgRes.modifiedCount ?? 0,
      };
    });
  } catch (err) {
    log.error(
      { err: (err as Error).message, source: String(sourceLeadId), target: String(targetLeadId), brand },
      'Transactional business relink failed — no partial merge committed',
    );
    return { ok: false, reason: 'transaction_failed' };
  } finally {
    await session.endSession();
  }

  if (result.ok) {
    log.info(
      { source: String(sourceLeadId), target: String(targetLeadId), brand, operator, ...result },
      'Relinked business into target + soft-deleted source',
    );
  }
  return result;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
