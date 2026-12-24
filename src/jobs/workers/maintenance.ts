/**
 * Maintenance worker (periodic upkeep).
 *
 * One home for the recurring jobs the upgrades introduced, driven by the
 * scheduler (cron via BullMQ repeat):
 *   - re_enrichment_sweep : re-enqueue enrichment for leads missing/with stale
 *                           web research, so research keeps up as sites change.
 *                           (The web-research provider's staleness gate makes
 *                           fresh leads no-op, so this is cheap.)
 *   - bank_expire         : flip past-TTL banked candidates to 'expired'.
 *   - account_warming_graduation : graduate accounts that have aged out of
 *                           warming_up (>=28d) to active — was
 *                           boot-only before this; see account-selector.ts's
 *                           graduateOverdueWarmingAccounts().
 *   - stuck_approved_sweep : a
 *                           Message draft that gets reverted to
 *                           approval.status='approved' after a blocked/
 *                           guarded dispatch attempt (revertSendClaim in
 *                           orchestrator.ts) never automatically retries.
 *                           Unlike dispatch_failed (final-attempt alert in
 *                           outbound-send.ts), an 'approved' draft that never
 *                           even reaches a retryable throw is invisible. This
 *                           sweep re-enqueues drafts stuck 'approved' past
 *                           dispatch_reconciliation.stuck_approved_threshold_minutes,
 *                           alerts every re-enqueue, and stops after
 *                           dispatch_reconciliation.max_reenqueues_per_draft
 *                           so a permanently-blocked draft can't loop forever.
 *   - docs_sync           : cron-driven product-docs pull — calls
 *                           the SAME syncDocs() the manual `/docs sync`
 *                           command uses. Registered by scheduler.ts on
 *                           config/agent.yaml's external_docs.product_docs.sync_cron.
 */

import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import { enqueue, enqueueEnrichment, getQueueByName, type JobPayloads, type QueueName } from '../queue.js';
import { Lead } from '../../db/models/lead.js';
import { Message } from '../../db/models/message.js';
import { expireStale } from '../../discovery/candidate-bank.js';
import { createLogger } from '../../utils/logger.js';
import { notify, sendToOperatorCritical } from '../../telegram/bot.js';
import { env } from '../../utils/env.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { enumerateBrands } from '../../config/registry.js';
import { withBrand } from '../../db/brand-scope.js';

const log = createLogger('worker:maintenance');

