/**
 * Outreach worker — drives the outbound sequence engine.
 *
 * Three job kinds:
 *   - first_touch   : start a new sequence for an outreach-ready lead. Picks a
 *                     sequence strategy (from job payload or via pickAutoSequence),
 *                     creates the OutreachSequence row, executes step 1.
 *   - next_touch    : the scheduled follow-up. Checks for a reply since last_touch;
 *                     if found, marks the sequence 'replied' and stops. Otherwise
 *                     executes the next step, with channel escalation. After
 *                     park_after_touches touches with no reply, parks the lead.
 *   - demo_reminder : a 24h-before/1h-before booked-demo reminder.
 *                     Delegates to fireDemoReminder() in demo-reminder-runner.ts —
 *                     kept in a separate file (not inlined here) so its
 *                     quiet-hours/suppression/fallback logic is independently
 *                     unit-testable without spinning up this BullMQ worker.
 *
 * All actual step execution goes through touch-runner.ts (first_touch/next_touch)
 * or demo-reminder-runner.ts (demo_reminder) so the auto-send and /outreach
 * approve paths share one code path.
 */

import { Worker, type Job } from 'bullmq';
import { Types, type HydratedDocument } from 'mongoose';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { Lead } from '../../db/models/lead.js';
import { OutreachSequence, type OutreachSequenceDoc } from '../../db/models/outreach-sequence.js';
import { outreachReadiness } from '../../lead-management/outreach-gate.js';
import { getSequenceStrategy, listSequenceStrategies, pickAutoSequence } from '../../outreach/sequences.js';
import { detectReplyOrAdvance, executeStep } from '../../outreach/touch-runner.js';
import { fireDemoReminder } from '../../outreach/demo-reminder-runner.js';
import { config } from '../../config/loader.js';
import { sendTimingConfig } from '../../config/send-timing.js';
import { defaultBrand } from '../../config/brand.js';
import { enumerateBrands } from '../../config/registry.js';
import { withBrand } from '../../db/brand-scope.js';
import { sendToOperatorCritical } from '../../telegram/bot.js';
import { createLogger } from '../../utils/logger.js';
import type { LeadHydrated } from '../../enrichment/types.js';
import { guardedEmailRecipient } from '../../engagement/email-suppression.js';

const log = createLogger('worker:outreach');

// Test seam — inject a fake executeStep to exercise the
// crash-safety wrap below without a real channel/dispatch pipeline. Pass null
// to restore. Mirrors bot.ts's __setCriticalSendFnForTest. Never call in
// production code.
let executeStepImpl: typeof executeStep = executeStep;
export function __setExecuteStepForTest(fn: typeof executeStep | null): void {
  executeStepImpl = fn ?? executeStep;
}

export function startOutreachWorker(): Worker<JobPayloads['outreach']> {
  const worker = new Worker<JobPayloads['outreach']>(
    'outreach',
    async (job: Job<JobPayloads['outreach']>) => {
      if (job.data.kind === 'first_touch') return handleFirstTouch(job.data);
      if (job.data.kind === 'next_touch') return handleNextTouch(job.data);
      if (job.data.kind === 'demo_reminder') return fireDemoReminder(job.data);
      return { ok: false, reason: `unknown_kind:${(job.data as { kind: string }).kind}` };
    },
    { connection: bullmqConnection(), prefix: bullmqPrefix(), concurrency: config().agent.concurrency.outbound_sends ?? 2 },
  );
  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, kind: job?.data.kind, err: err.message }, 'Outreach job failed');
  });
  log.info('Outreach worker started');
  return worker;
}

