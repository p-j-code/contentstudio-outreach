/**
 * Daily "you have leads waiting" reminder for the tier A/B review queue.
 *
 * WHY THIS EXISTS. `engagement_review` parks tier A/B discovery leads at
 * `review_status: 'pending_review'`, and **nothing in the codebase drains that
 * queue** — no timeout, no cron, no escalation. The only exit is an operator
 * tapping Approve in `/lead review`. The only signal it ever emitted was one
 * line in the discovery run's Telegram summary, at discovery time, once.
 *
 * That was survivable only because the queue was noisy in the worst way: the
 * outreach seed re-enqueued a doomed `first_touch` for every pending lead every
 * weekday. Now that `outreachReadyQuery()` correctly excludes them, the backlog
 * would be completely silent — strictly worse for the operator, since these are
 * by definition the highest-ICP leads in the system. This sweep is the
 * compensating signal.
 *
 * It only ever REPORTS. It never approves, never rejects, never mutates a lead —
 * auto-approving a tier A/B lead is exactly what the gate exists to prevent, and
 * that call belongs to the operator. Mirrors approval-timeout.ts's escalate-and-
 * nag discipline for message drafts, which is the same problem one level down.
 */

import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { enumerateBrands } from '../config/registry.js';
import { notify } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { createLogger } from '../utils/logger.js';
import { isReviewEnabled, reviewTiers, shouldNotifyOnPending } from './review-gate.js';

const log = createLogger('review-reminder');

export interface ReviewReminderBrandResult {
  brand: string;
  pending: number;
  oldest_days: number | null;
  notified: boolean;
}

export interface ReviewReminderResult {
  /** Total pending across every brand this tick. */
  pending: number;
  per_brand: ReviewReminderBrandResult[];
  skipped?: 'review_disabled' | 'notify_disabled';
}

/** Cards `/lead review` renders per invocation — quoted in the reminder so the
 *  operator knows how many passes a large backlog takes. Mirrors lead.ts. */
const REVIEW_PAGE_SIZE = 10;

/**
 * Count leads awaiting review per brand and nudge the operator when there are
 * any. Silent when the queue is empty — a reminder that fires every day
 * regardless is a reminder that gets muted.
 *
 * `chatIds` mirrors the analytics sweeps' convention: the caller resolves the
 * operator chat list once and passes it in.
 */
export async function runLeadReviewReminder(chatIds: string[]): Promise<ReviewReminderResult> {
  if (!isReviewEnabled()) {
    log.debug('engagement_review.enabled=false — review reminder skipped');
    return { pending: 0, per_brand: [], skipped: 'review_disabled' };
  }
  if (!shouldNotifyOnPending()) {
    log.debug('engagement_review.notify_on_pending=false — review reminder skipped');
    return { pending: 0, per_brand: [], skipped: 'notify_disabled' };
  }

  // Only tiers the gate actually holds. A tier that auto-approves can never be
  // legitimately pending, so counting it would report a data-drift artifact as
  // operator work.
  const tiers = reviewTiers();

  const baseQuery = {
    deleted_at: null,
    'engagement.review_status': 'pending_review' as const,
    tier: { $in: tiers },
    pipeline_stage: { $ne: 'do_not_contact' as const },
  };

  const dataDrivenBrands = (await Lead.distinct('brand', baseQuery)).filter(
    (b): b is string => typeof b === 'string' && b.length > 0,
  );
  const brands = enumerateBrands(dataDrivenBrands);

  let total = 0;
  const perBrand: ReviewReminderBrandResult[] = [];
  for (const brand of brands) {
    perBrand.push(await remindOneBrand(brand, baseQuery, chatIds));
    total += perBrand[perBrand.length - 1]!.pending;
  }

  log.info({ total_pending: total, per_brand: perBrand }, 'Lead review reminder swept');
  return { pending: total, per_brand: perBrand };
}

async function remindOneBrand(
  brand: string,
  baseQuery: Record<string, unknown>,
  chatIds: string[],
): Promise<ReviewReminderBrandResult> {
  const filter = withBrand(brand, baseQuery);
  const pending = await Lead.countDocuments(filter);
  if (pending === 0) return { brand, pending: 0, oldest_days: null, notified: false };

  // Oldest first — the age is the whole point of the nudge. A 30-day-old tier-A
  // lead is a dead lead; the operator needs to see that, not just a count.
  const oldest = await Lead.findOne(filter).sort({ createdAt: 1 }).select('createdAt business_name tier').lean();
  const oldestDays = oldest?.createdAt
    ? Math.floor((Date.now() - new Date(oldest.createdAt).getTime()) / 86_400_000)
    : null;

  const pages = Math.ceil(pending / REVIEW_PAGE_SIZE);
  const lines = [
    `👤 *${pending} lead${pending === 1 ? '' : 's'} awaiting your review* — ${escapeMarkdownLegacy(brand)}`,
    '',
    'These are tier A/B — the highest-ICP leads discovery found. They are *not* being contacted and nothing releases them automatically.',
  ];
  if (oldestDays !== null) {
    lines.push(
      '',
      `Oldest: \`${escapeMarkdownLegacy(String(oldest?.business_name ?? '?'))}\` (${oldest?.tier ?? '?'}) — waiting ${oldestDays} day${oldestDays === 1 ? '' : 's'}.`,
    );
  }
  lines.push(
    '',
    `Run \`/lead review\` to approve or reject${pages > 1 ? ` (${REVIEW_PAGE_SIZE} per page, ~${pages} passes)` : ''}.`,
    '_To stop gating these entirely: `engagement_review.enabled: false` in `config/agent.yaml`._',
  );
  const text = lines.join('\n');

  // Best-effort per chat — notify() already swallows Telegram errors and
  // returns false, so one dead chat can't abort the sweep for the others.
  let notified = false;
  for (const chatId of chatIds) {
    if (await notify(chatId, text)) notified = true;
  }
  if (!notified && chatIds.length > 0) {
    log.warn({ brand, pending }, 'Review reminder could not be delivered to any operator chat');
  }

  return { brand, pending, oldest_days: oldestDays, notified };
}
