/**
 * Stalled-sequence reconciliation.
 *
 * ── The gap this closes ────────────────────────────────────────────────────
 * `scheduleNextTouch()` (touch-runner.ts) schedules each subsequent touch as a
 * BullMQ DELAYED job — `days_after_prev` is up to 5 in the shipped strategies, so
 * a job can sit in Redis for the better part of a week. Redis is the ONLY thing
 * holding it. If that `enqueue` throws (the call site logs and moves on), or the
 * job is lost for any reason — a flush, a restart on a box without Redis
 * persistence, a `REDIS_KEY_PREFIX` change, a queue drain — then:
 *
 *   1. the sequence stays `status: 'active'` with nothing queued against it, and
 *   2. `seedFirstTouchesForBrand()` (jobs/workers/outreach.ts) explicitly SKIPS
 *      leads that have an active sequence, so the nightly `outreach_seed` cron
 *      never picks the lead back up either.
 *
 * The lead silently stops being contacted, mid-sequence, with no error anywhere.
 * `stuck_approved_sweep` does NOT cover this — it reconciles Message drafts stuck
 * in `approval.status:'approved'` (dispatch was attempted and blocked), which is a
 * different failure entirely: here no dispatch was ever attempted at all.
 *
 * ── How a stall is detected ────────────────────────────────────────────────
 * Purely from durable Mongo state, never from queue introspection: for an active
 * sequence on step N, the next step's due time is
 * `(last_touch_at ?? started_at) + steps[N+1].days_after_prev`. Past that plus a
 * grace window, the delayed job should long since have fired and moved the
 * sequence on. If it hasn't, the job is gone.
 *
 * The grace window matters — it is what keeps this sweep from racing a delayed
 * job that is simply still pending. It defaults to 60 minutes, comfortably longer
 * than BullMQ's delivery jitter.
 *
 * ── Anti-thrash ────────────────────────────────────────────────────────────
 * Re-enqueue is bounded and audited via `OutreachSequence.stall_reconcile`,
 * mirroring `stuckApprovedSweep`'s counter/cap/`capped_alerted` shape exactly: at
 * most `max_reenqueues_per_sequence` attempts, then one final operator alert and
 * the sequence is left alone for manual triage rather than looped forever.
 *
 * A successful re-enqueue does NOT reset the counter here — the next touch
 * executing is what clears the stall, and that advances `current_step` /
 * `last_touch_at`, which moves the due time forward and takes the sequence out of
 * this sweep's window naturally.
 */

import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { getSequenceStrategy } from './sequences.js';
import { nextTouchJobId } from './touch-runner.js';
import { sendToOperatorCritical } from '../telegram/bot.js';

const log = createLogger('sequence-reconciler');

/** Minutes past a step's computed due time before the delayed job is presumed
 *  lost. Generous on purpose — a false positive re-sends a touch early. */
export const DEFAULT_STALL_GRACE_MINUTES = 60;
/** Bounded re-enqueue attempts before the sequence is left for manual triage. */
export const DEFAULT_MAX_REENQUEUES_PER_SEQUENCE = 3;

export type StalledSequenceAction =
  | 're_enqueued'
  | 'completed_no_next_step'
  | 'capped'
  | 'unknown_strategy';

export interface StalledSequenceRow {
  sequence_id: string;
  lead_id: string;
  brand: string;
  strategy_name: string;
  current_step: number;
  /** Minutes the next touch is overdue by, at sweep time. */
  overdue_minutes: number;
  action: StalledSequenceAction;
}

export interface ReconcileStalledSummary {
  /** Active sequences examined for this brand. */
  checked: number;
  /** Judged stalled (any action other than "not due yet"). */
  stalled: number;
  /** Successfully re-enqueued a next_touch this run. */
  reenqueued: number;
  /** Closed out as completed because the strategy had no further step. */
  completed: number;
  /** Skipped because the re-enqueue cap was already exhausted. */
  capped: number;
  rows: StalledSequenceRow[];
}

function resolveThresholds(): { graceMs: number; maxReenqueues: number } {
  const cfg = config().agent.dispatch_reconciliation ?? {};
  const graceMinutes = cfg.stalled_sequence_grace_minutes ?? DEFAULT_STALL_GRACE_MINUTES;
  const maxReenqueues = cfg.max_reenqueues_per_sequence ?? DEFAULT_MAX_REENQUEUES_PER_SEQUENCE;
  return { graceMs: graceMinutes * 60_000, maxReenqueues };
}

/**
 * Brand-scoped stalled-sequence reconciliation. Pure Mongo reads plus, for a
 * genuinely stalled sequence, one `next_touch` enqueue through the SAME queue
 * path `scheduleNextTouch` uses — no parallel dispatch path is introduced.
 */
