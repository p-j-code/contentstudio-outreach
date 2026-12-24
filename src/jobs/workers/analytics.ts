/**
 * Analytics worker.
 *
 * Consumes the `analytics` queue. Each job has a `kind` discriminator:
 *   - `bandit_update`        — update bandit stats for a variant (TODO)
 *   - `deal_weight_recalc`   — recompute deal_weight on a lead after signals change (TODO)
 *   - `cost_rollup`          — daily AI cost rollup across all conversations
 *   - `conversation_score`   — score one conversation (calls score-conversation bridge)
 *   - `no_show_detection_sweep` — hourly per-brand no-show detection + re-book offer
 *   - `onboarding_milestone_sweep` — daily per-brand onboarding milestone dispatch
 *   - `lifecycle_detection_sweep` — daily per-brand activated/healthy/at_risk/churned sweep;
 *     also rides the healthy -> expansion_ready sweep in the same tick
 *   - `generate_post_mortem` — AI post-mortem for one won/lost/churned conversation
 *   - `few_shot_embed_sweep` — embed won-conversation trace situations for few-shot retrieval
 *   - `send_time_mining`     — nightly recompute of the hour-of-week reply grid the
 *                              outreach seed places first touches against
 *
 * The conversation_score branch is wired now; others are stubs that log and return.
 * As features come online, each branch gets fleshed out.
 *
 * Triggered ad-hoc (orchestrator enqueues at relevant events) AND on schedule
 * (daily batch via scheduler.ts).
 */

import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import {
  scoreConversation,
  scoreActiveConversations,
  generateAndPersistPostMortem,
} from '../../learning/score-conversation.js';
import { recalcDealWeight } from '../../conversation/deal-weight.js';
import { recordOutcomesForConversation } from '../../learning/bandit.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { enumerateBrands } from '../../config/registry.js';
import { createLogger } from '../../utils/logger.js';
import { AiCallLog } from '../../db/models/ai-call-log.js';
import { Conversation } from '../../db/models/conversation.js';
import { DailyCostRollup } from '../../db/models/daily-cost-rollup.js';
import { DiscoveryRun } from '../../db/models/discovery-run.js';
import { notify } from '../../telegram/bot.js';
import { brandTag } from '../../telegram/brand-tag.js';
import { env } from '../../utils/env.js';

const log = createLogger('worker:analytics');

// Extend the existing 'analytics' payload to support conversation scoring kind.
// (The base type is in queue.ts; we extend via discriminated union at usage time.)
type AnalyticsJobPayload =
  | { kind: 'bandit_update'; target_id?: string }
  | { kind: 'deal_weight_recalc'; target_id?: string; brand?: string }
  | { kind: 'cost_rollup'; target_id?: string }
  | { kind: 'conversation_score'; target_id: string }
  | { kind: 'score_active_conversations'; target_id?: string; within_days?: number }
  | { kind: 'onboarding_kickoff'; target_id: string; proposal_id?: string; brand?: string; revenue_inr?: number }
  | { kind: 'no_show_detection_sweep'; target_id?: string }
  | { kind: 'onboarding_milestone_sweep'; target_id?: string }
  | { kind: 'lifecycle_detection_sweep'; target_id?: string }
  | { kind: 'generate_post_mortem'; target_id: string }
  | { kind: 'few_shot_embed_sweep'; target_id?: string; brand?: string }
  | { kind: 'send_time_mining'; target_id?: string; brand?: string }
  | { kind: 'lead_review_reminder'; target_id?: string };

// Per-(day, rung) attempt counter for the rollup alert loop.
const _rollupAlertAttempts = new Map<string, number>();

function priorIstDayBounds(): { start: Date; end: Date; dateStr: string } {
  const nowUtc = new Date();
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);

  const yIst = new Date(nowIst);
  yIst.setUTCDate(yIst.getUTCDate() - 1);

  const dateStr = yIst.toISOString().slice(0, 10); // "YYYY-MM-DD"

  const startUtc = new Date(`${dateStr}T00:00:00.000+05:30`);
  const endUtc = new Date(`${dateStr}T23:59:59.999+05:30`);

  return { start: startUtc, end: endUtc, dateStr };
}

