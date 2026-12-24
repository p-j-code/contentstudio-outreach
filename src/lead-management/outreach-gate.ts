/**
 * Outreach-readiness gate.
 *
 * The lead review gate (review-gate.ts) decides "may we contact this at all?".
 * This decides "is this lead actually WORTH contacting yet?" — i.e. has the
 * discovery+enrichment pipeline produced enough to make first-touch effective.
 *
 * A lead is outreach-ready when it has ALL of (configurable):
 *   - tier in the allowed set (default A, B),
 *   - a validated, contactable channel (from channel_validator, #3),
 *   - web research present (so outreach can personalize), and
 *   - at least one detected pain to open on.
 *
 * Pure + side-effect free — the (future) first-touch worker calls this before
 * drafting, and `/lead ready` lists what's ready. Returns the reasons it's NOT
 * ready so the operator can see what's missing.
 */

import { config } from '../config/loader.js';
import { isReviewEnabled } from './review-gate.js';
import { agentControlledClause, readOutreachControl } from '../manual/ownership-state.js';
import type { LeadHydrated } from '../enrichment/types.js';

export interface OutreachReadiness {
  ready: boolean;
  missing: string[];
  tier?: string;
}

interface ReadinessCfg {
  enabled: boolean;
  allowed_tiers: string[];
  require_contactable: boolean;
  require_research: boolean;
  require_pains: boolean;
  research_exempt_if_unresearchable: boolean;
}

function cfg(): ReadinessCfg {
  const c = config().agent.outreach_readiness ?? {};
  return {
    enabled: c.enabled !== false,
    allowed_tiers: c.allowed_tiers ?? ['A', 'B'],
    require_contactable: c.require_contactable !== false,
    require_research: c.require_research !== false,
    require_pains: c.require_pains === true, // default OFF (pains are nice-to-have)
    research_exempt_if_unresearchable: c.research_exempt_if_unresearchable === true, // default OFF
  };
}

export function outreachReadiness(lead: LeadHydrated): OutreachReadiness {
  const c = cfg();
  const tier = (lead as { tier?: string }).tier;
  if (!c.enabled) return { ready: true, missing: [], tier };

  const missing: string[] = [];

  // The operator has taken this lead over (or deliberately paused it). This is
  // checked FIRST and independently of the review gate's on/off switch: a
  // takeover is a direct human instruction about one specific lead, and it must
  // hold regardless of how the automated gates happen to be configured.
  const control = readOutreachControl(lead as Parameters<typeof readOutreachControl>[0]);
  if (control.mode !== 'agent') {
    missing.push(
      control.mode === 'manual'
        ? `handled manually${control.owner ? ` by ${control.owner}` : ''}`
        : 'outreach paused on this lead',
    );
  }

  if (!tier || !c.allowed_tiers.includes(tier)) missing.push(`tier ${tier ?? '?'} not in [${c.allowed_tiers.join(',')}]`);

  // A suppressed lead must never be marked outreach-ready regardless of tier or
  // research completeness.
  if ((lead as { pipeline_stage?: string }).pipeline_stage === 'do_not_contact') {
    missing.push('pipeline_stage=do_not_contact');
  }

  // Config-mismatch skip: lead was flagged by the outreach engine because it has
  // no channel matching the currently configured live_adapters.
  const skipReason = (lead as { outreach_skip_reason?: string }).outreach_skip_reason;
  if (skipReason) missing.push(`outreach_skip_reason=${skipReason}`);

  const emailUnsubscribed =
    (lead.channels as { email?: { unsubscribed?: boolean } } | undefined)?.email?.unsubscribed;
  if (emailUnsubscribed === true) {
    missing.push('channels.email.unsubscribed=true');
  }

  // Review gate must not have rejected it. A rejection is an operator decision
  // and is honoured whether or not the gate is currently switched on.
  const review = (lead as { engagement?: { review_status?: string } }).engagement?.review_status;
  if (review === 'rejected') missing.push('review_status=rejected');
  // `pending_review` blocks ONLY while the review gate is actually enabled.
  //
  // This used to be unconditional, which quietly broke the documented escape
  // hatch: setting `engagement_review.enabled: false` stops NEW leads being
  // marked pending (postIcpReviewStatus), but every lead already stamped
  // `pending_review` stayed blocked here forever, with no code path anywhere
  // that rewrites the field. Turning the gate off released nothing — the whole
  // existing tier-A/B backlog was stranded permanently.
  if (review === 'pending_review' && isReviewEnabled()) missing.push('awaiting review approval');

  if (c.require_contactable) {
    if (!isContactable(lead)) missing.push('no validated contactable channel');
  }

  if (c.require_research) {
    const wr = (lead.enrichment_data as { web_research?: unknown } | undefined)?.web_research;
    // Waive for leads that are contactable but have nothing to research
    // (no website + no IG) — research can never run for them, so requiring it
    // would pin them out of outreach forever despite a valid WhatsApp.
    const exempt =
      c.research_exempt_if_unresearchable && isContactable(lead) && !hasResearchableSurface(lead);
    if (!wr && !exempt) missing.push('no web research');
  }

  if (c.require_pains) {
    const pains = (lead.signals as { detected_pains?: unknown[] } | undefined)?.detected_pains;
    if (!Array.isArray(pains) || pains.length === 0) missing.push('no detected pains');
  }

  return { ready: missing.length === 0, missing, tier };
}

