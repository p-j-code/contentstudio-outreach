/**
 * Health detector: the first half of
 * the signal-driven post-onboarding lifecycle,
 * `onboarding_in_progress -> activated -> healthy`.
 *
 * Signal seam (documented, not pretended):.5 wants REAL
 * Acme-product usage data (`product_api_login_events`, "first real data
 * detected via the product API or admin confirmation" for activation, "30 days x 5+
 * logins/week sustained" for healthy). The agent has no such feed today (
 * Open Q1 — default chosen: use the agent's own signals now, leave a clean seam for
 * a future product-activity webhook). Both proxies below are therefore
 * agent-internal stand-ins, not real usage data:
 *
 *   - activated: fires off the `kickoff_call` milestone appearing in
 *     `Lead.onboarding.milestones_sent` —
 *     the chosen proxy (the definition is deliberately left
 *     choice open between kickoff_call-sent and first-inbound-reply). Chosen
 *     because it reuses a ledger workflow-runner.ts already stamps
 *     deterministically with no extra Message query, and because
 *     kickoff_call is itself the workflow's "kickoff call completed"
 *     text for the `onboarding_kickoff -> onboarding_in_progress` edge one
 *     step earlier — the NEXT milestone actually being dispatched is a
 *     reasonable proxy for "the customer engaged past kickoff."
 *   - healthy: fires once `activated_at` is at least HEALTHY_THRESHOLD_DAYS
 *     (30, matching.2's "30+ days consistent usage") in the past, AND the
 *     lead is still sitting in `pipeline_stage:'activated'`. There is no
 *     at-risk audit trail yet — the CAS filter's
 *     `pipeline_stage: 'activated'` guard is the only "no at-risk history"
 *     check possible today, since any lead that has ever moved
 *     through `at_risk` would no longer be sitting in `activated` when this
 *     runs. Once there is an at_risk audit field, extend the guard
 *     here rather than re-deriving the exclusion elsewhere.
 *
 * Both transitions are single atomic CAS write sites (mirrors
 * advanceLeadToVerbalYes in src/close/negotiation-tracker.ts exactly):
 * findOneAndUpdate with the source `pipeline_stage` as a guard in the FILTER,
 * so a duplicate/replayed detector run for the same lead is a strict no-op
 * (the filter simply stops matching after the first successful write).
 *
 * Wiring into the daily sweep cron is the job — this change only
 * ships the pure/CAS building blocks, exported for direct per-lead testing.
 *
 * ── At_risk detection ────────────────────────────────────
 * Extends the same file with the `activated|healthy -> at_risk` branch, per
 * config/onboarding/workflow.yaml's `onboarding_signals` block. Two
 * independent triggers, each its own entry point (mirrors the
 * activated/healthy split above — one signal, one function):
 *
 *   - `runFrustrationDetectionForMessage`: `onboarding_signals.frustration_detection`
 *     (`method: keyword_match_plus_sentiment`). A keyword hit
 *     (`matchFrustrationKeyword`, sourced from the config's own
 *     `keyword_phrases` list) is combined with the sentiment ALREADY
 *     classified for that message — reusing `Message.sentiment.label`, the
 *     field `orchestrator.ts`'s `classifyAndPersistSentiment` fire-and-forget
 *     background job stamps via `sentiment-classifier.ts` on every inbound
 *     message. This phase deliberately does NOT invoke `classifySentiment()`
 *     a second time for the same message — that classification already
 *     happened upstream; re-running it here would double the AI spend for no
 *     new information. Tie-break rule (`frustrationSignalFires`): a keyword
 *     hit fires UNLESS the message's sentiment is classified `positive` (a
 *     frustration phrase paired with unambiguously positive sentiment reads
 *     as a false positive — sarcasm/approving reuse of a listed phrase);
 *     every other sentiment (negative/confused/neutral) or no sentiment yet
 *     classified fires. Chosen to err toward a human catching a real
 *     complaint over silently missing one — the downstream save-play draft
 *     is review-gated, so a false positive costs Alex one dismissed draft +
 *     one Telegram ping, never a wrong auto-send.
 *
 *   - `runInactivityDetectionForLead`: workflow.yaml's `daily_usage_check`
 *     wants real `product_api_login_events` (no such feed exists — same seam gap
 *     as the activation step's activation/healthy proxies, see file header above). Brief's
 *     own default for this gap: "reply cadence, meeting attendance" —
 *     AT_RISK_INACTIVITY_DAYS (14, matching the brief's own worked example
 *     "14d no activity -> at_risk" AND workflow.yaml's day_14_check
 *     `escalate_if: usage_below_at_risk_threshold`) since the most recent
 *     INBOUND message from the lead (falling back to the lead's own
 *     activated_at/healthy_since stage-entry timestamp when it has never
 *     replied since entering that stage).
 *
 * Both triggers converge on the SAME `fireAtRisk` side-effect helper: the
 * `advanceLeadToAtRisk` CAS runs FIRST, and the save-play draft + Telegram
 * alert only fire on a WINNING CAS — so a duplicate/replayed detector call
 * (same lead, either trigger, any ordering) is a strict no-op the moment the
 * lead is no longer `activated`/`healthy`, exactly mirroring
 * `advanceLeadToActivated`/`advanceLeadToHealthy`'s idempotent-replay-guard
 * discipline above. No separate "already alerted" flag needed.
 *
 * workflow.yaml's `frustration_detection.on_detect` lists five actions. Two
 * are implemented here (`telegram_alert_loud` -> `sendAtRiskTelegramAlert`
 * via `sendToOperator`, not-silent; `move_pipeline_stage_to: at_risk` -> the
 * CAS). `assign_to_founder_only` is a LOGGED flag only this phase (per the phase
 * prompt) — every operator alert already reaches Alex as the sole configured
 * chat today, so there is no routing gap in practice yet; a future phase
 * that adds multi-operator routing should read this log line's intent
 * rather than re-deriving it. `pause_auto_responses_for_lead` and
 * `log_to_at_risk_events_collection` are NOT implemented — out of scope for
 * this phase (no engagement-pause mechanism or AtRiskEvent collection exists
 * yet); left as an explicit, documented gap rather than a silent omission.
 *
 * ── Churned + recovery + the daily sweep cron ────────────
 * Closes out the detector with `activated|healthy|at_risk -> churned` and
 * `at_risk -> healthy` (recovery).2's exact transition table:
 * "at_risk → churned: explicit cancel OR 30d no activity" / "at_risk →
 * healthy: usage recovers + frustration resolved".
 *
 *   - Explicit cancel/opt-out (`runChurnDetectionForLead`'s
 *     `hasExplicitCancelSignal`): two independent checks against the lead's
 *     CURRENT state — (a) the lead's most recent inbound message matches the
 *     `cancel_my_account` KB intent via `matchKbIntent()` (the SAME pure,
 *     DB-free deterministic classifier the eval harness and orchestrator's
 *     Layer-1 KB match use — reused here rather than re-deriving a parallel
 *     keyword list, unlike the frustration-keyword trigger above which reads
 *     its own config-driven phrase list because it needs the
 *     keyword_match_plus_sentiment tie-break, not a KB routing decision); (b)
 *     a `PhoneSuppression{source:'opt_out'}` or
 *     `EmailSuppression{source:'unsubscribe_link'}` document tied to this
 *     lead's `lead_id` (both stamped by orchestrator.ts's inbound STOP/
 *     unsubscribe capture — see `suppressPhone(rawPhone,'opt_out',lead._id)`
 *     and the email-unsub webhook's `source:'unsubscribe_link'` write).
 *     Checked FIRST, ahead of recovery and the sustained-inactivity churn
 *     check, and applies across `activated`/`healthy`/`at_risk` — an explicit
 *     cancel signal always wins, matching the phase prompt's precedence rule
 *     verbatim.
 *   - Recovery (`hasRecoverySignal`): only evaluated for a lead currently
 *     `at_risk`. "Usage recovers" = at least one inbound message since
 *     `at_risk_since` (the lead re-engaged); "frustration resolved" = that
 *     latest inbound message does NOT itself re-fire the frustration
 *     tie-break rule (reuses `matchFrustrationKeyword` +
 *     `frustrationSignalFires` section above — no new rule
 *     invented). Both must hold; checked BEFORE the sustained-inactivity
 *     churn check on every pass, so a lead that both recovers AND has
 *     crossed the churn threshold in the same sweep recovers, not churns.
 *   - Sustained-inactivity churn (`isChurnEligibleBySustainedAtRisk`): fires
 *     once `at_risk_since` is at least `CHURN_SUSTAINED_AT_RISK_DAYS` (30,
 *.2's own worked number — no proxy/default choice needed here,
 *     unlike the activation and at-risk thresholds) in the past, with no explicit cancel and
 *     no recovery signal.
 *
 * All three write sites funnel through `advanceLeadToChurned` (one CAS,
 * parameterized `fromStages` — explicit cancel accepts
 * `['activated','healthy','at_risk']`, sustained-inactivity churn is
 * restricted to `['at_risk']` since it reads `at_risk_since`) and
 * `advanceLeadToRecovered` (`at_risk -> healthy`, stamps `healthy_since` —
 * deliberately the SAME field `advanceLeadToHealthy` stamps, since a
 * recovered at-risk lead re-enters the identical `healthy` state a
 * proxy-threshold transition would have produced; nothing downstream
 * distinguishes "reached healthy via 30d proxy" from "reached healthy via
 * at-risk recovery"). Both mirror every earlier CAS's guard-in-the-filter
 * idempotent-replay discipline.
 *
 * `runLifecycleDetectionForLead` is the single per-lead entry point composing
 * ALL of the churn, activation and at-risk steps in the phase prompt's mandated precedence: churn/
 * recovery detection runs FIRST (so an explicit cancel or a churn/recovery
 * verdict short-circuits the pass before any activated/healthy/at_risk check
 * even runs), then the activation step's activated/healthy check, then the at-risk step's at_risk check.
 * `runLifecycleDetectionForBrand`/`runDailyLifecycleSweep` mirror
 * `no-show-detector.ts`'s `detectNoShows`/`runNoShowSweep` two-tier shape
 * exactly (brand-scoped single sweep + a cron-body wrapper that loops brands
 * INSIDE the job). Wired to `src/jobs/scheduler.ts` as the
 * `lifecycle_detection_sweep` daily cron (07:15 IST, right after the 07:00
 * onboarding milestone sweep).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Types, type HydratedDocument } from 'mongoose';
import { parse as parseYaml } from 'yaml';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { isPhoneSuppressed, PhoneSuppression } from '../db/models/phone-suppression.js';
import { EmailSuppression } from '../db/models/email-suppression.js';
import { selectAccount } from '../engagement/account-selector.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';
import { resolveConversationId } from '../outreach/demo-reminder-runner.js';
import { sendToOperator } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/escape.js';
import { matchKbIntent } from '../conversation/kb-matcher.js';
import type { SentimentLabel } from '../conversation/sentiment-classifier.js';

const log = createLogger('onboarding:health-detector');

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_CONFIG_PATH = join(__dirname, '..', '..', 'config', 'onboarding', 'workflow.yaml');

type LeadHydrated = HydratedDocument<LeadDoc>;
type LeadStage = LeadDoc['pipeline_stage'];

/** "healthy: 30+ days consistent usage". No real usage feed exists
 *  (see file header) — the proxy is `activated_at` age, not logins. */
