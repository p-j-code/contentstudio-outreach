/**
 * Outcome refresh — periodically walks ConversationTrace rows and joins them
 * against the lead's current pipeline_stage to populate `outcome.*` fields.
 *
 * Why denormalize: queries like "show me all traces from leads that converted"
 * become a single index scan instead of a multi-collection $lookup. At training
 * time, "give me the 500 best examples" needs to be fast.
 *
 * Refresh policy:
 *   - Skip traces refreshed within the last 7 days (stale-but-fresh-enough).
 *   - Skip traces older than 180 days where outcome is already terminal
 *     ('won', 'rejected', 'churned') — those won't change.
 *   - Process up to `limit` (default 500) per run.
 *
 * Stage taxonomy assumed (matches sequence-ranker.ts conventions):
 *   - "advanced" stages: engaged, demo_booked, demo_done, negotiating, verbal_yes, won
 *   - "demo" stages:     demo_booked, demo_done, negotiating, verbal_yes, won
 *   - "won" stage:       won
 */

import { ConversationTrace } from '../db/models/conversation-trace.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { Types } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('outcome-refresh');

// 'no_show' belongs in BOTH sets: the lead advanced and really did book a demo
// (that booking is the outcome the trace is crediting) — only attendance failed.
// Omitting it made a booked-then-no-showed trace read as never-advanced.
const ADVANCED = new Set(['engaged', 'demo_booked', 'no_show', 'demo_done', 'negotiating', 'verbal_yes', 'won']);
const DEMO = new Set(['demo_booked', 'no_show', 'demo_done', 'negotiating', 'verbal_yes', 'won']);
const TERMINAL = new Set(['won', 'rejected', 'churned', 'unqualified']);

/**
 * per-brand fairness: `limit` used to cap the ENTIRE sweep
 * across every brand (this query carried no brand clause at all), so one
 * brand's backlog of due traces could consume the whole budget every run and
 * starve another brand indefinitely. `limit` is now applied PER brand
 * (enumerateBrands — registry ∪ defaultBrand() ∪ every brand with a due trace
 * right now) instead of split across brands: the brand set stays small
 * (single digits for the foreseeable multi-brand rollout), so per-run DB load
 * only scales by brand count, not by some larger multiplier.
 */
export async function refreshTraceOutcomes(limit = 500): Promise<{
  scanned: number;
  updated: number;
  terminal_skipped: number;
  per_brand: Array<{ brand: string; scanned: number; updated: number; terminal_skipped: number }>;
}> {
  const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);

  // Pick traces that need refresh:
  //   - never refreshed, OR
  //   - last refresh >7 days ago AND created within the last 180 days
  const baseFilter: Record<string, unknown> = {
    $or: [
      { 'outcome.last_refreshed_at': { $exists: false } },
      { 'outcome.last_refreshed_at': { $lt: oneWeekAgo }, createdAt: { $gte: sixMonthsAgo } },
    ],
  };

  const dataDrivenBrands = (await ConversationTrace.distinct('brand', baseFilter)).filter(
    (b): b is string => typeof b === 'string' && b.length > 0,
  );
  const brands = enumerateBrands(dataDrivenBrands);

  let scanned = 0;
  let updated = 0;
  let terminalSkipped = 0;
  const perBrand: Array<{ brand: string; scanned: number; updated: number; terminal_skipped: number }> = [];

  for (const brand of brands) {
    const stats = await refreshTraceOutcomesForBrand(brand, baseFilter, limit);
    perBrand.push({ brand, ...stats });
    scanned += stats.scanned;
    updated += stats.updated;
    terminalSkipped += stats.terminal_skipped;
  }

  if (scanned === 0) {
    log.info('No traces need outcome refresh');
  } else {
    log.info({ scanned, updated, terminal_skipped: terminalSkipped, per_brand: perBrand }, 'Outcome refresh complete (per-brand)');
  }
  return { scanned, updated, terminal_skipped: terminalSkipped, per_brand: perBrand };
}

async function refreshTraceOutcomesForBrand(
  brand: string,
  baseFilter: Record<string, unknown>,
  limit: number,
): Promise<{ scanned: number; updated: number; terminal_skipped: number }> {
  const traces = await ConversationTrace.find(withBrand(brand, baseFilter))
    .sort({ createdAt: -1 })
    .limit(limit);

  if (traces.length === 0) {
    return { scanned: 0, updated: 0, terminal_skipped: 0 };
  }

  // Batch lookup leads
  const leadIds = [...new Set(traces.map((t) => String(t.lead_id)))];
  const leads = await Lead.find(
    withBrand(brand, { _id: { $in: leadIds.map((id) => new Types.ObjectId(id)) } }),
  )
    .select('pipeline_stage')
    .lean();
  const stageById = new Map<string, string>(
    leads.map((l) => [String(l._id), (l as { pipeline_stage?: string }).pipeline_stage ?? 'unknown']),
  );

  const now = new Date();
  let updated = 0;
  let terminalSkipped = 0;

  for (const trace of traces) {
    const currentStage = stageById.get(String(trace.lead_id)) ?? 'unknown';

    // If the stage already terminal AND we've refreshed before, no point updating.
    const prevStage = trace.outcome?.stage_at_refresh ?? '';
    if (TERMINAL.has(prevStage) && prevStage === currentStage && trace.outcome?.last_refreshed_at) {
      terminalSkipped++;
      continue;
    }

    // Did this lead reply AFTER this trace's outbound message? Lookup an
    // inbound Message after the trace's createdAt.
    const inbound = await Message.findOne({
      lead_id: trace.lead_id,
      direction: 'inbound',
      createdAt: { $gt: (trace as { createdAt?: Date }).createdAt ?? new Date(0) },
    })
      .select('_id')
      .lean();

    const didReply = Boolean(inbound);
    const didAdvance = ADVANCED.has(currentStage);
    const didDemo = DEMO.has(currentStage);
    const didConvert = currentStage === 'won';

    trace.outcome = {
      stage_at_capture: trace.outcome?.stage_at_capture ?? 'unknown',
      stage_at_refresh: currentStage,
      last_refreshed_at: now,
      did_reply: didReply,
      did_advance: didAdvance,
      did_demo: didDemo,
      did_convert: didConvert,
    };
    await trace.save();
    updated++;
  }

  return { scanned: traces.length, updated, terminal_skipped: terminalSkipped };
}
