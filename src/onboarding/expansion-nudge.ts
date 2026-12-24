/**
 * Expansion-ready detector: the
 * `healthy -> expansion_ready` signal-driven transition.
 *
 * config/onboarding/workflow.yaml's `onboarding_signals.expansion_signals`
 * lists FOUR signals. This phase implements the two the agent can observe with
 * data it actually has TODAY; the other two are a documented seam, not a
 * fabricated proxy (mirrors health-detector.ts's activated/healthy proxy
 * discipline — see that file's header for the precedent this follows):
 *
 *   - `asks_about_new_module` (`detection: kb_intent_match[any_new_module_query]`):
 *     the agent has no dedicated "ask about a module we don't have" KB intent yet
 *     (config/kb/intents/_TODO_ONBOARDING_INTENTS.md lists `upgrade_my_plan`
 *     as still-unwritten). The closest EXISTING intent that is genuinely "a
 *     lead asking about a module" is `feature_question`
 *     (config/kb/intents/feature_question.yaml — triggers include "what
 *     modules", "konse modules", "how does inventory", etc; description:
 *     "Lead asks how a specific module/capability works"). Reused here via
 *     the SAME `matchKbIntent()` deterministic, DB-free classifier
 *     health-detector.ts's `hasExplicitCancelSignal` already uses for its own
 *     KB-intent-driven transition — no parallel keyword list invented. A
 *     future phase that writes a dedicated `upgrade_my_plan`/
 *     `asks_about_new_module`-specific KB intent should point
 *     `NEW_MODULE_SIGNAL_KB_INTENT_KEY` at it instead of re-deriving this
 *     choice.
 *   - `business_growth_mentioned` (`detection:
 *     planner_detected_signals.business_growth`): the planner's
 *     `detected_signals_positive` free-string array (planner-schema.ts) is
 *     the real, already-existing signal source — but nothing in the
 *     codebase persists that array onto the Lead or Message today (grepped:
 *     `applyLeadStateUpdate` in orchestrator.ts merges `detected_pains` into
 *     `lead.signals` but never touches `detected_signals_positive`/
 *     `_negative` — proposal-generator.ts optimistically reads
 *     `lead.signals.detected_signals_positive` but nothing ever writes it, a
 *     pre-existing gap this phase does not attempt to close, since
 *     orchestrator.ts/message.ts are outside this phase's scope). So
 *     `runBusinessGrowthSignalDetectionForLead` below takes the planner's
 *     `detected_signals_positive` array as an explicit parameter — the SAME
 *     "exported for direct per-lead testing, not wired to any live hook by
 *     this change" discipline health-detector.ts's activation functions used before
 *     the sweep job wired them into a sweep. Wiring this into orchestrator.ts
 *     (call it right after `planTurn()` returns, fire-and-forget style, for
 *     a `healthy`-stage lead) is a clean future seam, not done here.
 *
 * The two NOT implemented this phase — left as an explicit, documented gap
 * per the phase prompt's own instruction not to fabricate a proxy:
 *
 *   - `same_module_heavy_use_3_months` (`detection: product_module_usage_metrics`)
 *   - `additional_staff_added_to_product` (`detection: product_api_user_count_increase`)
 *
 * Both need a REAL Acme-product usage feed (the product module-usage metrics /
 * the product user-count API) that does not exist anywhere in this codebase — the
 * same "no real usage feed" seam gap health-detector.ts's file header
 * documents for the activated/healthy proxies. `UNIMPLEMENTED_EXPANSION_SIGNALS`
 * below names them so a future phase (and this file's own test) can grep for
 * "is this actually wired yet" rather than re-deriving the exclusion list.
 *
 * `advanceLeadToExpansionReady` is THE single `healthy -> expansion_ready`
 * `pipeline_stage` write site — atomic CAS, guard-in-the-filter idempotent
 * replay discipline, byte-for-byte the same shape as
 * `advanceLeadToHealthy`/`advanceLeadToAtRisk`/`advanceLeadToChurned` in
 * health-detector.ts.
 *
 * ── Upgrade-nudge message generation ─────────────────────
 * Extends this file with `createExpansionNudgeDraft`, called immediately
 * after EITHER trigger above wins its CAS (see `fireExpansionReady`): drafts
 * a price-guarded, review-gated upgrade-nudge `Message` and stamps
 * `Lead.expansion.nudge_sent_at` so a lead is never nudged twice. KB intent
 * resolution mirrors workflow-runner.ts's `draftMilestoneMessage` missing-
 * KB-intent rule exactly: workflow.yaml names
 * `upsell_module_heavy_use` (same_module_heavy_use_3_months — one of the
 * UNIMPLEMENTED_EXPANSION_SIGNALS above, so this key never actually resolves
 * a lookup via the triggers this phase fires from) and
 * `upsell_responding_to_module_interest` (asks_about_new_module — the trigger
 * this phase DOES implement); neither file exists yet under
 * config/kb/intents/, so `draftExpansionNudgeMessage` always falls through to
 * a planner-generated draft today via `aiClient().call({task:
 * 'expansion_nudge_draft'})` — never throws, matches the "missing-KB-intent
 * falls back to planner copy" acceptance criterion directly. Once either KB
 * file is written, `getIntent()` picks it up with zero code changes here.
 * `business_growth_mentioned`'s own workflow.yaml entry names no `kb_intent`
 * at all (its `action` is `queue_check_in`, not `queue_upsell_conversation`)
 * — `kbIntentKeyForNudge` below documents that this phase always resolves the
 * SAME candidate key (`upsell_responding_to_module_interest`) regardless of
 * which trigger fired, since that is the only expansion-nudge-shaped KB
 * intent name config actually assigns to an implemented signal.
 */