export async function reconcileStalledSequences(opts?: {
  now?: Date;
  brand?: string;
  limit?: number;
}): Promise<ReconcileStalledSummary> {
  const now = opts?.now ?? new Date();
  const limit = opts?.limit ?? 200;
  const { graceMs, maxReenqueues } = resolveThresholds();

  const baseFilter: Record<string, unknown> = { status: 'active' };
  const filter = opts?.brand ? withBrand(opts.brand, baseFilter) : baseFilter;
  // Oldest-touched first: `limit` is a per-tick budget, and in natural order the
  // same arbitrary prefix would be re-examined every hour while the tail — which
  // is precisely the most overdue, most stalled end — could starve forever.
  // Sorting by last_touch_at ascending means the worst cases are always served.
  const active = await OutreachSequence.find(filter).sort({ last_touch_at: 1 }).limit(limit);
  if (active.length === limit) {
    // Never truncate silently: at the cap there are probably more stalled
    // sequences than this tick could see, and the next tick re-sorts so they are
    // picked up — but the operator should know the budget is binding.
    log.warn(
      { brand: opts?.brand, limit },
      'Stalled-sequence sweep hit its per-tick limit — more sequences may be waiting; they are picked up next tick (oldest-first)',
    );
  }

  const rows: StalledSequenceRow[] = [];
  let reenqueued = 0;
  let completed = 0;
  let capped = 0;

  for (const seq of active) {
    const brand = (seq.brand as string | undefined) ?? defaultBrand();
    const seqId = String(seq._id);
    const currentStep = seq.current_step ?? 0;

    const strategy = getSequenceStrategy(seq.strategy_name);
    if (!strategy) {
      // The strategy was renamed or removed from config while this sequence was
      // mid-flight, so its cadence is unknowable. Deliberately NOT parked here —
      // that would silently drop a live lead on a config edit. Surfaced instead.
      log.warn(
        { sequence_id: seqId, strategy: seq.strategy_name, brand },
        'Active sequence references a strategy no longer in config — cannot compute due time, skipping',
      );
      rows.push({
        sequence_id: seqId,
        lead_id: String(seq.lead_id),
        brand,
        strategy_name: seq.strategy_name,
        current_step: currentStep,
        overdue_minutes: 0,
        action: 'unknown_strategy',
      });
      continue;
    }

    const nextStep = strategy.steps.find((s) => s.step === currentStep + 1);
    const anchor = (seq.last_touch_at as Date | undefined) ?? (seq.started_at as Date | undefined);
    if (!anchor) continue; // no timestamp to measure from — nothing safe to conclude

    if (!nextStep) {
      // Every step ran but the sequence is still 'active' — scheduleNextTouch's
      // terminal save was lost. Close it out with the EXACT same terminal write
      // that function performs, rather than inventing a second completion path.
      seq.status = 'completed';
      seq.ended_at = now;
      seq.ended_reason = 'all_steps_completed';
      await seq.save();
      completed++;
      rows.push({
        sequence_id: seqId,
        lead_id: String(seq.lead_id),
        brand,
        strategy_name: seq.strategy_name,
        current_step: currentStep,
        overdue_minutes: Math.round((now.getTime() - anchor.getTime()) / 60_000),
        action: 'completed_no_next_step',
      });
      log.info(
        { sequence_id: seqId, brand, steps: currentStep },
        'Active sequence had no next step — closed as completed (lost terminal save)',
      );
      continue;
    }

    const dueAt = anchor.getTime() + nextStep.days_after_prev * 24 * 60 * 60 * 1000;
    if (now.getTime() <= dueAt + graceMs) continue; // still within the expected window

    const overdueMinutes = Math.round((now.getTime() - dueAt) / 60_000);
    const state = (seq.stall_reconcile ?? {}) as {
      reenqueued_count?: number;
      capped_alerted?: boolean;
    };
    const count = state.reenqueued_count ?? 0;

    if (count >= maxReenqueues) {
      capped++;
      rows.push({
        sequence_id: seqId,
        lead_id: String(seq.lead_id),
        brand,
        strategy_name: seq.strategy_name,
        current_step: currentStep,
        overdue_minutes: overdueMinutes,
        action: 'capped',
      });
      if (!state.capped_alerted) {
        await sendToOperatorCritical(
          brand,
          `🚨 *Outreach sequence stuck — re-enqueue cap exhausted*\n\n` +
            `Sequence \`${seqId}\` (lead \`${String(seq.lead_id)}\`, strategy ` +
            `\`${seq.strategy_name}\`) is on step ${currentStep} with its next touch ` +
            `${overdueMinutes}m overdue, and ${count}/${maxReenqueues} re-enqueues have ` +
            `not cleared it. The lead is NOT being contacted. Needs manual triage.`,
        ).catch((err) =>
          log.warn({ err: (err as Error).message, sequence_id: seqId }, 'Capped stall alert failed'),
        );
        await OutreachSequence.updateOne(
          withBrand(brand, { _id: seq._id }),
          { $set: { 'stall_reconcile.capped_alerted': true } },
          // timestamps:false — sweep bookkeeping, not a real sequence edit.
          { timestamps: false },
        ).catch((err) =>
          log.warn({ err: (err as Error).message, sequence_id: seqId }, 'Failed to persist capped_alerted'),
        );
      }
      continue;
    }

    log.warn(
      {
        sequence_id: seqId,
        brand,
        lead_id: String(seq.lead_id),
        step: currentStep + 1,
        overdue_minutes: overdueMinutes,
        attempt: count + 1,
        max: maxReenqueues,
      },
      'Outreach sequence stalled — delayed next_touch job appears lost, re-enqueuing',
    );

    const { enqueue } = await import('../jobs/queue.js');
    try {
      // SAME stable id scheduleNextTouch uses for this step. Critical: the
      // stall test above is time-based (due + grace), so a job that is merely
      // LATE — a worker restart working through a delayed backlog — is
      // indistinguishable from a lost one. Sharing the id makes enqueue() a
      // no-op whenever the original is still delayed/waiting/active, so the
      // lead can never receive the same touch twice; a completed/failed
      // remnant is removed first, so genuine recovery still works.
      await enqueue(
        'outreach',
        { kind: 'next_touch', sequence_id: seqId, brand },
        { jobId: nextTouchJobId(seqId, nextStep.step) },
      );
    } catch (err) {
      // Leave the counter untouched so the next tick retries this same attempt —
      // a queue that is down is exactly the condition this sweep exists for, and
      // burning cap attempts against it would exhaust the budget for nothing.
      log.warn(
        { err: (err as Error).message, sequence_id: seqId },
        'Stalled-sequence re-enqueue threw — counter not advanced, will retry next tick',
      );
      continue;
    }

    await OutreachSequence.updateOne(
      withBrand(brand, { _id: seq._id }),
      { $set: { 'stall_reconcile.reenqueued_count': count + 1, 'stall_reconcile.last_reenqueued_at': now } },
      { timestamps: false },
    ).catch((err) =>
      log.warn({ err: (err as Error).message, sequence_id: seqId }, 'Failed to persist stall counter'),
    );

    reenqueued++;
    rows.push({
      sequence_id: seqId,
      lead_id: String(seq.lead_id),
      brand,
      strategy_name: seq.strategy_name,
      current_step: currentStep,
      overdue_minutes: overdueMinutes,
      action: 're_enqueued',
    });
  }

  return {
    checked: active.length,
    stalled: rows.length,
    reenqueued,
    completed,
    capped,
    rows,
  };
}