export const HEALTHY_THRESHOLD_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface MilestoneSentLike {
  id: string;
}

/** Proxy activation signal — see file header. Pure, no I/O. */
export function hasActivationSignal(milestonesSent: MilestoneSentLike[]): boolean {
  return milestonesSent.some((m) => m.id === 'kickoff_call');
}

/** Pure: whether `activatedAt` is old enough for the healthy proxy threshold. */
export function isHealthyEligible(activatedAt: Date | undefined, now: Date): boolean {
  if (!activatedAt) return false;
  return now.getTime() - activatedAt.getTime() >= HEALTHY_THRESHOLD_DAYS * MS_PER_DAY;
}

/**
 * THE single `onboarding_in_progress -> activated` `pipeline_stage` write
 * site. Atomic CAS: flips `onboarding_in_progress` -> `activated` and stamps
 * `activated_at` in the SAME update — or returns null when the lead is no
 * longer `onboarding_in_progress` (already activated, further along, or a
 * replayed/duplicate detector run), mirroring advanceLeadToVerbalYes /
 * advanceLeadToOnboardingInProgress's guard-in-the-filter idempotent-replay
 * discipline exactly.
 */
export async function advanceLeadToActivated(
  leadId: Types.ObjectId,
  now: Date = new Date(),
): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'onboarding_in_progress' },
    { $set: { pipeline_stage: 'activated', activated_at: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info({ lead_id: String(leadId), activated_at: now.toISOString() }, 'Lead advanced to activated (CAS)');
  } else {
    log.info(
      { lead_id: String(leadId) },
      'advanceLeadToActivated — lead not in onboarding_in_progress; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

/**
 * THE single `activated -> healthy` `pipeline_stage` write site. Atomic CAS:
 * flips `activated` -> `healthy` and stamps `healthy_since` in the SAME
 * update — or returns null when the lead is no longer `activated`, mirroring
 * advanceLeadToActivated above / advanceLeadToVerbalYes exactly.
 */
export async function advanceLeadToHealthy(
  leadId: Types.ObjectId,
  now: Date = new Date(),
): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'activated' },
    { $set: { pipeline_stage: 'healthy', healthy_since: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info({ lead_id: String(leadId), healthy_since: now.toISOString() }, 'Lead advanced to healthy (CAS)');
  } else {
    log.info(
      { lead_id: String(leadId) },
      'advanceLeadToHealthy — lead not in activated; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

export interface HealthDetectionResult {
  lead_id: string;
  transition: 'activated' | 'healthy' | 'none';
}

/**
 * Runs both transition checks for ONE already-loaded lead, applying at most
 * one CAS write per call. A freshly-activated lead only becomes
 * healthy-eligible on a LATER call (its `pipeline_stage` is `activated` only
 * after this call's own write lands) — same one-hop-per-pass discipline as
 * workflow-runner.ts's onboarding_kickoff -> onboarding_in_progress bump.
 * Never throws — an unrecognized `pipeline_stage` is simply not eligible for
 * either transition (`transition: 'none'`).
 */
export async function runHealthDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<HealthDetectionResult> {
  const leadId = lead._id as Types.ObjectId;

  if (lead.pipeline_stage === 'onboarding_in_progress') {
    const milestonesSent = (lead.onboarding?.milestones_sent ?? []) as MilestoneSentLike[];
    if (hasActivationSignal(milestonesSent)) {
      const updated = await advanceLeadToActivated(leadId, now);
      if (updated) return { lead_id: String(leadId), transition: 'activated' };
    }
    return { lead_id: String(leadId), transition: 'none' };
  }

  if (lead.pipeline_stage === 'activated') {
    if (isHealthyEligible(lead.activated_at ?? undefined, now)) {
      const updated = await advanceLeadToHealthy(leadId, now);
      if (updated) return { lead_id: String(leadId), transition: 'healthy' };
    }
    return { lead_id: String(leadId), transition: 'none' };
  }

  return { lead_id: String(leadId), transition: 'none' };
}

// ============================================================
// at_risk detection. See file header for the full design
// rationale (tie-break rule, inactivity threshold, idempotency discipline).
// ============================================================

/**.5's "usage drop" proxy — no real login-event feed exists (file
 *  header). Matches the brief's own worked example ("14d no activity ->
 *  at_risk") and workflow.yaml's day_14_check `escalate_if:
 *  usage_below_at_risk_threshold`. */
export const AT_RISK_INACTIVITY_DAYS = 14;

/** Never auto-sent — mirrors NO_SHOW_REBOOK_VARIANT_LABEL's `<domain>:<kind>`
 *  shape (no KB/AI intent backs this draft, so it stays outside the bandit's
 *  `KB:`/`AI:`/`cache:` variant-label namespace). */
export const SAVE_PLAY_VARIANT_LABEL = 'save_play:at_risk';

export type AtRiskTrigger = 'frustration_keyword' | 'inactivity';

interface OnboardingSignalsFile {
  onboarding_signals?: {
    frustration_detection?: {
      keyword_phrases?: string[];
    };
  };
}

let cachedFrustrationKeywordPhrases: string[] | null = null;

/**
 * Loads config/onboarding/workflow.yaml's
 * `onboarding_signals.frustration_detection.keyword_phrases`. Cached after
 * the first successful read (mirrors workflow-runner.ts's
 * getDefaultMilestones caching — the file doesn't change at runtime); pass a
 * `configPath` override to bypass the cache (tests only).
 */
export function getFrustrationKeywordPhrases(configPath?: string): string[] {
  if (!configPath && cachedFrustrationKeywordPhrases) return cachedFrustrationKeywordPhrases;
  const path = configPath ?? WORKFLOW_CONFIG_PATH;
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = parseYaml(raw) as OnboardingSignalsFile;
    const phrases = parsed.onboarding_signals?.frustration_detection?.keyword_phrases ?? [];
    if (!configPath) cachedFrustrationKeywordPhrases = phrases;
    return phrases;
  } catch (err) {
    log.error({ err: (err as Error).message, path }, 'Failed to load onboarding frustration keyword config');
    return [];
  }
}

/**
 * Pure: case-insensitive substring match against the configured keyword
 * list. Returns the matched phrase (for logging/audit) or undefined.
 */
export function matchFrustrationKeyword(text: string, phrases: string[] = getFrustrationKeywordPhrases()): string | undefined {
  const lower = text.toLowerCase();
  return phrases.find((phrase) => lower.includes(phrase.toLowerCase()));
}

/**
 * Pure: the `keyword_match_plus_sentiment` tie-break rule — see file header
 * for the full rationale. A keyword hit fires UNLESS the paired sentiment is
 * classified `positive`; every other sentiment (or none yet classified)
 * fires.
 */
export function frustrationSignalFires(hasKeyword: boolean, sentimentLabel?: SentimentLabel): boolean {
  if (!hasKeyword) return false;
  return sentimentLabel !== 'positive';
}

/** Pure: whether the inactivity baseline is old enough to trip the at-risk
 *  proxy. `baselineAt` undefined (no inbound reply ever recorded AND no
 *  stage-entry timestamp available — a data-integrity gap, not a real
 *  signal) never fires — there is nothing to measure elapsed time against. */
export function isInactivityAtRisk(baselineAt: Date | undefined, now: Date): boolean {
  if (!baselineAt) return false;
  return now.getTime() - baselineAt.getTime() >= AT_RISK_INACTIVITY_DAYS * MS_PER_DAY;
}

/**
 * THE single `activated|healthy -> at_risk` `pipeline_stage` write site.
 * Atomic CAS: flips either source stage to `at_risk` and stamps
 * `at_risk_since` in the SAME update — or returns null when the lead is no
 * longer `activated`/`healthy` (already at_risk, further along, or a
 * replayed/duplicate detector run), mirroring advanceLeadToActivated /
 * advanceLeadToHealthy's guard-in-the-filter idempotent-replay discipline
 * exactly.
 */
export async function advanceLeadToAtRisk(leadId: Types.ObjectId, now: Date = new Date()): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: { $in: ['activated', 'healthy'] } },
    { $set: { pipeline_stage: 'at_risk', at_risk_since: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info({ lead_id: String(leadId), at_risk_since: now.toISOString() }, 'Lead advanced to at_risk (CAS)');
  } else {
    log.info(
      { lead_id: String(leadId) },
      'advanceLeadToAtRisk — lead not in activated/healthy; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

/**
 * Suppression-aware channel pick for the save-play draft — byte-for-byte the
 * same WhatsApp-first/email-fallback logic as no-show-detector.ts's
 * resolveRebookChannel / workflow-runner.ts's resolveOnboardingChannel (this
 * draft is review-gated too, so the same "reasonable channel for the
 * operator to review" bar applies).
 */
async function resolveAtRiskChannel(lead: LeadHydrated): Promise<{ channel: string; account_id: Types.ObjectId } | null> {
  const brand = lead.brand ?? defaultBrand();
  const phone = lead.channels?.whatsapp?.number;
  if (phone && !(await isPhoneSuppressed(phone))) {
    const acct = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel: 'whatsapp', brand });
    if (acct) return { channel: 'whatsapp', account_id: acct.account._id as Types.ObjectId };
  }

  const recipient = await guardedEmailRecipient(lead.channels?.email, { lead_id: String(lead._id) });
  if (recipient) {
    const acct = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel: 'email', brand });
    if (acct) return { channel: 'email', account_id: acct.account._id as Types.ObjectId };
  }

  return null;
}

function savePlayCopy(trigger: AtRiskTrigger): string {
  if (trigger === 'frustration_keyword') {
    return (
      "Hi! Just checking in — sounds like you might be running into some friction with Acme. " +
      "Want to jump on a quick call so we can sort it out together?"
    );
  }
  return (
    "Hi! Haven't heard from you in a bit — just want to make sure everything's going smoothly with Acme. " +
    'Anything we can help with?'
  );
}

interface SavePlayDraftResult {
  message_id?: string;
  reason?: 'no_channel_available';
}

/**
 * Creates the review-gated save-play Message — mirrors no-show-detector.ts's
 * offerRebook / workflow-runner.ts's milestone dispatch: approval hardcoded
 * `review`, NEVER auto-sent (an at-risk save is exactly the kind of
 * money/relationship-touching action the NFR reserves for operator
 * approval).
 */
async function createSavePlayDraft(lead: LeadHydrated, trigger: AtRiskTrigger, now: Date): Promise<SavePlayDraftResult> {
  const leadId = String(lead._id);
  const dest = await resolveAtRiskChannel(lead);
  if (!dest) {
    log.warn({ lead_id: leadId, trigger }, 'At-risk: no channel available to offer a save-play draft');
    return { reason: 'no_channel_available' };
  }

  const brand = lead.brand ?? defaultBrand();
  const conversationId = await resolveConversationId(lead._id as Types.ObjectId, dest.channel, now, brand);
  const body = savePlayCopy(trigger);

  const draft = await Message.create({
    conversation_id: conversationId,
    lead_id: lead._id,
    account_id: dest.account_id,
    brand,
    channel: dest.channel,
    direction: 'outbound',
    body,
    source: 'manual',
    variant_label: SAVE_PLAY_VARIANT_LABEL,
    approval: { mode: 'review', status: 'pending', original_draft: body },
  });

  log.info(
    { lead_id: leadId, message_id: String(draft._id), trigger },
    'At-risk detected — save-play draft created, routed to review (no auto-send path)',
  );

  return { message_id: String(draft._id) };
}

/**
 * workflow.yaml's `frustration_detection.on_detect: telegram_alert_loud` —
 * routed through the ONE operator-notification seam (sendToOperator ->
 * notify(), brand-tagged, not silent). Returns notify()'s boolean so a
 * failed send is visible in the detection result without throwing.
 */
async function sendAtRiskTelegramAlert(lead: LeadHydrated, trigger: AtRiskTrigger): Promise<boolean> {
  const brand = lead.brand ?? defaultBrand();
  const triggerLabel =
    trigger === 'frustration_keyword'
      ? 'frustration keyword detected in an inbound message'
      : `no reply/engagement for ${AT_RISK_INACTIVITY_DAYS}+ days`;
  const message =
    `⚠️ At-risk: *${escapeMarkdownLegacy(String(lead.business_name))}* moved to at_risk (${triggerLabel}). ` +
    'A save-play draft is waiting for review.';
  return sendToOperator(brand, message, { silent: false });
}

export interface AtRiskDetectionResult {
  lead_id: string;
  transition: 'at_risk' | 'none';
  trigger?: AtRiskTrigger;
  save_play_message_id?: string;
  telegram_alert_sent?: boolean;
}

/**
 * Shared side-effect path for BOTH triggers: CAS first, side effects only on
 * a winning CAS — see file header "idempotency discipline". A duplicate call
 * (same lead, same or different trigger) after the first winning call is a
 * strict no-op: the CAS filter no longer matches, so `transition: 'none'` is
 * returned with no second save-play draft and no second Telegram alert.
 */
async function fireAtRisk(lead: LeadHydrated, trigger: AtRiskTrigger, now: Date): Promise<AtRiskDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  const updated = await advanceLeadToAtRisk(leadId, now);
  if (!updated) return { lead_id: String(leadId), transition: 'none' };

  const savePlay = await createSavePlayDraft(updated, trigger, now);
  const alertSent = await sendAtRiskTelegramAlert(updated, trigger);

  // workflow.yaml's on_detect also lists assign_to_founder_only — logged flag
  // only this phase (see file header); no dedicated routing exists yet.
  log.info(
    {
      lead_id: String(leadId),
      trigger,
      save_play_message_id: savePlay.message_id,
      telegram_alert_sent: alertSent,
      assign_to_founder_only: true,
    },
    'Lead advanced to at_risk (CAS) — save-play drafted + operator alerted',
  );

  return {
    lead_id: String(leadId),
    transition: 'at_risk',
    trigger,
    save_play_message_id: savePlay.message_id,
    telegram_alert_sent: alertSent,
  };
}

/** The subset of a Message the frustration check needs. */
export interface FrustrationCheckMessageLike {
  body: string;
  sentiment?: { label?: string | null } | null;
}

/**
 * Trigger (a) — a specific inbound Message checked against
 * `matchFrustrationKeyword` + `frustrationSignalFires` (reusing the
 * message's ALREADY-classified `sentiment.label` — see file header; never
 * re-invokes the sentiment classifier). No-ops for a lead outside
 * `activated`/`healthy`, or a message with no keyword hit, or a keyword hit
 * that doesn't clear the tie-break rule.
 */
export async function runFrustrationDetectionForMessage(
  lead: LeadHydrated,
  message: FrustrationCheckMessageLike,
  now: Date = new Date(),
): Promise<AtRiskDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'activated' && lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const matchedPhrase = matchFrustrationKeyword(message.body);
  if (!matchedPhrase) return { lead_id: String(leadId), transition: 'none' };

  const sentimentLabel = (message.sentiment?.label ?? undefined) as SentimentLabel | undefined;
  if (!frustrationSignalFires(true, sentimentLabel)) {
    return { lead_id: String(leadId), transition: 'none' };
  }

  return fireAtRisk(lead, 'frustration_keyword', now);
}

