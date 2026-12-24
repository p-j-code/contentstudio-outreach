/**
 * Cron-style scheduler for recurring jobs.
 *
 * Uses BullMQ Job Schedulers — jobs run on cron schedules independent of
 * process lifecycle (Redis keeps the schedule).
 *
 * Registration is idempotent: a job's name is also its scheduler id, so
 * registering it again updates the one entry. Safe to call on every startup.
 *
 * Reads schedules from config/backup.yaml and config/agent.yaml.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobSchedulerTemplateOptions } from 'bullmq';
import { parse as parseYaml } from 'yaml';
import { getQueueByName, type QueueName } from './queue.js';
import { config } from '../config/loader.js';
import { BackupConfigSchema, validateConfig, warnIfSchedulingTimezoneDiverges } from '../config/schemas.js';
import type { BackupConfig } from '../config/types.js';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import type { DiscoverySource } from '../discovery/types.js';
import {
  allocateBudgetShares,
  assignSourcesToGeos,
  type SourceShare,
} from '../discovery/budget-allocator.js';

const log = createLogger('scheduler');

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = join(__dirname, '..', '..', 'config');

const DEFAULT_BACKUP_TZ = 'Asia/Kolkata';
// Business-cron default — independent key from DEFAULT_BACKUP_TZ
// above, deliberately the SAME value so an agent.yaml with no `scheduling.timezone`
// key produces byte-identical schedules to before this phase.
const DEFAULT_BUSINESS_TZ = 'Asia/Kolkata';
const DEFAULT_NIGHTLY_CRON = '0 2 * * *'; // 02:00 IST
const DEFAULT_RESTORE_DRILL_CRON = '0 3 * * 0'; // Sun 03:00 IST

/** Every queue this scheduler registers recurring jobs onto. */
const RECONCILED_QUEUES: QueueName[] = ['backup', 'analytics', 'discovery', 'maintenance'];

/**
 * Repeatable names owned by this service on queues that may also contain jobs
 * registered by another process.  Reconciliation must be conservative: an
 * unknown name is foreign until proven otherwise, even when it lives on one of
 * the agent's normal queues.
 *
 * Keep this list beside the registrations below.  The discovery scheduler is
 * the sole dynamic-name case and has a deliberately narrow prefix.
 */
const AGENT_REPEATABLE_NAMES: Readonly<Record<Exclude<QueueName, 'discovery'>, ReadonlySet<string>>> = {
  backup: new Set(['nightly_backup', 'weekly_restore_drill']),
  analytics: new Set([
    'daily_conversation_scoring',
    'daily_cost_rollup',
    'no_show_detection_sweep',
    'onboarding_milestone_sweep',
    'lifecycle_detection_sweep',
    'send_time_mining',
    // Registered below but never listed here, so boot-time
    // reconciliation treated it as a foreign repeatable and left its frozen
    // payload in place. Harmless today (its payload is a fixed `{kind}` body),
    // but it is owned by this scheduler and belongs in the ownership set.
    'lead_review_reminder',
  ]),
  maintenance: new Set([
    'account_warming_graduation',
    're_enrichment_sweep',
    'bank_expire',
    'outreach_seed',
    'outcome_refresh',
    'approval_autoflip',
    'kb_promotion',
    'weekly_digest',
    'platform_reconcile',
    'docs_sync',
    'dlq_depth_check',
    'stuck_approved_sweep',
    'stalled_sequence_sweep',
    'approval_timeout_sweep',
    'manual_outreach_sweep',
  ]),
  'inbound-messages': new Set(),
  'outbound-sends': new Set(),
  enrichment: new Set(),
  embedding: new Set(),
  telegram: new Set(),
  'docs-events': new Set(),
  outreach: new Set(),
  'platform-events': new Set(),
  'content-posted': new Set(),
  voice: new Set(),
};

export function isAgentOwnedRepeatable(queue: QueueName, name: string): boolean {
  if (queue === 'discovery') return name.startsWith('nightly_discovery_');
  return AGENT_REPEATABLE_NAMES[queue].has(name);
}