import type { HydratedDocument, Types } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { isPhoneSuppressed } from '../db/models/phone-suppression.js';
import { selectAccount } from '../engagement/account-selector.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';
import { resolveConversationId } from '../outreach/demo-reminder-runner.js';
import { matchKbIntent, getIntent } from '../conversation/kb-matcher.js';
import { runPriceGuard } from '../conversation/price-guard.js';
import { aiClient } from '../conversation/ai-client.js';
import { sendApprovalCard } from '../conversation/orchestrator.js';
import type { ChannelKind } from '../engagement/types.js';

const log = createLogger('onboarding:expansion-nudge');

type LeadHydrated = HydratedDocument<LeadDoc>;

/** See file header — the closest EXISTING KB intent to workflow.yaml's
 *  `asks_about_new_module` signal. Not a dedicated intent; a documented
 *  best-available proxy. */
export const NEW_MODULE_SIGNAL_KB_INTENT_KEY = 'feature_question';

/** workflow.yaml's `expansion_signals` entries this phase does NOT implement
 *  — no real usage-metrics feed exists for either. See file header. Exported
 *  so a grep/test can assert no caller references a usage-metrics detection
 *  path for these. */
export const UNIMPLEMENTED_EXPANSION_SIGNALS = [
  'same_module_heavy_use_3_months',
  'additional_staff_added_to_product',
] as const;

/** workflow.yaml's `expansion_signals[].kb_intent` names for the upgrade
 *  nudge. Neither resolves to a config/kb/intents/ file yet
 *  — see file header's missing-KB-intent discussion. */
export const MODULE_HEAVY_USE_KB_INTENT_KEY = 'upsell_module_heavy_use';
export const NEW_MODULE_INTEREST_KB_INTENT_KEY = 'upsell_responding_to_module_interest';

/** The candidate KB intent key for an upgrade-nudge draft, given which
 *  trigger fired `expansion_ready`. Both currently-implemented triggers
 *  resolve to the SAME key — see file header ("business_growth_mentioned's
 *  own workflow.yaml entry names no kb_intent"). */
export function kbIntentKeyForNudge(
  _trigger?: ExpansionDetectionResult['trigger'],
): string {
  return NEW_MODULE_INTEREST_KB_INTENT_KEY;
}

/** The subset of a Message the new-module-signal check needs. */
export interface NewModuleSignalMessageLike {
  body: string;
}

/**
 * Pure-ish (delegates to the DB-free `matchKbIntent`): whether an inbound
 * message body matches the `asks_about_new_module` proxy intent.
 */