/**
 * Trigger (b) — the inactivity proxy (distinct I/O path from the keyword
 * trigger above: no message body inspection at all). Baseline = the most
 * recent inbound Message's timestamp, falling back to the lead's own
 * stage-entry timestamp (`activated_at`/`healthy_since`) when it has never
 * replied since entering that stage.
 */
export async function runInactivityDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<AtRiskDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'activated' && lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const lastInbound = await Message.findOne({ lead_id: leadId, direction: 'inbound' })
    .sort({ createdAt: -1 })
    .lean();
  const stageEntryAt = lead.pipeline_stage === 'activated' ? lead.activated_at : lead.healthy_since;
  const baselineAt = lastInbound?.createdAt ?? stageEntryAt ?? undefined;

  if (!isInactivityAtRisk(baselineAt, now)) {
    return { lead_id: String(leadId), transition: 'none' };
  }

  return fireAtRisk(lead, 'inactivity', now);
}

/**
 * Convenience composition of both triggers for ONE already-loaded lead —
 * checks the most recent inbound message for a frustration signal first,
 * then falls through to the inactivity proxy. Exported for the
 * future cron wiring (mirrors runHealthDetectionForLead's own "exported for
 * direct per-lead testing" role for); not wired to any scheduler by this
 * phase.
 */
