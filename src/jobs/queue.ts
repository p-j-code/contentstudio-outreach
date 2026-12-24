/**
 * Queue registry.
 * Every queue used by the agent is defined here, both for producer-side
 * (.add()) and consumer-side (workers/*.ts use the same name).
 *
 * Default concurrencies live in config/agent.yaml > concurrency.
 * Tune by editing YAML → restart.
 */

import { Queue, Job, type QueueOptions } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from './connection.js';
import { createLogger } from '../utils/logger.js';
import type { InboundMessage } from '../engagement/types.js';
// PROVISIONAL: the loose per-entry shape + the single posts[]→ContentPost
// field map both live in the worker, so a frozen contract is a one-file edit.
// Type-only import — erased at compile, so no runtime cycle with the worker.
import type { ContentPostedEntry } from './workers/content-posted.js';

const log = createLogger('queues');

export type QueueName =
  | 'inbound-messages'
  | 'outbound-sends'
  | 'discovery'
  | 'enrichment'
  | 'embedding'
  | 'analytics'
  | 'telegram'
  | 'docs-events'
  | 'maintenance'
  | 'outreach'
  | 'platform-events'
  | 'backup'
  | 'content-posted'
  | 'voice';

// Job payload types per queue — keeps producer + consumer typed
export interface JobPayloads {
  'inbound-messages': InboundMessage;
  'outbound-sends': {
    draft_id: string;
    lead_id: string;
    account_id: string;
    brand: string;
    channel: string;
    body: string;
  };
  'discovery': {
    source: 'gmaps' | 'referral' | 'manual' | 'mock';
    geo: string;
    max_results?: number;
    /** Set when this job is part of a strategy fan-out (named strategy from
     *  /discover strategy, /discover auto, or the legacy /discover hybrid).
     *  Groups N per-provider runs under a single batch for head-to-head
     *  comparison via /discovery-rank batch and /strategies rank. */
    strategy_run_id?: string;
    /** Name of the strategy that spawned this run, or 'hybrid_all' for the
     *  legacy /discover hybrid path. */
    strategy_name?: string;
    /** Pins the gmaps search term for THIS run, overriding the nightly category
     *  rotation in gmaps-provider.ts. Set from the optional 4th token of
     *  `/discover gmaps <geo> <max> <category…>`. The nightly cron never sets it
     *  (its payload is fixed when the server starts, which is precisely why the
     *  rotation is a run-time decision) — this is the operator's manual
     *  escape hatch for when a rotated term is yielding junk. */
    categories_override?: string[];
  };
  'enrichment': {
    lead_id: string;
    fields_to_enrich?: string[];
  };
  'embedding': {
    target: 'kb_intent' | 'doc_chunk';
    target_id: string;
    text: string;
  };
  'analytics': {
    kind:
      | 'bandit_update'
      | 'deal_weight_recalc'
      | 'cost_rollup'
      | 'conversation_score'
      | 'score_active_conversations'
      // Best-effort closed-won → onboarding handoff marker.
      // Fired by advanceLeadToWon() once a Razorpay paid webhook advances a lead
      // to 'won'. No consumer exists yet — the worker branch is an
      // intentional no-op stub, so this must never throw or block the webhook.
      | 'onboarding_kickoff'
      // No-show detection sweep. Hourly cron body — loops
      // brands INSIDE the job (score_active_conversations precedent) and calls
      // runNoShowSweep(), which flags past-due demo_booked leads with no
      // attend signal and offers a review-gated re-book slot pick.
      | 'no_show_detection_sweep'
      // Onboarding milestone sweep. Daily cron body — loops
      // brands INSIDE the job (same precedent) and calls
      // sweepOnboardingMilestones(), which dispatches every due
      // config/onboarding/workflow.yaml default_milestones entry for every
      // onboarding_kickoff+ lead.
      | 'onboarding_milestone_sweep'
      // Lifecycle detection sweep. Daily cron body — loops
      // brands INSIDE the job (same precedent) and calls
      // runDailyLifecycleSweep(), which runs the activated/healthy/at_risk/
      // churned detectors over every LIFECYCLE_SWEEP_STAGES lead.
      | 'lifecycle_detection_sweep'
      // Post-mortem generation. Fired by scoreConversation()
      // (score-conversation.ts) on a NEWLY deal-terminal (won/lost/churned)
      // transition — target_id is the conversation_id. Idempotent:
      // generateAndPersistPostMortem() re-checks shouldEnqueuePostMortem()
      // itself, so a duplicate/racing job for an already-post-mortemed
      // conversation is a safe no-op (never a second AI call).
      | 'generate_post_mortem'
      // Few-shot embedding population. Fired by
      // generateAndPersistPostMortem() (score-conversation.ts) on a newly
      // 'won' post-mortem — `brand` scopes it to that conversation's brand.
      // Also runnable brand-wide (no `brand`) as a backfill/catch-up sweep —
      // loops enumerateBrands() (per-brand-fairness precedent).
      // Idempotent: embedQualifyingTraces() only touches un-embedded traces.
      | 'few_shot_embed_sweep'
      // Lead review reminder (weekdays 09:15 IST, 15 min before outreach_seed).
      // Counts tier A/B leads sitting at review_status 'pending_review' and
      // nudges the operator to run `/lead review`. REPORTS ONLY — it never
      // approves or rejects. The queue has no timeout, no escalation and no
      // drain but the operator, and since outreachReadyQuery() stopped
      // re-enqueuing doomed first_touch jobs for pending leads, no other signal.
      | 'lead_review_reminder'
      // Send-time mining (daily 05:20 IST). Recomputes the hour-of-week reply
      // grid the outreach seed places first touches against, from Message
      // history alone (no AI). `brand` scopes it to one brand (`/sendtime
      // mine`); absent → loops enumerateBrands() (per-brand-fairness
      // precedent). Idempotent full recompute over a rolling window, so a
      // duplicate/racing job is a safe no-op.
      | 'send_time_mining';
    /** Primary subject id — lead_id for onboarding_kickoff, conversation_id for
     *  conversation_score, etc. */
    target_id?: string;
    within_days?: number;
    /** onboarding_kickoff context — the Proposal that closed the deal, the brand,
     *  and the revenue booked, so a future consumer has what it needs
     *  without re-reading the Lead. */
    proposal_id?: string;
    brand?: string;
    revenue_inr?: number;
  };
  // O4 ingest. One job per `content-posted` webhook
  // delivery (enqueued router); the worker loops `posts[]` and
  // upserts one ContentPost per entry, idempotent across retries. The entry
  // shape is intentionally loose and the field-map lives in the worker.
  'content-posted': {
    posts: ContentPostedEntry[];
    /** Opaque delivery/signature id the router may attach for tracing. */
    delivery_id?: string;
    /** Internal ingest metadata for a verified but contract-invalid delivery.
     * The worker throws it into BullMQ's retained failed-job ledger instead of
     * silently completing an empty/malformed delivery.  This does not alter the
     * social poster's HTTP payload contract. */
    rejection_reason?: string;
    raw_payload?: unknown;
  };
  'telegram': {
    chat_id: string;
    message: string;
    inline_keyboard?: unknown;
    silent?: boolean;
  };
  'docs-events': {
    lead_id: string;
    event_type: 'page_view' | 'link_click' | 'session_start' | 'session_end';
    page?: string;
    metadata?: Record<string, unknown>;
  };
  'backup': {
    kind: 'nightly_backup' | 'weekly_restore_drill';
  };
  'maintenance': {
    kind: 're_enrichment_sweep' | 'bank_expire' | 'outreach_seed' | 'outcome_refresh' | 'approval_autoflip' | 'kb_promotion' | 'weekly_digest' | 'platform_reconcile' | 'dlq_depth_check' | 'account_warming_graduation' | 'stuck_approved_sweep' | 'stalled_sequence_sweep' | 'approval_timeout_sweep' | 'docs_sync' | 'deferred_operator_alert' | 'manual_outreach_sweep';
    limit?: number;
    within_days?: number;
    // deferred_operator_alert only — a non-critical operator
    // escalation held during a founder deep_work window by
    // notifyOperatorRespectingFounderState() (telegram/bot.ts), delayed via
    // this job's own `delay_ms` and flushed on delivery through
    // sendToOperatorCritical (retry + loud on-failure marker preserved —
    // only the WHEN is deferred, not the delivery reliability).
    brand?: string;
    message?: string;
    silent?: boolean;
  };
  'outreach':
    | { kind: 'first_touch'; lead_id: string; strategy_name?: string }
    | { kind: 'next_touch'; sequence_id: string; brand?: string }
    // Demo reminder touches. DELIBERATE reuse of the existing
    // 'outreach' queue + worker (not a new queue/worker) — this is outbound
    // touch scheduling, the exact domain the outreach worker already owns; a
    // 24h-before/1h-before reminder is enqueued as a delayed job by
    // scheduleDemoReminders() (src/outreach/demo-reminder-runner.ts) and fired
    // by fireDemoReminder() in the SAME worker file (jobs/workers/outreach.ts).
    // Distinct domain from the 'voice' queue's callback_reattempt — never
    // reuse that job kind for a different concern.
    | {
        kind: 'demo_reminder';
        lead_id: string;
        reminder: '24h' | '1h';
        meeting: { start_iso: string; meeting_type: string; meet_link?: string };
        brand?: string;
      };
  // Voice callback re-attempts. A callback_requested/retry outcome
  // re-enqueues a delayed dial here (delay respects call-window + attempt-cap);
  // the voice-callback worker drains it back through placeCallForLead, which
  // re-runs the full pre-dial compliance gate at fire time.
  'voice': { kind: 'callback_reattempt'; lead_id: string; account_id: string; brand?: string };
  'platform-events': {
    /** Meta webhook change `field`, e.g. 'message_template_status_update'. */
    field: string;
    /** The raw change `value` object (parsed by event-router). */
    value: unknown;
    /** Single-tenant fallbacks when the value omits an id. */
    phone_number_id_hint?: string;
    waba_id_hint?: string;
    /** Entry-level epoch-seconds timestamp, if the webhook carried one. */
    entry_time?: number;
  };
}