// ============================================================
// first_touch
// ============================================================
export async function handleFirstTouch(
  data: Extract<JobPayloads['outreach'], { kind: 'first_touch' }>,
): Promise<{ ok: boolean; reason?: string; sequence_id?: string }> {
  const lead = await Lead.findById(data.lead_id);
  if (!lead) return { ok: false, reason: 'lead_not_found' };

  const ready = outreachReadiness(lead);
  if (!ready.ready) {
    log.info({ lead_id: data.lead_id, missing: ready.missing }, 'Lead not outreach-ready');
    return { ok: false, reason: 'not_ready' };
  }

  // One active sequence per lead.
  const active = await OutreachSequence.findOne({ lead_id: lead._id, status: 'active' }).lean();
  if (active) return { ok: false, reason: 'already_active', sequence_id: String(active._id) };

  // Guard: if the lead has no channel matching live_adapters, creating a sequence
  // would immediately fail no_eligible_channel on every seed cycle. Mark the lead
  // skipped so outreachReadyQuery excludes it from future seeds.
  const liveAdapters = (config().agent.outreach?.live_adapters as
    ('whatsapp' | 'instagram' | 'email')[] | undefined) ?? ['email'];
  if (!(await hasChannelForLiveAdapters(lead as LeadHydrated, liveAdapters))) {
    log.info(
      { lead_id: data.lead_id, live_adapters: liveAdapters },
      'No channel matches configured live adapters — marking lead skipped to stop re-seed cycle',
    );
    await Lead.updateOne(
      { _id: lead._id },
      { $set: { outreach_skip_reason: 'no_channel_for_live_adapters' } },
    );
    return { ok: false, reason: 'no_channel_for_live_adapters' };
  }

  const brand = lead.brand ?? defaultBrand();

  // Pick strategy
  let strategyName = data.strategy_name;
  if (!strategyName) {
    const pick = await pickAutoSequence({ brand });
    if (!pick) return { ok: false, reason: 'no_strategy_configured' };
    strategyName = pick.strategy.name;
    log.info({ lead_id: data.lead_id, picked: strategyName, reason: pick.reason }, 'Auto-picked strategy');
  }
  const strategy = getSequenceStrategy(strategyName);
  if (!strategy) return { ok: false, reason: `unknown_strategy:${strategyName}` };

  let seq: HydratedDocument<OutreachSequenceDoc>;
  try {
    seq = await OutreachSequence.create({
      brand,
      lead_id: lead._id,
      strategy_name: strategy.name,
      status: 'active',
      current_step: 0,
      total_steps: strategy.steps.length,
      started_at: new Date(),
    });
  } catch (err) {
    // E11000: concurrent first_touch for the same lead — the partial unique index
    // (lead_id + status=active) means the other job already created the active sequence.
    if ((err as { code?: number }).code === 11000) {
      log.info({ lead_id: String(lead._id) }, 'Sequence already active for lead (E11000 race) — skipping duplicate create');
      return { ok: false, reason: 'already_active' };
    }
    throw err;
  }

  // the sequence row above is ALREADY persisted at this
  // point — the {lead_id,status:'active'} partial unique index means no
  // other first_touch job will ever create a second sequence for this lead
  // while this one stays 'active'. If executeStep THROWS (as opposed to
  // resolving ok:false with a reason) here, the sequence would otherwise be
  // left stranded 'active' at step 0 forever: nothing retries it (BullMQ logs
  // the job 'failed' but nothing re-enqueues first_touch for an already-active
  // sequence) and nothing alerts. Catch it, mark 'errored' (off the active
  // partial-unique index, so outreachReadyQuery can surface the lead again on
  // a future seed cycle), and alert the operator — re-seeding itself is a
  // separate concern, not attempted here.
  let result: Awaited<ReturnType<typeof executeStep>>;
  try {
    result = await executeStepImpl(seq, lead, 1);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    seq.status = 'errored';
    seq.ended_at = new Date();
    seq.ended_reason = `execute_step_threw:${message}`.slice(0, 500);
    await seq.save();
    log.error(
      { lead_id: data.lead_id, sequence_id: String(seq._id), strategy: strategy.name, err: message },
      'executeStep threw right after sequence creation — sequence marked errored, not left stranded active',
    );
    await sendToOperatorCritical(
      brand,
      `🚨 *Outreach sequence errored on first_touch*\n\n` +
        `Sequence: \`${String(seq._id)}\`\n` +
        `Lead: \`${data.lead_id}\`\n` +
        `Strategy: \`${strategy.name}\`\n` +
        `Error: \`${message.slice(0, 200)}\`\n\n` +
        `Marked \`errored\` — will resurface on the next outreach seed cycle; investigate before then.`,
    );
    return { ok: false, reason: 'execute_step_threw', sequence_id: String(seq._id) };
  }
  if (!result.ok) {
    // A channel hold (e.g. phone-only lead awaiting a a later WA/voice
    // adapter) is a graceful park, not a failure — see channel-selector.ts.
    seq.status = result.hold ? 'parked' : 'failed';
    seq.ended_at = new Date();
    seq.ended_reason = result.reason ?? 'execute_failed';
    await seq.save();
    return { ok: false, reason: result.reason, sequence_id: String(seq._id) };
  }
  log.info(
    { lead_id: data.lead_id, sequence_id: String(seq._id), strategy: strategy.name, channel: result.channel, auto: result.auto_sent },
    'first_touch sequence started',
  );
  return { ok: true, sequence_id: String(seq._id) };
}

