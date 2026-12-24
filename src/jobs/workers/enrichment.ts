/**
 * Enrichment worker.
 *
 * Consumes jobs from the `enrichment` queue. Each job carries a lead_id;
 * worker iterates registered enrichment providers, merges their outputs,
 * and persists the updated Lead.
 *
 * Provider order:
 *   1. mock_enrichment         (only in mock mode — fills plausible data)
 *   2. lead_profile_from_web   (deep web research — fills signals icp_scorer consumes)
 *   3. lead_profile_from_ig    (IG bio/caption signals, The design)
 *   4. lead_profile_from_website (signals parsed from the website, The design)
 *   5. lead_profile_from_gmaps_details (Places details — verified geo/website/rating)
 *   6. llm_signal_extractor    (cheap Gemini Flash pass over raw text gathered above)
 *   7. channel_validator       (validates contact channels before scoring/outreach)
 *   8. icp_scorer              (always last — uses upstream signals to compute score+tier)
 *
 * Merge policy: providers don't overwrite existing non-empty fields.
 * Manual edits (notes_manual) and existing real data are preserved.
 */

import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { Lead } from '../../db/models/lead.js';
import { config } from '../../config/loader.js';
import { createLogger } from '../../utils/logger.js';

import type { EnrichmentProvider, LeadEnrichment } from '../../enrichment/types.js';
import { mockEnrichmentProvider } from '../../enrichment/mock-provider.js';
import { webResearchProvider } from '../../enrichment/web-research-provider.js';
import { websiteProfileEnricherProvider } from '../../enrichment/lead-profile-from-website.js';
import { gmapsDetailsEnricherProvider } from '../../enrichment/lead-profile-from-gmaps-details.js';
import { llmSignalExtractorProvider } from '../../enrichment/llm-signal-extractor.js';
import { channelValidatorProvider } from '../../enrichment/channel-validator.js';
import { icpScorerProvider } from '../../enrichment/icp-scorer.js';

const log = createLogger('worker:enrichment');

/** Provider registry — order matters. Earlier providers feed later ones (e.g. ICP needs signals first) */
const PROVIDERS: EnrichmentProvider[] = [
  mockEnrichmentProvider,
  webResearchProvider, // deep research — fills signals the scorer consumes
  websiteProfileEnricherProvider, // signals parsed from the website — after web research, before channel validation
  gmapsDetailsEnricherProvider, // Places details — verified geo/website/rating, only for gmaps-sourced leads
  llmSignalExtractorProvider, // cheap Gemini Flash pass over the raw text the providers above gathered
  channelValidatorProvider, // validate contact channels before scoring/outreach
  icpScorerProvider, // always last
];