export function hasNewModuleSignal(body: string, brand = defaultBrand()): boolean {
  const hit = matchKbIntent(body, brand);
  return hit?.intent_key === NEW_MODULE_SIGNAL_KB_INTENT_KEY;
}

/**
 * Pure: whether a planner `detected_signals_positive` entry means
 * "business growth mentioned" — case/separator-insensitive substring match
 * on "business" + "growth" both appearing (tolerates `business_growth`,
 * `business-growth`, `Business Growth Mentioned`, etc. — the planner has no
 * fixed signal-string vocabulary, per planner-schema.ts's bare
 * `z.array(z.string())`).
 */
export function isBusinessGrowthSignal(signal: string): boolean {
  const lower = signal.toLowerCase();
  return lower.includes('business') && lower.includes('growth');
}

/**
 * THE single `healthy -> expansion_ready` `pipeline_stage` write site.
 * Atomic CAS: flips `healthy` -> `expansion_ready` and stamps
 * `expansion_ready_at` in the SAME update — or returns null when the lead is
 * no longer `healthy` (already expansion_ready, moved to at_risk/churned, or
 * a replayed/duplicate detector run), mirroring
 * health-detector.ts's `advanceLeadToHealthy`/`advanceLeadToAtRisk`/
 * `advanceLeadToChurned` guard-in-the-filter idempotent-replay discipline
 * exactly.
 */
export async function advanceLeadToExpansionReady(
  leadId: Types.ObjectId,
  now: Date = new Date(),
): Promise<LeadHydrated | null> {
  const updated = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'healthy' },
    { $set: { pipeline_stage: 'expansion_ready', expansion_ready_at: now } },
    { returnDocument: 'after' },
  );
  if (updated) {
    log.info(
      { lead_id: String(leadId), expansion_ready_at: now.toISOString() },
      'Lead advanced to expansion_ready (CAS)',
    );
  } else {
    log.info(
      { lead_id: String(leadId) },
      'advanceLeadToExpansionReady — lead not in healthy; no-op (idempotent replay guard)',
    );
  }
  return updated;
}

// ============================================================
// upgrade-nudge message generation.
// ============================================================

/** WhatsApp-first, email-fallback channel pick — byte-for-byte the same
 *  pattern as health-detector.ts's `resolveAtRiskChannel` / workflow-runner.ts's
 *  `resolveOnboardingChannel` (each file owns its own copy; no shared export
 *  exists to reuse). The upgrade nudge is always approval:review, so (as with
 *  those two) picking a reasonable channel for the operator to inspect is
 *  enough — the compliance bar an AUTO-sent touch needs doesn't apply here. */
async function resolveExpansionNudgeChannel(
  lead: LeadHydrated,
): Promise<{ channel: string; account_id: Types.ObjectId } | null> {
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

/** {{placeholder}} interpolation — mirrors workflow-runner.ts's
 *  renderTemplate (unresolved keys left as literal `{{key}}` text; this draft
 *  is always approval:review, an operator inspects/fills the rest). */
function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
}

function leadFirstName(lead: LeadHydrated): string {
  const ownerName = (lead as unknown as { owner_name?: string }).owner_name;
  if (ownerName) return ownerName.split(/\s+/)[0]!;
  return lead.business_name ?? 'there';
}

export interface ExpansionNudgeDraft {
  body: string;
  variant_label: string;
  source: 'kb' | 'ai';
  kb_intent_key: string;
}

/**
 * Drafts the upgrade-nudge body: the resolved candidate KB intent
 * (channel-filtered, first compatible variant) when it resolves to a loaded
 * config/kb/intents/ file, else a planner-generated fallback — the SAME
 * missing-KB-intent rule workflow-runner.ts's `draftMilestoneMessage`
 * established. NEVER throws.
 */