export async function runAtRiskDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<AtRiskDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'activated' && lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const lastInbound = await Message.findOne({ lead_id: leadId, direction: 'inbound' })
    .sort({ createdAt: -1 })
    .lean();

  if (lastInbound) {
    const frustrationResult = await runFrustrationDetectionForMessage(
      lead,
      { body: lastInbound.body, sentiment: lastInbound.sentiment },
      now,
    );
    if (frustrationResult.transition === 'at_risk') return frustrationResult;
  }

  return runInactivityDetectionForLead(lead, now);
}

// ============================================================
// churned + recovery detection, and the composed daily
// sweep. See file header for the full design rationale (precedence order,
// threshold source, idempotency discipline).
// ============================================================

/**.2's own worked number for "at_risk → churned": "explicit cancel OR
 *  30d no activity" — no proxy/default choice needed, unlike the activation and at-risk
 *  thresholds (which had no spec-given number to anchor to). */
export const CHURN_SUSTAINED_AT_RISK_DAYS = 30;

/** The KB intent that always means "explicit cancel" — see kb.
 *  config/kb/intents/cancel_my_account.yaml: "CRITICAL — churn risk signal.
 *  Always escalates to Alex. Never auto-respond with the cancellation flow." */
export const CANCEL_ACCOUNT_INTENT_KEY = 'cancel_my_account';