/**
 * Boot-time reconciliation of recurring jobs. Redis keeps a schedule until
 * something removes it, so a job that is renamed, switched off, or tied to a
 * city that has left the config would otherwise keep firing forever.
 *
 * Removes every schedule whose NAME is explicitly owned by this scheduler
 * (across `RECONCILED_QUEUES`) BEFORE `scheduleRecurringJobs()` registers the
 * current set. Unknown schedules are left untouched: these queues can be shared
 * by another process, so queue membership alone is not proof of ownership.
 *
 * Removing a schedule also cancels its next pending run; the registration that
 * follows creates that run again at the same time. Idempotent and safe to call
 * on every boot. Skipped in `AGENT_ENV=local`, mirroring
 * `scheduleRecurringJobs()`'s own guard.
 */
export async function reconcileRepeatableJobs(): Promise<{ removed: number; queues: QueueName[] }> {
  if (env().AGENT_ENV === 'local') {
    log.info('AGENT_ENV=local — skipping repeatable-job reconciliation');
    return { removed: 0, queues: [] };
  }

  let removed = 0;
  for (const qName of RECONCILED_QUEUES) {
    const q = getQueueByName(qName);
    for (const scheduler of await q.getJobSchedulers()) {
      if (!isAgentOwnedRepeatable(qName, scheduler.name)) continue;
      await q.removeJobScheduler(scheduler.key);
      removed++;
    }
  }
  log.info(
    { removed, queues: RECONCILED_QUEUES },
    'Repeatable-job reconciliation complete — agent-owned repeatables cleared, foreign schedules preserved',
  );
  return { removed, queues: RECONCILED_QUEUES };
}

/** The part of a BullMQ `Queue` that `registerCron` needs, for payload type `T`. */
interface CronQueue<T> {
  upsertJobScheduler(
    id: string,
    repeat: { pattern: string; tz: string },
    template: { name: string; data: T; opts: JobSchedulerTemplateOptions },
  ): Promise<unknown>;
}

/**
 * Create one recurring job, or update it if it is already registered. The name
 * is also the scheduler id. Attempts and backoff come from the queue's defaults
 * (queue.ts); `keep` is how many finished and failed runs stay in Redis.
 */
async function registerCron<T>(
  queue: CronQueue<T>,
  name: string,
  data: NoInfer<T>,
  { pattern, tz, keep = 30 }: { pattern: string; tz: string; keep?: number },
): Promise<void> {
  await queue.upsertJobScheduler(
    name,
    { pattern, tz },
    { name, data, opts: { removeOnComplete: { count: keep }, removeOnFail: { count: keep } } },
  );
}

/**
 * The one cron `local` may opt into, via ENABLE_LOCAL_MANUAL_SWEEP.
 *
 * Registered on its own rather than by relaxing the local guard, because the
 * guard is protecting two different things at once: crons that are merely
 * pointless on a laptop (backups, restore drills) and crons that SPEND MONEY or
 * REACH CUSTOMERS (discovery provider runs, outreach seeding, re-enrichment).
 * The manual sweep is in neither category — it reminds the operator about their
 * own tasks, hands back expired takeovers, and runs agent-owned tasks that came
 * due. Without it the manual-outreach layer is inert on a dev box, which is
 * exactly where it gets used most.
 *
 * Shares the registration shape of its sibling in scheduleRecurringJobs so the
 * two can't drift into different cadences.
 */
async function scheduleManualOutreachSweep(businessTz: string): Promise<void> {
  const maintenanceQueue = getQueueByName('maintenance');
  await registerCron(
    maintenanceQueue,
    'manual_outreach_sweep',
    { kind: 'manual_outreach_sweep' },
    { pattern: '5 * * * *', tz: businessTz },
  );
  log.info({ cron: '5 * * * *', businessTz }, 'Manual-outreach sweep scheduled');
}