export function startEnrichmentWorker(): Worker<JobPayloads['enrichment']> {
  const concurrency = config().agent.concurrency.enrichment ?? 2;

  const worker = new Worker<JobPayloads['enrichment']>(
    'enrichment',
    async (job: Job<JobPayloads['enrichment']>) => {
      const { lead_id } = job.data;
      log.info({ lead_id, attempt: (job.attemptsMade ?? 0) + 1 }, 'Enrichment started');

      let lead = await Lead.findById(lead_id);
      if (!lead) {
        log.warn({ lead_id }, 'Lead not found — skipping');
        return { ok: false, reason: 'lead_not_found' };
      }

      const providerResults: Array<{ provider: string; ok: boolean; error?: string }> = [];
      const merged: LeadEnrichment = {};

      for (const provider of PROVIDERS) {
        if (!provider.applicable(lead)) {
          providerResults.push({ provider: provider.name, ok: true, error: 'not_applicable' });
          continue;
        }

        try {
          const result = await provider.enrich(lead);
          providerResults.push({ provider: provider.name, ok: result.ok, error: result.error });

          if (result.ok && result.updates) {
            // Re-load lead so later providers see earlier providers' merged state
            mergeIntoLead(lead, result.updates);
            mergeInto(merged, result.updates);
          }

          if (result.stop) {
            log.info({ lead_id, provider: provider.name }, 'Provider requested early stop');
            break;
          }
        } catch (err) {
          log.error(
            { lead_id, provider: provider.name, err: (err as Error).message },
            'Provider threw — continuing with next provider',
          );
          providerResults.push({ provider: provider.name, ok: false, error: (err as Error).message });
        }
      }

      // Provenance — record WHICH providers actually contributed to this lead.
      //
      // Previously providerResults was logged and returned as the job result and
      // nothing else: no field on the document recorded that a provider ran. That
      // made mock contamination unrecoverable in practice. `mock_enrichment`
      // derives has_website / ig_active / celebration_focus / festival_campaigns /
      // estimated_store_count from a SHA-256 of the lead _id, the merge is
      // fill-if-missing so a later real run can never overwrite an occupied slot,
      // and those signals set icp_score and tier. The documented remedy is
      // "delete the affected leads" — but with no provenance you could not even
      // FIND them, only guess by age or by source:'mock' (which misses real gmaps
      // leads enriched while AI_PROVIDER_MODE=mock was stale in the env).
      //
      // Written on the already-Mixed `enrichment_data`, so no message-fanout-style
      // schema change. `mock_used` is the queryable flag the cleanup needs:
      //   db.leads.find({ 'enrichment_data.provenance.mock_used': true })
      const ed = (lead.enrichment_data ?? {}) as Record<string, unknown>;
      ed.provenance = buildEnrichmentProvenance(
        providerResults,
        ed.provenance as EnrichmentProvenance | undefined,
      );
      lead.enrichment_data = ed as typeof lead.enrichment_data;
      lead.markModified('enrichment_data');

      // Persist any changes. Provenance is written on EVERY run, including runs
      // that merged nothing — "every provider declined" is itself the fact an
      // operator needs when a lead never reaches outreach.
      if (Object.keys(merged).length > 0) {
        lead.markModified('signals');
        lead.markModified('channels');
        lead.markModified('geo');
        await lead.save();
        log.info(
          {
            lead_id,
            business: lead.business_name,
            tier: lead.tier,
            icp_score: lead.icp_score,
            providers: providerResults.map((r) => `${r.provider}:${r.ok ? '✓' : '✗'}`),
          },
          'Enrichment complete',
        );
      } else {
        // Still persist — provenance was set above and this branch is exactly the
        // case an operator most needs it for: a lead nothing could enrich.
        await lead.save();
        log.info({ lead_id, providers: providerResults }, 'No enrichment updates applied');
      }

      return {
        ok: true,
        provider_results: providerResults,
      };
    },
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency,
    },
  );

  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, lead_id: job?.data.lead_id, err: err.message }, 'Enrichment job failed');
  });

  log.info({ concurrency, providers: PROVIDERS.map((p) => p.name) }, 'Enrichment worker started');
  return worker;
}

// ============================================================
// Provenance — which providers actually touched this lead
// ============================================================
export interface EnrichmentProvenance {
  last_run_at: Date;
  providers: Array<{ name: string; ok: boolean; error?: string }>;
  /** True once `mock_enrichment` has ever contributed to this lead. */
  mock_used: boolean;
}

/**
 * Build the provenance record written to `enrichment_data.provenance`.
 *
 * `mock_used` is STICKY on purpose. `mock_enrichment` derives has_website,
 * ig_active, celebration_focus, festival_campaigns and estimated_store_count from a
 * SHA-256 of the lead `_id`, and `mergeIntoLead` is fill-if-missing — so once a
 * hash-derived value occupies a signal slot, no later run with real API keys can
 * replace it. A subsequent clean run must therefore NOT clear the flag: the
 * lead's signals stay permanently suspect, and the documented remedy is deletion,
 * not re-enrichment. Without this flag those leads were unfindable — `source`
 * still reads `gmaps` for a real lead enriched while a stale
 * `AI_PROVIDER_MODE=mock` was in the env.
 *
 * Cleanup query:
 *   db.leads.find({ 'enrichment_data.provenance.mock_used': true })
 *
 * Exported for the unit test.
 */
export function buildEnrichmentProvenance(
  providerResults: Array<{ provider: string; ok: boolean; error?: string }>,
  prior: EnrichmentProvenance | undefined,
): EnrichmentProvenance {
  // `not_applicable` is recorded as ok:true but means the provider declined to
  // run — it contributed nothing and must not set mock_used.
  const contributed = providerResults.filter((r) => r.ok && r.error !== 'not_applicable');
  return {
    last_run_at: new Date(),
    providers: providerResults.map((r) => ({ name: r.provider, ok: r.ok, error: r.error })),
    mock_used:
      prior?.mock_used === true || contributed.some((r) => r.provider === 'mock_enrichment'),
  };
}

