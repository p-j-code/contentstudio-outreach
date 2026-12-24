/**
 * Discovery worker (bank-aware).
 *
 * Consumes the `discovery` queue. For each job:
 *   PHASE A (free): drain the candidate bank for (source, geo) up to max_results
 *                   and promote those to Leads. These were already paid for in a
 *                   prior run — promoting them costs nothing.
 *   PHASE B (paid): if the bank couldn't fully satisfy max_results AND the
 *                   provider is available, call the provider ONCE (the
 *                   cost is fixed regardless of how many we keep), bank EVERY
 *                   verified candidate it returns, then drain the bank again to
 *                   fill the remaining slots.
 *
 * Promoted-from-bank leads are credited to the run that ORIGINALLY found them
 * (origin_run_id / origin_strategy), not the run that drained them — so
 * cost-per-tier-A in the ranker stays honest. See db/models/discovery-candidate.ts.
 *
 * With banking disabled (config discovery.bank.enabled=false) the worker falls
 * back to the legacy behaviour: persist up to max_results from the provider and
 * discard the rest.
 */

import { Worker, type Job } from 'bullmq';
import { Types, type HydratedDocument } from 'mongoose';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import { enqueue, enqueueEnrichment, type JobPayloads } from '../queue.js';
import { Lead, type LeadDoc } from '../../db/models/lead.js';
import { DiscoveryRun } from '../../db/models/discovery-run.js';
import { config } from '../../config/loader.js';
import { env } from '../../utils/env.js';
import { notify, sendToOperatorCritical } from '../../telegram/bot.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';
import { startOfDayIST } from '../../utils/ist-time.js';

import type {
  DiscoveryProvider,
  DiscoveryQuery,
  CandidateLead,
  DiscoverySource,
} from '../../discovery/types.js';
import { mockDiscoveryProvider } from '../../discovery/mock-provider.js';
import { gmapsDiscoveryProvider } from '../../discovery/gmaps-provider.js';
import { initialReviewStatus, shouldNotifyOnPending } from '../../lead-management/review-gate.js';
import { findDuplicateLeadId, canonicalizeWebsite } from '../../discovery/dedup.js';
import { findIdentityMatch } from '../../discovery/identity.js';
import {
  bankEnabled,
  bankCandidates,
  drainBank,
  markPromoted,
  markDuplicate,
  releaseClaim,
  type ClaimedCandidate,
} from '../../discovery/candidate-bank.js';

const log = createLogger('worker:discovery');

const PROVIDERS: Record<DiscoverySource, DiscoveryProvider | undefined> = {
  mock: mockDiscoveryProvider,
  gmaps: gmapsDiscoveryProvider,
  referral: undefined,
  manual: undefined,
};

/**
 * Discovery sources that are registered AND report available()===true right now
 *. The budget allocator restricts its per-source split
 * to these so it never routes nightly spend to an unconfigured provider. Pure
 * read over PROVIDERS — safe to call from the scheduler without starting a Worker.
 */
export function availableDiscoverySources(): DiscoverySource[] {
  return (Object.keys(PROVIDERS) as DiscoverySource[]).filter(
    (s) => PROVIDERS[s]?.available() === true,
  );
}

export type IntakeCapCheck =
  | { reached: true; reason: 'daily_lead_intake_cap_reached' | 'weekly_intake_cap_reached' }
  | { reached: false };

/**
 * Sums DiscoveryRun.new_leads_created for `brand` over an IST-midnight-to-now
 * window (daily) and a trailing-7-day window (weekly), and compares against
 * `volume.daily_lead_intake_cap` / `volume.weekly_intake_cap`. Mirrors
 * cost-rungs.ts's costCapReached() convention: cap<=0 disables that cap.
 * Exported for the unit test.
 */