export interface StalledSequenceSweepSummary {
  checked: number;
  stalled: number;
  reenqueued: number;
  completed: number;
  capped: number;
  per_brand: Array<{ brand: string; checked: number; stalled: number; reenqueued: number }>;
}

/**
 * Cron BODY. Loops brands INSIDE the job so a newly-registered brand is picked up
 * on the next tick with no cron re-registration — same discipline as
 * runNoShowSweep / runActiveConversationScoring. Brand set is lossless: registry
 * brands ∪ defaultBrand() ∪ the brands that actually have active sequences.
 */
export async function runStalledSequenceSweep(opts?: {
  now?: Date;
  limit?: number;
}): Promise<StalledSequenceSweepSummary> {
  const now = opts?.now ?? new Date();
  const dataDrivenRaw = await OutreachSequence.distinct('brand', { status: 'active' });
  const dataDrivenBrands = dataDrivenRaw.filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  const perBrand: Array<{ brand: string; checked: number; stalled: number; reenqueued: number }> = [];
  let checked = 0;
  let stalled = 0;
  let reenqueued = 0;
  let completed = 0;
  let capped = 0;

  for (const brand of brands) {
    const summary = await reconcileStalledSequences({ now, brand, ...(opts?.limit && { limit: opts.limit }) });
    perBrand.push({
      brand,
      checked: summary.checked,
      stalled: summary.stalled,
      reenqueued: summary.reenqueued,
    });
    checked += summary.checked;
    stalled += summary.stalled;
    reenqueued += summary.reenqueued;
    completed += summary.completed;
    capped += summary.capped;
  }

  log.info(
    { brands: perBrand.length, checked, stalled, reenqueued, completed, capped },
    'Stalled-sequence sweep complete (per-brand)',
  );
  return { checked, stalled, reenqueued, completed, capped, per_brand: perBrand };
}