import { computeCrossedRungs, costAlertRungs, shouldRetryAlert, MAX_ALERT_ATTEMPTS } from './cost-rungs.js';
export { computeCrossedRungs, costAlertRungs } from './cost-rungs.js';
import { escapeMarkdownLegacy } from '../../telegram/markdown.js';

type NotifyFn = (chatId: string, message: string) => Promise<boolean>;

/** One brand's rollup result (one DailyCostRollup row per (brand, date)). */
interface BrandRollupResult {
  brand: string;
  total_cost_inr: number;
  call_count: number;
  alerts_fired: number[];
  doc_id: string;
  /** Discovery spend (gmaps calls) — a separate
   *  bucket from total_cost_inr, never summed into the AI ceiling/rungs. */
  discovery_cost_inr: number;
  discovery_runs: number;
}

/**
 * Roll up ONE brand for a day: brand-scoped aggregate (every `.aggregate()`
 * carries a hand-written `$match: { brand }`), brand-keyed upsert (filter +
 * `$setOnInsert` both carry `brand`, so a real brand never produces a silent
 * default-brand rung row), and per-brand ceiling/rungs via `forBrand(brand)`.
 * The two-step ensure-doc-then-claim + $pull-retry behavior is unchanged — only scoped.
 */
async function rollupOneBrand(
  brand: string,
  start: Date,
  end: Date,
  dateStr: string,
  chatIds: string[],
  sendAlert: NotifyFn,
): Promise<BrandRollupResult> {
  const rows = await AiCallLog.aggregate([
    { $match: { brand, createdAt: { $gte: start, $lte: end }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
    { $group: { _id: '$model', cost_inr: { $sum: '$cost_inr' }, count: { $sum: 1 } } },
  ]);

  const totalCostInr = rows.reduce((acc: number, r: { cost_inr: number }) => acc + r.cost_inr, 0);
  const callCount = rows.reduce((acc: number, r: { count: number }) => acc + r.count, 0);
  const byModel = rows.map((r: { _id: string | null; cost_inr: number }) => ({
    ai_model: r._id ?? 'unknown',
    cost_inr: r.cost_inr,
  }));
  byModel.sort((a, b) => b.cost_inr - a.cost_inr);

  // Discovery cost line (go-live) — separate bucket, brand-scoped aggregate
  //. DiscoveryRun.cost_inr already includes the IG verification AI
  // spend (also counted in totalCostInr above via AiCallLog) — intentional
  // double-visibility across the two independent buckets, not double-billing;
  // never summed together.
  const discoveryRows = await DiscoveryRun.aggregate([
    { $match: { brand, started_at: { $gte: start, $lte: end } } },
    { $group: { _id: null, cost_inr: { $sum: '$cost_inr' }, runs: { $sum: 1 } } },
  ]);
  const discoveryCostInr = discoveryRows[0]?.cost_inr ?? 0;
  const discoveryRuns = discoveryRows[0]?.runs ?? 0;

  const brandAi = config().forBrand(brand).agent.ai;
  const ceiling = brandAi.cost_ceiling_inr_per_day;

  const existing = await DailyCostRollup.findOne({ brand, date: dateStr }).lean();
  const alreadyFired: number[] = (existing?.alerts_fired as number[] | undefined) ?? [];

  const doc = await DailyCostRollup.findOneAndUpdate(
    { brand, date: dateStr },
    {
      $set: {
        total_cost_inr: totalCostInr,
        by_model: byModel,
        call_count: callCount,
        ceiling_inr: ceiling,
        rolled_up: true,
        discovery_cost_inr: discoveryCostInr,
        discovery_runs: discoveryRuns,
      },
      $setOnInsert: { brand, alerts_fired: [] },
    },
    { upsert: true, returnDocument: 'after' },
  );

  const currentPct = ceiling > 0 ? (totalCostInr / ceiling) * 100 : 0;
  const newRungs = computeCrossedRungs(totalCostInr, ceiling, alreadyFired, costAlertRungs(brandAi.alert_at_pct, currentPct));
  const firedRungs: number[] = [];

  if (newRungs.length > 0 && chatIds.length > 0) {
    const pctActual = ceiling > 0 ? ((totalCostInr / ceiling) * 100).toFixed(1) : '?';
    for (const rung of newRungs) {
      const claimed = await DailyCostRollup.findOneAndUpdate(
        { brand, date: dateStr, alerts_fired: { $nin: [rung] } },
        { $addToSet: { alerts_fired: rung } },
        { returnDocument: 'before' },
      );
      if (!claimed) continue;
      // Brand label aligned to the uniform brandTag. This cron keeps its
      // injectable notifyFn seam + chatIds[0] routing (the rollup is global today;
      // per-brand cron routing is) — only the brand LABEL is unified here.
      const msg =
        `⚠️ *AI cost alert — ${rung}% threshold crossed*\n` +
        `${brandTag(brand)}\n` +
        `Date: ${dateStr}\n` +
        `Spent: ₹${totalCostInr.toFixed(2)} / ₹${ceiling} (${pctActual}%)\n` +
        `Top model by cost: ${escapeMarkdownLegacy(byModel[0]?.ai_model ?? 'unknown')}`;
      const sent = await sendAlert(chatIds[0]!, msg);
      if (sent) {
        firedRungs.push(rung);
      } else {
        const key = `${brand}:${dateStr}:${rung}`;
        const attempts = (_rollupAlertAttempts.get(key) ?? 0) + 1;
        _rollupAlertAttempts.set(key, attempts);
        if (shouldRetryAlert(attempts, MAX_ALERT_ATTEMPTS)) {
          await DailyCostRollup.updateOne(
            { brand, date: dateStr },
            { $pull: { alerts_fired: rung } },
          );
        } else {
          log.warn(
            { brand, rung, day: dateStr, attempts },
            'alert delivery degraded — giving up after max attempts; rung left claimed',
          );
        }
      }
    }
  }

  return {
    brand,
    total_cost_inr: totalCostInr,
    call_count: callCount,
    alerts_fired: firedRungs,
    doc_id: String(doc?._id ?? ''),
    discovery_cost_inr: discoveryCostInr,
    discovery_runs: discoveryRuns,
  };
}

export async function runCostRollup(override?: {
  dateStr?: string;
  chatIds?: string[];
  notifyFn?: NotifyFn;
}): Promise<{
  ok: boolean;
  date: string;
  /** How many distinct brands were rolled up for this day. */
  brands: number;
  /** Sum across all rolled-up brands. */
  total_cost_inr: number;
  /** Sum across all rolled-up brands. */
  call_count: number;
  /** Union of rungs fired across all brands this run. */
  alerts_fired: number[];
  /** Default-brand row id when present (back-compat), else the first brand's. */
  doc_id: string;
  /** Sum across all rolled-up brands — discovery (gmaps) spend, separate
   *  from total_cost_inr (see BrandRollupResult). */
  discovery_cost_inr: number;
  /** Sum across all rolled-up brands. */
  discovery_runs: number;
  /** Per-brand breakdown — one entry per (brand, date) row written. */
  per_brand: BrandRollupResult[];
}> {
  let start: Date, end: Date, dateStr: string;
  if (override?.dateStr) {
    dateStr = override.dateStr;
    start = new Date(`${dateStr}T00:00:00.000+05:30`);
    end = new Date(`${dateStr}T23:59:59.999+05:30`);
  } else {
    ({ start, end, dateStr } = priorIstDayBounds());
  }

  const chatIds = override?.chatIds ?? env().TELEGRAM_ALLOWED_CHAT_IDS;
  const sendAlert: NotifyFn = override?.notifyFn ?? notify;

  log.info({ dateStr, start, end }, 'Running cost rollup');

  // the brand LIST is now registry-driven. enumerateBrands unions
  //   registry().brands  (PRIMARY — a brand added to the registry is picked up on
  //                        the next tick, no cron re-registration)
  //   ∪ defaultBrand()   (empty registry ⇒ single-brand byte-identical to before)
  //   ∪ the data-driven distinct below (LOSSLESS — a brand that SPENT but isn't
  //                        yet in the registry is still rolled up; no cost dropped).
  // This closes the TODO (the pure-distinct stand-in is now reconciled
  // with the registry). The per-brand rollupOneBrand logic is UNCHANGED — only the
  // brand list source changed. A registry brand with NO spend that day yields a
  // 0-total {brand,date} row (rollupOneBrand's aggregate returns [] → total 0 →
  // upsert writes the row): the registry-driven loop is observable for every
  // configured brand, and the row is idempotent on re-run.
  const distinctBrands = await AiCallLog.distinct('brand', {
    createdAt: { $gte: start, $lte: end },
    mode: 'live',
  });
  const validDistinct = distinctBrands.filter((b): b is string => typeof b === 'string' && b.length > 0);
  if (validDistinct.length !== distinctBrands.length) {
    log.warn(
      { found: distinctBrands.length, valid: validDistinct.length, dateStr },
      'cost rollup: some live AiCallLog rows have no brand — excluded from the data-driven brand union',
    );
  }
  const brands = enumerateBrands(validDistinct);

  const perBrand: BrandRollupResult[] = [];
  for (const brand of brands) {
    perBrand.push(await rollupOneBrand(brand, start, end, dateStr, chatIds, sendAlert));
  }

  const totalCostInr = perBrand.reduce((s, b) => s + b.total_cost_inr, 0);
  const callCount = perBrand.reduce((s, b) => s + b.call_count, 0);
  const alertsFired = [...new Set(perBrand.flatMap((b) => b.alerts_fired))].sort((a, b) => a - b);
  const discoveryCostInr = perBrand.reduce((s, b) => s + b.discovery_cost_inr, 0);
  const discoveryRuns = perBrand.reduce((s, b) => s + b.discovery_runs, 0);
  // Prefer the default brand's row id for back-compat with single-brand callers.
  const defBrand = defaultBrand();
  const docId = perBrand.find((b) => b.brand === defBrand)?.doc_id ?? perBrand[0]?.doc_id ?? '';

  log.info(
    {
      dateStr,
      brands: perBrand.length,
      total_cost_inr: totalCostInr,
      call_count: callCount,
      alerts_fired: alertsFired,
      discovery_cost_inr: discoveryCostInr,
      discovery_runs: discoveryRuns,
    },
    'Cost rollup complete (per-brand)',
  );
  return {
    ok: true,
    date: dateStr,
    brands: perBrand.length,
    total_cost_inr: totalCostInr,
    call_count: callCount,
    alerts_fired: alertsFired,
    discovery_cost_inr: discoveryCostInr,
    discovery_runs: discoveryRuns,
    doc_id: docId,
    per_brand: perBrand,
  };
}

/**
 * Score-active-conversations cron BODY. ONE repeatable cron
 * drives this; the per-brand loop lives INSIDE the job so a brand added to the
 * registry is picked up on the NEXT tick with no cron re-registration.
 *
 * Brand set = enumerateBrands(activeConvBrands): registry brands (PRIMARY) ∪
 * defaultBrand() (empty registry ⇒ single-brand byte-identical) ∪ the data-driven
 * `Conversation.distinct('brand', …)` over the active window (LOSSLESS — an active
 * conversation whose brand isn't yet in the registry is still scored). Each
 * conversation belongs to exactly one brand, so the per-brand withBrand() reads
 * partition the active set with NO overlap or omission — every active conversation
 * is scored exactly once. The per-conversation scoreConversation brand STAMP
 * and the recordOutcomesForConversation bandit CREDIT inside
 * scoreActiveConversations are untouched; this only scopes WHICH conversations
 * each iteration reads.
 */
export async function runActiveConversationScoring(withinDays = 7): Promise<{
  ok: boolean;
  /** Sum of scored across all brands. */
  scored: number;
  /** Sum of failed across all brands. */
  failed: number;
  /** How many brands were iterated this tick. */
  brands: number;
  /** Per-brand breakdown. */
  per_brand: Array<{ brand: string; scored: number; failed: number }>;
}> {
  const cutoff = new Date(Date.now() - withinDays * 86400000);
  // Data-driven union (lossless): every brand with an active conversation this
  // window, even if not (yet) in the registry. distinct() is registry-independent
  // and not a brand-scoped find — it intentionally enumerates ALL active brands.
  const activeConvBrandsRaw = await Conversation.distinct('brand', {
    last_activity_at: { $gte: cutoff },
  });
  const activeConvBrands = activeConvBrandsRaw.filter(
    (b): b is string => typeof b === 'string' && b.length > 0,
  );
  const brands = enumerateBrands(activeConvBrands);

  const perBrand: Array<{ brand: string; scored: number; failed: number }> = [];
  let scored = 0;
  let failed = 0;
  for (const brand of brands) {
    const summary = await scoreActiveConversations(withinDays, brand);
    perBrand.push({ brand, scored: summary.scored, failed: summary.failed });
    scored += summary.scored;
    failed += summary.failed;
  }

  log.info(
    { brands: perBrand.length, scored, failed, withinDays },
    'Active conversation scoring complete (per-brand)',
  );
  return { ok: true, scored, failed, brands: perBrand.length, per_brand: perBrand };
}

export function startAnalyticsWorker(): Worker<JobPayloads['analytics']> {
  const concurrency = config().agent.concurrency.analytics ?? 2;

  const worker = new Worker<JobPayloads['analytics']>(
    'analytics',
    async (job: Job<JobPayloads['analytics']>) => {
      const data = job.data as AnalyticsJobPayload;
      log.info({ job_id: job.id, kind: data.kind, target_id: data.target_id }, 'Analytics job picked up');

      switch (data.kind) {
        case 'conversation_score': {
          if (!data.target_id) return { ok: false, reason: 'target_id_required' };
          const result = await scoreConversation(data.target_id);
          if (result) {
            // Update bandit arms for variants used in this conversation
            try {
              const bandit = await recordOutcomesForConversation(data.target_id, result.brand);
              log.debug({ conv_id: data.target_id, arms_updated: bandit.arms_updated }, 'Bandit arms updated');
            } catch (err) {
              log.warn({ err: (err as Error).message }, 'Bandit update failed (non-fatal)');
            }
          }
          return { ok: !!result, score: result?.quality_score, verdict: result?.verdict };
        }

        case 'score_active_conversations': {
          const within = (data as { within_days?: number }).within_days ?? 7;
          // per-brand cron body — loops registry brands INSIDE the job.
          return runActiveConversationScoring(within);
        }

        case 'bandit_update':
          // TODO: when bandit machinery exists, recompute variant stats
          log.debug({ kind: data.kind, target_id: data.target_id }, 'Bandit update (stub)');
          return { ok: true, reason: 'stub' };

        case 'onboarding_kickoff': {
          // the won -> onboarding_kickoff transition +
          // day_0_welcome dispatch, delegated to workflow-runner.ts (mirrors this
          // same switch's 'no_show_detection_sweep' delegation to
          // no-show-detector.ts's runNoShowSweep). Never throws — every branch
          // (already-advanced replay, no channel, missing lead) is a safe no-op.
          const { runOnboardingKickoff } = await import('../../onboarding/workflow-runner.js');
          return runOnboardingKickoff({ lead_id: data.target_id, brand: data.brand });
        }

        case 'deal_weight_recalc': {
          if (!data.target_id) return { ok: false, reason: 'target_id_required' };
          const result = await recalcDealWeight(data.target_id, data.brand);
          return {
            ok: !!result,
            old_weight: result?.old_weight,
            new_weight: result?.new_weight,
            delta: result?.delta,
          };
        }

        case 'cost_rollup': {
          return runCostRollup();
        }

        case 'lead_review_reminder': {
          // Reports only — never approves or rejects a lead. The tier A/B queue
          // has no other drain, and now that outreachReadyQuery() correctly
          // excludes pending_review it has no other signal either.
          const { runLeadReviewReminder } = await import('../../lead-management/review-reminder.js');
          const res = await runLeadReviewReminder(env().TELEGRAM_ALLOWED_CHAT_IDS);
          return { ok: true, ...res };
        }

        case 'no_show_detection_sweep': {
          const { runNoShowSweep } = await import('../../close/no-show-detector.js');
          const res = await runNoShowSweep();
          return { ok: true, ...res };
        }

        case 'onboarding_milestone_sweep': {
          // daily per-brand sweep over every
          // onboarding_kickoff+ lead, delegated to workflow-runner.ts (mirrors
          // this same switch's 'no_show_detection_sweep' delegation). Never
          // throws — a missing channel just defers a milestone to the next run.
          const { sweepOnboardingMilestones } = await import('../../onboarding/workflow-runner.js');
          const res = await sweepOnboardingMilestones();
          return { ok: true, ...res };
        }

        case 'lifecycle_detection_sweep': {
          // daily per-brand activated/healthy/
          // at_risk/churned sweep, delegated to health-detector.ts (mirrors
          // this same switch's 'onboarding_milestone_sweep' delegation).
          // Never throws — an individual lead's detection failure would
          // surface via the job's own error handling, not a partial-sweep
          // crash (each lead's checks are independent reads/CAS writes).
          const { runDailyLifecycleSweep } = await import('../../onboarding/health-detector.js');
          const res = await runDailyLifecycleSweep();

          // the healthy -> expansion_ready sweep rides the
          // SAME daily tick — no new cron registered for this half. Runs
          // AFTER the lifecycle sweep above so a lead that just became
          // healthy this same tick is immediately eligible. Independent
          // detector (see expansion-nudge.ts's file header for why it isn't
          // folded into runDailyLifecycleSweep's own precedence chain); a
          // failure here would surface the same way — no partial-sweep crash.
          const { runDailyExpansionSweep } = await import('../../onboarding/expansion-nudge.js');
          const expansionRes = await runDailyExpansionSweep();

          return { ok: true, ...res, expansion: expansionRes };
        }

        case 'generate_post_mortem': {
          // Fired by scoreConversation() on a
          // newly deal-terminal (won/lost/churned) transition. Delegates to
          // generateAndPersistPostMortem() (score-conversation.ts), which
          // re-checks idempotency itself (shouldEnqueuePostMortem) — a
          // duplicate/racing job for an already-post-mortemed conversation is
          // a safe no-op, never a second AI call.
          return generateAndPersistPostMortem(data.target_id);
        }

        case 'few_shot_embed_sweep': {
          // `brand` set → targeted embed for the conversation
          // that just triggered this (generateAndPersistPostMortem's won
          // branch); absent → brand-wide backfill sweep (enumerateBrands,
          // per-brand-fairness precedent). Both delegate to
          // embedQualifyingTraces(), which is idempotent — only un-embedded
          // traces are touched, so a duplicate/racing job is a safe no-op.
          const { embedQualifyingTraces, runFewShotEmbeddingSweep } = await import(
            '../../learning/few-shot-retrieval.js'
          );
          if (data.brand) {
            const res = await embedQualifyingTraces({ brand: data.brand });
            return { ok: true, ...res };
          }
          return runFewShotEmbeddingSweep();
        }

        case 'send_time_mining': {
          // Recomputes the hour-of-week reply grid the outreach seed schedules
          // against. `brand` set → that brand only (the `/sendtime mine`
          // on-demand path); absent → every brand, same per-brand-fairness
          // discipline as the sweeps above. Idempotent full recompute over a
          // rolling window, so a duplicate or racing job is a safe no-op.
          const { mineSendTimes } = await import('../../learning/send-time-miner.js');
          if (data.brand) return { ok: true, ...(await mineSendTimes({ brand: data.brand })) };
          const results = [];
          for (const brand of enumerateBrands()) {
            // One brand's mining failure must not abort the others — the grid
            // is per brand and a stale one just keeps the previous snapshot.
            try {
              results.push(await mineSendTimes({ brand }));
            } catch (err) {
              log.warn({ brand, err: (err as Error).message }, 'Send-time mining failed for brand');
            }
          }
          return { ok: true, per_brand: results };
        }

        default: {
          const kind = (data as { kind: string }).kind;
          log.warn({ kind }, 'Unknown analytics kind');
          return { ok: false, reason: 'unknown_kind' };
        }
      }
    },
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency,
    },
  );

  worker.on('failed', (job, err) => {
    log.error(
      { job_id: job?.id, kind: (job?.data as { kind?: string })?.kind, err: err.message },
      'Analytics job failed',
    );
  });

  log.info({ concurrency }, 'Analytics worker started');
  return worker;
}