export async function checkIntakeCaps(brand: string): Promise<IntakeCapCheck> {
  const { daily_lead_intake_cap, weekly_intake_cap } = config().agent.volume;
  const dayStart = startOfDayIST();
  const weekStart = new Date(Date.now() - 7 * 24 * 3600_000);

  const [dayAgg, weekAgg] = await Promise.all([
    DiscoveryRun.aggregate([
      { $match: { brand, started_at: { $gte: dayStart } } },
      { $group: { _id: null, total: { $sum: '$new_leads_created' } } },
    ]),
    DiscoveryRun.aggregate([
      { $match: { brand, started_at: { $gte: weekStart } } },
      { $group: { _id: null, total: { $sum: '$new_leads_created' } } },
    ]),
  ]);

  const dayTotal: number = dayAgg[0]?.total ?? 0;
  const weekTotal: number = weekAgg[0]?.total ?? 0;

  if (daily_lead_intake_cap > 0 && dayTotal >= daily_lead_intake_cap) {
    return { reached: true, reason: 'daily_lead_intake_cap_reached' };
  }
  if (weekly_intake_cap > 0 && weekTotal >= weekly_intake_cap) {
    return { reached: true, reason: 'weekly_intake_cap_reached' };
  }
  return { reached: false };
}

export interface DiscoverySummary {
  source: DiscoverySource;
  geo: string;
  ok: boolean;
  candidates_found: number; // candidates the PROVIDER returned this run (0 if provider call skipped)
  new_leads_created: number;
  duplicates_skipped: number;
  /** How many of new_leads_created came from the bank (free) vs a fresh provider call. */
  promoted_from_bank: number;
  /** How many freshly found candidates were banked for future runs. */
  banked_for_later: number;
  new_leads_pending_review: number;
  errors: string[];
  cost_inr: number;
  verification_cost_inr?: number;
  verification_dropped?: Record<string, number>;
  verification_degraded_batches?: number;
}

export function startDiscoveryWorker(): Worker<JobPayloads['discovery']> {
  const concurrency = config().agent.concurrency.discovery ?? 1;

  const worker = new Worker<JobPayloads['discovery']>(
    'discovery',
    async (job: Job<JobPayloads['discovery']>) => {
      const { source, geo, max_results, strategy_run_id, strategy_name } = job.data;
      log.info(
        { source, geo, max_results, strategy_run_id, strategy_name, attempt: (job.attemptsMade ?? 0) + 1 },
        'Discovery job started',
      );

      const run = await DiscoveryRun.create({
        source,
        geo,
        max_results,
        job_id: job.id,
        strategy_run_id,
        strategy_name,
        started_at: new Date(),
      });

      const capCheck = await checkIntakeCaps(run.brand ?? defaultBrand());
      if (capCheck.reached) {
        const cappedSummary: DiscoverySummary = {
          source,
          geo,
          ok: true,
          candidates_found: 0,
          new_leads_created: 0,
          duplicates_skipped: 0,
          promoted_from_bank: 0,
          banked_for_later: 0,
          new_leads_pending_review: 0,
          errors: [capCheck.reason],
          cost_inr: 0,
        };
        run.ok = true;
        run.candidates_found = 0;
        run.new_leads_created = 0;
        run.error_messages = cappedSummary.errors;
        run.finished_at = new Date();
        await run.save();
        log.info({ brand: run.brand, source, geo, reason: capCheck.reason }, 'Discovery job skipped — intake cap reached');
        await notifyDiscoverySummary(cappedSummary);
        return cappedSummary;
      }

      const provider = PROVIDERS[source];
      // NOTE: we no longer early-return when the provider is unavailable — the
      // bank may still satisfy the request for free. Availability is checked
      // before the (paid) Phase B call instead.
      const summary = await executeDiscovery(
        provider,
        source,
        {
          geo: parseGeoString(geo),
          max_results,
          // Manual term pin from `/discover gmaps <geo> <max> <category…>`.
          // Undefined for the nightly cron (its payload is frozen at first
          // .add()), which is what lets gmaps-provider fall through to its
          // run-time category rotation. Without threading this the provider's
          // `query.categories?.[0]` operand was permanently dead and the
          // documented override did not exist.
          ...(job.data.categories_override?.length
            ? { categories: job.data.categories_override }
            : {}),
        },
        run._id as Types.ObjectId,
        strategy_name,
        run.brand,
      );

      run.ok = summary.ok;
      run.candidates_found = summary.candidates_found;
      run.new_leads_created = summary.new_leads_created;
      run.duplicates_skipped = summary.duplicates_skipped;
      run.cost_inr = summary.cost_inr;
      run.verification_cost_inr = summary.verification_cost_inr ?? 0;
      if (summary.verification_dropped) {
        const safeDropped = Object.fromEntries(
          Object.entries(summary.verification_dropped)
            .filter(([k]) => !k.includes('.') && !k.includes('$')),
        );
        if (Object.keys(safeDropped).length < Object.keys(summary.verification_dropped).length) {
          log.warn({ dropped: summary.verification_dropped }, 'verification_dropped contained unsafe Mongoose Map keys — filtered');
        }
        run.verification_dropped = new Map(Object.entries(safeDropped));
      }
      run.verification_degraded_batches = summary.verification_degraded_batches ?? 0;
      run.error_messages = summary.errors;
      run.finished_at = new Date();
      await run.save();

      await notifyDiscoverySummary(summary);
      return summary;
    },
    { connection: bullmqConnection(), prefix: bullmqPrefix(), concurrency },
  );

  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, source: job?.data.source, err: err.message }, 'Discovery job failed');
  });

  log.info(
    {
      concurrency,
      bank_enabled: bankEnabled(),
      registered_providers: Object.entries(PROVIDERS)
        .filter(([, p]) => p)
        .map(([k]) => k),
    },
    'Discovery worker started',
  );
  return worker;
}

