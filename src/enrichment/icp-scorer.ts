/**
 * ICP scoring provider.
 *
 * Computes icp_score (0–100) and tier (A/B/C/rejected) from the lead's
 * current signals + discovery provenance. Real provider — no external API
 * calls, just math.
 *
 * Positive signals (added to a baseline of 0):
 *   contactable                     +20  (≥1 working channel ⇒ minimum workable tier; reachability floor)
 *   has_website                     +15
 *   ig_active                       +15
 *   celebration_focus                    +20  (high-value custom orders)
 *   festival_campaigns              +10  (active marketing posture)
 *   estimated_store_count >= 1      +15
 *   estimated_store_count >= 3      +20  (Growth+ likely)
 *   estimated_store_count >= 7      +5   (Scale territory)
 *
 * Negative signals (deduct, mirror config.icp.signals_negative):
 *   wholesale_only_hint             -40  (wholesale shops aren't ICP for our B2C tool)
 *   online_only_hint                -25  (no physical store ⇒ no demo lifecycle fit)
 *   non_bakery_primary_hint        -30  (adjacent category, not core)
 *
 * Discovery confidence:
 *   discovery_sources.length >= 2   +5   (multi-source confirmation)
 *
 * Reputation (signals — gmaps details + LLM signal extractor):
 *   google_rating >= 4.5, google_rating_count >= 10   +10  (strong, confident rating)
 *   google_rating >= 4.0, google_rating_count >= 10   +5   (solid, confident rating)
 *   google_rating_count < 10 (any rating)             +0   (too few reviews to trust — mirrors
 *                                                            the multi-source confidence boost's
 *                                                            "don't reward thin evidence" spirit)
 *   custom_cake_specialist (celebration_focus NOT already set) +15  (close to celebration cakes, near celebration_focus-sized)
 *   custom_cake_specialist (celebration_focus already set)     +5   (small increment only — celebration_focus's
 *                                                            +20 already credited the same
 *                                                            underlying "this bakery makes celebration cakes"
 *                                                            fact; custom_cake_specialist just confirms
 *                                                            it's a stronger/exclusive claim, so it
 *                                                            does NOT stack a second full bonus)
 *
 * bread_focus_vs_cake / target_demographic are collected but deliberately NOT
 * scored — Acme targets bread-focused and cake-focused bakeries equally,
 * so this isn't an ICP-fit signal. Surfaced via `/lead show` instead.
 *
 * Score is clamped to [0, 100]. Tier mapping:
 *   80–100  →  A
 *   50–79   →  B
 *   20–49   →  C
 *   0–19    →  rejected
 *
 * Note: negative deductions can push a lead from a strong positive profile
 * down to `rejected`. That is intentional — a wholesaler with 5 stores is not
 * a better lead than a single-store celebration cake bakery.
 */

import type { EnrichmentProvider, EnrichmentResult, LeadHydrated, LeadEnrichment } from "./types.js";
import { postIcpReviewStatus, type ReviewStatus } from '../lead-management/review-gate.js';
import type { DiscoverySource } from '../discovery/types.js';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';

const log = createLogger('enrichment:icp');

/** Maximum sane store count from web-research. Caps LLM hallucinations before
 *  they propagate into scoring. The bonus tiers top out at seven stores anyway,
 *  so any value > 20 is implausible for an Indian bakery. */
const MAX_STORE_COUNT = 20;

/** Minimum review count before a Google rating is trusted for scoring — a
 *  4.9★ shop with 2 reviews isn't meaningfully more reputable than an
 *  unrated one. Mirrors the multi-source confidence boost's "thin evidence
 *  earns nothing" spirit. */
const GOOGLE_RATING_MIN_COUNT = 10;
const GOOGLE_RATING_HIGH = 4.5;
const GOOGLE_RATING_HIGH_BONUS = 10;
const GOOGLE_RATING_GOOD = 4.0;
const GOOGLE_RATING_GOOD_BONUS = 5;