export async function draftExpansionNudgeMessage(
  lead: LeadHydrated,
  channel: string,
  brand: string,
  trigger?: ExpansionDetectionResult['trigger'],
): Promise<ExpansionNudgeDraft> {
  const kbIntentKey = kbIntentKeyForNudge(trigger);
  const intent = getIntent(kbIntentKey, brand);
  if (intent) {
    const compatible = intent.variants.filter((v) => {
      if (!v.channel_constraints || v.channel_constraints.length === 0) return true;
      return v.channel_constraints.includes('any') || v.channel_constraints.includes(channel);
    });
    const variant = compatible[0];
    if (variant) {
      const vars: Record<string, string> = {
        first_name: leadFirstName(lead),
        business_name: lead.business_name ?? 'your business',
      };
      return {
        body: renderTemplate(variant.copy_template, vars),
        variant_label: `KB:${kbIntentKey}/${variant.variant_letter}`,
        source: 'kb',
        kb_intent_key: kbIntentKey,
      };
    }
    log.warn({ kb_intent: kbIntentKey, channel }, 'Expansion nudge KB intent found but no channel-compatible variant — falling back to planner');
  } else {
    log.warn({ kb_intent: kbIntentKey }, 'Expansion nudge kb_intent not found in loaded KB — falling back to planner');
  }

  // Fallback: planner-generated free-form draft. Never throws — aiClient()'s
  // mock branch (AI_PROVIDER_MODE=mock, the dev/test default) always returns a
  // usable `text` for 'expansion_nudge_draft' via mockExpansionNudgeDraftOutput.
  const result = await aiClient().call({
    task: 'expansion_nudge_draft',
    brand,
    system:
      'You are drafting a short upgrade-nudge message for an existing, healthy Acme customer ' +
      '(B2B SaaS for Indian bakeries) who has shown a signal they might want more of the ' +
      'product (asked about a module they don\'t have, or mentioned business growth). Write a warm, ' +
      'concise, founder-voice message (Hinglish is fine) inviting them to a quick conversation about ' +
      'upgrading. Never invent or quote a specific price — let the follow-up conversation cover pricing.',
    user: `Business: ${lead.business_name ?? 'the customer'}\nChannel: ${channel}`,
    lead_id: String(lead._id),
    max_tokens: 400,
    temperature: 0.4,
  });

  return {
    body: result.text ?? `Hi! Noticed you might be ready for more from Acme — want to chat about upgrading?`,
    variant_label: `AI:${kbIntentKey}`,
    source: 'ai',
    kb_intent_key: kbIntentKey,
  };
}

export interface CreateExpansionNudgeResult {
  ok: boolean;
  reason?: 'already_nudged' | 'not_expansion_ready' | 'no_channel_available';
  lead_id: string;
  message_id?: string;
  variant_label?: string;
  kb_intent_used?: string;
  price_mismatches?: string[];
  /** Whether the upgrade-nudge approval card actually reached the operator's
   *  Telegram — false when the card send failed (draft still
   *  exists and is reachable via `/draft pending`). Undefined when `ok:false`. */
  card_sent?: boolean;
}

/** The 'upgrade_nudge' stage key from config/approval_matrix.yaml — rendered
 *  on the approval card so the operator sees the same stage label /draft would. */
const UPGRADE_NUDGE_APPROVAL_STAGE = 'upgrade_nudge';

/**
 * Drafts + persists the review-gated, price-guarded upgrade-nudge `Message`
 * for an `expansion_ready` lead, then sends the operator-facing approval card
 * (reuses orchestrator.ts's `sendApprovalCard`, the SAME
 * build-and-send path an inbound-reply draft uses).
 *
 * Claim and send are deliberately split into two fields: `Lead.expansion.
 * nudge_claimed_at` is claimed FIRST (`findOneAndUpdate` with
 * `pipeline_stage:'expansion_ready'` + `'expansion.nudge_claimed_at':
 * {$exists:false}` as guards in the FILTER, `now` set in the SAME update) —
 * the ONLY guard preventing a second draft for the same lead. Deliberately
 * does NOT trust the passed-in `lead` doc's `pipeline_stage`/`expansion`
 * fields for that decision (a caller passing the same stale in-memory doc
 * twice — the exact shape of a naive repeated detection/dispatch call — must
 * still only ever produce one Message); the claimed, freshly-returned doc is
 * used for every subsequent read (channel resolution, business_name, brand).
 * `Lead.expansion.nudge_sent_at` is stamped SEPARATELY, only once
 * `sendApprovalCard` reports the card actually reached Telegram — never at
 * claim/draft time, so `nudge_sent_at` means "the operator was notified",
 * not "we decided to process this lead".
 *
 * Mirrors createProposalDraft's "no auto-send path by construction"
 * discipline: approval.mode is hardcoded to 'review' regardless of
 * config/approval_matrix.yaml's `upgrade_nudge` entry (an upgrade ask closes
 * revenue — same NFR as proposal_share/discount_offer). One accepted
 * tradeoff: if channel resolution fails AFTER the claim succeeds, or the card
 * send fails, the claim slot is already spent — no cron/sweep re-attempts
 * this phase, so `no_channel_available`/an unset `nudge_sent_at` is a
 * terminal, not a retryable, outcome today (the Message draft itself remains
 * reachable via `/draft pending` as a manual fallback).
 */