// ============================================================
// Core: bank-first acquisition
// ============================================================
export async function executeDiscovery(
  provider: DiscoveryProvider | undefined,
  source: DiscoverySource,
  query: DiscoveryQuery,
  run_id: Types.ObjectId,
  strategy_name?: string,
  /** Brand scoping — threaded into the bank drain/persist and
   *  dedup/identity checks below so a candidate never dedupes/merges against
   *  another brand's Lead/Contact/bank rows. Defaults to the run's own brand
   *  (see startDiscoveryWorker) when the caller supplies it. */
  brand?: string,
): Promise<DiscoverySummary> {
  const maxResults = query.max_results ?? 10;
  const summary: DiscoverySummary = {
    source,
    geo: query.geo.area ?? query.geo.city,
    ok: false,
    candidates_found: 0,
    new_leads_created: 0,
    duplicates_skipped: 0,
    promoted_from_bank: 0,
    banked_for_later: 0,
    new_leads_pending_review: 0,
    errors: [],
    cost_inr: 0,
  };

  const useBank = bankEnabled();

  // ---- PHASE A: satisfy from the bank (free) ----
  if (useBank) {
    const claimed = await drainBank(source, query.geo, maxResults, brand);
    for (const claim of claimed) {
      await promoteClaim(claim, summary, brand);
      summary.promoted_from_bank++;
    }
  }

  let remaining = maxResults - summary.new_leads_created;

  // ---- PHASE B: call the provider only if the bank fell short ----
  if (remaining > 0 && provider) {
    if (!provider.available()) {
      // Bank under-filled and no live provider. Not an error if we got *some*
      // from the bank; only an error if we got nothing at all.
      if (summary.new_leads_created === 0) {
        summary.errors.push(`Provider ${provider.name} not configured (missing API key?)`);
      }
    } else {
      let result;
      try {
        result = await provider.discover(query);
      } catch (err) {
        summary.errors.push(`provider_threw: ${(err as Error).message}`);
        result = undefined;
      }

      if (result) {
        summary.candidates_found = result.candidates.length;
        summary.cost_inr += result.cost_inr ?? 0;
        summary.verification_cost_inr = result.verification_cost_inr;
        summary.verification_dropped = result.verification_dropped;
        summary.verification_degraded_batches = result.verification_degraded_batches;

        if (!result.ok) {
          summary.errors.push(result.error ?? 'provider_returned_not_ok');
        } else if (useBank) {
          // Bank EVERYTHING we paid for, attributed to THIS run...
          const bankRes = await bankCandidates(result.candidates, {
            origin_run_id: run_id,
            source,
            strategy_name,
            geo: query.geo,
            brand,
          });
          summary.banked_for_later = bankRes.banked;
          // ...then drain the freshly-banked to fill the remaining slots.
          const claimed = await drainBank(source, query.geo, remaining, brand);
          for (const claim of claimed) {
            await promoteClaim(claim, summary, brand);
          }
          // banked_for_later should reflect what STAYS in the bank, not what we
          // just re-drained and promoted.
          summary.banked_for_later = Math.max(
            0,
            bankRes.banked - (claimed.length),
          );
        } else {
          // Legacy path: banking off — persist up to `remaining`, discard rest.
          for (const cand of result.candidates.slice(0, remaining)) {
            const created = await persistCandidate(cand, {
              run_id,
              source: cand.source,
              strategy_name,
              brand,
            });
            tallyPersist(created, summary);
          }
        }
      }
    }
  }

  summary.ok = summary.errors.length === 0 && summary.new_leads_created >= 0;
  return summary;
}