export type ChurnTrigger = 'cancel_intent' | 'opt_out' | 'sustained_at_risk';

/** Pure: whether `atRiskSince` is old enough to trip the sustained-inactivity
 *  churn threshold. `undefined` never fires — nothing to measure elapsed time
 *  against (mirrors isInactivityAtRisk/isHealthyEligible's undefined guard). */
export function isChurnEligibleBySustainedAtRisk(atRiskSince: Date | undefined, now: Date): boolean {
  if (!atRiskSince) return false;
  return now.getTime() - atRiskSince.getTime() >= CHURN_SUSTAINED_AT_RISK_DAYS * MS_PER_DAY;
}

export interface ExplicitCancelSignal {
  trigger: Extract<ChurnTrigger, 'cancel_intent' | 'opt_out'>;
}

/**
 * Explicit cancel/opt-out check — see file header for the two independent
 * sub-checks. Read-only; no side effects. Checks only the lead's MOST RECENT
 * inbound message for the KB intent hit (same "most recent message"
 * convenience scope `runAtRiskDetectionForLead` already uses for the
 * frustration trigger) — a daily sweep, not a per-message hook, so this is a
 * batch convenience, not a live intent-classification path.
 */
export async function hasExplicitCancelSignal(lead: LeadHydrated): Promise<ExplicitCancelSignal | null> {
  const leadId = lead._id as Types.ObjectId;
  const brand = lead.brand ?? defaultBrand();

  const lastInbound = await Message.findOne({ lead_id: leadId, direction: 'inbound' })
    .sort({ createdAt: -1 })
    .lean();
  if (lastInbound) {
    const kbHit = matchKbIntent(lastInbound.body, brand);
    if (kbHit?.intent_key === CANCEL_ACCOUNT_INTENT_KEY) return { trigger: 'cancel_intent' };
  }

  if (await PhoneSuppression.exists({ lead_id: leadId, source: 'opt_out' })) {
    return { trigger: 'opt_out' };
  }
  if (await EmailSuppression.exists({ lead_id: leadId, source: 'unsubscribe_link' })) {
    return { trigger: 'opt_out' };
  }

  return null;
}