// ============================================================
// next_touch
// ============================================================
async function handleNextTouch(
  data: Extract<JobPayloads['outreach'], { kind: 'next_touch' }>,
): Promise<{ ok: boolean; reason?: string }> {
  const brand = data.brand ?? defaultBrand();
  const seq = await OutreachSequence.findOne(withBrand(brand, { _id: data.sequence_id }));
  if (!seq) return { ok: false, reason: 'sequence_not_found' };
  if (seq.status !== 'active') return { ok: true, reason: `sequence_${seq.status}` };

  const lead = await Lead.findOne(withBrand(brand, { _id: seq.lead_id }));
  if (!lead) {
    seq.status = 'failed';
    seq.ended_reason = 'lead_not_found';
    seq.ended_at = new Date();
    await seq.save();
    return { ok: false, reason: 'lead_not_found' };
  }

  // 1. Reply check
  const replied = await detectReplyOrAdvance(seq, lead);
  if (replied) {
    seq.status = 'replied';
    seq.ended_at = new Date();
    seq.ended_reason = 'reply_detected';
    await seq.save();
    log.info({ sequence_id: data.sequence_id, lead_id: String(lead._id) }, 'Reply detected — sequence ended');
    return { ok: true, reason: 'replied' };
  }

  // 2. Park-after-touches check
  const parkAfter = config().agent.outreach?.park_after_touches ?? 4;
  if ((seq.current_step ?? 0) >= parkAfter) {
    seq.status = 'parked';
    seq.ended_at = new Date();
    seq.ended_reason = `parked_after_${seq.current_step}_touches_no_reply`;
    await seq.save();
    log.info({ sequence_id: data.sequence_id, touches: seq.current_step }, 'Sequence parked — no reply');
    return { ok: true, reason: 'parked' };
  }

  // 3. Execute next step
  const next = (seq.current_step ?? 0) + 1;
  const result = await executeStep(seq, lead, next);
  if (!result.ok) {
    // If we can't execute (no channel left, etc.), park gracefully.
    seq.status = 'parked';
    seq.ended_at = new Date();
    seq.ended_reason = result.reason ?? 'execute_failed';
    await seq.save();
    return { ok: false, reason: result.reason };
  }
  return { ok: true };
}

// ============================================================
// Seed entry point (called from the maintenance worker)
// ============================================================
/** Per-brand breakdown of one seedFirstTouches() run. */
export interface SeedFirstTouchesBrandResult {
  brand: string;
  seeded: number;
  scanned: number;
  blocked: number;
}

export interface SeedFirstTouchesResult {
  /** Total seeded across every brand this tick (back-compat with callers that
   *  only care about the aggregate count). */
  seeded: number;
  per_brand: SeedFirstTouchesBrandResult[];
}

/**
 * Find outreach-ready leads with no active sequence and enqueue first_touch jobs,
 * one brand at a time. Returns the aggregate seeded count plus a per-brand
 * breakdown (mirrors runCostRollup/runActiveConversationScoring in analytics.ts).
 *
 * per-brand fairness: `limit` used to cap the ENTIRE sweep
 * across every brand, so a busy brand (e.g. Acme) could consume the whole
 * budget every run and starve a quieter brand (e.g. Globex) indefinitely, with
 * no compensating mechanism. `limit` is now applied PER brand instead of split
 * across brands — the brand set is small (single digits in the foreseeable
 * multi-brand rollout), so per-brand DB load stays the same as today and total
 * load scales by brand count, not some larger multiplier.
 */
