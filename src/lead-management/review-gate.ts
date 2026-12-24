/**
 * Review-gate logic — pure functions deciding whether a lead requires
 * operator approval before engagement.
 *
 * Used at two points in the lead lifecycle:
 *
 *   1. Discovery worker (initialReviewStatus): when a candidate is persisted,
 *      we don't yet know its tier. If its source is in
 *      `auto_approve_sources` (default: ['manual']), we approve immediately.
 *      Otherwise we set 'pending_review' — defensive default until the ICP
 *      scorer assigns a tier.
 *
 *   2. ICP scorer (postIcpReviewStatus): once tier is known, we revisit.
 *      Tiers outside `review_tiers` (default: ['A', 'B']) auto-approve.
 *      Already-approved leads (e.g. manual-added) stay approved regardless
 *      of tier — operator's explicit add overrides the gate.
 */

import { config } from '../config/loader.js';
import type { DiscoverySource } from '../discovery/types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('review-gate');

export type ReviewStatus = 'approved' | 'pending_review' | 'rejected';

/**
 * Decide initial review_status when a lead is first persisted (in
 * persistCandidate). Tier is not yet known.
 */
export function initialReviewStatus(source: DiscoverySource): ReviewStatus {
  if (!isReviewEnabled()) return 'approved';
  const autoApprove = autoApproveSources();
  if (autoApprove.includes(source)) return 'approved';
  return 'pending_review';
}

/**
 * Revisit review_status after the ICP scorer assigns a tier. Called from
 * src/enrichment/icp-scorer.ts. Returns the new status to write, or null
 * if no change is warranted.
 */
export function postIcpReviewStatus(opts: {
  current: ReviewStatus | undefined;
  source: DiscoverySource;
  tier: 'A' | 'B' | 'C' | 'rejected';
}): ReviewStatus | null {
  if (!isReviewEnabled()) {
    return opts.current === 'approved' ? null : 'approved';
  }
  // Operator-explicit approvals (or rejections) are sticky — don't override.
  if (opts.current === 'approved' || opts.current === 'rejected') return null;
  // From here, opts.current is 'pending_review' | undefined.

  // If the source is in auto_approve_sources, flip to approved.
  if (autoApproveSources().includes(opts.source)) {
    return 'approved';
  }

  // Tiers outside review_tiers auto-approve.
  if (!reviewTiers().includes(opts.tier)) {
    return 'approved';
  }

  // Otherwise: stays pending_review (no change if already there).
  return opts.current === 'pending_review' ? null : 'pending_review';
}

// ============================================================
// Config readers (cached per-call into local vars by JS engine; no extra mem)
// ============================================================
export function isReviewEnabled(): boolean {
  const c = config().agent.engagement_review;
  // Default enabled — explicit `false` opts out.
  return c?.enabled !== false;
}

export function autoApproveSources(): DiscoverySource[] {
  return config().agent.engagement_review?.auto_approve_sources ?? ['manual'];
}

export function reviewTiers(): Array<'A' | 'B' | 'C' | 'rejected'> {
  return config().agent.engagement_review?.review_tiers ?? ['A', 'B'];
}

export function shouldNotifyOnPending(): boolean {
  return config().agent.engagement_review?.notify_on_pending !== false;
}

// Surface for log/debug pages
void log;