/**
 * Recovery check ("usage recovers + frustration resolved") — only
 * meaningful for a lead currently `at_risk`. Read-only; no side effects.
 * "Usage recovers": at least one inbound message since `at_risk_since`.
 * "Frustration resolved": that latest inbound message does NOT itself re-fire
 * the SAME keyword_match_plus_sentiment tie-break rule the frustration
 * trigger uses (at-risk section above) — no separate recovery rule invented.
 */
export async function hasRecoverySignal(lead: LeadHydrated): Promise<boolean> {
  const atRiskSince = lead.at_risk_since ?? undefined;
  if (!atRiskSince) return false;

  const leadId = lead._id as Types.ObjectId;
  const lastInboundSinceAtRisk = await Message.findOne({
    lead_id: leadId,
    direction: 'inbound',
    createdAt: { $gte: atRiskSince },
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!lastInboundSinceAtRisk) return false; // no re-engagement at all — usage hasn't recovered

  const matchedPhrase = matchFrustrationKeyword(lastInboundSinceAtRisk.body);
  const sentimentLabel = (lastInboundSinceAtRisk.sentiment?.label ?? undefined) as SentimentLabel | undefined;
  if (matchedPhrase && frustrationSignalFires(true, sentimentLabel)) return false; // frustration not resolved

  return true;
}

/**
 * THE single `activated|healthy|at_risk -> churned` `pipeline_stage` write
 * site. Atomic CAS: flips a source stage in `fromStages` to `churned` and
 * stamps `churned_at` in the SAME update — or returns null when the lead is
 * no longer in one of `fromStages` (already churned, further along, or a
 * replayed/duplicate detector run), mirroring every earlier CAS in this file's
 * guard-in-the-filter idempotent-replay discipline exactly. `fromStages`
 * defaults to the three stages an explicit cancel/opt-out signal can fire
 * from; the sustained-inactivity churn path narrows it to `['at_risk']` (the
 * only stage `at_risk_since` — the field the threshold check reads — is
 * meaningful on).
 */
export async function advanceLeadToChurned(
  leadId: Types.ObjectId,
  now: Date = new Date(),
  fromStages: LeadStage[] = ['activated', 'healthy', 'at_risk'],
): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: { $in: fromStages } },
    { $set: { pipeline_stage: 'churned', churned_at: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info({ lead_id: String(leadId), churned_at: now.toISOString() }, 'Lead advanced to churned (CAS)');
  } else {
    log.info(
      { lead_id: String(leadId), from_stages: fromStages },
      'advanceLeadToChurned — lead not in an eligible stage; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

/**
 * THE single `at_risk -> healthy` (recovery) `pipeline_stage` write site.
 * Atomic CAS: flips `at_risk` -> `healthy` and stamps `healthy_since` in the
 * SAME update — deliberately the SAME field `advanceLeadToHealthy` stamps
 * (see file header) — or returns null when the lead is no longer `at_risk`,
 * mirroring every earlier CAS's guard-in-the-filter idempotent-replay
 * discipline exactly.
 */
export async function advanceLeadToRecovered(
  leadId: Types.ObjectId,
  now: Date = new Date(),
): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'at_risk' },
    { $set: { pipeline_stage: 'healthy', healthy_since: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info({ lead_id: String(leadId), healthy_since: now.toISOString() }, 'At-risk lead recovered to healthy (CAS)');
  } else {
    log.info(
      { lead_id: String(leadId) },
      'advanceLeadToRecovered — lead not in at_risk; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

/**
 * Operator alert for a churn transition — losing a customer is exactly the
 * kind of outcome the sole-operator alerting discipline established by
 * `sendAtRiskTelegramAlert` above exists for. Not silent (mirrors the at-risk
 * alert). No alert on recovery — good news, no urgency, and the phase's
 * acceptance criteria don't call for one.
 */
async function sendChurnTelegramAlert(lead: LeadHydrated, trigger: ChurnTrigger): Promise<boolean> {
  const brand = lead.brand ?? defaultBrand();
  const triggerLabel =
    trigger === 'sustained_at_risk'
      ? `at_risk for ${CHURN_SUSTAINED_AT_RISK_DAYS}+ days with no recovery signal`
      : trigger === 'opt_out'
        ? 'an explicit opt-out/suppression event'
        : `a ${CANCEL_ACCOUNT_INTENT_KEY} intent match on their latest message`;
  const message = `🔴 Churned: *${escapeMarkdownLegacy(String(lead.business_name))}* moved to churned (${triggerLabel}).`;
  return sendToOperator(brand, message, { silent: false });
}

export interface ChurnDetectionResult {
  lead_id: string;
  transition: 'churned' | 'healthy' | 'none';
  trigger?: ChurnTrigger;
  telegram_alert_sent?: boolean;
}

/**
 * Shared side-effect path for the churn write — CAS first, alert only on a
 * winning CAS, mirroring `fireAtRisk`'s idempotency discipline.
 */
async function fireChurn(
  lead: LeadHydrated,
  trigger: ChurnTrigger,
  now: Date,
  fromStages?: LeadStage[],
): Promise<ChurnDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  const updated = await advanceLeadToChurned(leadId, now, fromStages);
  if (!updated) return { lead_id: String(leadId), transition: 'none' };

  const alertSent = await sendChurnTelegramAlert(updated, trigger);
  log.info(
    { lead_id: String(leadId), trigger, telegram_alert_sent: alertSent },
    'Lead advanced to churned (CAS) — operator alerted',
  );

  return { lead_id: String(leadId), transition: 'churned', trigger, telegram_alert_sent: alertSent };
}

/**
 * THE single `activated|healthy|at_risk -> {churned|healthy}` entry point for
 * ONE already-loaded lead. Precedence, per the phase prompt (see file header):
 *   1. Explicit cancel/opt-out — checked first, across all three applicable
 *      stages; always wins over everything else below.
 *   2. Recovery — only reachable when the lead is `at_risk` and step 1 found
 *      nothing; a cleared signal recovers BEFORE the churn-threshold check
 *      below ever runs.
 *   3. Sustained-inactivity churn — only reached when the lead is `at_risk`,
 *      step 1 found nothing, and step 2 did not recover it.
 * A lead outside `[activated, healthy, at_risk]` is not eligible for any of
 * this and returns `none` immediately (mirrors runHealthDetectionForLead's
 * "unrecognized stage -> none" discipline).
 */
export async function runChurnDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<ChurnDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'activated' && lead.pipeline_stage !== 'healthy' && lead.pipeline_stage !== 'at_risk') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const cancelSignal = await hasExplicitCancelSignal(lead);
  if (cancelSignal) {
    return fireChurn(lead, cancelSignal.trigger, now);
  }

  if (lead.pipeline_stage !== 'at_risk') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  if (await hasRecoverySignal(lead)) {
    const updated = await advanceLeadToRecovered(leadId, now);
    if (updated) return { lead_id: String(leadId), transition: 'healthy' };
    return { lead_id: String(leadId), transition: 'none' };
  }

  if (isChurnEligibleBySustainedAtRisk(lead.at_risk_since ?? undefined, now)) {
    return fireChurn(lead, 'sustained_at_risk', now, ['at_risk']);
  }

  return { lead_id: String(leadId), transition: 'none' };
}

export interface LifecycleDetectionResult {
  lead_id: string;
  transition: 'activated' | 'healthy' | 'at_risk' | 'churned' | 'none';
  trigger?: AtRiskTrigger | ChurnTrigger;
}

/** Every pipeline_stage this file's detectors read/write. Sweep queries scope
 *  to exactly this set. */
export const LIFECYCLE_SWEEP_STAGES = ['onboarding_in_progress', 'activated', 'healthy', 'at_risk'] as const;

/**
 * THE single per-lead composition of the activation step (activated/healthy) + the at-risk step (at_risk)
 * + the churn step (churned/recovery), in the phase prompt's mandated precedence —
 * churn/recovery detection runs FIRST (so an explicit cancel or a
 * churn/recovery verdict short-circuits the pass before any activated/
 * healthy/at_risk check even runs for this lead this pass), then the activation step's
 * activated/healthy check, then the at-risk step's at_risk check. At most one transition
 * per call, exactly like `runHealthDetectionForLead`'s own one-hop-per-pass
 * discipline — a lead that both activates AND becomes healthy-eligible only
 * completes the second hop on a LATER sweep call.
 */
export async function runLifecycleDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<LifecycleDetectionResult> {
  const leadId = String(lead._id);

  const churnResult = await runChurnDetectionForLead(lead, now);
  if (churnResult.transition !== 'none') {
    return { lead_id: leadId, transition: churnResult.transition, trigger: churnResult.trigger };
  }

  const healthResult = await runHealthDetectionForLead(lead, now);
  if (healthResult.transition !== 'none') {
    return { lead_id: leadId, transition: healthResult.transition };
  }

  const atRiskResult = await runAtRiskDetectionForLead(lead, now);
  if (atRiskResult.transition !== 'none') {
    return { lead_id: leadId, transition: atRiskResult.transition, trigger: atRiskResult.trigger };
  }

  return { lead_id: leadId, transition: 'none' };
}

export interface LifecycleSweepBrandSummary {
  brand: string;
  checked: number;
  activated: number;
  healthy: number;
  at_risk: number;
  churned: number;
  results: LifecycleDetectionResult[];
}

/**
 * Brand-scoped lifecycle sweep — one call over every `LIFECYCLE_SWEEP_STAGES`
 * lead in `brand`, running `runLifecycleDetectionForLead` per lead. Mirrors
 * `detectNoShows`/`sweepOnboardingMilestonesForBrand`'s brand-scoped single-
 * sweep shape exactly.
 */
export async function runLifecycleDetectionForBrand(
  brand: string,
  opts?: { now?: Date },
): Promise<LifecycleSweepBrandSummary> {
  const now = opts?.now ?? new Date();
  const filter = withBrand(brand, { pipeline_stage: { $in: LIFECYCLE_SWEEP_STAGES } });
  const leads = await Lead.find(filter);

  const results: LifecycleDetectionResult[] = [];
  let activated = 0;
  let healthy = 0;
  let atRisk = 0;
  let churned = 0;

  for (const lead of leads) {
    const result = await runLifecycleDetectionForLead(lead, now);
    results.push(result);
    if (result.transition === 'activated') activated++;
    else if (result.transition === 'healthy') healthy++;
    else if (result.transition === 'at_risk') atRisk++;
    else if (result.transition === 'churned') churned++;
  }

  return { brand, checked: leads.length, activated, healthy, at_risk: atRisk, churned, results };
}

export interface LifecycleSweepSummary {
  checked: number;
  activated: number;
  healthy: number;
  at_risk: number;
  churned: number;
  per_brand: LifecycleSweepBrandSummary[];
}

/**
 * Cron BODY (daily, scheduler.ts) — loops brands INSIDE the job so a brand
 * added to the registry is picked up on the next tick with no cron
 * re-registration, mirroring `runNoShowSweep`/`sweepOnboardingMilestones`'s
 * discipline exactly. Brand set = enumerateBrands(dataDrivenBrands): registry
 * brands ∪ defaultBrand() ∪ Lead.distinct('brand', over LIFECYCLE_SWEEP_STAGES)
 * (lossless — a lead on a brand not yet in the registry is still swept).
 */
export async function runDailyLifecycleSweep(opts?: { now?: Date }): Promise<LifecycleSweepSummary> {
  const now = opts?.now ?? new Date();
  const dataDrivenRaw = await Lead.distinct('brand', { pipeline_stage: { $in: LIFECYCLE_SWEEP_STAGES } });
  const dataDrivenBrands = dataDrivenRaw.filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  const perBrand: LifecycleSweepBrandSummary[] = [];
  let checked = 0;
  let activated = 0;
  let healthy = 0;
  let atRisk = 0;
  let churned = 0;

  for (const brand of brands) {
    const summary = await runLifecycleDetectionForBrand(brand, { now });
    perBrand.push(summary);
    checked += summary.checked;
    activated += summary.activated;
    healthy += summary.healthy;
    atRisk += summary.at_risk;
    churned += summary.churned;
  }

  log.info(
    { brands: perBrand.length, checked, activated, healthy, at_risk: atRisk, churned },
    'Lifecycle detection sweep complete (per-brand)',
  );
  return { checked, activated, healthy, at_risk: atRisk, churned, per_brand: perBrand };
}