export async function seedFirstTouches(limit = 50): Promise<SeedFirstTouchesResult> {
  if (listSequenceStrategies().length === 0) {
    log.warn('No sequence strategies configured — seed skipped');
    return { seeded: 0, per_brand: [] };
  }
  if (config().agent.outreach?.enabled === false) {
    log.info('outreach.enabled=false — seed skipped');
    return { seeded: 0, per_brand: [] };
  }

  // Lead candidates: outreach-ready filter, not soft-deleted.
  const { outreachReadyQuery } = await import('../../lead-management/outreach-gate.js');
  const baseQuery = outreachReadyQuery();

  // Brand set = enumerateBrands(dataDrivenBrands): registry brands ∪
  // defaultBrand() ∪ every brand with at least one outreach-ready candidate
  // right now (lossless — a brand not yet in the registry still gets seeded).
  const dataDrivenBrands = (await Lead.distinct('brand', baseQuery)).filter(
    (b): b is string => typeof b === 'string' && b.length > 0,
  );
  const brands = enumerateBrands(dataDrivenBrands);

  let totalSeeded = 0;
  const perBrand: SeedFirstTouchesBrandResult[] = [];
  for (const brand of brands) {
    const result = await seedFirstTouchesForBrand(brand, baseQuery, limit);
    perBrand.push({ brand, ...result });
    totalSeeded += result.seeded;
  }
  log.info({ total_seeded: totalSeeded, per_brand: perBrand }, 'Outreach seeded (per-brand)');
  return { seeded: totalSeeded, per_brand: perBrand };
}

async function seedFirstTouchesForBrand(
  brand: string,
  baseQuery: Record<string, unknown>,
  limit: number,
): Promise<{ seeded: number; scanned: number; blocked: number }> {
  const candidates = await Lead.find(withBrand(brand, baseQuery))
    .sort({ icp_score: -1 })
    .limit(Math.max(limit * 3, 30)) // over-fetch; the per-lead check below trims
    .lean();

  // Filter out leads already in an active sequence.
  const candIds = candidates.map((c) => c._id as Types.ObjectId);
  const activeSeqs = await OutreachSequence.find(
    withBrand(brand, {
      lead_id: { $in: candIds },
      status: 'active',
    }),
  )
    .select('lead_id')
    .lean();
  const blocked = new Set(activeSeqs.map((s) => String(s.lead_id)));

  // Resolve the eligible set BEFORE enqueuing so pacing knows the batch size and
  // can compress the gap to fit the spread window (an 80-lead batch at a 90s gap
  // would otherwise run 2 hours past it).
  const toSeed: Types.ObjectId[] = [];
  for (const c of candidates) {
    if (toSeed.length >= limit) break;
    if (blocked.has(String(c._id))) continue;
    toSeed.push(c._id as Types.ObjectId);
  }

  const schedule = await planTimedSeedDelays(toSeed.map(String), brand);

  const { enqueue } = await import('../queue.js');
  let seeded = 0;
  for (let i = 0; i < toSeed.length; i++) {
    const leadId = String(toSeed[i]);
    try {
      await enqueue(
        'outreach',
        { kind: 'first_touch', lead_id: leadId },
        // delay_ms 0 is BullMQ's immediate path — identical to the pre-pacing
        // call when pacing is off.
        { delay_ms: schedule[i] ?? 0 },
      );
      seeded++;
    } catch (err) {
      log.warn({ lead_id: leadId, brand, err: (err as Error).message }, 'first_touch enqueue failed');
    }
  }
  if (schedule.length > 0 && (schedule[schedule.length - 1] ?? 0) > 0) {
    log.info(
      {
        brand,
        seeded,
        spread_minutes: Math.round((schedule[schedule.length - 1] ?? 0) / 60_000),
      },
      'First touches paced across the spread window',
    );
  }
  return { seeded, scanned: candidates.length, blocked: blocked.size };
}