/** Promote a bank-claimed candidate into a Lead, attributed to the run that
 *  ORIGINALLY found it. Handles the claim lifecycle. `brand` is the CURRENT
 *  run's brand — safe to reuse here because drainBank() already scoped the
 *  claim to that same brand when brand-scoping is in effect. */
async function promoteClaim(claim: ClaimedCandidate, summary: DiscoverySummary, brand?: string): Promise<void> {
  try {
    const created = await persistCandidate(claim.candidate, {
      run_id: claim.origin_run_id,
      source: (claim.origin_source as DiscoverySource) ?? claim.candidate.source,
      strategy_name: claim.origin_strategy,
      brand,
    });
    if (created) {
      await markPromoted(claim._id, created._id as Types.ObjectId);
      tallyPersist(created, summary);
    } else {
      // Became a Lead via another path since banking — retire the claim.
      await markDuplicate(claim._id);
      summary.duplicates_skipped++;
    }
  } catch (err) {
    await releaseClaim(claim._id); // return to bank for a later retry
    summary.errors.push(`promote_failed: ${(err as Error).message}`);
    log.error(
      { candidate_id: String(claim._id), err: (err as Error).message },
      'Failed to promote banked candidate',
    );
  }
}

function tallyPersist(
  created: HydratedDocument<LeadDoc> | null,
  summary: DiscoverySummary,
): void {
  if (!created) {
    summary.duplicates_skipped++;
    return;
  }
  summary.new_leads_created++;
  const reviewStatus = (created as { engagement?: { review_status?: string } }).engagement?.review_status;
  if (reviewStatus === 'pending_review') summary.new_leads_pending_review++;
  enqueueEnrichment(String(created._id)).catch((err) => {
    log.warn({ err: (err as Error).message, lead_id: String(created._id) }, 'Enrichment enqueue failed — lead stuck');
    // Routed through the resolving seam — the old `operator_chat_ids` key was
    // never defined anywhere, so this alert was dead code.
    sendToOperatorCritical(created.brand ?? defaultBrand(), `⚠️ Enrichment enqueue failed for lead ${String(created._id)} — lead may never be processed. Error: ${(err as Error).message}`).catch(() => {
      /* alert failure is non-fatal */
    });
  });
}

// ============================================================
// Persist (now with explicit attribution)
// ============================================================
interface Attribution {
  run_id?: Types.ObjectId;
  source: DiscoverySource;
  strategy_name?: string;
  /** Brand scoping — see executeDiscovery's `brand` param. */
  brand?: string;
}