// ============================================================
// Merge helpers — never overwrite non-empty existing fields
// ============================================================
// Exported (not just internal) so tests can exercise the merge behavior
// directly against fake lead objects without spinning up Mongo/BullMQ.
export function mergeIntoLead(lead: import('../../enrichment/types.js').LeadHydrated, u: LeadEnrichment): void {
  if (!lead) return;

  if (u.business_name && (!lead.business_name || lead.business_name.startsWith('Unknown'))) {
    lead.business_name = u.business_name;
  }
  if (u.owner_name && !lead.owner_name) lead.owner_name = u.owner_name;

  if (u.geo) {
    const geo = (lead.geo ?? {}) as { city?: string; area?: string; state?: string; lat?: number; lng?: number };
    if (u.geo.city && !geo.city) geo.city = u.geo.city;
    if (u.geo.area && !geo.area) geo.area = u.geo.area;
    if (u.geo.state && !geo.state) geo.state = u.geo.state;
    if (u.geo.lat !== undefined && geo.lat === undefined) geo.lat = u.geo.lat;
    if (u.geo.lng !== undefined && geo.lng === undefined) geo.lng = u.geo.lng;
    lead.geo = geo as typeof lead.geo;
  }

  if (u.signals) {
    const s = (lead.signals ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(u.signals)) {
      if (s[k] === undefined || s[k] === null) s[k] = v;
    }
    lead.signals = s as typeof lead.signals;
  }

  if (u.channels) {
    const ch = (lead.channels ?? {}) as Record<string, unknown>;
    if (u.channels.website && !ch.website) ch.website = u.channels.website;
    if (u.channels.whatsapp) {
      const wa = (ch.whatsapp ?? {}) as Record<string, unknown>;
      if (u.channels.whatsapp.number && !wa.number) wa.number = u.channels.whatsapp.number;
      if (u.channels.whatsapp.verified !== undefined && wa.verified === undefined)
        wa.verified = u.channels.whatsapp.verified;
      if (u.channels.whatsapp.opted_in !== undefined && wa.opted_in === undefined)
        wa.opted_in = u.channels.whatsapp.opted_in;
      ch.whatsapp = wa;
    }
    if (u.channels.email) {
      const em = (ch.email ?? {}) as Record<string, unknown>;
      if (u.channels.email.address && !em.address) em.address = u.channels.email.address;
      if (u.channels.email.verified !== undefined && em.verified === undefined)
        em.verified = u.channels.email.verified;
      ch.email = em;
    }
    if (u.channels.instagram) {
      const ig = (ch.instagram ?? {}) as Record<string, unknown>;
      if (u.channels.instagram.handle && !ig.handle) ig.handle = u.channels.instagram.handle;
      if (u.channels.instagram.followers !== undefined && !ig.followers)
        ig.followers = u.channels.instagram.followers;
      if (u.channels.instagram.last_post_date && !ig.last_post_date)
        ig.last_post_date = u.channels.instagram.last_post_date;
      ch.instagram = ig;
    }
    lead.channels = ch as typeof lead.channels;
  }

  // ICP score and tier are computed values — always overwrite
  if (u.icp_score !== undefined) lead.icp_score = u.icp_score;
  if (u.tier !== undefined) lead.tier = u.tier;

  // Engagement review fields — overwrite when set (ICP scorer is authoritative
  // for auto-driven transitions; operator approvals are written directly via
  // the review-button handler, not through this enrichment path).
  if (u.engagement) {
    const eng = (lead.engagement ?? {}) as Record<string, unknown>;
    if (u.engagement.review_status !== undefined) eng.review_status = u.engagement.review_status;
    if (u.engagement.reviewed_at !== undefined) eng.reviewed_at = u.engagement.reviewed_at;
    if (u.engagement.reviewed_by !== undefined) eng.reviewed_by = u.engagement.reviewed_by;
    lead.engagement = eng as typeof lead.engagement;
    lead.markModified('engagement');
  }

  // Free-form provider data (e.g. web_research, channel_validation). Namespaced
  // top-level merge so providers don't clobber each other's keys. (Previously
  // dropped entirely — providers returning enrichment_data had it ignored.)
  if (u.enrichment_data) {
    const ed = (lead.enrichment_data ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(u.enrichment_data)) ed[k] = v;
    lead.enrichment_data = ed as typeof lead.enrichment_data;
    lead.markModified('enrichment_data');
  }
}

function mergeInto(target: LeadEnrichment, u: LeadEnrichment): void {
  Object.assign(target, u);
}