/**
 * Per-job delay (ms from now) for a seeded batch — learned placement when the
 * mined grid has earned the right to steer, otherwise the fixed-window pacing
 * below, byte-for-byte.
 *
 * This is the ONLY place the two policies meet. `planTimedSendSchedule` returns
 * null on every "we don't know enough yet" case (feature off, grid thinner than
 * `min_observations`, no eligible slot inside the horizon), so the fallback is
 * not an error path — it is the normal state until roughly a month of cold sends
 * has accumulated. A failure to READ the grid is also a fallback, never a throw:
 * the seed enqueuing at the fixed window is strictly better than the seed not
 * running.
 *
 * The learned path deliberately uses only `min_gap_seconds`/`jitter_seconds`
 * from `pacing`, not `spread_minutes` — the spread window is exactly the thing
 * being replaced. `pacing` still owns the fallback in full.
 *
 * Note on `horizon_hours` and re-seeding: a touch placed into TOMORROW (only
 * possible when the seed fires late, since the shipped 09:30 cron leaves most of
 * the 09:00-19:00 window open) is still un-sequenced when the next morning's
 * seed runs, so that seed will enqueue a SECOND first_touch for the same lead.
 * That is safe, not a double send — whichever job runs first creates the
 * sequence, and the other loses the `{lead_id, status:'active'}` partial unique
 * index race and returns `already_active` (handleFirstTouch's E11000 branch).
 * The only cost is a wasted job and a send slightly earlier than planned.
 */
export async function planTimedSeedDelays(leadIds: string[], brand: string): Promise<number[]> {
  const timing = sendTimingConfig(brand);
  if (!timing.enabled || leadIds.length === 0) return planSeedDelays(leadIds, brand);

  // The grid is per channel and the seed does not know which channel each lead
  // will resolve to (channel-selector decides that inside first_touch, hours
  // later). Timing is learned for the channel that carries the volume — the
  // first configured live adapter — which today is email, the only autonomous
  // one. A per-lead-channel grid would need the selector to run at seed time,
  // which would double its work and still be a guess.
  const channel = liveAdaptersFromConfigForSeed()[0] ?? 'email';

  try {
    const pacingCfg = config().forBrand(brand).agent.outreach?.pacing;
    const { loadSendTimeBuckets } = await import('../../learning/send-time-miner.js');
    const { planTimedSendSchedule, WEEKDAY_LABELS } = await import('../../outreach/send-time-optimizer.js');
    const buckets = await loadSendTimeBuckets(brand, channel);
    const planned = planTimedSendSchedule({
      leadIds,
      now: new Date(),
      buckets,
      timing,
      pacing: {
        min_gap_seconds: pacingCfg?.min_gap_seconds ?? 0,
        jitter_seconds: pacingCfg?.jitter_seconds ?? 0,
      },
    });
    if (!planned) {
      log.info(
        { brand, channel, observations: buckets.reduce((n, b) => n + b.sends, 0), min: timing.min_observations },
        'Learned send timing not applied (insufficient evidence or no eligible slot) — using fixed-window pacing',
      );
      return planSeedDelays(leadIds, brand);
    }
    log.info(
      {
        brand,
        channel,
        observations: planned.observations,
        slots: planned.slots
          .filter((s) => s.count > 0)
          .map((s) => `${WEEKDAY_LABELS[s.weekday]} ${String(s.hour).padStart(2, '0')}:00 x${s.count}`),
      },
      'First touches placed on learned reply-time slots',
    );
    return planned.delays;
  } catch (err) {
    log.warn(
      { brand, channel, err: (err as Error).message },
      'Learned send-timing lookup failed — falling back to fixed-window pacing',
    );
    return planSeedDelays(leadIds, brand);
  }
}

/** `outreach.live_adapters` as the seed sees it — same default as
 *  handleFirstTouch's own read, kept in one helper so the two cannot drift. */
function liveAdaptersFromConfigForSeed(): ('whatsapp' | 'instagram' | 'email')[] {
  return (
    (config().agent.outreach?.live_adapters as ('whatsapp' | 'instagram' | 'email')[] | undefined) ?? ['email']
  );
}