async function persistCandidate(
  c: CandidateLead,
  attr: Attribution,
): Promise<HydratedDocument<LeadDoc> | null> {
  // Dedup against existing Lead identifiers AND any Contact's per-person
  // identifiers (a known person's handle must not mint a duplicate business).
  const dupId = await findDuplicateLeadId(c, attr.brand);

  if (dupId) {
    const existing = await Lead.findById(dupId);
    if (existing) {
      const meta = (existing as { source_metadata?: Record<string, unknown> }).source_metadata ?? {};
      meta.last_seen_via_discovery = new Date().toISOString();
      meta.last_seen_source = c.source;
      (existing as { source_metadata?: Record<string, unknown> }).source_metadata = meta;
      existing.markModified('source_metadata');

      const sources = (existing as { discovery_sources?: string[] }).discovery_sources ?? [];
      if (!sources.includes(c.source)) {
        sources.push(c.source);
        (existing as { discovery_sources?: string[] }).discovery_sources = sources;
        enqueueEnrichment(String(existing._id)).catch((err) => {
          log.warn({ err: (err as Error).message, lead_id: String(existing._id) }, 'Re-enqueue enrichment after multi-source touch failed — lead stuck');
          // Routed through the resolving seam — see the note on the sibling
          // alert above.
          sendToOperatorCritical(existing.brand ?? defaultBrand(), `⚠️ Enrichment enqueue failed for lead ${String(existing._id)} — lead may never be processed. Error: ${(err as Error).message}`).catch(() => {
            /* alert failure is non-fatal */
          });
        });
      }

      const attempts =
        (existing as { discovered_via_attempts?: { source: string; run_id?: Types.ObjectId; ts: Date }[] })
          .discovered_via_attempts ?? [];
      attempts.push({ source: c.source, ...(attr.run_id && { run_id: attr.run_id }), ts: new Date() });
      (existing as { discovered_via_attempts?: { source: string; run_id?: Types.ObjectId; ts: Date }[] })
        .discovered_via_attempts = attempts;

      await existing.save();
      return null;
    }
  }

  // Fuzzy second pass: same business from another source under a
  // different name/phone? Merge as another sighting instead of duplicating.
  const match = await findIdentityMatch(c, attr.brand);
  if (match) {
    const existing = await Lead.findById(match.lead_id);
    if (existing) {
      const sources = (existing as { discovery_sources?: string[] }).discovery_sources ?? [];
      if (!sources.includes(c.source)) sources.push(c.source);
      (existing as { discovery_sources?: string[] }).discovery_sources = sources;
      const meta = (existing as { source_metadata?: Record<string, unknown> }).source_metadata ?? {};
      meta.identity_merge = { from_source: c.source, score: match.score, ts: new Date().toISOString() };
      (existing as { source_metadata?: Record<string, unknown> }).source_metadata = meta;
      existing.markModified('source_metadata');
      await existing.save();
      log.info(
        { lead_id: String(existing._id), score: match.score, source: c.source },
        'Identity-merged candidate',
      );
      return null; // counted as duplicate; no new lead
    }
  }

  const channels: Record<string, unknown> = {};
  if (c.channels.whatsapp?.number) {
    channels.whatsapp = {
      number: c.channels.whatsapp.number,
      verified: c.channels.whatsapp.verified ?? false,
      opted_in: false,
    };
  }
  if (c.channels.instagram?.handle) {
    channels.instagram = {
      handle: c.channels.instagram.handle.replace(/^@/, '').toLowerCase(),
      followers: c.channels.instagram.followers,
    };
  }
  if (c.channels.email?.address) channels.email = { address: c.channels.email.address.toLowerCase() };
  if (c.channels.website) channels.website = canonicalizeWebsite(c.channels.website);

  const created = await Lead.create({
    source: c.source,
    ...(attr.brand && { brand: attr.brand }),
    discovery_sources: [c.source],
    first_discovered_via: attr.source,
    ...(attr.run_id && { first_discovery_run_id: attr.run_id }),
    ...(attr.strategy_name && { first_discovered_strategy: attr.strategy_name }),
    discovered_via_attempts: [
      { source: c.source, ...(attr.run_id && { run_id: attr.run_id }), ts: new Date() },
    ],
    business_name: c.business_name,
    owner_name: c.owner_name,
    channels,
    geo: c.geo,
    signals: c.signals ?? {},
    pipeline_stage: 'cold',
    deal_weight: 10,
    tier: 'C',
    source_metadata: c.source_metadata ?? {},
    engagement: {
      review_status: initialReviewStatus(attr.source),
      ...(initialReviewStatus(attr.source) === 'approved' && {
        reviewed_at: new Date(),
        reviewed_by: 'auto:source_whitelist',
      }),
    },
  });

  log.info(
    { lead_id: String(created._id), business: c.business_name, source: c.source, area: c.geo?.area },
    'New lead created from discovery',
  );
  return created;
}