export async function scheduleRecurringJobs(): Promise<void> {
  // Skip in local env — backups don't run on MacBook dev
  if (env().AGENT_ENV === 'local') {
    if (env().ENABLE_LOCAL_MANUAL_SWEEP) {
      const localTz = config().agent.scheduling?.timezone ?? DEFAULT_BUSINESS_TZ;
      await scheduleManualOutreachSweep(localTz);
      log.info('AGENT_ENV=local — registered the manual-outreach sweep ONLY (ENABLE_LOCAL_MANUAL_SWEEP=true)');
      return;
    }
    log.info('AGENT_ENV=local — skipping scheduled jobs registration');
    return;
  }

  const backupCfg = loadBackupConfig();
  const tz = backupCfg.backup?.schedule?.timezone ?? DEFAULT_BACKUP_TZ;
  // Business crons (everything below except the two backup/restore-drill jobs
  // right after this block) run on THIS timezone — split from backup's own
  // `tz` above so a change to one never silently moves the other.
  const businessTz = config().agent.scheduling?.timezone ?? DEFAULT_BUSINESS_TZ;
  warnIfSchedulingTimezoneDiverges({
    schedulingTimezone: businessTz,
    backupTimezone: tz,
    acknowledged: config().agent.scheduling?.acknowledge_timezone_divergence,
  });

  const nightlyCron = backupCfg.backup?.schedule?.nightly_cron ?? DEFAULT_NIGHTLY_CRON;
  const drillCron = backupCfg.backup?.schedule?.weekly_restore_drill_cron ?? DEFAULT_RESTORE_DRILL_CRON;

  const backupQueue = getQueueByName('backup');

  await registerCron(
    backupQueue,
    'nightly_backup',
    { kind: 'nightly_backup' },
    { pattern: nightlyCron, tz },
  );
  log.info({ cron: nightlyCron, tz }, 'Nightly backup scheduled');

  await registerCron(
    backupQueue,
    'weekly_restore_drill',
    { kind: 'weekly_restore_drill' },
    { pattern: drillCron, tz },
  );
  log.info({ cron: drillCron, tz }, 'Weekly restore drill scheduled');

  // Daily conversation scoring at 04:30 IST (after nightly backup window)
  const analyticsQueue = getQueueByName('analytics');
  const scoringCron = '30 4 * * *';
  await registerCron(
    analyticsQueue,
    'daily_conversation_scoring',
    { kind: 'score_active_conversations', within_days: 7 },
    { pattern: scoringCron, tz: businessTz },
  );
  log.info({ cron: scoringCron, businessTz }, 'Daily conversation scoring scheduled');

  // Daily cost rollup at 04:45 IST (after scoring window)
  const costRollupCron = '45 4 * * *';
  await registerCron(
    analyticsQueue,
    'daily_cost_rollup',
    { kind: 'cost_rollup' },
    { pattern: costRollupCron, tz: businessTz },
  );
  log.info({ cron: costRollupCron, businessTz }, 'Daily cost rollup scheduled');

  // No-show detection sweep — hourly. Finds demo_booked leads
  // whose meeting time has passed with no attend signal and offers a fresh,
  // review-gated re-book slot pick. The per-brand loop lives INSIDE the job
  // body (runNoShowSweep), same discipline as daily_conversation_scoring above.
  const noShowCron = '20 * * * *';
  await registerCron(
    analyticsQueue,
    'no_show_detection_sweep',
    { kind: 'no_show_detection_sweep' },
    { pattern: noShowCron, tz: businessTz },
  );
  log.info({ cron: noShowCron, businessTz }, 'No-show detection sweep scheduled');

  // Lead review reminder — weekdays 09:15 IST, 15 minutes BEFORE outreach_seed
  // (30 9 * * 1-5). The ordering is deliberate: anything the operator approves
  // off this nudge is picked up by the same morning's seed instead of waiting a
  // full day. Reports only — it never approves or rejects a lead.
  //
  // Without it the tier A/B queue is silent. It has no timeout, no escalation
  // and no drain but `/lead review`; its only previous signal was one line in a
  // discovery run summary, and the (accidental) daily reminder of the seed
  // re-enqueuing doomed first_touch jobs for every pending lead — which
  // outreachReadyQuery() now correctly refuses to do.
  const reviewReminderCron = '15 9 * * 1-5';
  await registerCron(
    analyticsQueue,
    'lead_review_reminder',
    { kind: 'lead_review_reminder' },
    { pattern: reviewReminderCron, tz: businessTz },
  );
  log.info({ cron: reviewReminderCron, businessTz }, 'Lead review reminder scheduled');

  // Onboarding milestone sweep — daily 07:00 IST. Carries every
  // post-kickoff customer ([onboarding_kickoff, onboarding_in_progress, activated,
  // healthy]) through the REST of config/onboarding/workflow.yaml's
  // default_milestones using the due-date engine. The per-brand loop
  // lives INSIDE the job body (sweepOnboardingMilestones), same discipline as
  // runNoShowSweep/daily_conversation_scoring above.
  const onboardingSweepCron = '0 7 * * *';
  await registerCron(
    analyticsQueue,
    'onboarding_milestone_sweep',
    { kind: 'onboarding_milestone_sweep' },
    { pattern: onboardingSweepCron, tz: businessTz },
  );
  log.info({ cron: onboardingSweepCron, businessTz }, 'Onboarding milestone sweep scheduled');

  // Lifecycle detection sweep — daily 07:15 IST, right after the 07:00
  // onboarding milestone sweep above. Runs
  // activated/healthy detection, the at_risk detection, and phase
  // 106's churned/recovery detection over every post-won lead in
  // LIFECYCLE_SWEEP_STAGES, in the documented precedence order (explicit
  // cancel wins over sustained-inactivity churn; a cleared at-risk signal
  // recovers before the churn check runs). The per-brand loop lives INSIDE
  // the job body (runDailyLifecycleSweep), same discipline as
  // sweepOnboardingMilestones/runNoShowSweep above.
  const lifecycleSweepCron = '15 7 * * *';
  await registerCron(
    analyticsQueue,
    'lifecycle_detection_sweep',
    { kind: 'lifecycle_detection_sweep' },
    { pattern: lifecycleSweepCron, tz: businessTz },
  );
  log.info({ cron: lifecycleSweepCron, businessTz }, 'Lifecycle detection sweep scheduled');

  // Send-time mining — daily 05:20 IST. Recomputes the hour-of-week reply grid
  // the outreach seed places first touches against. Deliberately sequenced
  // AFTER the 04:45 cost rollup and BEFORE the 09:30 outreach seed, so each
  // morning's batch is placed against a grid that already includes yesterday's
  // replies. Zero AI calls; a failed run just leaves the previous snapshot in
  // place (the optimizer reads whatever is there). The per-brand loop lives
  // INSIDE the job body, same discipline as the sweeps above.
  const sendTimeMiningCron = '20 5 * * *';
  await registerCron(
    analyticsQueue,
    'send_time_mining',
    { kind: 'send_time_mining' },
    { pattern: sendTimeMiningCron, tz: businessTz },
  );
  log.info({ cron: sendTimeMiningCron, businessTz }, 'Send-time mining scheduled');

  // Nightly discovery at 01:00 IST (go-live) — one job per ICP geo
  // (config/agent.yaml > icp.geo_priority), skipping catch-all "*-others"
  // buckets. The real provider stays key-gated via available() — an
  // unconfigured key just logs a "not configured" error per run, never a
  // crash. This whole cron is already skipped for AGENT_ENV=local by the
  // early return at the top of this function — do NOT remove that guard.
  const nightlyCfg = config().agent.discovery?.nightly;
  if (nightlyCfg?.enabled !== false) {
    const discoveryQueue = getQueueByName('discovery');
    const nightlySource = (nightlyCfg?.source ?? 'gmaps') as DiscoverySource;
    const nightlyMaxResults = nightlyCfg?.max_results_per_geo ?? 10;
    const nightlyDiscoveryCron = '0 1 * * *';
    const geoPriority = config().agent.icp.geo_priority ?? [];

    // Revenue-weighted budget allocation. Opt-in via
    // discovery.budget_allocation.enabled. On ANY failure or empty ranker
    // history (cold start), `shares` stays undefined and the planner falls back
    // to the single fixed `nightlySource` — the cron never throws on the
    // allocator path. Ranker + worker are imported lazily so this scheduling
    // module (and its pure planner) stays free of a Mongo/Worker dependency.
    let shares: SourceShare[] | undefined;
    const allocCfg = config().agent.discovery?.budget_allocation;
    if (allocCfg?.enabled) {
      try {
        const [{ rankProvidersOverWindow }, { availableDiscoverySources }] = await Promise.all([
          import('../discovery/ranker.js'),
          import('./workers/discovery.js'),
        ]);
        const windowDays = allocCfg.window_days ?? 30;
        const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
        // brand-scope the ranking — an un-scoped aggregation
        // would blend every brand's DiscoveryRun/Lead history into one set of
        // shares, so a Globex-heavy history could steer Acme's nightly
        // budget allocation (and vice versa).
        const ranked = await rankProvidersOverWindow({ since, brand: defaultBrand() });
        const availSet = new Set(availableDiscoverySources());
        const eligible = ranked.filter((m) => availSet.has(m.source as DiscoverySource));
        const computed = allocateBudgetShares(eligible, {
          floorPct: allocCfg.floor_pct,
          revenueWeighted: allocCfg.revenue_weighted,
        });
        if (computed.length > 0) {
          shares = computed;
          log.info(
            { shares: computed.map((s) => ({ source: s.source, share: s.share })) },
            'Nightly discovery budget allocated by revenue-weighted allocator',
          );
        } else {
          log.info('Budget allocator enabled but ranker history is empty — using fixed nightly source');
        }
      } catch (err) {
        log.warn(
          { err: (err as Error).message },
          'Budget allocator failed — falling back to fixed nightly source',
        );
      }
    }

    const jobs = planNightlyDiscoveryJobs({ geoPriority, fallbackSource: nightlySource, shares });
    for (const job of jobs) {
      await registerCron(
        discoveryQueue,
        job.jobName,
        { source: job.source, geo: job.geo, max_results: nightlyMaxResults, strategy_name: 'nightly_icp_geo_sweep' },
        { pattern: nightlyDiscoveryCron, tz: businessTz },
      );
    }
    log.info(
      { cron: nightlyDiscoveryCron, businessTz, geos: jobs.length, allocated: !!shares },
      'Nightly discovery scheduled',
    );
  }

  // --- Discovery/enrichment maintenance ---
  const maintenanceQueue = getQueueByName('maintenance');

  // Warming-account graduation — daily 03:40 IST. Previously ONLY
  // ran once, at boot (src/index.ts's graduateOverdueWarmingAccounts() call,
  // still present there for the very-first-tick case before this cron has
  // fired) — a long-running deploy between restarts never re-checked it, so
  // an account could sit in warming_up long past its 28-day curve. Off-peak,
  // deliberately distinct from the 07:00/07:15/07:20 onboarding/lifecycle/
  // no-show sweep cluster below.
  await registerCron(
    maintenanceQueue,
    'account_warming_graduation',
    { kind: 'account_warming_graduation' },
    { pattern: '40 3 * * *', tz: businessTz },
  );
  log.info({ cron: '40 3 * * *', businessTz }, 'Account warming graduation scheduled');

  await registerCron(
    maintenanceQueue,
    're_enrichment_sweep',
    { kind: 're_enrichment_sweep', limit: 200 },
    { pattern: '0 5 * * *', tz: businessTz },
  );
  await registerCron(
    maintenanceQueue,
    'bank_expire',
    { kind: 'bank_expire' },
    { pattern: '15 5 * * *', tz: businessTz },
  );
  // Outreach seeding — every weekday morning 09:30 IST.
  await registerCron(
    maintenanceQueue,
    'outreach_seed',
    { kind: 'outreach_seed', limit: 50 },
    { pattern: '30 9 * * 1-5', tz: businessTz },
  );
  // Outcome refresh — weekly, Sundays 03:30 IST. Walks ConversationTrace rows
  // and joins each against the lead's current pipeline_stage to update the
  // denormalized outcome fields.
  await registerCron(
    maintenanceQueue,
    'outcome_refresh',
    { kind: 'outcome_refresh', limit: 500 },
    { pattern: '30 3 * * 0', tz: businessTz, keep: 10 },
  );
  // Approval auto-flip — daily 06:30 IST. Promotes review→auto stages once
  // consecutive verbatim-approval thresholds are met. No-ops under
  // shadow_mode / kill_switch.
  await registerCron(
    maintenanceQueue,
    'approval_autoflip',
    { kind: 'approval_autoflip' },
    { pattern: '30 6 * * *', tz: businessTz },
  );
  // KB auto-promotion — weekly, Mondays 06:45 IST. Promotes recurring approved
  // planner replies into config/kb/learned/ so repeat inbounds serve at ₹0.
  await registerCron(
    maintenanceQueue,
    'kb_promotion',
    { kind: 'kb_promotion' },
    { pattern: '45 6 * * 1', tz: businessTz, keep: 10 },
  );
  // Weekly digest — Sundays 18:00 IST. Read-only Telegram summary.
  await registerCron(
    maintenanceQueue,
    'weekly_digest',
    { kind: 'weekly_digest' },
    { pattern: '0 18 * * 0', tz: businessTz, keep: 10 },
  );
  // Platform-state reconcile — hourly backstop for missed Meta webhooks
  // (template/quality/restriction/tier). No-ops in non-prod shadow. Interval
  // configurable via platform_monitor.reconcile_interval.
  {
    const { platformMonitorConfig } = await import('../platform-monitor/config.js');
    const pm = platformMonitorConfig();
    if (pm.enabled) {
      await registerCron(
        maintenanceQueue,
        'platform_reconcile',
        { kind: 'platform_reconcile' },
        { pattern: pm.reconcileInterval, tz: businessTz },
      );
      log.info({ cron: pm.reconcileInterval, businessTz }, 'Platform reconcile scheduled');
    }
  }

  // product-docs sync — cron pattern from config/agent.yaml's
  // external_docs.product_docs.sync_cron. Only registered when
  // that source is configured + enabled; the job body (maintenance.ts's
  // 'docs_sync' case) calls the SAME syncDocs() `/docs sync` uses.
  const docsCfg = config().agent.external_docs?.product_docs;
  if (docsCfg?.enabled) {
    await registerCron(
      maintenanceQueue,
      'docs_sync',
      { kind: 'docs_sync' },
      { pattern: docsCfg.sync_cron, tz: businessTz },
    );
    log.info({ cron: docsCfg.sync_cron, businessTz }, 'product-docs sync scheduled');
  }

  // DLQ depth check — hourly. Alerts when any queue's failed-set exceeds
  // dead_letter.alert_after_n_in_dlq. Skipped in local (early return above).
  await registerCron(
    maintenanceQueue,
    'dlq_depth_check',
    { kind: 'dlq_depth_check' },
    { pattern: '0 * * * *', tz: businessTz },
  );
  log.info({ cron: '0 * * * *', businessTz }, 'DLQ depth check scheduled');

  // Stuck-approved draft reconciliation — every 15 min (deep-analysis fix
  // wave). Unlike the daily sweeps above, a draft blocked in
  // approval.status='approved' has no other automatic retry path, so this
  // runs frequently rather than once a day.
  await registerCron(
    maintenanceQueue,
    'stuck_approved_sweep',
    { kind: 'stuck_approved_sweep', limit: 200 },
    { pattern: '*/15 * * * *', tz: businessTz },
  );
  log.info({ cron: '*/15 * * * *', businessTz }, 'Stuck-approved draft sweep scheduled');

  // Stalled-sequence reconciliation — hourly. A sequence's next touch lives only
  // as a BullMQ delayed job (up to 5 days out); if that job is lost the sequence
  // sits 'active' forever and outreach_seed skips the lead precisely BECAUSE it
  // has an active sequence, so nothing else recovers it. Hourly (not */15) is
  // enough: the stall window is measured in days, and the grace is 60 min.
  await registerCron(
    maintenanceQueue,
    'stalled_sequence_sweep',
    { kind: 'stalled_sequence_sweep', limit: 200 },
    { pattern: '20 * * * *', tz: businessTz },
  );
  log.info({ cron: '20 * * * *', businessTz }, 'Stalled-sequence sweep scheduled');

  // Approval-timeout sweep — every 30 min. The shortest configured timeout is
  // first_touch_cold's 4h, so half-hourly is ample resolution; it also keeps the
  // escalation cadence humane rather than nagging every few minutes.
  await registerCron(
    maintenanceQueue,
    'approval_timeout_sweep',
    { kind: 'approval_timeout_sweep', limit: 200 },
    { pattern: '*/30 * * * *', tz: businessTz },
  );
  log.info({ cron: '*/30 * * * *', businessTz }, 'Approval-timeout sweep scheduled');

  // Manual-outreach sweep — hourly, on the hour, during and around the working
  // day. Reminds the operator about what they owe, fires agent-owned tasks that
  // have come due, and hands back expired takeovers.
  //
  // HOURLY, NOT */15: this is the one sweep whose output is a Telegram message to
  // a human. Its resolution only needs to beat the granularity people actually
  // schedule follow-ups at ("Friday afternoon", "after lunch"), and each run that
  // finds work costs the operator an interruption. The one-reminder-per-due-time
  // guard in reminders.ts means a faster cadence would add timeliness, not noise —
  // but it would also mean a reminder fires up to 45 minutes before the operator
  // can act on it, which is how a notification becomes something you dismiss.
  await scheduleManualOutreachSweep(businessTz);
  log.info({ businessTz }, 'Maintenance jobs scheduled');

  log.info('Recurring jobs registered');
}