const queues = new Map<QueueName, Queue>();

function getQueue<Q extends QueueName>(name: Q): Queue<JobPayloads[Q]> {
  let q = queues.get(name);
  if (!q) {
    const opts: QueueOptions = {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      defaultJobOptions: {
        // discovery: attempts=1 — a paid provider call is not idempotent. Failures go to the
        //   DLQ; banked candidates recover on the next drain.
        attempts: name === 'discovery' ? 1 : 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600 }, // keep 1 week for inspection
      },
    };
    q = new Queue(name, opts);
    queues.set(name, q);
    log.info({ queue: name }, 'Queue initialized');
  }
  return q as Queue<JobPayloads[Q]>;
}

/**
 * Enqueue a job. Type-safe at call site: payload must match queue's declared type.
 * BullMQ's internal generics are complex — we cast at the boundary.
 *
 * Tests can set `DISABLE_QUEUE=1` to short-circuit: enqueue logs the call and
 * returns a fake job ID without ever touching BullMQ/Redis. NEVER set this in
 * production — failing to enqueue silently is how leads disappear.
 */
export async function enqueue<Q extends QueueName>(
  name: Q,
  payload: JobPayloads[Q],
  opts?: { delay_ms?: number; priority?: number; jobId?: string }
): Promise<string> {
  const result = await enqueueChecked(name, payload, opts);
  return result.job_id;
}