/** Mongo filter approximating outreach-ready leads, for `/lead ready` listing.
 *  (Coarser than outreachReadiness() — apply the precise check in memory after.) */
export function outreachReadyQuery(): Record<string, unknown> {
  const c = cfg();
  // Statuses this query refuses. `rejected` always; `pending_review` only while
  // the review gate is on — mirroring outreachReadiness() exactly, so the coarse
  // query can never exclude a lead the precise in-memory check would allow.
  //
  // Excluding `pending_review` is what stops the seed burning work forever: the
  // query used to return tier-A/B leads awaiting review, so `outreach_seed`
  // enqueued a first_touch for every one of them every weekday at 09:30 and
  // handleFirstTouch rejected each with `not_ready` / 'awaiting review
  // approval'. Same leads, same doomed jobs, every day, with nothing draining
  // the review queue. They are surfaced by the daily review reminder
  // (lead-management/review-reminder.ts) and `/lead review` instead.
  const blockedStatuses = isReviewEnabled() ? ['rejected', 'pending_review'] : ['rejected'];
  const q: Record<string, unknown> = {
    deleted_at: null,
    tier: { $in: c.allowed_tiers },
    'engagement.review_status': { $nin: blockedStatuses },
    pipeline_stage: { $ne: 'do_not_contact' },         // never re-queue suppressed leads
    'channels.email.unsubscribed': { $ne: true },       // never re-queue email-unsubscribed leads
    outreach_skip_reason: { $exists: false },           // never re-queue leads skipped for config mismatch
    // Never seed a lead the operator holds. Mirrors the outreachReadiness()
    // check above so the coarse query and the precise one agree; without it the
    // seeder would enqueue a first_touch every weekday for every manually-held
    // lead and handleFirstTouch would reject each one — the exact doomed-job
    // loop the pending_review exclusion above was added to stop.
    ...agentControlledClause(),
  };
  // When the exemption is on, unresearched-but-contactable leads can qualify,
  // so don't hard-exclude missing research at the query layer — the precise
  // in-memory outreachReadiness() filters the researchable-but-unresearched ones.
  if (c.require_research && !c.research_exempt_if_unresearchable) {
    q['enrichment_data.web_research'] = { $exists: true };
  }
  return q;
}

// ============================================================
// Helpers
// ============================================================
function isContactable(lead: LeadHydrated): boolean {
  const sig = (lead.signals as { contactable?: boolean } | undefined)?.contactable;
  const cv = (lead.enrichment_data as { channel_validation?: { contactable?: boolean } } | undefined)
    ?.channel_validation?.contactable;
  return Boolean(sig || cv);
}

/** True if there is anything for web-research to actually research (a website or
 *  an IG handle). Phone/WhatsApp-only leads have no researchable surface. */
function hasResearchableSurface(lead: LeadHydrated): boolean {
  const ch = (lead.channels ?? {}) as { website?: string; instagram?: { handle?: string } };
  const hasWebsite = typeof ch.website === 'string' && ch.website.length > 0;
  const hasIg = Boolean(ch.instagram?.handle);
  return hasWebsite || hasIg;
}