function parseGeoString(geo: string): DiscoveryQuery['geo'] {
  const parts = geo.split('/').map((s) => s.trim());
  return { city: parts[0] ?? 'Pune', area: parts[1], state: 'Maharashtra' };
}

async function notifyDiscoverySummary(s: DiscoverySummary): Promise<void> {
  const chat = env().TELEGRAM_DEFAULT_CHAT_ID;
  if (!chat) return;

  const icon = s.ok ? '✅' : '⚠️';
  const lines = [
    `${icon} *Discovery: ${s.source} (${s.geo})*`,
    '',
    `New leads: \`${s.new_leads_created}\`  (bank: \`${s.promoted_from_bank}\`, fresh: \`${s.new_leads_created - s.promoted_from_bank}\`)`,
    `Banked for later: \`${s.banked_for_later}\``,
    `Dup-skipped: \`${s.duplicates_skipped}\``,
  ];
  if (s.candidates_found > 0) lines.push(`Found: \`${s.candidates_found}\``);
  if (s.cost_inr > 0) lines.push(`Cost: \`₹${s.cost_inr.toFixed(2)}\``);
  else lines.push(`Cost: \`₹0.00\` _(served from bank)_`);
  if (s.verification_cost_inr !== undefined) {
    const dropped = s.verification_dropped ?? {};
    const droppedStr = Object.entries(dropped)
      .filter(([, n]) => n > 0)
      .map(([r, n]) => `${r}:${n}`)
      .join(', ');
    lines.push(`Verification: \`₹${s.verification_cost_inr.toFixed(2)}\`${droppedStr ? ` · dropped {${droppedStr}}` : ''}`);
    if ((s.verification_degraded_batches ?? 0) > 0) {
      lines.push(`⚠️ Verification degraded: \`${s.verification_degraded_batches}\` batch(es) fell back to unsure — check logs`);
    }
  }
  if (s.new_leads_pending_review > 0 && shouldNotifyOnPending()) {
    lines.push('');
    lines.push(
      `👤 *${s.new_leads_pending_review} ${s.new_leads_pending_review === 1 ? 'lead' : 'leads'} pending your review* (tier A/B from auto-discovery)`,
    );
    lines.push(`Run \`/lead review\` to approve or reject.`);
  }
  if (s.errors.length > 0) {
    lines.push('', 'Errors:');
    for (const e of s.errors.slice(0, 3)) lines.push(`  • \`${e.slice(0, 150)}\``);
    if (s.errors.length > 3) lines.push(`  _... +${s.errors.length - 3} more_`);
  }
  // A zero-yield run is normally uninteresting (the bank was empty, nothing new)
  // — but a zero-yield run that SPENT MONEY is the signature of the saturation
  // failure this whole rotation exists to prevent: paying per Places request and
  // getting back only duplicates. Muting exactly that summary is how the old bug
  // stayed invisible for so long. The category rotation buys ~12 nights of
  // distinct terms, then wraps; if the wrap starts returning duplicates again,
  // THIS is the line that has to be audible. Silence only free no-ops.
  const paidForNothing = s.new_leads_created === 0 && (s.cost_inr ?? 0) > 0;
  const sent = await notify(chat, lines.join('\n'), {
    silent: s.ok && s.new_leads_created === 0 && !paidForNothing,
  });
  if (!sent) {
    log.warn({ source: s.source, geo: s.geo }, 'Discovery summary not delivered — non-fatal');
  }
}