/**
 * Per-job delay (ms from now) for a seeded batch, honoring `outreach.pacing`.
 *
 * Shape: job i fires at `i * gap + jitter(lead_id)`.
 *
 *   - `gap` starts at `min_gap_seconds` and is COMPRESSED (never grown) when
 *     the batch cannot fit `spread_minutes` at that gap — an 80-lead batch at
 *     90s would otherwise run two hours past the window and out of the
 *     accounts' working_hours.
 *   - `jitter` is DETERMINISTIC per lead id (FNV-1a, same reasoning as the gmaps
 *     category rotation: reproducible in tests, and two workers seeding the same
 *     lead cannot diverge onto different schedules). Clamped to half a gap so
 *     adjacent jobs can never swap order.
 *   - Job 0 is jittered too, deliberately: a first send at exactly 09:30:00.000
 *     every weekday is the most robotic signal the batch has.
 *
 * Invariant: `(n-1)*gap + maxJitter <= spreadMs`, so the tail — jitter included
 * — lands inside the window. That needs two passes, because the usable span
 * depends on the jitter headroom and the jitter clamp depends on the gap.
 *
 * Pacing off (no config, or `spread_minutes: 0`) → all zeros, i.e. the exact
 * pre-pacing enqueue-everything-now behaviour.
 *
 * Exported for the unit test.
 */
export function planSeedDelays(leadIds: string[], brand: string): number[] {
  const pacing = config().forBrand(brand).agent.outreach?.pacing;
  const spreadMs = Math.max(0, (pacing?.spread_minutes ?? 0) * 60_000);
  if (spreadMs === 0 || leadIds.length === 0) return leadIds.map(() => 0);

  const minGapMs = Math.max(0, (pacing?.min_gap_seconds ?? 0) * 1000);
  const jitterMs = Math.max(0, (pacing?.jitter_seconds ?? 0) * 1000);
  const steps = Math.max(1, leadIds.length - 1);

  // Pass 1 — provisional gap from the full window, and the jitter it allows.
  let gapMs = Math.min(minGapMs, spreadMs / steps);
  let maxJitter = Math.min(jitterMs, gapMs / 2);
  // Pass 2 — re-fit the gap into the window MINUS the jitter headroom, then
  // re-clamp jitter to the (only ever smaller) gap. Shrinking both directions
  // keeps the invariant above true and keeps maxJitter <= gap/2.
  gapMs = Math.min(gapMs, Math.max(0, spreadMs - maxJitter) / steps);
  maxJitter = Math.min(maxJitter, gapMs / 2);

  return leadIds.map((id, i) => {
    const offset = maxJitter >= 1 ? fnv1a32(id) % Math.floor(maxJitter + 1) : 0;
    return Math.round(i * gapMs + offset);
  });
}

/** FNV-1a 32-bit. Mirrors gmaps-provider's rotation hash — deterministic
 *  spreading without Math.random. */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ============================================================
// Helpers
// ============================================================

/** True if the lead has at least one channel present in liveAdapters.
 *  Uses structural presence (address/number/handle), not full validation —
 *  validation can change; this check is about whether a channel EXISTS AT ALL.
 *  Email: routed through guardedEmailRecipient() so a
 *  hard-bounced/unsubscribed/globally-suppressed address doesn't count as an
 *  eligible channel. */
async function hasChannelForLiveAdapters(
  lead: LeadHydrated,
  liveAdapters: ('whatsapp' | 'instagram' | 'email')[],
): Promise<boolean> {
  const ch = (lead.channels ?? {}) as {
    whatsapp?: { number?: string };
    email?: { address?: string; unsubscribed?: boolean; verified?: boolean };
    instagram?: { handle?: string };
  };
  const live = new Set<string>(liveAdapters);
  if (live.has('email') && (await guardedEmailRecipient(ch.email, { lead_id: String(lead._id) }))) return true;
  if (live.has('whatsapp') && ch.whatsapp?.number) return true;
  if (live.has('instagram') && ch.instagram?.handle) return true;
  return false;
}