export async function createExpansionNudgeDraft(
  lead: LeadHydrated,
  now: Date = new Date(),
  trigger?: ExpansionDetectionResult['trigger'],
): Promise<CreateExpansionNudgeResult> {
  const leadId = lead._id as Types.ObjectId;

  const claimed = await Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'expansion_ready', 'expansion.nudge_claimed_at': { $exists: false } },
    { $set: { 'expansion.nudge_claimed_at': now } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    const current = await Lead.findById(leadId).select('pipeline_stage').lean();
    const reason = current?.pipeline_stage !== 'expansion_ready' ? 'not_expansion_ready' : 'already_nudged';
    log.info(
      { lead_id: String(leadId), reason },
      'createExpansionNudgeDraft — claim failed; no-op (idempotent replay guard)',
    );
    return { ok: false, reason, lead_id: String(leadId) };
  }

  const brand = claimed.brand ?? defaultBrand();
  const dest = await resolveExpansionNudgeChannel(claimed);
  if (!dest) {
    log.warn({ lead_id: String(leadId) }, 'Expansion nudge: no channel available');
    return { ok: false, reason: 'no_channel_available', lead_id: String(leadId) };
  }

  const draft = await draftExpansionNudgeMessage(claimed, dest.channel, brand, trigger);
  const price_mismatches = runPriceGuard(draft.body, brand);
  if (price_mismatches.length > 0) {
    log.warn(
      { lead_id: String(leadId), mismatches: price_mismatches },
      'Expansion nudge price-guard flagged — already review-only, no auto-send path regardless',
    );
  }

  const conversationId = await resolveConversationId(leadId, dest.channel, now, brand);

  const message = await Message.create({
    conversation_id: conversationId,
    lead_id: leadId,
    account_id: dest.account_id,
    brand,
    channel: dest.channel,
    direction: 'outbound',
    body: draft.body,
    source: draft.source === 'kb' ? 'kb' : 'ai',
    variant_label: draft.variant_label,
    approval: { mode: 'review', status: 'pending', original_draft: draft.body },
    hallucination_flags: price_mismatches.length,
    ...(price_mismatches.length > 0 && {
      hallucination_check: { checked_at: now, price_mismatches },
    }),
  });

  log.info(
    { lead_id: String(leadId), message_id: String(message._id), variant_label: draft.variant_label },
    'Expansion-ready upgrade nudge drafted (review-gated, no auto-send path)',
  );

  // Surface the draft to the operator — previously nothing
  // ever notified the operator of a pending nudge short of running `/draft
  // pending` manually. `nudge_sent_at` is stamped ONLY on a confirmed send.
  const cardSent = await sendApprovalCard(String(message._id), UPGRADE_NUDGE_APPROVAL_STAGE, {
    lead: claimed,
    account_id: dest.account_id,
    variant_label: draft.variant_label,
    body: draft.body,
    channel: dest.channel as ChannelKind,
  });
  if (cardSent) {
    await Lead.updateOne({ _id: leadId }, { $set: { 'expansion.nudge_sent_at': now } });
  } else {
    log.warn(
      { lead_id: String(leadId), message_id: String(message._id) },
      'Expansion nudge: approval card send failed — draft still exists, nudge_sent_at left unset',
    );
  }

  return {
    ok: true,
    lead_id: String(leadId),
    message_id: String(message._id),
    variant_label: draft.variant_label,
    kb_intent_used: draft.kb_intent_key,
    price_mismatches,
    card_sent: cardSent,
  };
}