export function startMaintenanceWorker(): Worker<JobPayloads['maintenance']> {
  const worker = new Worker<JobPayloads['maintenance']>(
    'maintenance',
    async (job: Job<JobPayloads['maintenance']>) => {
      const { kind } = job.data;
      log.info({ kind }, 'Maintenance job started');

      switch (kind) {
        case 're_enrichment_sweep':
          return reEnrichmentSweep(job.data.limit ?? 200, job.data.within_days);
        case 'bank_expire': {
          const expired = await expireStale();
          return { ok: true, expired };
        }
        case 'outreach_seed': {
          const { seedFirstTouches } = await import('./outreach.js');
          const result = await seedFirstTouches(job.data.limit ?? 50);
          return { ok: true, ...result };
        }
        case 'outcome_refresh': {
          const { refreshTraceOutcomes } = await import('../../conversation-traces/outcome-refresh.js');
          const stats = await refreshTraceOutcomes(job.data.limit ?? 500);
          return { ok: true, ...stats };
        }
        case 'approval_autoflip': {
          const { runApprovalAutoflip } = await import('../../conversation/approval-autoflip.js');
          const res = await runApprovalAutoflip();
          return { ok: true, ...res };
        }
        case 'kb_promotion': {
          const { runKbPromotion } = await import('../../conversation/kb-promotion.js');
          const res = await runKbPromotion();
          return { ok: true, ...res };
        }
        case 'weekly_digest': {
          const { sendWeeklyDigest } = await import('../../telegram/digest.js');
          const result = await sendWeeklyDigest();
          // sendWeeklyDigest() already logs a loud '[ALERT DELIVERY FAILED]'
          // marker on a failed Telegram send but always resolves {ok:true,
          // sent:false} — that log line is invisible unless someone is
          // actively grepping. Throwing here turns a failed digest delivery
          // into a real BullMQ job failure, so the EXISTING failed-job/DLQ-
          // depth alerting (checkDlqDepth, above) actually fires for it.
          if (!result.sent) {
            throw new Error('weekly_digest: Telegram delivery failed (see [ALERT DELIVERY FAILED] log)');
          }
          return result;
        }
        case 'platform_reconcile': {
          const { runReconcile } = await import('../../platform-monitor/reconcile.js');
          return await runReconcile();
        }
        case 'account_warming_graduation': {
          // graduateOverdueWarmingAccounts() (account-selector.ts)
          // previously only ran once, at boot (src/index.ts) — a long-running
          // deploy never re-checked it. This cron gives it a daily tick so an
          // account that ages out of warming_up -> active without a restart.
          const { graduateOverdueWarmingAccounts } = await import('../../engagement/account-selector.js');
          const res = await graduateOverdueWarmingAccounts();
          return { ok: true, ...res };
        }
        case 'stuck_approved_sweep':
          return stuckApprovedSweep(job.data.limit ?? 200);
        case 'stalled_sequence_sweep': {
          // Sibling of stuck_approved_sweep, different failure mode: that one
          // reconciles drafts whose dispatch was ATTEMPTED and blocked; this one
          // reconciles sequences whose delayed next_touch job was lost, so no
          // dispatch was ever attempted at all and the lead silently went quiet.
          const { runStalledSequenceSweep } = await import('../../outreach/sequence-reconciler.js');
          const res = await runStalledSequenceSweep({ ...(job.data.limit && { limit: job.data.limit }) });
          return { ok: true, ...res };
        }
        case 'approval_timeout_sweep': {
          // Makes approval_matrix.yaml's timeout_hours/on_timeout real — both
          // keys were parsed and typed but read by nothing, so a pending draft
          // never expired and a backlog was invisible outside `/draft pending`.
          const { runApprovalTimeoutSweep } = await import('../../conversation/approval-timeout.js');
          const res = await runApprovalTimeoutSweep({ ...(job.data.limit && { limit: job.data.limit }) });
          return { ok: true, ...res };
        }
        case 'manual_outreach_sweep': {
          // The operator's side of the loop, on a cadence (src/manual/).
          // Five jobs in one sweep because they are the same tick of the same
          // clock and each is a cheap, bounded Mongo read:
          //   - chase the operator for what THEY owe (one digest, never a ping
          //     per task),
          //   - fire agent-owned tasks that have come due (hand the lead back
          //     and re-arm outreach),
          //   - hand back self-expiring takeovers so "I'll handle it this week"
          //     can't quietly become "never contacted again",
          //   - escalate stale reachouts: warn, then send the prepared draft
          //     for the operator once the grace window has passed,
          //   - walk the channel ladder so a lead that went quiet on one
          //     channel gets tried on the next instead of just going cold.
          const [{ runDueAgentTasks, sweepDueTasks }, { sweepAutoResume }, { sweepStaleTasks }, { sweepChannelLadder }] =
            await Promise.all([
              import('../../manual/reminders.js'),
              import('../../manual/ownership.js'),
              import('../../manual/escalation.js'),
              import('../../manual/channel-ladder.js'),
            ]);
          const brands = enumerateBrands();
          const out: Record<string, unknown> = {};
          for (const brand of brands) {
            // Per-brand isolation: one brand's Mongo hiccup must not stop the
            // others being swept (the maintenance-sweep brand-fairness rule).
            try {
              // ORDER MATTERS. Reminders first, so a task due in the next hour
              // is chased before anything considers it stale. Escalation next,
              // so the "The agent will send this at X" warning and the send itself
              // are evaluated against a task the operator has already been
              // reminded about — the ladder must never overtake the nudge.
              // The channel ladder last: it is the only one that creates NEW
              // work, and doing that before the existing work has been chased
              // would grow the queue faster than it drains.
              out[brand] = {
                reminders: await sweepDueTasks(brand),
                agent_tasks: await runDueAgentTasks(brand),
                auto_resume: await sweepAutoResume(brand),
                escalation: await sweepStaleTasks(brand),
                channel_ladder: await sweepChannelLadder(brand),
              };
            } catch (err) {
              log.warn({ brand, err: (err as Error).message }, 'Manual outreach sweep failed for brand');
              out[brand] = { error: (err as Error).message };
            }
          }
          return { ok: true, brands: out };
        }
        case 'dlq_depth_check':
          return checkDlqDepth();
        case 'docs_sync': {
          // Cron-driven — SAME syncDocs() the manual
          // `/docs sync` command calls (docs.ts), no duplicate sync logic.
          const { syncDocs } = await import('./docs-sync.js');
          return syncDocs({ trigger: 'scheduled', notify_on_success: false });
        }
        case 'deferred_operator_alert':
          return flushDeferredOperatorAlert(job.data);
        default:
          throw new Error(`invalid_maintenance_payload:unknown_kind:${String(kind)}`);
      }
    },
    { connection: bullmqConnection(), prefix: bullmqPrefix(), concurrency: 1 },
  );

  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, kind: job?.data.kind, err: err.message }, 'Maintenance job failed');
  });
  log.info('Maintenance worker started');
  return worker;
}