/**
 * List the recurring jobs in the backup queue.
 * Useful for debugging "why aren't backups running?"
 */
export async function listScheduledJobs(): Promise<unknown[]> {
  const queue = getQueueByName('backup');
  return await queue.getJobSchedulers();
}

function loadBackupConfig(): BackupConfig {
  const path = join(CONFIG_DIR, 'backup.yaml');
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = parseYaml(raw) ?? {};
    // Deliberately non-fatal (unlike loader.ts's required files): backup.yaml
    // has always degraded to in-code defaults on any load/parse problem, and
    // That is preserved — a type/range violation here now ALSO warns (via
    // this same catch) rather than crashing boot, matching the pre-existing
    // "no behavior flips hidden in refactors" constraint.
    return validateConfig<BackupConfig>(parsed, BackupConfigSchema, 'backup.yaml', 'backup');
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Failed to load backup.yaml — using defaults');
    return {};
  }
}

export interface NightlyDiscoveryJob {
  jobName: string;
  source: DiscoverySource;
  geo: string;
}

/**
 * Pure planner for the nightly discovery cron — decides,
 * per ICP geo, which source to query. No Mongo, no BullMQ: the scheduler feeds
 * it the already-computed allocator `shares`, so this is independently testable.
 *
 * Enumerates real searchable geos from `geoPriority` (skipping `*-others`
 * catch-all buckets, exactly as before), then:
 *   - with non-empty `shares`, apportions sources across geos via the allocator
 *     (one source per geo, weighted); or
 *   - with empty/undefined `shares` (feature off, or cold-start with no ranker
 *     history), uses the single `fallbackSource` for every geo — byte-identical
 *     to the earlier behavior.
 */