/**
 * Same as `enqueue()`, but also reports whether fresh work was actually
 * queued vs deduped against an existing job.
 *
 * A stable jobId (`enrich:<leadId>`, `dw:<leadId>`, a bare
 * `<leadId>`) used to be permanently blocked once a completed/failed remnant
 * existed under that id — BullMQ's `queue.add()` silently returns the stale
 * terminal job instead of creating new work, and nothing ever processes a
 * terminal job again. We now remove a terminal remnant (`Job.fromId` +
 * `job.remove()`) before adding; a genuinely in-flight job (waiting/active/
 * delayed/paused) is left alone — `added:false`, preserving the original
 * in-flight dedup semantics every stable-jobId caller relies on.
 *
 * Callers that must report the truth to an operator (e.g. `/enrich`) should
 * use this instead of `enqueue()`.
 */
export async function enqueueChecked<Q extends QueueName>(
  name: Q,
  payload: JobPayloads[Q],
  opts?: { delay_ms?: number; priority?: number; jobId?: string }
): Promise<{ job_id: string; added: boolean }> {
  if (process.env.DISABLE_QUEUE === '1') {
    const fakeId = `disabled-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    log.debug({ queue: name, jobId: fakeId, payload }, 'Queue disabled — enqueue skipped');
    return { job_id: fakeId, added: true };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q = getQueue(name) as Queue<any>;

  let added = true;
  if (opts?.jobId) {
    const existing = await Job.fromId(q, opts.jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      } else {
        // Genuinely in-flight (waiting/active/delayed/paused) — the add()
        // below will return this same job untouched. Not new work.
        added = false;
      }
    }
  }

  const job = await q.add(name, payload, {
    delay: opts?.delay_ms,
    priority: opts?.priority,
    jobId: opts?.jobId,
  });
  log.debug({ queue: name, jobId: job.id, added }, 'Job enqueued');
  return { job_id: job.id ?? '', added };
}

/**
 * Enqueue an enrichment job for the given lead.
 * Idempotent: BullMQ's jobId de-duplication prevents the same lead being
 * queued twice when it is already waiting or delayed. A completed/failed
 * remnant under the same id no longer blocks re-enqueue.
 * (Concurrent ACTIVE jobs for the same lead are bounded by the per-lead
 * budget check in web-research-provider.ts.)
 *
 * Returns `added:false` when the call deduped against a genuinely in-flight
 * job rather than queuing fresh work — callers that report to an operator
 * (e.g. `/enrich`) must not claim "queued" when `added` is false.
 */
export async function enqueueEnrichment(leadId: string): Promise<{ job_id: string; added: boolean }> {
  return enqueueChecked(
    'enrichment',
    { lead_id: leadId },
    // 2 colons / 3 segments — BullMQ (5.77+) rejects a custom jobId with any
    // OTHER colon count ("Custom Id cannot contain :"); a bare `enrich:${leadId}`
    // (1 colon) throws on every queue.add() call outside DISABLE_QUEUE=1
    // (acceptance-fix). The trailing `:job` is a constant marker,
    // not part of the dedup key — still one canonical id per leadId.
    { jobId: `enrich:${leadId}:job` },   // ← deduplication key
  );
}

// Every queue name, enumerated eagerly so none is missed. The old queueStats()
// looped `queues.entries()`, the lazily-populated Map from getQueue() below;
// a queue nobody has enqueued to since boot (e.g. a rarely-used one right
// after a restart) never appeared in /admin/queues output. Iterating this
// list + calling getQueue() for each guarantees every queue reports, even
// freshly booted. Keyed as a `Record<QueueName, true>` (not a bare array) so
// adding a new QueueName without listing it here is a compile error, not a
// silent gap in /admin/queues.
const ALL_QUEUE_NAMES_MAP: Record<QueueName, true> = {
  'inbound-messages': true,
  'outbound-sends': true,
  'discovery': true,
  'enrichment': true,
  'embedding': true,
  'analytics': true,
  'telegram': true,
  'docs-events': true,
  'maintenance': true,
  'outreach': true,
  'platform-events': true,
  'backup': true,
  'content-posted': true,
  'voice': true,
};
const ALL_QUEUE_NAMES = Object.keys(ALL_QUEUE_NAMES_MAP) as QueueName[];

/**
 * For external observers (e.g. /admin queue counts).
 */
export async function queueStats(): Promise<Record<string, unknown>> {
  const stats: Record<string, unknown> = {};
  for (const name of ALL_QUEUE_NAMES) {
    const q = getQueue(name);
    stats[name] = {
      waiting: await q.getWaitingCount(),
      active: await q.getActiveCount(),
      completed: await q.getCompletedCount(),
      failed: await q.getFailedCount(),
      delayed: await q.getDelayedCount(),
    };
  }
  return stats;
}

export async function closeQueues(): Promise<void> {
  for (const q of queues.values()) {
    await q.close();
  }
  queues.clear();
}

// Expose the registry for direct queue access (rare; prefer enqueue())
export function getQueueByName<Q extends QueueName>(name: Q): Queue<JobPayloads[Q]> {
  return getQueue(name);
}