export interface ExpansionDetectionResult {
  lead_id: string;
  transition: 'expansion_ready' | 'none';
  trigger?: 'asks_about_new_module' | 'business_growth_mentioned';
  nudge_message_id?: string;
}

/**
 * Shared side-effect path for BOTH triggers: CAS first, upgrade-nudge draft
 * only on a winning CAS — mirrors health-detector.ts's `fireAtRisk` (CAS
 * first, save-play draft + Telegram alert only on a winning CAS) exactly. A
 * failed CAS (lead no longer `healthy`) never touches `createExpansionNudgeDraft`.
 */
async function fireExpansionReady(
  lead: LeadHydrated,
  trigger: NonNullable<ExpansionDetectionResult['trigger']>,
  now: Date,
): Promise<ExpansionDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  const updated = await advanceLeadToExpansionReady(leadId, now);
  if (!updated) return { lead_id: String(leadId), transition: 'none' };

  const nudge = await createExpansionNudgeDraft(updated, now, trigger);

  log.info(
    { lead_id: String(leadId), trigger, nudge_message_id: nudge.message_id },
    `Expansion-ready: ${trigger} signal fired — upgrade nudge ${nudge.ok ? 'drafted' : `skipped (${nudge.reason})`}`,
  );

  return {
    lead_id: String(leadId),
    transition: 'expansion_ready',
    trigger,
    nudge_message_id: nudge.message_id,
  };
}

/**
 * Trigger (a) — an inbound message KB-intent-matches the new-module-signal
 * proxy (see file header). No-ops for a lead outside `healthy`, or a
 * message with no matching intent.
 */
export async function runNewModuleSignalDetectionForLead(
  lead: LeadHydrated,
  message: NewModuleSignalMessageLike,
  now: Date = new Date(),
): Promise<ExpansionDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const brand = lead.brand ?? defaultBrand();
  if (!hasNewModuleSignal(message.body, brand)) {
    return { lead_id: String(leadId), transition: 'none' };
  }

  return fireExpansionReady(lead, 'asks_about_new_module', now);
}

/**
 * Trigger (b) — the planner's `detected_signals_positive` array (from THIS
 * turn's `PlannerOutput.lead_state_update`, passed in explicitly — see file
 * header for why nothing reads this off persisted state today) contains a
 * business-growth-mentioned signal. No-ops for a lead outside `healthy`, or
 * an array with no matching entry.
 */
export async function runBusinessGrowthSignalDetectionForLead(
  lead: LeadHydrated,
  detectedSignalsPositive: string[],
  now: Date = new Date(),
): Promise<ExpansionDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  if (!detectedSignalsPositive.some(isBusinessGrowthSignal)) {
    return { lead_id: String(leadId), transition: 'none' };
  }

  return fireExpansionReady(lead, 'business_growth_mentioned', now);
}

// ============================================================
// wiring both triggers into the daily sweep. Neither trigger
// above had a cron caller before this phase (both were exported for direct
// per-lead testing only — see file header's sections). This composes
// them for ONE already-loaded healthy lead, then brand-scopes and cron-wraps
// the composition, mirroring health-detector.ts's
// runLifecycleDetectionForLead -> runLifecycleDetectionForBrand ->
// runDailyLifecycleSweep three-tier shape exactly. Deliberately NOT folded
// into health-detector.ts's own runLifecycleDetectionForLead precedence chain
// (that file's header documents its own precedence contract precisely; this
// phase adds a sibling sweep rather than restructuring it) — instead, the
// analytics.ts 'lifecycle_detection_sweep' cron CASE calls both sweeps in the
// same tick (see analytics.ts), so no new cron registration exists for this.
// ============================================================