export function planNightlyDiscoveryJobs(opts: {
  geoPriority: string[];
  fallbackSource: DiscoverySource;
  shares?: SourceShare[];
}): NightlyDiscoveryJob[] {
  const geos: Array<{ entry: string; geo: string }> = [];
  for (const entry of opts.geoPriority) {
    const geo = geoPriorityToDiscoveryGeo(entry);
    if (!geo) continue; // "*-others" catch-all buckets aren't real searchable areas
    geos.push({ entry, geo });
  }
  const assigned =
    opts.shares && opts.shares.length > 0 ? assignSourcesToGeos(opts.shares, geos.length) : [];
  return geos.map((g, i) => ({
    jobName: `nightly_discovery_${slugifyGeoEntry(g.entry)}`,
    source: assigned[i] ?? opts.fallbackSource,
    geo: g.geo,
  }));
}

/**
 * `icp.geo_priority` entries are "City-Area" (e.g. "Pune-Kothrud"), a bare city
 * (e.g. "Nashik"), or a "*-others" catch-all bucket. Convert to the `/discover`
 * command's "City/Area" geo-string convention; return null for catch-all
 * buckets (not a real searchable area — see icp.geo_priority in agent.yaml).
 */
export function geoPriorityToDiscoveryGeo(entry: string): string | null {
  if (entry.toLowerCase().endsWith('-others')) return null;
  const dashIdx = entry.indexOf('-');
  if (dashIdx < 0) return entry;
  return `${entry.slice(0, dashIdx)}/${entry.slice(dashIdx + 1)}`;
}

function slugifyGeoEntry(entry: string): string {
  return entry.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}