/** the flush side of notifyOperatorRespectingFounderState's
 *  deferral (telegram/bot.ts). By the time BullMQ's delay elapses, the
 *  founder's deep_work window has ended (or the job is simply late, which
 *  means it's ended by an even wider margin) — always deliver on processing,
 *  no re-check of founder state needed. Delivery stays on
 *  sendToOperatorCritical so retry + loud on-failure marker are preserved;
 *  only the WHEN was deferred, not delivery reliability. Exported for direct
 *  testing (mirrors stuckApprovedSweep/checkDlqDepth's callable-target
 *  discipline below). */
export async function flushDeferredOperatorAlert(data: {
  brand?: string;
  message?: string;
  silent?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const { brand, message, silent } = data;
  if (!brand || !message) {
    log.warn({ data }, 'deferred_operator_alert missing brand/message — dropping');
    return { ok: false, error: 'missing_brand_or_message' };
  }
  const sent = await sendToOperatorCritical(brand, message, silent !== undefined ? { silent } : undefined);
  return { ok: sent };
}

/** Re-enqueue enrichment for leads that have no web research yet (or, if
 *  within_days set, were created recently). Cheap because the web-research
 *  provider no-ops on fresh leads via its staleness gate.
 *
 *  per-brand fairness: `limit` used to cap the WHOLE sweep
 *  across every brand, so one busy brand could burn the entire budget every
 *  tick and starve a quieter brand with no rotation/compensation. `limit` is
 *  now applied PER brand (enumerateBrands — registry ∪ defaultBrand() ∪ every
 *  brand with a stale-research lead right now) instead of split across
 *  brands: the brand set stays small (single digits for the foreseeable
 *  multi-brand rollout), so per-run DB load only scales by brand count, not by
 *  some larger multiplier. */
export async function reEnrichmentSweep(
  limit: number,
  withinDays?: number,
): Promise<{ ok: boolean; enqueued: number; per_brand: Array<{ brand: string; enqueued: number; scanned: number }> }> {
  const filter: Record<string, unknown> = {
    deleted_at: null,
    tier: { $ne: 'rejected' },
    'enrichment_data.web_research': { $exists: false },
  };
  if (withinDays) {
    filter.createdAt = { $gte: new Date(Date.now() - withinDays * 24 * 60 * 60 * 1000) };
  }

  const dataDrivenBrands = (await Lead.distinct('brand', filter)).filter(
    (b): b is string => typeof b === 'string' && b.length > 0,
  );
  const brands = enumerateBrands(dataDrivenBrands);

  let totalEnqueued = 0;
  const perBrand: Array<{ brand: string; enqueued: number; scanned: number }> = [];
  for (const brand of brands) {
    const leads = await Lead.find(withBrand(brand, filter)).select('_id').limit(limit).lean();
    let enqueued = 0;
    for (const l of leads) {
      try {
        await enqueueEnrichment(String(l._id));
        enqueued++;
      } catch (err) {
        log.warn({ lead_id: String(l._id), brand, err: (err as Error).message }, 'Re-enqueue failed');
      }
    }
    perBrand.push({ brand, enqueued, scanned: leads.length });
    totalEnqueued += enqueued;
  }

  log.info({ enqueued: totalEnqueued, per_brand: perBrand }, 'Re-enrichment sweep complete (per-brand)');
  return { ok: true, enqueued: totalEnqueued, per_brand: perBrand };
}

interface StuckApprovedSweepState {
  reenqueued_count?: number;
  last_reenqueued_at?: Date;
  capped_alerted?: boolean;
}

/** re-enqueue Message drafts stuck in approval.status='approved'
 *  beyond dispatch_reconciliation.stuck_approved_threshold_minutes — dispatch was
 *  attempted, a guard/cap blocked it (orchestrator.ts's revertSendClaim), and
 *  nothing else ever retries an 'approved' draft (unlike dispatch_failed, which
 *  alerts on BullMQ's final attempt). Re-enqueues via dispatchApprovedDraft() once
 *  per sweep tick per draft, alerting every time; stops (and alerts once more)
 *  once dispatch_reconciliation.max_reenqueues_per_draft is reached so a
 *  permanently-blocked ("poison") draft can't loop the sweep forever. The
 *  re-enqueue counter rides on the existing Mixed `outreach_metadata` field — no
 *  schema change. Exported for direct testing (mirrors no other sweep in this
 *  file, but the switch-case delegate pattern below needs a callable target). */
export async function stuckApprovedSweep(
  limit: number,
): Promise<{ ok: boolean; reenqueued: number; capped: number }> {
  const cfg = config().agent.dispatch_reconciliation ?? {};
  const thresholdMinutes = cfg.stuck_approved_threshold_minutes ?? 30;
  const maxReenqueues = cfg.max_reenqueues_per_draft ?? 3;
  const cutoff = new Date(Date.now() - thresholdMinutes * 60 * 1000);

  const drafts = await Message.find({
    // approved: guard/provider failure reverted the claim
    // queued: process died after intent persistence but before BullMQ insertion
    // sending: provider result/finalization may need DeliveryAttempt recovery
    'approval.status': { $in: ['approved', 'queued', 'sending'] },
    updatedAt: { $lte: cutoff },
  })
    .select('_id brand approval.status outreach_metadata')
    .limit(limit)
    .lean();

  const { dispatchApprovedDraft } = await import('../../conversation/orchestrator.js');

  let reenqueued = 0;
  let capped = 0;

  for (const d of drafts) {
    const draftId = String(d._id);
    const brand = (d.brand as string | undefined) ?? defaultBrand();
    const meta = (d.outreach_metadata ?? {}) as Record<string, unknown>;
    const sweepState = (meta.stuck_approved_sweep ?? {}) as StuckApprovedSweepState;
    const count = sweepState.reenqueued_count ?? 0;

    if (count >= maxReenqueues) {
      capped++;
      if (!sweepState.capped_alerted) {
        await sendToOperatorCritical(
          brand,
          `🚨 *Stuck-approved draft exhausted re-enqueue cap*\n\n` +
            `Draft \`${draftId}\` has sat in 'approved' beyond ${thresholdMinutes}m repeatedly and was ` +
            `re-enqueued ${count}/${maxReenqueues} times with no success. Needs manual investigation ` +
            `(check \`/draft ${draftId}\` or Mongo).`,
        ).catch((err) =>
          log.warn({ err: (err as Error).message, draft_id: draftId }, 'Capped stuck-approved alert failed'),
        );
        // timestamps:false — this is pure sweep bookkeeping on a Mixed field,
        // not a real draft edit. Letting Mongoose auto-bump updatedAt here
        // would push the draft back outside the `updatedAt <= cutoff` stuck
        // window on the very next tick, silently defeating capped_alerted's
        // suppression (the draft would vanish, then reappear ~threshold
        // minutes later and re-alert).
        await Message.updateOne(
          { _id: d._id },
          { $set: { 'outreach_metadata.stuck_approved_sweep': { ...sweepState, capped_alerted: true } } },
          { timestamps: false },
        ).catch((err) =>
          log.warn({ err: (err as Error).message, draft_id: draftId }, 'Failed to persist capped_alerted flag'),
        );
      }
      continue;
    }

    log.warn(
      { draft_id: draftId, stuck_minutes: thresholdMinutes, attempt: count + 1, max: maxReenqueues },
      'Draft stuck in approved beyond threshold — re-enqueuing dispatch',
    );

    const status = (d.approval as { status?: string } | undefined)?.status;
    const result: { ok: boolean; reason?: string; queued?: boolean; job_id?: string } = await (
      status === 'sending'
        ? import('../../conversation/orchestrator.js').then(({ executeDispatch }) => executeDispatch(draftId, brand))
        : dispatchApprovedDraft(draftId, { brand })
    ).catch(
      (err) => {
        log.warn({ err: (err as Error).message, draft_id: draftId }, 'Stuck-approved re-enqueue threw');
        return { ok: false, reason: 'reenqueue_threw' };
      },
    );

    await Message.updateOne(
      { _id: d._id },
      {
        $set: {
          'outreach_metadata.stuck_approved_sweep': {
            reenqueued_count: count + 1,
            last_reenqueued_at: new Date(),
          },
        },
      },
    ).catch((err) =>
      log.warn({ err: (err as Error).message, draft_id: draftId }, 'Failed to persist stuck-approved sweep counter'),
    );
    reenqueued++;

    const resultSummary = !result.ok
      ? `blocked: \`${result.reason ?? 'unknown'}\``
      : result.queued
        ? `queued (job \`${result.job_id}\`)`
        : 'sent';
    await sendToOperatorCritical(
      brand,
      `⚠️ *Stuck-approved draft re-enqueued*\n\n` +
        `Draft \`${draftId}\` sat in 'approved' for >${thresholdMinutes}m (re-enqueue ${count + 1}/${maxReenqueues}). ` +
        `Result: ${resultSummary}.`,
    ).catch((err) => log.warn({ err: (err as Error).message, draft_id: draftId }, 'Stuck-approved alert failed'));
  }

  log.info({ scanned: drafts.length, reenqueued, capped }, 'Stuck-approved sweep complete');
  return { ok: true, reenqueued, capped };
}

/** Every queue the DLQ depth monitor covers. A queue left off this list fails silently. */
const DLQ_MONITORED_QUEUES: QueueName[] = [
  'inbound-messages', 'outbound-sends', 'discovery', 'enrichment',
  'embedding', 'analytics', 'telegram', 'docs-events', 'maintenance',
  'outreach', 'platform-events', 'backup',
  'content-posted', 'voice',
];

/** Hourly DLQ depth check — alerts once a queue's failed-set reaches
 *  dead_letter.alert_after_n_in_dlq. Exported for direct testing (mirrors
 *  stuckApprovedSweep's callable-target discipline above). */
export async function checkDlqDepth(): Promise<{
  ok: boolean;
  results: { queue: string; failed: number; alerted: boolean }[];
}> {
  const threshold = config().agent.dead_letter?.alert_after_n_in_dlq ?? 3;
  const chatIds = env().TELEGRAM_ALLOWED_CHAT_IDS;

  const results: { queue: string; failed: number; alerted: boolean }[] = [];

  for (const qName of DLQ_MONITORED_QUEUES) {
    const q = getQueueByName(qName);
    const failedCount = await q.getFailedCount();
    if (failedCount >= threshold) {
      log.warn({ queue: qName, failed: failedCount, threshold }, 'DLQ depth exceeded');
      let alerted = false;
      if (chatIds.length > 0) {
        const msg =
          `🚨 *DLQ alert — ${qName}*\n` +
          `${failedCount} failed jobs ≥ threshold (${threshold}).\n` +
          `Inspect: check /admin/queues in staging, or BullMQ dashboard.\n` +
          `Clear with: BullMQ retryJobs() or discard if non-retryable.`;
        alerted = await notify(chatIds[0]!, msg);
      }
      results.push({ queue: qName, failed: failedCount, alerted });
    } else {
      results.push({ queue: qName, failed: failedCount, alerted: false });
    }
  }

  log.info({ results: results.filter((r) => r.failed > 0) }, 'DLQ depth check complete');
  return { ok: true, results };
}