/**
 * Composes BOTH expansion-ready triggers for ONE already-loaded healthy lead:
 * business_growth_mentioned first (reads the NOW-persisted
 * `lead.signals.detected_signals_positive` — enrichment also wires
 * orchestrator.ts's applyLeadStateUpdate to write this field), then
 * asks_about_new_module against the lead's most recent inbound message. At
 * most one transition per call — a lead whose persisted signal fires never
 * falls through to the KB-intent check (mirrors
 * runLifecycleDetectionForLead's one-hop-per-pass discipline). No-ops
 * immediately for a non-healthy lead or one with no inbound message at all.
 */
export async function runExpansionDetectionForLead(
  lead: LeadHydrated,
  now: Date = new Date(),
): Promise<ExpansionDetectionResult> {
  const leadId = lead._id as Types.ObjectId;
  if (lead.pipeline_stage !== 'healthy') {
    return { lead_id: String(leadId), transition: 'none' };
  }

  const detectedSignalsPositive =
    (lead.signals as { detected_signals_positive?: string[] } | undefined)?.detected_signals_positive ?? [];
  const growthResult = await runBusinessGrowthSignalDetectionForLead(lead, detectedSignalsPositive, now);
  if (growthResult.transition === 'expansion_ready') return growthResult;

  const lastInbound = await Message.findOne({ lead_id: leadId, direction: 'inbound' })
    .sort({ createdAt: -1 })
    .lean();
  if (!lastInbound) return { lead_id: String(leadId), transition: 'none' };

  return runNewModuleSignalDetectionForLead(lead, { body: lastInbound.body }, now);
}

export interface ExpansionSweepBrandSummary {
  brand: string;
  checked: number;
  expansion_ready: number;
  results: ExpansionDetectionResult[];
}

/**
 * Brand-scoped expansion-ready sweep — one call over every `healthy` lead in
 * `brand`, running `runExpansionDetectionForLead` per lead. Mirrors
 * `runLifecycleDetectionForBrand`'s brand-scoped single-sweep shape exactly.
 */
export async function runExpansionDetectionForBrand(
  brand: string,
  opts?: { now?: Date },
): Promise<ExpansionSweepBrandSummary> {
  const now = opts?.now ?? new Date();
  const filter = withBrand(brand, { pipeline_stage: 'healthy' });
  const leads = await Lead.find(filter);

  const results: ExpansionDetectionResult[] = [];
  let expansionReady = 0;
  for (const lead of leads) {
    const result = await runExpansionDetectionForLead(lead, now);
    results.push(result);
    if (result.transition === 'expansion_ready') expansionReady++;
  }

  return { brand, checked: leads.length, expansion_ready: expansionReady, results };
}

export interface ExpansionSweepSummary {
  checked: number;
  expansion_ready: number;
  per_brand: ExpansionSweepBrandSummary[];
}

/**
 * Cron BODY — called from analytics.ts's existing `lifecycle_detection_sweep`
 * case, NOT a separately-registered cron (that job already runs
 * daily at 07:15 IST — see scheduler.ts). Loops brands INSIDE the job, brand
 * set = enumerateBrands(dataDrivenBrands): registry brands ∪ defaultBrand() ∪
 * Lead.distinct('brand', {pipeline_stage:'healthy'}) — lossless, mirrors
 * runDailyLifecycleSweep's brand-enumeration discipline exactly.
 */
export async function runDailyExpansionSweep(opts?: { now?: Date }): Promise<ExpansionSweepSummary> {
  const now = opts?.now ?? new Date();
  const dataDrivenRaw = await Lead.distinct('brand', { pipeline_stage: 'healthy' });
  const dataDrivenBrands = dataDrivenRaw.filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  const perBrand: ExpansionSweepBrandSummary[] = [];
  let checked = 0;
  let expansionReady = 0;

  for (const brand of brands) {
    const summary = await runExpansionDetectionForBrand(brand, { now });
    perBrand.push(summary);
    checked += summary.checked;
    expansionReady += summary.expansion_ready;
  }

  log.info(
    { brands: perBrand.length, checked, expansion_ready: expansionReady },
    'Expansion-ready detection sweep complete (per-brand)',
  );
  return { checked, expansion_ready: expansionReady, per_brand: perBrand };
}