/** custom_cake_specialist calibration — see header comment. Full bonus when
 *  celebration_focus isn't already credited; a small top-up (not a second full
 *  bonus) when it is, since both signals point at the same underlying fact. */
const CUSTOM_CAKE_SPECIALIST_BONUS = 15;
const CUSTOM_CAKE_SPECIALIST_STACK_BONUS = 5;

export const icpScorerProvider: EnrichmentProvider = {
  name: 'icp_scorer',

  applicable(_lead: LeadHydrated): boolean {
    // Always applicable — runs after upstream signal-gathering providers
    return true;
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const signals = lead.signals as
      | {
          has_website?: boolean;
          ig_active?: boolean;
          celebration_focus?: boolean;
          festival_campaigns?: boolean;
          estimated_store_count?: number;
          wholesale_only_hint?: boolean;
          online_only_hint?: boolean;
          non_bakery_primary_hint?: boolean;
          contactable?: boolean;
          google_rating?: number;
          google_rating_count?: number;
          custom_cake_specialist?: boolean;
        }
      | undefined;

    // Web research (when present) overrides optimistic discovery-time guesses.
    const wr = (lead.enrichment_data as {
      web_research?: {
        estimated_store_count?: number | null;
        celebration_focus?: boolean;
        festival_campaigns?: boolean;
        wholesale_only?: boolean;
        online_only?: boolean;
        is_bakery?: boolean;
      };
    } | undefined)?.web_research;
    const cv = (lead.enrichment_data as {
      channel_validation?: { phone_valid?: boolean };
    } | undefined)?.channel_validation;
    const eff = { ...(signals ?? {}) } as Record<string, unknown>;
    if (wr) {
      if (wr.estimated_store_count != null) {
        eff.estimated_store_count = Math.min(Math.max(0, wr.estimated_store_count), MAX_STORE_COUNT);
      }
      if (wr.celebration_focus) eff.celebration_focus = true;
      if (wr.festival_campaigns) eff.festival_campaigns = true;
      if (wr.wholesale_only) eff.wholesale_only_hint = true;
      if (wr.online_only) eff.online_only_hint = true;
      if (wr.is_bakery === false) eff.non_bakery_primary_hint = true;
    }

    let score = 0;
    // Reachability floor: a lead with ≥1 working contact channel (valid
    // WhatsApp/phone, live site, IG, or valid email — set by channel_validator,
    // which runs immediately before this provider) is not a dead letter. It
    // earns the minimum workable tier on its own (+20 ⇒ tier C floor), so
    // website-less but contactable bakers — the core WhatsApp-first ICP —
    // stop getting auto-rejected for simply not having been web-researched.
    // This is additive and sits BEFORE penalties: a contactable *wholesaler*
    // (+20 − 40) still clamps to rejected. Reachability ≠ fit.
    //
    // Gated on live-adapter presence for email/instagram: those sends aren't
    // dispatchable at all unless the channel is currently wired in
    // config.agent.outreach.live_adapters. Validated WhatsApp/phone is exempt
    // — WhatsApp-first is Acme's core ICP and gmaps leads
    // routinely have a phone with no email, so gating the bonus on the WA send
    // adapter being wired left them stuck at tier=rejected forever. The
    // dispatch-time skip-and-mark guard (outreach.ts hasChannelForLiveAdapters +
    // outreach_skip_reason) still fires once such a lead reaches
    // outreach seeding, cheaply, before any OutreachSequence is created — so no
    // budget is wasted, it's just seeded one extra (free) time.
    if (eff.contactable && isContactableViaLiveAdapter(lead, cv)) score += 20;
    // Positive signals
    if (eff.has_website) score += 15;
    if (eff.ig_active) score += 15;
    if (eff.celebration_focus) score += 20;
    if (eff.festival_campaigns) score += 10;
    if (((eff.estimated_store_count as number) ?? 0) >= 1) score += 15;
    if (((eff.estimated_store_count as number) ?? 0) >= 3) score += 20;
    if (((eff.estimated_store_count as number) ?? 0) >= 7) score += 5;

    // Reputation (gmaps details rating, gated on a review-count
    // confidence floor so a handful of reviews can't buy the bonus).
    const rating = eff.google_rating as number | undefined;
    const ratingCount = (eff.google_rating_count as number | undefined) ?? 0;
    if (rating !== undefined && ratingCount >= GOOGLE_RATING_MIN_COUNT) {
      if (rating >= GOOGLE_RATING_HIGH) score += GOOGLE_RATING_HIGH_BONUS;
      else if (rating >= GOOGLE_RATING_GOOD) score += GOOGLE_RATING_GOOD_BONUS;
    }

    // custom_cake_specialist (LLM signal extractor). Anti-double-count:
    // if celebration_focus already earned its +20 above, this is the same
    // underlying fact restated more strongly — only a small top-up applies.
    if (eff.custom_cake_specialist) {
      score += eff.celebration_focus ? CUSTOM_CAKE_SPECIALIST_STACK_BONUS : CUSTOM_CAKE_SPECIALIST_BONUS;
    }

    // Negative deductions — wholesale_only is the strongest disqualifier
    // because the entire product is B2C-retail-shaped (demo lifecycle,
    // celebration-cake KB, customer-facing personas).
    let penalty = 0;
    if (eff.wholesale_only_hint) penalty += 40;
    if (eff.online_only_hint) penalty += 25;
    if (eff.non_bakery_primary_hint) penalty += 30;
    score -= penalty;

    // Multi-source confidence boost — same lead surfaced from 2+ independent
    // providers is meaningfully higher-confidence than single-source.
    const sources = (lead as { discovery_sources?: string[] }).discovery_sources ?? [];
    if (sources.length >= 2) score += 5;

    score = clamp(score, 0, 100);

    let tier: 'A' | 'B' | 'C' | 'rejected';
    if (score >= 80) tier = 'A';
    else if (score >= 50) tier = 'B';
    else if (score >= 20) tier = 'C';
    else tier = 'rejected';

    log.info(
      {
        lead_id: String(lead._id),
        business: lead.business_name,
        score,
        tier,
        penalty,
        sources_count: sources.length,
      },
      'ICP scored',
    );

    // Revisit engagement.review_status now that tier is known. Manual-added
    // leads and tier-C/rejected leads typically auto-approve here; tier A/B
    // from auto-discovery stay in pending_review.
    const updates: LeadEnrichment = { icp_score: score, tier };
    const currentReview = (lead as { engagement?: { review_status?: ReviewStatus } }).engagement
      ?.review_status;
    const nextReview = postIcpReviewStatus({
      current: currentReview,
      source: lead.source as DiscoverySource,
      tier,
    });
    if (nextReview && nextReview !== currentReview) {
      updates.engagement = {
        review_status: nextReview,
        ...(nextReview === 'approved' && {
          reviewed_at: new Date(),
          reviewed_by: 'auto:icp_tier',
        }),
      };
    }

    return {
      provider: this.name,
      ok: true,
      updates,
    };
  },
};

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** True if the lead has at least one channel reachable via the currently
 *  configured live_adapters, OR a validated WhatsApp/phone number (exempt from
 *  the live-adapter gate — see call site comment). Used to gate the +20
 *  contactable ICP bonus. */
function isContactableViaLiveAdapter(
  lead: LeadHydrated,
  cv: { phone_valid?: boolean } | undefined,
): boolean {
  const liveAdapters = new Set<string>(
    (config().agent.outreach?.live_adapters as string[] | undefined) ?? ['email'],
  );
  const ch = (lead.channels ?? {}) as {
    email?: { address?: string; unsubscribed?: boolean };
    whatsapp?: { number?: string };
    instagram?: { handle?: string };
  };
  if (liveAdapters.has('email') && ch.email?.address && ch.email?.unsubscribed !== true) return true;
  if (cv?.phone_valid && ch.whatsapp?.number) return true;
  if (liveAdapters.has('whatsapp') && ch.whatsapp?.number) return true;
  if (liveAdapters.has('instagram') && ch.instagram?.handle) return true;
  return false;
}
