/**
 * Conversation orchestrator — implements.1 hierarchical call ordering.
 *
 * For every inbound message:
 *   1. Look up or create Lead + Conversation
 *   2. Persist inbound Message
 *   3. Try KB exact-match (free, in-memory)        → if hit, draft + route to approval
 *   4. Try predicted-followup cache (free)         → if hit, draft + route to approval
 *   5. Retrieve docs RAG context for planner       (cheap, in-memory cosine)
 *   6. Pull recent conversation history            (Mongo)
 *   7. Sonnet planner one-call                      → returns reply + intent + predictions
 *   8. Store predicted followups for next turn cache
 *   9. Apply lead state update (deal_weight, stage, pains)
 *  10. Route to approval matrix (auto → dispatch | review → Telegram card)
 */

import { createHash, randomUUID } from 'node:crypto';
import { Types, type HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import type { InboundMessage, ChannelKind } from '../engagement/types.js';
import { getOverrideMode, computeApprovalMode } from './approval-overrides.js';
import { matchInbound, semanticMatchAsync, isKbMatchTrusted } from './kb-matcher.js';
import { findFollowupMatch, storeFollowups } from './followup-cache.js';
import { planTurn, type PlannerContext, type PlannerOutput, type PipelineStage } from './planner.js';
import { resolveContactAndLead } from './contact-resolver.js';
import { getSiblingContext } from './sibling-context.js';
import { proposeBusinessMatch } from './soft-match.js';
import { evaluateDraftSafety, forcedReviewMode, buildHallucinationAlert } from './grounding-check.js';
import { generateVoiceNote, type VoiceNoteLeadLike, type VoiceNoteScriptResult } from './voice-note-generator.js';
import { getSlotsForLead, formatSlotLabel, type BookingSlot } from './booking-flow.js';
import { advanceLeadToVerbalYes, parseExpectedCloseDate } from '../close/negotiation-tracker.js';
import { recommendProposalTier } from '../close/proposal-generator.js';
import { retrieveDocsContext } from '../learning/docs-rag.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Contact, type ContactDoc } from '../db/models/contact.js';
import { Message, type MessageDoc } from '../db/models/message.js';
import { Conversation } from '../db/models/conversation.js';
import { Account } from '../db/models/account.js';
import { DeliveryAttempt } from '../db/models/delivery-attempt.js';
import {
  selectAccount,
  reserveSendCounter,
  releaseSendCounter,
  type SendCounterReservation,
} from '../engagement/account-selector.js';
import { classifySentiment } from './sentiment-classifier.js';
import { attributeLead } from './attribution.js';
import { enqueue, enqueueChecked } from '../jobs/queue.js';
import { getChannelAdapter } from '../channels/registry.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { brandForAccount } from '../config/registry.js';
import { env } from '../utils/env.js';
import { bot, sendToOperator, sendToOperatorCritical, notifyOperatorRespectingFounderState, operatorChatId, sendVoiceNotePreviewToOperator } from '../telegram/bot.js';
import { buildApprovalCard } from '../telegram/cards/approval-card.js';
import { escapeMarkdownLegacy, sanitizeFenceBody } from '../telegram/escape.js';
import { guardSend } from '../engagement/whitelist-guard.js';
import { EmailSuppression } from '../db/models/email-suppression.js';
import { isPhoneSuppressed, suppressPhone } from '../db/models/phone-suppression.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';
import { parkFailedInbound } from './parking.js';
import { envelopeFromInboundRaw, nextReferences, readEnvelope, replySubject } from '../ops/email-envelope.js';
import { withBrand } from '../db/brand-scope.js';
import { isAgentSendHeld } from '../manual/ownership-state.js';
import { detectDiscountLanguage } from './price-guard.js';
import { leadTemplateVars, PROVISIONAL_NAME_PREFIX, renderTemplate } from './template-vars.js';

const log = createLogger('orchestrator');

type LeadHydrated = HydratedDocument<LeadDoc>;

// Test seam: a hook fired IMMEDIATELY AFTER a successful planner call in
// handleInbound, before the draft is routed. It lets the idempotency test force
// a mid-pipeline throw after the planner checkpoint (simulating a downstream
// failure) AND count planner invocations 1:1. The outer inbound boundary parks
// that failure; an operator resume reuses the checkpoint without invoking this
// hook again. Never set in production. See tests/unit/inbound-idempotency.test.mjs.
let __postPlannerHookForTest: (() => void) | null = null;
export function __setPostPlannerHookForTest(fn: (() => void) | null): void {
  __postPlannerHookForTest = fn;
}

const CONVERSATION_HISTORY_DEPTH = 10;
const DOCS_RAG_TOPK = 6;
const DOCS_RAG_MIN_SIMILARITY = 0.15;
/** How many operator briefings (agent-question answers + hand-back context) ride
 *  into the planner's USER prompt. Newest-first, so the cap drops the stalest
 *  facts rather than the freshest — and keeps a long-running lead's trail from
 *  displacing the conversation history it exists to annotate. */
const OPERATOR_BRIEFING_LIMIT = 8;

/**
 * WA opt-in capture. A lead's first inbound WhatsApp
 * reply is implicit consent under Meta's business-messaging policy: flips
 * channels.whatsapp.opted_in true + stamps opted_in_at, which is what enables
 * the free-form (24h-window) send path elsewhere (recipientForChannel below,
 * channel-selector.ts, the WA adapter's require_opt_in gate). Skipped when the
 * number is CURRENTLY phone-suppressed (a past opt-out) — a reply from a
 * suppressed number must never silently re-opt them back in; that requires an
 * explicit operator action. Idempotent (no-op once opted_in is already true).
 * Exported for unit-testing; called from handleInbound before anything
 * downstream might need the flag.
 */
export async function maybeCaptureWhatsAppOptIn(lead: LeadHydrated, channel: ChannelKind): Promise<void> {
  if (channel !== 'whatsapp') return;
  const wa = lead.channels?.whatsapp;
  if (!wa?.number || wa.opted_in === true) return;
  if (await isPhoneSuppressed(wa.number)) {
    log.info(
      { lead_id: String(lead._id) },
      'WA inbound from a phone-suppressed number — NOT capturing opt-in',
    );
    return;
  }
  wa.opted_in = true;
  wa.opted_in_at = new Date();
  lead.markModified('channels.whatsapp');
  await lead.save();
  log.info({ lead_id: String(lead._id) }, 'WA opt-in captured on inbound reply');
}

// ============================================================
// Main entry — called by inbound-message worker
// ============================================================
/** Options for `handleInbound`. Today only the parking resume path uses this. */
export interface HandleInboundOptions {
  /** Set ONLY by `resumeParkedInbound()` (parking.ts). Replays planning for an
   *  inbound Message that is already persisted + counted: skips the claim,
   *  the conversation counters, and the one-per-inbound side effects. */
  resumeInboundMessageId?: Types.ObjectId;
}

/**
 * Explicit processing outcome for the inbound worker and the operator-driven
 * parking replay.  A claimed inbound is never allowed to disappear behind an
 * ambiguous `void` return: callers can distinguish a completed turn, a benign
 * provider replay, a durable park, and a live processing lease.
 */
export type HandleInboundResult =
  | {
      status: 'completed';
      inbound_message_id: string;
      outcome: 'draft_routed' | 'suppressed';
      draft_id?: string;
    }
  | { status: 'duplicate'; inbound_message_id: string }
  | { status: 'parked'; inbound_message_id: string; error: string }
  | { status: 'busy'; inbound_message_id: string; retry_after_ms: number }
  | { status: 'blocked'; reason: 'no_account_available' };

type InboundProcessingStatus = 'processing' | 'completed' | 'parked';

interface InboundProcessingMetadata {
  status?: InboundProcessingStatus;
  lease_token?: string;
  lease_started_at?: Date | string;
  lease_expires_at?: Date | string;
  completed_at?: Date | string;
  parked_at?: Date | string;
  error?: string;
  outcome?: 'draft_routed' | 'suppressed';
  draft_id?: string;
  /** A successfully returned planner result is persisted before any later
   * mutation/routing step. A crash after the paid call therefore resumes from
   * this result instead of paying for and potentially changing a second plan. */
  planner_result?: PlannerOutput;
  docs_grounded?: string[];
}

const INBOUND_PROCESSING_LEASE_MS = 5 * 60_000;

function inboundProcessingMetadata(
  doc: Pick<HydratedDocument<MessageDoc>, 'outreach_metadata'>,
): InboundProcessingMetadata | undefined {
  const metadata = doc.outreach_metadata as Record<string, unknown> | undefined;
  const processing = metadata?.['inbound_processing'];
  return processing && typeof processing === 'object'
    ? (processing as InboundProcessingMetadata)
    : undefined;
}

function metadataDate(value: Date | string | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function newInboundProcessingLease(now = new Date()): {
  token: string;
  metadata: InboundProcessingMetadata;
} {
  const token = randomUUID();
  return {
    token,
    metadata: {
      status: 'processing',
      lease_token: token,
      lease_started_at: now,
      lease_expires_at: new Date(now.getTime() + INBOUND_PROCESSING_LEASE_MS),
    },
  };
}

async function completeInboundProcessing(
  inboundId: Types.ObjectId,
  brand: string,
  leaseToken: string,
  outcome: 'draft_routed' | 'suppressed',
  draftId?: string,
): Promise<void> {
  const completed = await Message.updateOne(
    withBrand(brand, {
      _id: inboundId,
      'outreach_metadata.inbound_processing.status': 'processing',
      'outreach_metadata.inbound_processing.lease_token': leaseToken,
    }),
    {
      $set: {
        'outreach_metadata.inbound_processing.status': 'completed',
        'outreach_metadata.inbound_processing.completed_at': new Date(),
        'outreach_metadata.inbound_processing.outcome': outcome,
        ...(draftId
          ? { 'outreach_metadata.inbound_processing.draft_id': draftId }
          : {}),
      },
      $unset: {
        'outreach_metadata.inbound_processing.lease_token': 1,
        'outreach_metadata.inbound_processing.lease_started_at': 1,
        'outreach_metadata.inbound_processing.lease_expires_at': 1,
        'outreach_metadata.inbound_processing.error': 1,
      },
    },
  );
  if (completed.modifiedCount !== 1) {
    throw new Error('inbound_processing_completion_claim_lost');
  }
}

function deterministicInboundDraftId(brand: string, inboundMessageId: Types.ObjectId): Types.ObjectId {
  const hex = createHash('sha256')
    .update(`inbound-reply:${brand}:${String(inboundMessageId)}`)
    .digest('hex')
    .slice(0, 24);
  return new Types.ObjectId(hex);
}

export async function handleInbound(
  msg: InboundMessage,
  opts: HandleInboundOptions = {},
): Promise<HandleInboundResult> {
  const { resumeInboundMessageId } = opts;
  log.info(
    { from: msg.from, channel: msg.channel, body: msg.body.slice(0, 80) },
    'Inbound received'
  );

  // The RECEIVING account is the brand authority — NOT the lead.
  // Derive brand from msg.receiving_id (the raw phone_number_id / IG account id,
  // set by the webhooks) BEFORE resolving the lead, so a NEW lead is created WITH
  // this brand and existing-lead resolution + account selection are brand-scoped
  // (no cross-brand bind). An unmapped/empty receiving id falls back to
  // defaultBrand() (the inbound is still processed, never dropped); an
  // empty/absent registry resolves EVERY id to defaultBrand(), so the single-brand
  // path is byte-identical. From here `brand` is threaded into every brand-scoped
  // read — lead/account resolution, KB match (all 4 tiers), followup cache,
  // semantic embed linkage, sentiment, attribution — and lead.brand === brand for
  // the resolved lead.
  const brand = brandForAccount(msg.receiving_id ?? '');

  // Step 1: Contact + Lead + Conversation (brand-scoped to the receiving brand).
  const { lead, contact } = await resolveContactAndLead(msg, brand);

  // Step 1.5: a lead's first inbound WhatsApp
  // reply is implicit consent — capture it before anything downstream (the
  // reply this very inbound triggers can hit the WA adapter's require_opt_in
  // gate) needs the flag. Awaited, not fire-and-forget: it's a single
  // conditional Lead read/write with no AI/network call, so it does not
  // meaningfully delay the reply pipeline.
  await maybeCaptureWhatsAppOptIn(lead, msg.channel);

  const conversation = await lookupOrCreateConversation(
    lead._id as Types.ObjectId,
    msg.channel,
    brand,
    contact._id as Types.ObjectId,
  );

  // Resolve which account this lead is sticky to (creates the binding if first contact).
  // This is also the account the outbound reply will go from. Brand-scoped so a
  // brand-A lead can only bind a brand-A account; a wrong-brand sticky falls through.
  const selection = await selectAccount({
    lead_id: lead._id as Types.ObjectId,
    channel: msg.channel,
    honor_sticky: true,
    brand,
  });
  if (!selection) {
    log.error({ lead: lead._id, channel: msg.channel }, 'No account available for channel — escalating');
    await escalateToManual(lead, msg, `No active account available for channel ${msg.channel}`);
    return { status: 'blocked', reason: 'no_account_available' };
  }
  const accountId = selection.account._id as Types.ObjectId;
  log.debug(
    { lead: lead._id, account: selection.account.account_key, was_sticky: selection.was_sticky },
    'Account resolved for conversation'
  );

  // Step 2: durably claim the inbound. The Message remains the provider-level
  // idempotency record, but it now carries an explicit processing lease/state.
  // A duplicate is only a no-op after `completed`; a failed turn is `parked`,
  // and a process death leaves a reclaimable lease instead of a forever-bankED
  // row that every BullMQ retry silently skips.
  const now = new Date();
  const lease = newInboundProcessingLease(now);
  // Email arrives carrying its subject, HTML part and RFC-2822 Message-Id (the
  // webhook forwards the whole parsed body as `raw`). Persist them on the Mixed
  // metadata bag so the ops console can render a real email chain and so an
  // operator reply can thread against this message. Previously all three were
  // parsed at the webhook and then dropped here. Non-email channels and
  // unparseable payloads yield undefined and add no key at all.
  const inboundEnvelope =
    msg.channel === 'email' ? envelopeFromInboundRaw(msg.raw) : undefined;
  const baseFields = {
    conversation_id: conversation._id,
    lead_id: lead._id,
    account_id: accountId,
    brand,
    channel: msg.channel,
    body: msg.body,
    body_normalized: msg.body.trim().toLowerCase(),
    outreach_metadata: {
      inbound_processing: lease.metadata,
      ...(inboundEnvelope && { email: inboundEnvelope }),
    },
  };

  let inboundDoc: HydratedDocument<MessageDoc>;
  let isFirstProcessingAttempt = false;
  if (resumeInboundMessageId) {
    // The ParkedInbound row has its own operator lease. Take a matching lease on
    // the canonical inbound Message so a provider replay cannot race the resume.
    const existing = await Message.findOneAndUpdate(
      withBrand(brand, {
        _id: resumeInboundMessageId,
        'outreach_metadata.inbound_processing.status': { $ne: 'completed' },
      }),
      {
        $set: {
          'outreach_metadata.inbound_processing.status': 'processing',
          'outreach_metadata.inbound_processing.lease_token': lease.token,
          'outreach_metadata.inbound_processing.lease_started_at': now,
          'outreach_metadata.inbound_processing.lease_expires_at':
            lease.metadata.lease_expires_at,
        },
        $unset: {
          'outreach_metadata.inbound_processing.parked_at': 1,
          'outreach_metadata.inbound_processing.error': 1,
        },
      },
      { returnDocument: 'after' },
    );
    if (!existing) {
      const terminal = await Message.findOne(
        withBrand(brand, { _id: resumeInboundMessageId }),
      );
      if (terminal && inboundProcessingMetadata(terminal)?.status === 'completed') {
        return { status: 'duplicate', inbound_message_id: String(terminal._id) };
      }
      log.error(
        { inbound_message_id: String(resumeInboundMessageId) },
        'Resume: inbound Message is gone or not claimable',
      );
      throw new Error('resume_inbound_missing');
    }
    inboundDoc = existing;
  } else if (msg.provider_message_id) {
    let claimedExisting = false;
    try {
      const res = await Message.findOneAndUpdate(
        withBrand(brand, {
          provider_message_id: msg.provider_message_id,
          direction: 'inbound',
        }),
        { $setOnInsert: baseFields },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true },
      );
      claimedExisting = res.lastErrorObject?.updatedExisting === true;
      inboundDoc = res.value as HydratedDocument<MessageDoc>;
      isFirstProcessingAttempt = !claimedExisting;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        claimedExisting = true;
        inboundDoc = (await Message.findOne({
          brand,
          provider_message_id: msg.provider_message_id,
          direction: 'inbound',
        })) as HydratedDocument<MessageDoc>;
        if (!inboundDoc) {
          throw new Error('provider_message_id_collision_across_brands');
        }
      } else {
        throw err;
      }
    }

    if (claimedExisting) {
      const processing = inboundProcessingMetadata(inboundDoc);
      if (!processing) {
        // Rows written before processing-state rollout are presumed completed;
        // replaying legacy traffic could create a real duplicate send.
        log.warn(
          { provider_message_id: msg.provider_message_id, inbound_message_id: String(inboundDoc._id) },
          'Legacy inbound claim has no processing state — treating as completed',
        );
        return { status: 'duplicate', inbound_message_id: String(inboundDoc._id) };
      }
      if (processing.status === 'completed') {
        return { status: 'duplicate', inbound_message_id: String(inboundDoc._id) };
      }
      if (processing.status === 'parked') {
        return {
          status: 'parked',
          inbound_message_id: String(inboundDoc._id),
          error: processing.error ?? 'inbound is parked for operator resume',
        };
      }

      const expiresAt = metadataDate(processing.lease_expires_at);
      if (expiresAt && expiresAt.getTime() > now.getTime()) {
        return {
          status: 'busy',
          inbound_message_id: String(inboundDoc._id),
          retry_after_ms: Math.max(1_000, expiresAt.getTime() - now.getTime()),
        };
      }

      // A dead worker's lease is stale. Reclaim it atomically and resume only
      // the processing half; counters and one-per-inbound side effects stay put.
      const reclaimed = await Message.findOneAndUpdate(
        withBrand(brand, {
          _id: inboundDoc._id,
          'outreach_metadata.inbound_processing.status': 'processing',
          ...(processing.lease_token
            ? {
                'outreach_metadata.inbound_processing.lease_token':
                  processing.lease_token,
              }
            : {}),
          $or: [
            {
              'outreach_metadata.inbound_processing.lease_expires_at': {
                $lte: now,
              },
            },
            {
              'outreach_metadata.inbound_processing.lease_expires_at': {
                $exists: false,
              },
            },
          ],
        }),
        {
          $set: {
            'outreach_metadata.inbound_processing.lease_token': lease.token,
            'outreach_metadata.inbound_processing.lease_started_at': now,
            'outreach_metadata.inbound_processing.lease_expires_at':
              lease.metadata.lease_expires_at,
          },
        },
        { returnDocument: 'after' },
      );
      if (!reclaimed) {
        return {
          status: 'busy',
          inbound_message_id: String(inboundDoc._id),
          retry_after_ms: INBOUND_PROCESSING_LEASE_MS,
        };
      }
      inboundDoc = reclaimed;
    }
  } else {
    inboundDoc = await Message.create({
      ...baseFields,
      direction: 'inbound',
    });
    isFirstProcessingAttempt = true;
  }

  const inboundMessageId = inboundDoc._id as Types.ObjectId;
  const finishRoute = async (
    routed: DraftRouteResult,
  ): Promise<HandleInboundResult> => {
    await completeInboundProcessing(
      inboundMessageId,
      brand,
      lease.token,
      routed.outcome,
      routed.draft_id,
    );
    return {
      status: 'completed',
      inbound_message_id: String(inboundMessageId),
      outcome: routed.outcome,
      ...(routed.draft_id ? { draft_id: routed.draft_id } : {}),
    };
  };

  try {

  // Counters + the per-inbound side effects below are ONE-PER-INBOUND, not
  // one-per-attempt. A resume replays planning for an inbound that already ran
  // through here, so re-running them would double-count total_inbound/
  // total_turns (corrupting reply-ratio and every funnel metric built on it) and
  // re-bill a sentiment classification that already landed. Attribution is
  // documented-idempotent, but skipping it costs nothing on a replay.
  if (isFirstProcessingAttempt) {
    conversation.last_inbound_at = msg.received_at;
    conversation.last_activity_at = msg.received_at;
    conversation.total_inbound = (conversation.total_inbound ?? 0) + 1;
    conversation.total_turns = (conversation.total_turns ?? 0) + 1;
    if (!conversation.sticky_account_id) {
      conversation.sticky_account_id = accountId;
    }
    await conversation.save();

    // Fire-and-forget: classify sentiment + recalc deal_weight in background.
    // Doesn't block the reply pipeline. Both update mutable lead/message state
    // that downstream turns + scoring will read.
    classifyAndPersistSentiment(inboundDoc._id as Types.ObjectId, msg.body, String(lead._id), brand).catch(
      (err) => log.warn({ err: err.message }, 'Sentiment classification background failed'),
    );

  // Fire-and-forget: attribute this inbound to its originating ContentPost
  // (the attribution bridge). On the FIRST match it stamps
  // content_id/pillar onto the Lead, brand-scoped to lead.brand (no cross-brand
  // attribution) and idempotent across turns (early-return + race-safe
  // conditional update). Mirrors the sentiment side-effect: never
  // awaited, a throw or no-match leaves the reply pipeline unaffected.
    attributeLead(lead, msg, brand).catch((err) =>
      log.warn({ err: (err as Error).message, lead_id: String(lead._id) }, 'Attribution failed — non-fatal'),
    );
  }
  // 2 colons / 3 segments — BullMQ (5.77+) rejects a custom jobId with any
  // OTHER colon count ("Custom Id cannot contain :"); a bare `dw:${leadId}`
  // (1 colon) throws on every queue.add() call outside DISABLE_QUEUE=1
  // (acceptance-fix). The trailing `:job` is a constant marker,
  // not part of the dedup key — still one canonical id per leadId.
  enqueue(
    'analytics',
    { kind: 'deal_weight_recalc', target_id: String(lead._id), brand },
    { jobId: `dw:${String(lead._id)}:job` },
  ).catch((err) => {
    log.warn({ err: err.message }, 'Deal weight recalc enqueue failed');
    // Brand-scoped alert → through the seam; brand rides on this turn's lead.
    sendToOperator(brand, `⚠️ deal_weight_recalc enqueue failed for lead ${String(lead._id)} — analytics may lag. Error: ${err.message}`)
      .then((sent) => {
        if (!sent) log.warn({ lead_id: String(lead._id) }, 'deal_weight_recalc alert not delivered — non-fatal');
      })
      .catch(() => {
        /* notify failure is non-fatal */
      });
  });

  const persistedProcessing = inboundProcessingMetadata(inboundDoc);
  const persistedPlan = persistedProcessing?.planner_result;

  // If a prior attempt already paid for and persisted a planner result, skip
  // every earlier routing layer on resume. Re-evaluating KB/cache after the
  // first attempt mutated lead state could choose a different reply.
  if (!persistedPlan) {
  // Step 3: KB exact / semantic match — scoped to the lead's brand.
  // kb.ai_fallback_threshold is the trust bar every match method's
  // confidence must clear before we use it as-is — a match below it falls
  // through to the AI planner instead (see isKbMatchTrusted).
  const rawKbMatch = await matchInbound(msg.body, msg.channel, brand);
  const kbMatch = rawKbMatch && isKbMatchTrusted(rawKbMatch.confidence) ? rawKbMatch : null;
  if (rawKbMatch && !kbMatch) {
    log.info(
      { lead: lead._id, intent: rawKbMatch.intent.intent_key, confidence: rawKbMatch.confidence },
      'KB match below kb.ai_fallback_threshold — falling through to AI planner',
    );
  }
  if (kbMatch) {
    log.info(
      { lead: lead._id, intent: kbMatch.intent.intent_key, variant: kbMatch.variant.variant_letter },
      'Layer 1 hit: KB match → 0 AI calls'
    );
    return finishRoute(await createDraftAndRoute({
      lead,
      conversation,
      replying_to: inboundDoc._id as Types.ObjectId,
      account_id: accountId,
      body: renderTemplate(kbMatch.variant.copy_template, leadTemplateVars(lead)),
      channel: msg.channel,
      source: 'kb',
      intent: kbMatch.intent.intent_key,
      variant_label: `KB:${kbMatch.intent.intent_key}/${kbMatch.variant.variant_letter}`,
      ai_cost_inr: 0,
      confidence: kbMatch.confidence,
    }));
  }

  // Step 4: Followup cache
  const followupHit = findFollowupMatch(String(lead._id), msg.channel, lead.pipeline_stage as PipelineStage, msg.body, brand);
  if (followupHit) {
    log.info(
      { lead: lead._id, intent: followupHit.question.intent, reason: followupHit.reason },
      'Layer 2 hit: predicted followup → 0 AI calls'
    );
    return finishRoute(await createDraftAndRoute({
      lead,
      conversation,
      replying_to: inboundDoc._id as Types.ObjectId,
      account_id: accountId,
      body: followupHit.question.prepared_answer,
      channel: msg.channel,
      // a followup-cache prepared_answer is CACHED AI OUTPUT, not
      // vetted KB copy. Labelling it source:'kb' previously laundered it into the
      // auto-send KB lane — intentToApprovalStage remapped objection_* ->
      // objection_known_in_kb (auto) AND grounding-check skipped the Haiku
      // extraction + corpus cross-check, so a stale/wrong cached price answer could
      // auto-dispatch unverified. Treating it as source:'ai' runs the SAME
      // grounding-check + price-guard as a live planner reply before dispatch (a
      // flagged draft is forced auto->review) and no longer auto-routes objections.
      // variant_label stays `cache:<intent>` so the bandit still gives NO arm credit
      // (cache: earns none) — only the safety/approval provenance changes.
      source: 'ai',
      intent: followupHit.question.intent,
      variant_label: `cache:${followupHit.question.intent}`,
      ai_cost_inr: 0,
      confidence: followupHit.score,
    }));
  }

  // Step 4.5: Semantic KB match (Layer 3) — single cheap embedding call
  // Catches paraphrases that exact/word-boundary missed, before falling through to planner.
  if (semanticMatchEnabled()) {
    // linkage.brand both SELECTS the brand's KB slice and attributes
    // the embed's AiCallLog row — same value, by construction.
    const rawSemMatch = await semanticMatchAsync(msg.body, msg.channel, {
      brand,
      lead_id: String(lead._id),
      conversation_id: String(conversation._id),
      triggering_message_id: String(inboundDoc._id),
    });
    const semMatch = rawSemMatch && isKbMatchTrusted(rawSemMatch.confidence) ? rawSemMatch : null;
    if (rawSemMatch && !semMatch) {
      log.info(
        { lead: lead._id, intent: rawSemMatch.intent.intent_key, confidence: rawSemMatch.confidence },
        'Semantic KB match below kb.ai_fallback_threshold — falling through to AI planner',
      );
    }
    if (semMatch) {
      log.info(
        {
          lead: lead._id,
          intent: semMatch.intent.intent_key,
          similarity: semMatch.confidence.toFixed(3),
        },
        'Layer 3 hit: semantic KB → ~1 cheap embedding call'
      );
      return finishRoute(await createDraftAndRoute({
        lead,
        conversation,
        replying_to: inboundDoc._id as Types.ObjectId,
      account_id: accountId,
        body: renderTemplate(semMatch.variant.copy_template, leadTemplateVars(lead)),
        channel: msg.channel,
        source: 'kb',
        intent: semMatch.intent.intent_key,
        variant_label: `KB-semantic:${semMatch.intent.intent_key}/${semMatch.variant.variant_letter}`,
        ai_cost_inr: semMatch.embedding_cost_inr ?? 0,
        confidence: semMatch.confidence,
      }));
    }
  }
  }

  // Step 5 + 6: Build planner context with docs RAG + history. Persona is
  // brand-derived (the selected, now brand-scoped, account's persona) — a Globex
  // account carries a Globex persona, never the old hardcoded 'brand_team'.
  const plannerCtx = await buildPlannerContext(
    lead,
    conversation,
    msg,
    inboundDoc._id as Types.ObjectId,
    contact,
    brandPersona(selection.account.persona, brand),
  );

  // Step 7: planner output is a durable checkpoint. Persist it before any lead
  // mutation or draft routing so a later failure resumes without a second paid
  // call or a different answer.
  let plan = persistedPlan;
  if (!plan) {
    plan = await planTurn(plannerCtx);
    const checkpoint = await Message.updateOne(
      withBrand(brand, {
        _id: inboundMessageId,
        'outreach_metadata.inbound_processing.status': 'processing',
        'outreach_metadata.inbound_processing.lease_token': lease.token,
      }),
      {
        $set: {
          'outreach_metadata.inbound_processing.planner_result': plan,
          'outreach_metadata.inbound_processing.docs_grounded':
            plannerCtx.product_doc_context.slice(0, 3),
        },
      },
    );
    if (checkpoint.modifiedCount !== 1) {
      throw new Error('inbound_planner_checkpoint_claim_lost');
    }
    // Test seam: exactly one invocation per real planner call. It runs only
    // after the durable checkpoint, so a forced crash proves resume reuses it.
    __postPlannerHookForTest?.();
  }

  // Step 9: Apply lead state update
  await applyLeadStateUpdate(lead, plan);

  // Step 9.1: Cache predicted followups — stored AFTER state update so the
  // stage key matches what the next inbound will see in the DB.
  storeFollowups(String(lead._id), msg.channel, lead.pipeline_stage as PipelineStage, plan.predicted_next_questions, brand);

  // Step 9.5: Soft-match. If the sender stated which business they're from and
  // this is a provisional "Unknown (...)" lead, propose linking it to a known
  // business. Best-effort, never auto-merges, never blocks the reply.
  maybeProposeSoftMatch(lead, contact, plan).catch((err) =>
    log.warn({ err: (err as Error).message }, 'Soft-match proposal failed — non-fatal'),
  );

  // Step 10: Route through approval
  return finishRoute(await createDraftAndRoute({
    lead,
    conversation,
    replying_to: inboundDoc._id as Types.ObjectId,
      account_id: accountId,
    body: plan.reply,
    channel: msg.channel,
    source: 'ai',
    intent: plan.intent,
    variant_label: `AI:${plan.intent}`,
    ai_cost_inr: plan.ai_call_metadata?.cost_inr ?? 0,
    ai_model: plan.ai_call_metadata?.model,
    plan,
    docs_grounded:
      persistedProcessing?.docs_grounded ??
      plannerCtx.product_doc_context.slice(0, 3),
  }));
  } catch (err) {
    const error = (err as Error).message || 'inbound_processing_failed';
    const parked = await Message.updateOne(
      withBrand(brand, {
        _id: inboundMessageId,
        'outreach_metadata.inbound_processing.status': 'processing',
        'outreach_metadata.inbound_processing.lease_token': lease.token,
      }),
      {
        $set: {
          'outreach_metadata.inbound_processing.status': 'parked',
          'outreach_metadata.inbound_processing.parked_at': new Date(),
          'outreach_metadata.inbound_processing.error': error,
        },
        $unset: {
          'outreach_metadata.inbound_processing.lease_token': 1,
          'outreach_metadata.inbound_processing.lease_started_at': 1,
          'outreach_metadata.inbound_processing.lease_expires_at': 1,
        },
      },
    );

    if (parked.modifiedCount !== 1) {
      const current = await Message.findOne(
        withBrand(brand, { _id: inboundMessageId }),
      );
      if (current && inboundProcessingMetadata(current)?.status === 'completed') {
        return { status: 'duplicate', inbound_message_id: String(inboundMessageId) };
      }
      throw err;
    }

    // Park BEFORE alerting. This catch spans every post-claim operation—not
    // merely the planner—so DB, safety-check, state-update, draft, and queue
    // failures all retain an operator-resumable recovery record.
    await parkFailedInbound({
      brand,
      lead_id: lead._id as Types.ObjectId,
      conversation_id: conversation._id as Types.ObjectId,
      inbound_message_id: inboundMessageId,
      msg,
      error,
    }).catch((parkErr) =>
      log.error(
        { err: (parkErr as Error).message, inbound_message_id: String(inboundMessageId) },
        'Inbound state was parked but ParkedInbound audit row failed',
      ),
    );
    await escalateToManual(lead, msg, error).catch((alertErr) =>
      log.error(
        { err: (alertErr as Error).message, inbound_message_id: String(inboundMessageId) },
        'Inbound parked but manual-escalation alert failed',
      ),
    );
    return { status: 'parked', inbound_message_id: String(inboundMessageId), error };
  }
}

// ============================================================
// Lookup / create conversation (Contact resolution lives in
// src/conversation/contact-resolver.ts)
// ============================================================

export async function lookupOrCreateConversation(
  lead_id: Types.ObjectId,
  channel: ChannelKind,
  brand: string,
  contact_id?: Types.ObjectId,
) {
  // Keyed per PERSON now: (contact_id, channel). Two people at one business on
  // the same channel get separate conversations. We still store lead_id for
  // business-level rollups. If contact_id is somehow absent (shouldn't happen
  // post-resolution), fall back to the legacy (lead_id, channel) key so we
  // never drop the turn.
  const identityFilter: Record<string, unknown> = contact_id
    ? { contact_id, channel }
    : { lead_id, channel, contact_id: { $exists: false } };
  try {
    const conv = await Conversation.findOneAndUpdate(
      withBrand(brand, identityFilter),
      {
        $setOnInsert: {
          lead_id,
          ...(contact_id ? { contact_id } : {}),
          channel,
          brand,
          started_at: new Date(),
          last_activity_at: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    return conv;
  } catch (err) {
    // A concurrent upsert may win the unique-index race. Read that canonical
    // row instead of surfacing a transient E11000 or creating another thread.
    if ((err as { code?: number }).code === 11000) {
      const winner = await Conversation.findOne(
        withBrand(brand, identityFilter),
      );
      if (winner) return winner;
    }
    throw err;
  }
}

// ============================================================
// Build planner context with docs RAG + history
// ============================================================
async function buildPlannerContext(
  lead: LeadHydrated,
  conversation: { _id: unknown },
  msg: InboundMessage,
  inboundMessageId?: Types.ObjectId,
  contact?: HydratedDocument<ContactDoc>,
  persona: string = 'brand_team',
): Promise<PlannerContext> {
  // Recent conversation history
  const recentMessages = await Message.find(
    withBrand(lead.brand ?? defaultBrand(), { conversation_id: conversation._id }),
  )
    .sort({ createdAt: -1 })
    .limit(CONVERSATION_HISTORY_DEPTH)
    .lean();

  const history = recentMessages
    .reverse()
    .map((m) => ({
      direction: m.direction as 'inbound' | 'outbound',
      body: m.body,
      sent_at: (m.sent_at ?? m.createdAt) as Date,
    }));

  // Docs RAG — embed the inbound + recent pains, find relevant doc chunks
  const ragQuery = [msg.body, ...((lead.signals as { detected_pains?: string[] })?.detected_pains ?? [])].join(' ');
  let docsContext: string[] = [];
  try {
    const rag = await retrieveDocsContext(ragQuery, {
      // ground this conversation ONLY on the lead's own brand docs. A brand
      // with no docs → empty context → planner proceeds ungrounded (safe fallthrough).
      brand: lead.brand ?? defaultBrand(),
      topK: DOCS_RAG_TOPK,
      min_similarity: DOCS_RAG_MIN_SIMILARITY,
    });
    docsContext = rag.map((r) => `[${r.file_path}] ${r.text}`);
    log.debug({ chunks: rag.length, avg_sim: rag[0]?.similarity }, 'Docs RAG retrieved');
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Docs RAG failed — proceeding without context');
  }

  // Sibling-contact context — colleagues at the same business we've engaged.
  // Best-effort, Mongo-only; never blocks the reply.
  const siblingContext = await getSiblingContext(
    lead._id as Types.ObjectId,
    contact?._id as Types.ObjectId | undefined,
  );

  // Persona note: prefer the per-PERSON note on the Contact, fall back to the
  // per-business note on the Lead.
  const personaNotes =
    (contact as { persona_notes?: string } | undefined)?.persona_notes ||
    (lead as { persona_notes?: string }).persona_notes;

  // Operator briefings — answers to agent-raised questions and hand-back context
  // (src/manual/). Newest first and capped: this trail grows for the life of the
  // lead, and an unbounded one would crowd out the transcript it is meant to
  // supplement. The most recent facts are the ones that supersede the rest.
  const operatorBriefings = (
    (lead as { operator_briefings?: { at?: Date; text?: string }[] }).operator_briefings ?? []
  )
    .slice()
    .sort((a, b) => new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime())
    .slice(0, OPERATOR_BRIEFING_LIMIT)
    .map((b) => String(b.text ?? '').trim())
    .filter(Boolean);

  return {
    lead_id: String(lead._id),
    // brand rides on the lead → planner AiCallLog row + per-brand model.
    // defaultBrand() keeps the single-brand path identical when unset.
    brand: lead.brand ?? defaultBrand(),
    business_name: lead.business_name,
    current_stage: lead.pipeline_stage as PipelineStage,
    current_deal_weight: lead.deal_weight,
    detected_pains_so_far: (lead.signals as { detected_pains?: string[] })?.detected_pains ?? [],
    channel: msg.channel,
    persona,
    conversation_history: history,
    kb_context: [],
    product_doc_context: docsContext,
    inbound_body: msg.body,
    ...(contact?.name && { contact_name: contact.name }),
    ...(contact?.role && { contact_role: contact.role }),
    ...(contact?.language_preference && { language_preference: contact.language_preference }),
    ...(siblingContext.length > 0 && { sibling_context: siblingContext }),
    ...(personaNotes && { persona_notes: personaNotes }),
    ...(operatorBriefings.length > 0 && { operator_briefings: operatorBriefings }),
    conversation_id: String(conversation._id),
    triggering_message_id: inboundMessageId ? String(inboundMessageId) : undefined,
  };
}

// Pure text builder — split out so escaping is unit-testable without a
// hydrated Lead doc (mirrors buildEscalationText/buildSoftMatchText below).
// businessName is lead-authored/attacker-controlled and must never reach
// Telegram unescaped.
function buildVerbalYesAlertText(businessName: string, tierHint: string, leadId: string): string {
  return (
    `🤝 *Verbal yes!*\n\n` +
    `*${escapeMarkdownLegacy(businessName)}* just gave a verbal yes — time to send a formal proposal.\n` +
    `Recommended tier: \`${tierHint}\`\n\n` +
    `Run: \`/propose ${leadId}\``
  );
}
export { buildVerbalYesAlertText as _buildVerbalYesAlertTextForTest };

// ============================================================
// Apply planner-returned state update to Lead
// ============================================================

// the planner may drive CONVERSATIONAL stage transitions ONLY.
// These are the pre-verbal_yes funnel stages the planner legitimately advances
// turn-by-turn; none carry lifecycle side-effects or a dedicated CAS writer.
// (Prompt's conceptual list maps to this repo's vocabulary: contacted->touched,
// in_conversation->engaged, objection->engaged/negotiating; nurture/not_now have
// no valid Lead stage; do_not_contact is set only via the opt_out interception in
// createDraftAndRoute, never the planner.)
//
// EVERYTHING else the planner might emit — demo_booked, demo_done, won,
// onboarding_kickoff, onboarding_in_progress, activated, healthy, expansion_ready,
// at_risk, churned, lost, parked — is a lifecycle / terminal-commit state reachable
// ONLY through its dedicated atomic CAS writer (advanceLeadToDemoBooked /
// advanceLeadToWon / advanceLeadTo{Healthy,AtRisk,Churned,ExpansionReady} / the
// booking + lifecycle sweeps, or operator-driven review-button/manual-add for
// 'lost'). A hallucinated demo_booked/won from the planner must NEVER mutate the
// lead — we log loudly and DROP it (fail-closed). verbal_yes is handled by its own
// dedicated CAS branch below, so it is intentionally NOT in this set.
// Note: 'parked' isn't even a valid Lead.pipeline_stage enum value — dropping it
// here also prevents the ValidationError a raw `lead.pipeline_stage = 'parked'`
// save would have thrown.
const PLANNER_SETTABLE_STAGES = new Set<string>(['cold', 'touched', 'engaged', 'negotiating']);

async function applyLeadStateUpdate(
  lead: LeadHydrated,
  plan: PlannerOutput
): Promise<void> {
  const update = plan.lead_state_update;
  lead.deal_weight = clamp((lead.deal_weight ?? 0) + (update.deal_weight_delta ?? 0), 0, 100);

  if (update.new_pipeline_stage && update.new_pipeline_stage !== lead.pipeline_stage) {
    const target = update.new_pipeline_stage;
    if (target === 'verbal_yes') {
      log.info(
        { lead: lead._id, from: lead.pipeline_stage, to: target },
        'Pipeline stage transition'
      );
      // Single write site (mirrors advanceLeadToWon/advanceLeadToDemoBooked's
      // atomic-CAS discipline) — stamps expected_close_date in the SAME update.
      const expectedCloseDate = parseExpectedCloseDate(update.expected_close_date);
      const advanced = await advanceLeadToVerbalYes(lead, expectedCloseDate);
      if (advanced) {
        lead.pipeline_stage = advanced.pipeline_stage;
        lead.expected_close_date = advanced.expected_close_date;

        // verbal_yes is the ONLY signal
        // that tells the operator to run /propose; there is no other trigger
        // anywhere in the funnel. Fire-and-forget (mirrors the deal_weight/
        // bandit/enrichment fire-and-forget discipline) so a Telegram hiccup
        // never blocks the reply pipeline — sendToOperatorCritical already
        // retries with backoff and logs a loud [ALERT DELIVERY FAILED] on
        // exhaustion, so a dropped card is never silent.
        const tierHint = recommendProposalTier({
          deal_weight: lead.deal_weight ?? 0,
          icp_score: lead.icp_score ?? 0,
          signals: {
            estimated_store_count: (lead.signals as { estimated_store_count?: number } | undefined)
              ?.estimated_store_count,
          },
        });
        sendToOperatorCritical(
          lead.brand ?? defaultBrand(),
          buildVerbalYesAlertText(lead.business_name, tierHint, String(lead._id)),
        ).catch((err) =>
          log.warn({ err: (err as Error).message, lead: lead._id }, 'verbal_yes operator alert failed'),
        );
      }
    } else if (PLANNER_SETTABLE_STAGES.has(target)) {
      // an allowed conversational transition — apply it directly.
      log.info(
        { lead: lead._id, from: lead.pipeline_stage, to: target },
        'Pipeline stage transition'
      );
      lead.pipeline_stage = target as LeadHydrated['pipeline_stage'];
    } else {
      // a lifecycle / terminal-commit stage the planner is NOT
      // allowed to set. Reachable only via its dedicated CAS writer — DROP it
      // here (fail-closed) so a hallucinated demo_booked/won never mutates the
      // lead. deal_weight / detected_* signals below still apply this turn.
      log.warn(
        { lead: lead._id, current_stage: lead.pipeline_stage, dropped_stage: target },
        'Planner-emitted non-conversational stage DROPPED — lifecycle/terminal stages are set only by their dedicated CAS writers',
      );
    }
  }

  // Merge detected_pains_so_far into lead.signals.detected_pains (idempotent set)
  if (update.detected_pains?.length) {
    const existing = ((lead.signals as { detected_pains?: string[] })?.detected_pains ?? []) as string[];
    const merged = Array.from(new Set([...existing, ...update.detected_pains]));
    if (!lead.signals) {
      lead.signals = {} as LeadHydrated['signals'];
    }
    (lead.signals as { detected_pains?: string[] }).detected_pains = merged;
    lead.markModified('signals');
  }

  // Merge detected_signals_positive/_negative into lead.signals (idempotent
  // set) — mirrors the detected_pains merge above exactly. Both
  // detected_pains and these two are now declared schema paths
  // (db/models/lead.ts), so the merge actually round-trips through Mongo
  // instead of being silently stripped by strict-mode subdocument casting.
  // Feeds expansion-nudge.ts's business_growth_mentioned trigger.
  if (update.detected_signals_positive?.length) {
    const existing = ((lead.signals as { detected_signals_positive?: string[] })?.detected_signals_positive ?? []) as string[];
    const merged = Array.from(new Set([...existing, ...update.detected_signals_positive]));
    if (!lead.signals) {
      lead.signals = {} as LeadHydrated['signals'];
    }
    (lead.signals as { detected_signals_positive?: string[] }).detected_signals_positive = merged;
    lead.markModified('signals');
  }
  if (update.detected_signals_negative?.length) {
    const existing = ((lead.signals as { detected_signals_negative?: string[] })?.detected_signals_negative ?? []) as string[];
    const merged = Array.from(new Set([...existing, ...update.detected_signals_negative]));
    if (!lead.signals) {
      lead.signals = {} as LeadHydrated['signals'];
    }
    (lead.signals as { detected_signals_negative?: string[] }).detected_signals_negative = merged;
    lead.markModified('signals');
  }

  await lead.save();
}

// Test-only export — mirrors _buildEscalationTextForTest/_buildSoftMatchTextForTest's
// established pattern of exposing an otherwise-private function so a unit test can
// drive it directly without fighting the mock planner's length-based variant
// selection (see tests/unit/onboarding-expansion-sweep.test.mjs).
export { applyLeadStateUpdate as _applyLeadStateUpdateForTest };

// ============================================================
// Persist suppression for an inbound opt-out on any channel.
// Sets the universal pipeline_stage gate (do_not_contact) AND
// the email-specific unsubscribed flag so both execution paths block.
// Idempotent: safe to call multiple times.
// ============================================================
async function persistOptOutSuppression(lead: LeadHydrated): Promise<void> {
  // Per-doc channel flags
  if (lead.channels?.email) {
    lead.channels.email.unsubscribed = true;
    lead.channels.email.unsubscribedAt = new Date();
    lead.markModified('channels.email');
  }
  if (lead.channels?.whatsapp) {
    lead.channels.whatsapp.opted_in = false;
    lead.markModified('channels.whatsapp');
  }
  lead.pipeline_stage = 'do_not_contact' as LeadHydrated['pipeline_stage'];
  await lead.save();

  // Global suppression — ensures duplicate lead docs for the same identity are also blocked
  const emailAddress = lead.channels?.email?.address?.toLowerCase().trim();
  if (emailAddress) {
    await EmailSuppression.updateOne(
      { address: emailAddress },
      { $set: { address: emailAddress, source: 'unsubscribe_link', lead_id: lead._id } },
      { upsert: true },
    );
  }

  // Global suppression via the single shared insert path (suppressPhone) — the
  // SAME path the voice `do_not_call` outcome uses, so there is one list, not two.
  const rawPhone = lead.channels?.whatsapp?.number;
  if (rawPhone) {
    await suppressPhone(rawPhone, 'opt_out', lead._id);
  }

  log.warn(
    {
      lead_id: String(lead._id),
      email_suppressed: !!emailAddress,
      phone_suppressed: !!rawPhone,
    },
    'Lead suppressed: opt_out intent — do_not_contact, per-doc flags set, global suppression upserted',
  );
}

// ============================================================
// Create draft Message in pending state, then route to approval
// ============================================================
interface DraftRouting {
  lead: LeadHydrated;
  conversation: { _id: unknown };
  replying_to: Types.ObjectId;
  account_id: Types.ObjectId;
  body: string;
  source: 'kb' | 'ai' | 'manual';
  /** Channel the reply should go out on — set from the inbound msg.channel so a
   *  multi-channel lead is answered on the channel they wrote in. Falls back to
   *  detectChannelFromLead only when unset. */
  channel?: ChannelKind;
  intent: string;
  variant_label: string;
  ai_cost_inr: number;
  ai_model?: string;
  plan?: PlannerOutput;
  docs_grounded?: string[];
  /** the REAL match confidence from whichever
   *  layer produced this draft — KB exact match, followup cache (its match
   *  score), or semantic KB match. Falls back to `plan?.confidence` for the AI
   *  planner path (which doesn't set this directly, `plan` already carries it),
   *  then to 1.0 only when neither is available. Previously every non-planner
   *  layer silently persisted a hardcoded 1.0 and never fed the low-confidence
   *  review override, so a low-scoring cache/semantic match could never route
   *  to review — see resolveApprovalMode below. */
  confidence?: number;
}

interface DraftRouteResult {
  outcome: 'draft_routed' | 'suppressed';
  draft_id?: string;
}

async function createDraftAndRoute(r: DraftRouting): Promise<DraftRouteResult> {
  // Opt-out interception: persist suppression and do NOT create a draft.
  // Handles opt_out arriving via any of the 4 inbound layers (KB, cache,
  // semantic KB, or planner). The lead is suppressed before any draft is created
  // so no approval card or outbound message is ever queued.
  if (r.intent === 'opt_out') {
    await persistOptOutSuppression(r.lead);
    log.info(
      { lead_id: String(r.lead._id), channel: r.channel ?? 'unknown' },
      'opt_out intent — lead suppressed, no outbound draft created',
    );
    return { outcome: 'suppressed' };
  }

  const replyChannel = resolveReplyChannel(r);
  // Per-brand approval resolution. The brand rides on the lead; an
  // absent value falls back to defaultBrand() so the single-brand path is unchanged.
  const brand = r.lead.brand ?? defaultBrand();
  const approvalStage = intentToApprovalStage(r.intent, r.lead.pipeline_stage as PipelineStage, r.source, brand);
  const mode = resolveApprovalMode(approvalStage, r, brand);

  // grounding-check + price-guard, BEFORE approval routing.
  // An unsupported factual claim or a wrong price forces the draft to human review
  // (auto→review — never a silent hard-block) and alerts the operator. The check is
  // awaited (its verdict decides routing) but fully non-fatal: any failure of the
  // check itself is swallowed and the draft routes as originally computed, so the
  // reply pipeline is never blocked. price-guard runs on every draft; the Haiku
  // claim-extraction only fires for AI drafts (KB/cache/semantic are vetted copy).
  let effectiveMode = mode;
  let hallucinationFlags = 0;
  let hallucinationCheck: { checked_at: Date; unsupported_claims: string[]; price_mismatches: string[]; unfilled_blanks: string[] } | undefined;
  // evaluateDraftSafety's Haiku claim-extraction (source:'ai'
  // only — see grounding-check.ts) spends real money that was previously
  // computed and then discarded: Message.ai_cost_inr only ever carried r.ai_cost_inr
  // (the draft-generation cost), so this call's cost was silently missing from
  // every cost rollup keyed off Message.ai_cost_inr (score-conversation.ts's
  // ai_cost_inr_total, /score, the dashboard's cost panel). Joined into the SAME
  // draft's ai_cost_inr below — this is the only evaluateDraftSafety call in this
  // function, so there is no double-count risk against a second draft.
  let groundingAiCostInr = 0;
  try {
    const safety = await evaluateDraftSafety({
      body: r.body,
      brand,
      source: r.source,
      grounding_sources: r.docs_grounded ?? [],
      planner_claims: r.plan?.claims,
      lead_id: String(r.lead._id),
      conversation_id: String(r.conversation._id),
      triggering_message_id: String(r.replying_to),
    });
    groundingAiCostInr = safety.ai_cost_inr;
    if (safety.flagged) {
      hallucinationFlags = safety.flag_count;
      hallucinationCheck = {
        checked_at: new Date(),
        unsupported_claims: safety.unsupported_claims,
        price_mismatches: safety.price_mismatches,
        unfilled_blanks: safety.unfilled_blanks,
      };
      effectiveMode = forcedReviewMode(mode, safety);
      log.warn(
        {
          lead: String(r.lead._id),
          variant: r.variant_label,
          flags: hallucinationFlags,
          unsupported: safety.unsupported_claims,
          price_mismatches: safety.price_mismatches,
          unfilled_blanks: safety.unfilled_blanks,
          was_mode: mode,
        },
        'Grounding/price guard flagged draft — forcing review',
      );
      // Fire-and-forget operator alert, off the hot path.
      sendToOperator(brand, buildHallucinationAlert(r.lead.business_name, r.variant_label, safety))
        .then((sent) => {
          if (!sent) log.warn({ lead: String(r.lead._id) }, 'Hallucination alert not delivered — non-fatal');
        })
        .catch((err) => log.warn({ err: (err as Error).message }, 'Hallucination alert send failed — non-fatal'));

      // The draft wanted to concede money. Holding it in review answers "should
      // this text go out?" but never "do I have room at all?" — so the same
      // discount gets re-drafted, re-flagged and re-reviewed on every turn.
      // Asking the POLICY question once puts the answer in operator_briefings,
      // which the planner reads, so the agent stops guessing at the floor.
      maybeAskAboutDiscount(r, brand, safety.price_mismatches).catch((err: Error) =>
        log.warn({ err: err.message, lead: String(r.lead._id) }, 'Discount question failed — non-fatal'),
      );
    }
  } catch (err) {
    log.warn(
      { err: (err as Error).message, lead: String(r.lead._id) },
      'Grounding/price check failed — non-fatal, routing as computed',
    );
  }

  // a demo_request draft routed to the review-mode
  // meeting_booking_attempt stage gets 3-5 real calendar slots attached, so
  // the approval card (and /draft <id>) can render one-tap booking buttons
  // instead of the generic Send/Edit/Reject-only card. Computed here (not
  // fire-and-forget) because the approval card needs it synchronously to
  // render — but wrapped so a calendar failure never blocks the draft/reply
  // pipeline; it just falls back to a plain approval card.
  let bookingSlots: BookingSlot[] = [];
  if (approvalStage === 'meeting_booking_attempt') {
    try {
      bookingSlots = await getSlotsForLead(r.lead);
    } catch (err) {
      log.warn(
        { err: (err as Error).message, lead: String(r.lead._id) },
        'Slot lookup failed — approval card falls back to plain send/edit/reject',
      );
    }
  }

  // One canonical outbound draft per inbound Message. This deterministic _id
  // closes every retry/crash window after planning: replaying the turn can only
  // recover and route the same draft, never create a second real send.
  const draftId = deterministicInboundDraftId(brand, r.replying_to);
  const outreachMetadata: Record<string, unknown> = {
    inbound_reply_to: String(r.replying_to),
    ...(bookingSlots.length > 0 ? { booking_slots: bookingSlots } : {}),
  };

  // Email: inherit the thread from the message being answered, so the agent's
  // reply lands INSIDE the prospect's existing thread with their own subject
  // line, instead of opening a new one titled 'Regarding your
  // bakery' (the adapter's generic fallback, which is what every reply used
  // to get because intent_id is not resolved at the dispatch site).
  //
  // Fully non-fatal and off the critical path's correctness: any failure leaves
  // the metadata absent, and the adapter then behaves exactly as it did before
  // threading existed. Never block a reply on a nicety.
  if (replyChannel === 'email') {
    try {
      const parent = await Message.findOne(withBrand(brand, { _id: r.replying_to }))
        .select('outreach_metadata')
        .lean();
      const parentEnvelope = readEnvelope((parent as { outreach_metadata?: unknown } | null)?.outreach_metadata);
      const subject = replySubject(parentEnvelope?.subject);
      const inReplyTo = parentEnvelope?.message_id;
      if (subject || inReplyTo) {
        outreachMetadata['email'] = {
          ...(subject && { subject }),
          ...(inReplyTo && { in_reply_to: inReplyTo, references: nextReferences(parentEnvelope) }),
        };
      }
    } catch (err) {
      log.warn(
        { err: (err as Error).message, lead: String(r.lead._id) },
        'Email thread inheritance failed — non-fatal, reply sends as a new thread',
      );
    }
  }
  const upsert = await Message.findOneAndUpdate(
    withBrand(brand, { _id: draftId }),
    {
      $setOnInsert: {
        conversation_id: r.conversation._id,
        lead_id: r.lead._id,
        account_id: r.account_id,
    // stamp the lead's (= receiving) brand on the outbound draft rather
    // than relying on the schema default thunk (defaultBrand()). This is LOAD-BEARING
    // for the learning loop: bandit credit recovers brand from the outbound Message
    // (bandit.ts:355), so an un-stamped globex draft would credit the acme arm.
    // Also keeps the brand-fronted approval-queue index ({brand,'approval.status'})
    // filing the draft under the correct brand. Byte-identical for single-brand.
        brand,
        channel: replyChannel,
        direction: 'outbound',
        body: r.body,
        source: r.source,
        variant_label: r.variant_label,
        intent_classification: {
          confidence: r.confidence ?? r.plan?.confidence ?? 1.0,
        },
        ai_cost_inr: r.ai_cost_inr + groundingAiCostInr,
        ai_model: r.ai_model,
        approval: {
          mode: effectiveMode,
          status: effectiveMode === 'auto' ? 'approved' : 'pending',
          original_draft: r.body,
        },
        hallucination_flags: hallucinationFlags,
        ...(hallucinationCheck
          ? { hallucination_check: hallucinationCheck }
          : {}),
        outreach_metadata: outreachMetadata,
      },
    },
    {
      upsert: true,
      returnDocument: 'after',
      includeResultMetadata: true,
      setDefaultsOnInsert: true,
    },
  );
  const draft = upsert.value as HydratedDocument<MessageDoc> | null;
  if (!draft) throw new Error('inbound_draft_upsert_returned_no_document');
  const draftWasExisting = upsert.lastErrorObject?.updatedExisting === true;

  log.info(
    {
      draft_id: String(draft._id),
      lead: r.lead._id,
      intent: r.intent,
      stage: approvalStage,
      mode: effectiveMode,
      ...(hallucinationFlags > 0 && { hallucination_flags: hallucinationFlags, forced_review_from: mode }),
    },
    draftWasExisting ? 'Existing inbound draft recovered' : 'Draft created'
  );

  const persistedMode = draft.approval?.mode ?? effectiveMode;
  if (persistedMode === 'auto') {
    const dispatch = await dispatchApprovedDraft(String(draft._id), r);
    if (!dispatch.ok) {
      throw new Error(`inbound_auto_dispatch_not_queued:${dispatch.reason ?? 'unknown'}`);
    }
    return { outcome: 'draft_routed', draft_id: String(draft._id) };
  }

  // Review mode → Telegram card. Once a card delivery is confirmed, persist a
  // marker so a later inbound-processing retry does not duplicate the card. A
  // false result still leaves the durable pending draft visible via /draft.
  const existingMetadata = (draft.outreach_metadata ?? {}) as Record<string, unknown>;
  if (!existingMetadata['approval_card_sent_at']) {
    const cardSent = await sendApprovalCard(
      String(draft._id),
      approvalStage,
      r,
      bookingSlots,
    );
    if (cardSent) {
      await Message.updateOne(
        withBrand(brand, { _id: draft._id }),
        {
          $set: {
            'outreach_metadata.approval_card_sent_at': new Date(),
          },
        },
      );
    }
  }
  return { outcome: 'draft_routed', draft_id: String(draft._id) };
}

// ============================================================
// Voice-note touch — generate a WhatsApp voice note, persist
// it as an approval-gated draft, and route it through the SAME approval card +
// (on Send) executeDispatch → guardSend → adapter path as a text touch. There is
// NO auto-send bypass: a voice note is ALWAYS review-gated so the operator hears
// the exact synthesized clip (the audio preview) before it dispatches.
// ============================================================
export interface VoiceNoteTouchInput {
  lead: LeadHydrated;
  account_id: Types.ObjectId;
  /** Outreach angle (matches an opener template / sequence step) — drives the
   *  script the generator produces. */
  angle: string;
  /** Existing conversation to file the draft under; a cold opener may have none,
   *  in which case the WhatsApp conversation is looked up / created. */
  conversation_id?: Types.ObjectId;
  brand?: string;
  /** Test seam — bypass script generation with a fixed script (mirrors Phase
   *  60's generateVoiceNote `scriptOverride`). Production callers never set it;
   *  it makes the dispatch path testable with controlled copy instead of
   *  depending on generated text. Still runs the real grounding-check + TTS. */
  scriptOverride?: VoiceNoteScriptResult;
}

export interface VoiceNoteTouchResult {
  ok: boolean;
  /** When ok:false — the park/skip reason from the generator (e.g.
   *  'voice_note_unavailable:no_TTS_API_KEY', 'grounding_check_flagged'). */
  reason?: string;
  draft_id?: string;
  /** Whether the approval card actually reached the operator's Telegram (
   *  mirrors expansion-nudge.ts's card_sent). Undefined when
   *  ok:false (no draft was ever created, so no card was attempted). A caller
   *  that needs "was the operator actually notified" (as opposed to "does a
   *  draft exist") should check this rather than just `ok`. */
  card_sent?: boolean;
}

export async function createVoiceNoteTouchAndRoute(
  input: VoiceNoteTouchInput,
): Promise<VoiceNoteTouchResult> {
  const brand = input.brand ?? input.lead.brand ?? defaultBrand();

  // The pipeline: script → grounding-check → TTS synthesis. A flagged
  // script or an unavailable TTS provider PARKS this touch (the ChannelHold
  // pattern per the handoff) — never a throw, never a fabricated stand-in, and
  // no draft is created, so nothing can slip past approval.
  const generated = await generateVoiceNote(
    input.lead as unknown as VoiceNoteLeadLike,
    input.angle,
    { brand, ...(input.scriptOverride && { scriptOverride: input.scriptOverride }) },
  );
  if (!generated.ok) {
    log.info(
      { lead_id: String(input.lead._id), angle: input.angle, reason: generated.reason },
      'Voice-note touch parked (generation unavailable) — no draft created',
    );
    return { ok: false, reason: generated.reason };
  }

  const { script, audio } = generated;

  const conversationId =
    input.conversation_id ??
    ((await lookupOrCreateConversation(input.lead._id as Types.ObjectId, 'whatsapp', brand))
      ._id as Types.ObjectId);

  const draft = await Message.create({
    conversation_id: conversationId,
    lead_id: input.lead._id,
    account_id: input.account_id,
    // stamp the receiving brand (bandit credit recovers brand off
    // the outbound Message — see createDraftAndRoute). Byte-identical single-brand.
    brand,
    channel: 'whatsapp',
    direction: 'outbound',
    // The script text is the human-readable body (what the audio says) — used for
    // the card render, ops debugging, and as the plain-text fallback.
    body: script.script,
    source: script.source, // 'kb' | 'ai' — mirrors the script's provenance
    // Persist the variant_label convention (criterion 4) so the bandit /
    // analytics loop credits the SAME arm a spoken-or-typed touch would:
    // opener:<family>/<letter> (KB path) or AI:voice_note/<angle> (AI fallback).
    variant_label: script.variant_label,
    // ALWAYS review — a voice note never auto-sends (criterion 2).
    approval: { mode: 'review', status: 'pending', original_draft: script.script },
    // The synthesized audio (base64) rides WITH the draft so executeDispatch sends
    // the EXACT clip the operator approved — no re-synthesis at dispatch time.
    outreach_metadata: {
      // Proactive sequence touch — counts against outreach.channel_caps.
      cold_outbound: true,
      voice_note: {
        audio_base64: audio.bytes.toString('base64'),
        mime_type: audio.mime_type,
        provider: audio.provider,
        intro_clip_included: audio.intro_clip_included,
        angle: input.angle,
      },
    },
  });

  log.info(
    {
      draft_id: String(draft._id),
      lead: String(input.lead._id),
      angle: input.angle,
      variant: script.variant_label,
      provider: audio.provider,
      mime: audio.mime_type,
    },
    'Voice-note draft created — routing to approval (review-gated, no auto-send)',
  );

  const cardSent = await sendApprovalCard(
    String(draft._id),
    'voice_note_touch',
    {
      lead: input.lead,
      account_id: input.account_id,
      variant_label: script.variant_label,
      body: script.script,
      channel: 'whatsapp',
    },
    [],
    {
      bytes: audio.bytes,
      mime_type: audio.mime_type,
      provider: audio.provider,
      intro_clip_included: audio.intro_clip_included,
    },
  );
  if (!cardSent) {
    log.warn(
      { draft_id: String(draft._id), lead_id: String(input.lead._id) },
      'Voice-note approval card send failed — draft still exists, reachable via /draft pending',
    );
  }

  return { ok: true, draft_id: String(draft._id), card_sent: cardSent };
}

export function resolveApprovalMode(stage: string, r: DraftRouting, brand?: string): 'auto' | 'review' {
  // Resolve the matrix AND shadow_mode through the brand-overlaid view so a
  // per-brand approval/shadow override actually reaches the computed mode. The
  // brand rides on the lead; defaultBrand() keeps the single-brand path identical.
  const view = config().forBrand(brand ?? r.lead.brand ?? defaultBrand());
  const matrix = (view.approvalMatrix as { approval_matrix?: Record<string, { mode: string }> })
    ?.approval_matrix;
  const entry = matrix?.[stage];
  const baseMode: 'auto' | 'review' = entry?.mode === 'auto' ? 'auto' : 'review';

  const overrides = (view.approvalMatrix as { global_overrides?: { low_confidence_threshold?: number; high_value_lead_threshold?: number; kill_switch?: boolean } })?.global_overrides;

  // read whichever real confidence this draft carries —
  // r.confidence (KB/cache/semantic layers) or r.plan.confidence (AI planner
  // path) — not just the planner path. Previously gated on `!!r.plan` alone,
  // so a low-scoring cache/semantic match could never trip this override.
  const resolvedConfidence = r.confidence ?? r.plan?.confidence;
  const lowConfidence =
    resolvedConfidence !== undefined &&
    overrides?.low_confidence_threshold !== undefined &&
    resolvedConfidence < overrides.low_confidence_threshold;
  const highValue = r.lead.deal_weight >= (overrides?.high_value_lead_threshold ?? 80);

  // Auto-flip override. computeApprovalMode guarantees kill-switch /
  // shadow / low-confidence / high-value still win over the override.
  // Forward the resolved brand so per-brand overrides are isolated (Bug #1 fix).
  const resolvedBrand = brand ?? r.lead.brand ?? defaultBrand();
  return computeApprovalMode({
    baseMode,
    overrideMode: getOverrideMode(resolvedBrand, stage),
    killSwitch: !!overrides?.kill_switch,
    shadow: view.isShadowMode(),
    lowConfidence,
    highValue,
    // Per-lead operator takeover. The agent keeps drafting on a held lead — that
    // is the point of "draft for me, never send" — but the send stays a human
    // action, so an `auto` stage cannot dispatch behind the operator's back.
    manualHold: isAgentSendHeld(r.lead as Parameters<typeof isAgentSendHeld>[0]),
  });
}

/** The subset of DraftRouting the approval card actually renders. Narrowed so
 *  the voice-note touch (which is not an inbound-reply DraftRouting) can reuse
 *  the same card-send path without fabricating unrelated routing fields. */
type ApprovalCardRouting = Pick<
  DraftRouting,
  'lead' | 'account_id' | 'variant_label' | 'body' | 'channel' | 'docs_grounded' | 'plan'
>;

/** Voice-note audio + provenance for the approval card. Present only for a
 *  voice-note touch — its bytes are sent to the operator as a Telegram audio
 *  preview and its metadata renders the card's voice-note indicator line. */
interface ApprovalCardVoiceNote {
  bytes: Buffer;
  mime_type: string;
  provider: string;
  intro_clip_included?: boolean;
}

/**
 * Builds + sends a Telegram approval card for a drafted Message. Exported (phase
 * 144) so a caller outside the inbound-reply turn — e.g.
 * expansion-nudge.ts's daily sweep — can reuse the SAME card-build-and-send path
 * rather than re-implementing Telegram plumbing. Returns whether the card
 * actually reached Telegram (false on DISABLE_TELEGRAM_SEND, no configured
 * chat, or a Telegram API error) so a caller that gates a "sent" timestamp on
 * real delivery (not on drafting) can act on the result.
 */
export async function sendApprovalCard(
  draft_id: string,
  stage: string,
  r: ApprovalCardRouting,
  bookingSlots: BookingSlot[] = [],
  voiceNote?: ApprovalCardVoiceNote,
): Promise<boolean> {
  // Tests (and any caller that explicitly opts out) must not hit the live
  // Telegram API — mirrors notify()/sendToOperatorCritical()'s guard exactly.
  if (process.env.DISABLE_TELEGRAM_SEND === '1') {
    log.debug({ draft_id }, 'Telegram send disabled (DISABLE_TELEGRAM_SEND=1) — approval card skipped');
    return false;
  }

  // Route through the ONE operator-chat seam: the card carries an inline
  // keyboard, so it can't go through sendToOperator (text-only), but it resolves its
  // destination through the SAME operatorChatId(brand) the seam uses — flipping a
  // brand to a dedicated chat is the same one overlay field. Brand rides on the lead.
  const brand = r.lead.brand ?? defaultBrand();
  const chat = operatorChatId(brand);
  if (!chat) {
    log.warn('No operator chat configured — cannot send approval card');
    return false;
  }

  // for a voice-note touch, send the synthesized audio to the operator as a
  // Telegram audio preview BEFORE the card, so they can hear the exact clip they're
  // approving. Best-effort (respects DISABLE_TELEGRAM_SEND, never throws) — a
  // failed preview must not block the approval card or the touch.
  if (voiceNote) {
    await sendVoiceNotePreviewToOperator(
      brand,
      voiceNote.bytes,
      voiceNote.mime_type,
      `🎙️ Voice-note preview — ${escapeMarkdownLegacy(String(r.lead.business_name))}`,
    );
  }

  // Resolve account for display
  const account = await Account.findOne(withBrand(brand, { _id: r.account_id }));
  const replyChannel = resolveReplyChannel(r);
  const channelLabel = account
    ? `${replyChannel} · ${account.account_key} (${account.persona})`
    : `${replyChannel}`;

  const card = buildApprovalCard({
    brand,
    draft_id,
    stage,
    lead_summary: `${r.lead.business_name} (${r.lead.pipeline_stage})`, // allowlist: escaped inside buildApprovalCard()
    deal_weight: r.lead.deal_weight,
    channel_label: channelLabel,
    variant_label: r.variant_label,
    body: r.body,
    grounded_in: r.docs_grounded?.map((d) => d.slice(0, 60) + '...'),
    risk_flags: r.plan?.risk_flags,
    ...(voiceNote && {
      voice_note: {
        mime_type: voiceNote.mime_type,
        provider: voiceNote.provider,
        intro_clip_included: voiceNote.intro_clip_included,
      },
    }),
    ...(bookingSlots.length > 0 && {
      slot_buttons: bookingSlots.map((s, i) => ({
        text: formatSlotLabel(s),
        callback_data: `book:slot:${draft_id}:${i}`,
      })),
    }),
  });

  try {
    await bot().telegram.sendMessage(chat, card.text, {
      parse_mode: 'Markdown',
      reply_markup: card.keyboard,
    });
    log.info({ draft_id }, 'Approval card sent to Telegram');
    return true;
  } catch (err) {
    log.error({ err: (err as Error).message, draft_id }, 'Failed to send approval card');
    return false;
  }
}

// ============================================================
// Dispatch — public entry point used by approval handler.
// Just enqueues to the `outbound-sends` queue; the worker does the actual work.
// ============================================================

// The only approval states a dispatch may start from. 'pending'/'edited' are
// dispatchable because the operator's Send tap IS the approval act;
// 'dispatch_failed' is the /draft retry path. 'rejected' is refused (a stale
// card button or /draft retry must never resurrect a rejected draft into the
// worker-claimable 'queued' state), and 'sending' is refused (flipping an
// in-flight claim back to 'queued' would let a second worker re-claim it).
const DISPATCHABLE_STATUSES = new Set(['pending', 'approved', 'edited', 'dispatch_failed']);

export async function dispatchApprovedDraft(
  draft_id: string,
  context?: Partial<DraftRouting> & { brand?: string },
): Promise<{ ok: boolean; queued?: boolean; reason?: string; job_id?: string }> {
  if (!Types.ObjectId.isValid(draft_id)) {
    log.error({ draft_id }, 'Invalid draft id');
    return { ok: false, reason: 'not_found' };
  }

  const brand = context?.brand ?? context?.lead?.brand ?? defaultBrand();
  const actionAt = new Date();
  const claimed = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draft_id),
      'approval.status': { $in: [...DISPATCHABLE_STATUSES] },
    }),
    {
      $set: {
        'approval.status': 'queued',
        'approval.approver_action_at': actionAt,
      },
    },
    { returnDocument: 'after' },
  );

  // A second caller may race after the first has already transitioned the draft
  // to queued. It must reuse the same stable BullMQ job, never rewrite a sending
  // claim or resurrect a terminal state.
  const draft = claimed ?? await Message.findOne(withBrand(brand, { _id: draft_id }));
  if (!draft) {
    log.error({ draft_id }, 'Draft not found');
    return { ok: false, reason: 'not_found' };
  }
  if (draft.approval?.status === 'sent') {
    return { ok: true, reason: 'already_sent' };
  }
  if (draft.approval?.status !== 'queued') {
    const status = draft.approval?.status ?? 'unknown';
    log.warn({ draft_id, status }, 'Dispatch refused — draft status is not dispatchable');
    return { ok: false, reason: status === 'sending' ? 'in_flight' : status };
  }

  let queued: Awaited<ReturnType<typeof enqueueChecked<'outbound-sends'>>>;
  try {
    queued = await enqueueChecked(
      'outbound-sends',
      {
        draft_id: String(draft._id),
        lead_id: String(draft.lead_id),
        account_id: String(draft.account_id),
        brand,
        channel: draft.channel as ChannelKind,
        body: draft.body,
      },
      // BullMQ custom ids in this codebase use three colon-delimited segments.
      // The stable draft-derived id dedupes concurrent Send taps and lets the
      // queued-draft reconciler safely recreate missing jobs after a crash.
      { jobId: `outbound:${String(draft._id)}:send` },
    );
  } catch (err) {
    // Roll back only the transition owned by this invocation. If the process
    // crashes before enqueue, the maintenance reconciliation also scans queued
    // drafts, closing the remaining crash window.
    if (claimed) {
      await Message.updateOne(
        withBrand(brand, {
          _id: claimed._id,
          'approval.status': 'queued',
          'approval.approver_action_at': actionAt,
        }),
        { $set: { 'approval.status': 'approved' } },
      ).catch((rollbackErr) =>
        log.warn(
          { draft_id, err: (rollbackErr as Error).message },
          'Dispatch enqueue failed and queued-state rollback also failed',
        ),
      );
    }
    throw err;
  }

  log.info({ draft_id, job_id: queued.job_id, added: queued.added }, 'Dispatch enqueued');
  return { ok: true, queued: true, job_id: queued.job_id };
}

// ============================================================
// executeDispatch — the actual send work, called by outbound-send worker.
// Returns the result for the worker to categorize as retryable / non-retryable.
// ============================================================
export interface DispatchResult {
  ok: boolean;
  reason?:
    | 'not_found'
    | 'lead_not_found'
    | 'no_recipient'
    | 'suppressed'
    | 'whitelist_block'
    | 'dry_run'
    | 'halted'
    | 'shadow_mode'
    | 'daily_cap_reached'
    | 'channel_adapter_not_wired'
    | 'channel_adapter_error'
    | 'channel_rate_limited'    // transient 429/throttle; retried by BullMQ backoff
    | 'in_flight'
    | 'delivery_unknown'
    | 'already_sent'
    // Voice pre-dial compliance blocks — surfaced verbatim from
    // placeCallForLead's voicePreDialCheck / account gauntlet so the touch-runner
    // (and logs) see WHY a voice touch held/parked instead of a generic reason.
    // A blocked voice touch NEVER dials (the block is checked before adapter.send).
    | 'account_not_found'
    | 'dnd_registered'
    | 'outside_call_window'
    | 'per_lead_attempt_cap';
  provider_message_id?: string;
}

interface DispatchExecutionState {
  counterReservation: SendCounterReservation | null;
  delivered: boolean;
}

const NON_RETRYABLE_REASONS = new Set<DispatchResult['reason']>([
  'not_found',
  'lead_not_found',
  'no_recipient',
  'suppressed',                  // do_not_contact pipeline stage or explicit unsubscribe
  'whitelist_block',
  'dry_run',
  'halted',
  'shadow_mode',
  'already_sent',
  'in_flight',
  'delivery_unknown',
  'daily_cap_reached',          // could be soft-retried tomorrow; mark as failed for now
  'channel_adapter_not_wired',  // until adapter exists
  'channel_adapter_error',      // idempotency key covers deduplication; don't retry
  // Voice pre-dial compliance blocks: a DND/window/cap/account block
  // is non-retryable in the worker sense — retrying the same instant re-fails
  // (mirrors daily_cap_reached: could be soft-retried later, marked failed now).
  'account_not_found',
  'dnd_registered',
  'outside_call_window',
  'per_lead_attempt_cap',
]);

export function isNonRetryable(reason: DispatchResult['reason']): boolean {
  return reason !== undefined && NON_RETRYABLE_REASONS.has(reason);
}

// ── Config/environment-level adapter blocks (vs per-recipient blocks) ────────
// Every adapter.canSend() rejection collapses to 'channel_adapter_error', which
// is non-retryable — correct, since no retry fixes either kind. But that also
// means the BullMQ job COMPLETES: worker.on('failed') never fires, the DLQ depth
// check never sees it, and the only trace is a log.warn. That silence is fine for
// a PER-RECIPIENT rejection (invalid_phone, wa_opt_in_required, invalid_ig_handle,
// ig_no_lead_for_handle, ig_no_igsid_for_handle, ig_outside_24h_window,
// invalid_email_format) — those are normal, expected, and the NEXT draft on the
// same channel may well pass.
//
// It is NOT fine for a CONFIG-level rejection: the channel is off for EVERY
// message and will keep silently eating approved drafts until a human edits
// config or env. Those get a real operator alert below. Keep this map in sync
// with the adapters' canSend() reason strings:
//   whatsapp-adapter.ts  → wa_disabled_in_config, wa_token_missing
//   instagram-adapter.ts → ig_disabled_in_config, ig_token_missing
//   sms-adapter.ts / voice-adapter.ts / email-adapter.ts → recipient-shape
//     checks only; they have no config-level canSend block to classify.
// Values are the EXACT knob the operator must change — an alert that names the
// symptom but not the fix just moves the debugging cost onto Alex at 2am.
//
// Every identifier below MUST stay inside backticks. The alert ships as Telegram
// legacy Markdown (notify's parse_mode), where a bare `_` opens an italic entity:
// one unbalanced underscore in `live_adapters` / `WHATSAPP_ACCESS_TOKEN` makes
// Telegram 400 the message, and the alert about the silent failure would itself
// fail silently. Backticked text is a code span and is not re-parsed.
const CONFIG_LEVEL_CANSEND_BLOCKS: Readonly<Record<string, string>> = Object.freeze({
  wa_disabled_in_config:
    'set `outreach.whatsapp.enabled: true` in `config/agent.yaml` (or the `AGENT_ENV` overlay) AND add `whatsapp` to `outreach.live_adapters`',
  wa_token_missing: 'set the `WHATSAPP_ACCESS_TOKEN` env var — it is unset or empty',
  ig_disabled_in_config:
    'set `outreach.instagram.enabled: true` in `config/agent.yaml` (or the `AGENT_ENV` overlay) AND add `instagram` to `outreach.live_adapters`',
  ig_token_missing: 'set the `IG_BRAND_ACCESS_TOKEN` env var — it is unset or empty',
});

/** Re-alert cadence for a config-level channel block. A misconfigured channel
 *  with a 50-draft backlog must produce ONE Telegram message, not 50 — but a
 *  channel still dark three hours later is worth saying again. */
const CONFIG_BLOCK_ALERT_WINDOW_MS = 3 * 60 * 60 * 1000;
/** last-alerted epoch ms, keyed `${brand}:${channel}:${reason}`. Bounded by
 *  brands × channels × the 4 keys above, and expired entries are swept on every
 *  fire, so a long-running worker process cannot accumulate here. */
const _configBlockAlertedAt = new Map<string, number>();

/** Test seam — clears the alert throttle so a test can assert the alert fires
 *  without waiting out CONFIG_BLOCK_ALERT_WINDOW_MS. Never call in production. */
export function __resetConfigBlockAlertThrottleForTest(): void {
  _configBlockAlertedAt.clear();
}

/**
 * Raise (at most once per brand+channel+reason per CONFIG_BLOCK_ALERT_WINDOW_MS)
 * a critical operator alert for a canSend rejection that means the whole channel
 * is switched off. No-op for per-recipient rejections. Fire-and-forget: never
 * awaited, never allowed to change the dispatch outcome.
 */
function maybeAlertConfigLevelChannelBlock(
  brand: string,
  channel: string,
  reason: string | undefined,
  draft_id: string,
): void {
  const fix = reason ? CONFIG_LEVEL_CANSEND_BLOCKS[reason] : undefined;
  if (!fix || !reason) return; // per-recipient rejection — expected, stays quiet

  // Check-and-claim is deliberately SYNCHRONOUS end to end (no await between the
  // get and the set). The outbound worker runs with concurrency > 1 in one Node
  // process, so an await in this window would let N concurrent drafts all read a
  // stale timestamp and each fire an alert — exactly the 50-messages storm the
  // throttle exists to prevent.
  const key = `${brand}:${channel}:${reason}`;
  const now = Date.now();
  const last = _configBlockAlertedAt.get(key);
  if (last !== undefined && now - last < CONFIG_BLOCK_ALERT_WINDOW_MS) return;
  for (const [k, ts] of _configBlockAlertedAt) {
    if (now - ts >= CONFIG_BLOCK_ALERT_WINDOW_MS) _configBlockAlertedAt.delete(k);
  }
  _configBlockAlertedAt.set(key, now);

  // sendToOperatorCritical, NOT notify()/notifyOperatorRespectingFounderState:
  // a dark channel is dropping already-approved replies right now, and the
  // founder-state deferral would hold this behind a deep_work window while the
  // backlog keeps vanishing. Every interpolated value below comes from a closed
  // internal set (channel enum, the map keys above, a hex ObjectId), so no
  // Markdown escaping is needed — same as the delivery-unknown alerts.
  sendToOperatorCritical(
    brand,
    `🚨 *Channel disabled — approved drafts are being dropped*\n\n` +
      `Channel: \`${channel}\`\nReason: \`${reason}\`\nDraft: \`${draft_id}\`\n\n` +
      `The adapter refused at the CONFIG level, so EVERY ${channel} draft is failing the same way ` +
      `(non-retryable — the queue reports success, nothing lands in the DLQ).\n\n` +
      `Fix: ${fix}\n\n` +
      `Muted for ${CONFIG_BLOCK_ALERT_WINDOW_MS / 3_600_000}h per channel+reason. ` +
      `⏳ ACT FAST: stuckApprovedSweep re-tries an approved draft only 3 times ` +
      `(~15/30/45min) and never resets that counter, so drafts already dropped are ` +
      `abandoned permanently after ~1h — fixing the config later will NOT recover them.`,
  )
    // sendToOperatorCritical signals failure by RETURNING false, not by throwing,
    // so a .catch() alone would never see a dead Telegram. Release the throttle
    // slot on failure — otherwise a single dropped alert also mutes this
    // channel+reason for the full window, and the operator learns nothing for 3h
    // while the backlog keeps vanishing. Re-alerting is the safe failure mode.
    .then((sent) => {
      if (!sent) _configBlockAlertedAt.delete(key);
    })
    .catch((err: Error) => {
      _configBlockAlertedAt.delete(key);
      log.warn(
        { draft_id, channel, reason, err: err.message },
        'Config-level channel-block alert failed — non-fatal',
      );
    });
}

// Revert a claimed draft from 'sending' back to 'approved' so the next BullMQ
// retry (if any) can re-claim it. Call on every failure exit after a successful
// claim. Swallows save errors to avoid masking the original failure reason.
async function revertSendClaim(draft: HydratedDocument<MessageDoc>): Promise<void> {
  try {
    await Message.updateOne(
      withBrand(draft.brand ?? defaultBrand(), {
        _id: draft._id,
        'approval.status': 'sending',
      }),
      { $set: { 'approval.status': 'approved' } },
    );
    if (draft.approval) draft.approval.status = 'approved';
  } catch (err) {
    log.warn(
      { err: (err as Error).message, draft_id: String(draft._id) },
      'Failed to revert sending claim — draft may be stuck in sending state',
    );
  }
}

const DELIVERY_IN_FLIGHT_GRACE_MS = 5 * 60_000;

async function recoverDurableDelivery(
  draft: {
    _id: Types.ObjectId;
    brand?: string | null;
    approval?: { status?: string } | null;
    provider_message_id?: string | null;
  },
): Promise<DispatchResult | null> {
  const brand = draft.brand ?? defaultBrand();
  const attempt = await DeliveryAttempt.findOne(
    withBrand(brand, { draft_id: draft._id }),
  ).lean();

  if (attempt?.state === 'accepted' || attempt?.state === 'finalized') {
    const sentAt = attempt.accepted_at ?? new Date();
    await Message.updateOne(
      withBrand(brand, { _id: draft._id, 'approval.status': { $ne: 'sent' } }),
      {
        $set: {
          'approval.status': 'sent',
          sent_at: sentAt,
          ...(attempt.provider_message_id && { provider_message_id: attempt.provider_message_id }),
        },
      },
    );
    await DeliveryAttempt.updateOne(
      withBrand(brand, { _id: attempt._id, state: { $in: ['accepted', 'finalized'] } }),
      { $set: { state: 'finalized', finalized_at: new Date() } },
    ).catch((err) =>
      log.warn({ draft_id: String(draft._id), err: (err as Error).message }, 'Delivery-attempt finalize marker failed'),
    );
    return { ok: true, provider_message_id: attempt.provider_message_id ?? undefined };
  }

  if (attempt?.state === 'delivery_unknown') {
    return { ok: false, reason: 'delivery_unknown' };
  }

  if (attempt?.state === 'provider_call_started') {
    const updatedAt = attempt.updatedAt instanceof Date ? attempt.updatedAt.getTime() : Date.now();
    if (Date.now() - updatedAt < DELIVERY_IN_FLIGHT_GRACE_MS) {
      return { ok: false, reason: 'in_flight' };
    }

    const marked = await DeliveryAttempt.updateOne(
      withBrand(brand, { _id: attempt._id, state: 'provider_call_started' }),
      { $set: { state: 'delivery_unknown', error: 'provider_call_outcome_not_persisted' } },
    );
    if (marked.modifiedCount === 1) {
      await sendToOperatorCritical(
        brand,
        `🚨 *Outbound delivery outcome unknown*\n\nDraft: \`${String(draft._id)}\`\n` +
          `The provider call started but no durable acceptance/failure result was recorded. ` +
          `Automatic resend is blocked to prevent a duplicate. Reconcile with the provider before retrying.`,
      ).catch((err) =>
        log.warn({ draft_id: String(draft._id), err: (err as Error).message }, 'Delivery-unknown alert failed'),
      );
    }
    return { ok: false, reason: 'delivery_unknown' };
  }

  return null;
}

export async function executeDispatch(
  draft_id: string,
  brand: string = defaultBrand(),
): Promise<DispatchResult> {
  // Atomic compare-and-swap: claim the draft by transitioning status into 'sending'.
  // Precondition: status must be in the claimable set ({queued, approved}). This
  // guarantees that two concurrent workers or a crash-and-retry can never both
  // reach the adapter call. 'sending' is deliberately excluded from the precondition
  // so a crash-after-claim leaves the draft stuck (safe: no double-send risk).
  // Recovery: operator manually resets approval.status to 'approved' in Mongo.
  const draft = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draft_id),
      'approval.status': { $in: ['queued', 'approved'] },
    }),
    { $set: { 'approval.status': 'sending' } },
    { returnDocument: 'after' },
  );

  if (!draft) {
    // Claim failed: status is not in the claimable set.
    // Check for stuck-sending recovery: 'sending' + provider_message_id present means
    // the send succeeded but the post-send save crashed before status could be updated.
    const existing = await Message.findOne(
      withBrand(brand, { _id: new Types.ObjectId(draft_id) }),
    ).lean();
    if (!existing) return { ok: false, reason: 'not_found' };

    const approvalStatus = (existing.approval as { status?: string } | undefined)?.status;
    const pmId = (existing as Record<string, unknown>).provider_message_id as string | undefined;

    const durableRecovery = await recoverDurableDelivery({
      _id: existing._id as Types.ObjectId,
      brand: existing.brand,
      approval: existing.approval as { status?: string } | undefined,
      provider_message_id: pmId,
    });
    if (durableRecovery) return durableRecovery;

    if (approvalStatus === 'sending' && pmId) {
      log.warn(
        { draft_id, provider_message_id: pmId },
        'Recovery: draft stuck in sending with known provider_message_id — finalizing as sent',
      );
      await Message.updateOne(
        withBrand(brand, { _id: existing._id, 'approval.status': 'sending' }),
        { $set: { 'approval.status': 'sent' } },
      );
      return { ok: true, provider_message_id: pmId };
    }

    if (approvalStatus === 'sent') return { ok: true, reason: 'already_sent', provider_message_id: pmId };
    if (approvalStatus === 'sending') return { ok: false, reason: 'in_flight' };

    // Rejected/failed/pending drafts are not proof of delivery. Never let a
    // caller advance its sequence under an `already_sent` lie.
    return { ok: false, reason: 'channel_adapter_error' };
  }

  // Safety net: any UNEXPECTED throw between the successful 'sending' claim and
  // delivery (a whitelist-guard crash, Redis outage inside isHalted, a Mongo
  // blip in the adapter's canSend lookups) previously skipped revertSendClaim —
  // the BullMQ retry then found the stale claim and reported already_sent,
  // silently swallowing the draft forever. Revert the claim (and roll back the
  // counter if it was consumed) so the retry starts clean, then rethrow so
  // BullMQ retries with backoff.
  const state: DispatchExecutionState = { counterReservation: null, delivered: false };
  try {
    return await dispatchClaimedDraft(draft, state);
  } catch (err) {
    if (!state.delivered) {
      await revertSendClaim(draft);
      if (state.counterReservation) {
        try {
          await releaseSendCounter(state.counterReservation);
        } catch (decErr) {
          log.warn(
            { draft_id, err: (decErr as Error).message },
            'Counter rollback failed after dispatch throw — daily count may over-report by one',
          );
        }
      }
    }
    throw err;
  }
}

// The post-claim dispatch work, split from executeDispatch so the safety net
// above wraps the whole claim→send window in one place. `state` reports back
// what the net must roll back when this throws; expected failures keep their
// existing explicit revert/decrement + return paths.
async function dispatchClaimedDraft(
  draft: HydratedDocument<MessageDoc>,
  state: DispatchExecutionState,
): Promise<DispatchResult> {
  const draft_id = String(draft._id);
  const brand = draft.brand ?? defaultBrand();

  const lead = await Lead.findOne(withBrand(brand, { _id: draft.lead_id }));
  if (!lead) {
    log.error({ draft_id, lead_id: draft.lead_id }, 'Lead not found');
    await revertSendClaim(draft);
    return { ok: false, reason: 'lead_not_found' };
  }

  // A prior provider acceptance may have outlived the Message finalization
  // write. Reconcile that durable hand-off before consuming another account
  // slot or making another irreversible provider call.
  const priorDelivery = await recoverDurableDelivery(draft);
  if (priorDelivery) return priorDelivery;

  // Guard: do_not_contact leads must never receive further sends.
  // Reverts the atomic claim so the draft is not stuck in 'sending'.
  // Counter is never incremented; no quota consumed.
  if (lead.pipeline_stage === 'do_not_contact') {
    log.info(
      { draft_id, lead_id: String(lead._id) },
      'Lead is do_not_contact — suppressing dispatch without send',
    );
    await revertSendClaim(draft);
    return { ok: false, reason: 'suppressed' };
  }

  // Voice: CallLog-based, not Message-body send. The voice touch's
  // Message is only the approval/dispatch-coordination draft; the real audit
  // record is the CallLog the adapter writes. Delegate to placeCallForLead, which
  // owns the FULL voice dispatch gauntlet — voicePreDialCheck (DND / call-window /
  // suppression / per-lead cap) → guardSend (whitelist / dry-run / shadow / halt) →
  // incrementSendCounter (daily cap) → voice adapter — the SAME spine every other
  // channel uses, no parallel path. Branching here (before the text-only
  // recipientForChannel + the generic incrementSendCounter below) means the
  // counter is consumed exactly once, inside placeCallForLead. "Selector proposes,
  // placeCallForLead still disposes."
  if (draft.channel === 'voice') {
    return dispatchVoiceClaimedDraft(draft, state);
  }

  const recipient = await recipientForChannel(lead, draft.channel as ChannelKind);
  if (!recipient) {
    log.warn({ draft_id, channel: draft.channel }, 'No recipient for channel');
    await revertSendClaim(draft);
    return { ok: false, reason: 'no_recipient' };
  }

  // 1. Guard: dry-run + whitelist + shadow_mode
  const guardResult = await guardSend('outbound-worker', draft.channel as ChannelKind, {
    to: recipient,
    body: draft.body,
    account_id: String(draft.account_id),
    metadata: {
      lead_id: String(draft.lead_id),
      draft_id: String(draft._id),
      // Carry the draft's brand so guardSend() can resolve shadow_mode / pause
      // per brand. draft.brand is always set (schema default thunk).
      brand: draft.brand,
    },
  });

  if (!guardResult.allowed) {
    log.info({ draft_id, reason: guardResult.reason }, 'Dispatch blocked by guard (expected in non-prod)');
    await revertSendClaim(draft);
    return { ok: false, reason: guardResult.reason };
  }

  // Read the draft's outreach metadata BEFORE the counter step: `cold_outbound`
  // decides whether this send is charged against `outreach.channel_caps`, and
  // `wa_template` is needed further down for the canSend gate.
  const outreachMeta = (draft as {
    outreach_metadata?: {
      wa_template?: { name: string; language?: string; body_params?: string[] };
      voice_note?: { audio_base64?: string; mime_type?: string };
      /** SMS DLT registry key — threaded into the OutboundMessage so
       *  the sms adapter's non-local refuse-gate can resolve it. */
      sms_template_key?: string;
      /** Stamped by the sequence engine on proactive touches (touch-runner's
       *  text path + createVoiceNoteTouchAndRoute). Absent on replies, booking
       *  confirmations, payment links, proposals and demo reminders — which are
       *  therefore NOT charged against the per-channel cap. */
      cold_outbound?: boolean;
    };
  }).outreach_metadata;

  // Email envelope stored on the draft (subject the operator typed, plus the
  // In-Reply-To / References chain when this draft answers a specific message).
  // Read via the tolerant accessor because the key is absent on every draft
  // created before the ops console existed.
  const draftEnvelope = draft.channel === 'email' ? readEnvelope(outreachMeta) : undefined;

  // 2. Counter increment (atomic, with cap enforcement + warmup-aware effective cap)
  const reservation = await reserveSendCounter(draft.account_id as Types.ObjectId, {
    brand,
    channel: draft.channel as ChannelKind,
    cold_outbound: outreachMeta?.cold_outbound === true,
  });
  if (!reservation) {
    const acct = await Account.findOne(withBrand(brand, { _id: draft.account_id }));
    log.warn(
      { draft_id, account_key: acct?.account_key, daily_cap: acct?.daily_cap, status: acct?.status },
      'Send refused — account daily cap reached',
    );
    await revertSendClaim(draft);
    return { ok: false, reason: 'daily_cap_reached' };
  }
  state.counterReservation = reservation;

  // 3. Resolve channel adapter and send
  let adapter;
  try {
    adapter = getChannelAdapter(draft.channel as ChannelKind);
  } catch {
    log.warn({ draft_id, channel: draft.channel }, 'Channel adapter not implemented for this channel');
    await revertSendClaim(draft);
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    return { ok: false, reason: 'channel_adapter_not_wired' };
  }

  // The WhatsApp template (if any), resolved BEFORE the adapter canSend gate: a
  // draft carrying an approved template is a cold TEMPLATE send, which canSend
  // allows for a not-yet-opted-in lead; a template-less WA draft is free-form,
  // which canSend still gates on opt-in. isTemplate is WhatsApp-only
  // context; other adapters ignore the opts arg.
  const waTemplate = outreachMeta?.wa_template;

  // Voice note: the synthesized audio bytes ride on the draft (base64 in
  // outreach_metadata.voice_note — the EXACT clip the operator approved) and
  // are decoded here into the OutboundMessage's `audio` field so the WA adapter
  // takes its media-upload path. A voice note carries no template, so isTemplate
  // stays false below and canSend()'s opt-in / 24h-window gates apply just as
  // they do for free-form text — no separate, ungated audio path.
  const voiceNote = outreachMeta?.voice_note;
  const audio =
    voiceNote?.audio_base64
      ? {
          bytes: Buffer.from(voiceNote.audio_base64, 'base64'),
          mime_type: voiceNote.mime_type ?? 'audio/mpeg',
        }
      : undefined;

  const canSendResult = await adapter.canSend(recipient, {
    isTemplate: Boolean(waTemplate?.name),
    brand,
    account_id: String(draft.account_id),
  });
  if (!canSendResult.ok) {
    log.warn(
      { draft_id, channel: draft.channel, reason: canSendResult.reason },
      'Adapter canSend rejected',
    );
    // A config-level refusal (channel switched off / token missing) means this
    // is not one bad recipient — the channel is dark and will keep eating every
    // approved draft, silently, because 'channel_adapter_error' completes the
    // job. Throttled, fire-and-forget; never blocks or alters the outcome below.
    maybeAlertConfigLevelChannelBlock(brand, String(draft.channel), canSendResult.reason, draft_id);
    await revertSendClaim(draft);
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    return { ok: false, reason: 'channel_adapter_error' };
  }

  const attemptBrand = draft.brand ?? defaultBrand();
  const idempotencyKey = `draft:${String(draft._id)}`;
  const attempt = await DeliveryAttempt.findOneAndUpdate(
    withBrand(attemptBrand, { draft_id: draft._id }),
    {
      $setOnInsert: {
        brand: attemptBrand,
        draft_id: draft._id,
        account_id: draft.account_id,
        channel: draft.channel,
        idempotency_key: idempotencyKey,
        state: 'prepared',
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  if (attempt.state === 'accepted' || attempt.state === 'finalized') {
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    return (await recoverDurableDelivery(draft)) ?? { ok: false, reason: 'delivery_unknown' };
  }
  if (attempt.state === 'provider_call_started' || attempt.state === 'delivery_unknown') {
    // This reservation belongs to the new worker, not the ambiguous earlier
    // attempt. Give it back, but leave the original attempt's consumption alone.
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    state.delivered = true;
    return (await recoverDurableDelivery(draft)) ?? { ok: false, reason: 'delivery_unknown' };
  }

  const startedAttempt = await DeliveryAttempt.findOneAndUpdate(
    withBrand(attemptBrand, { _id: attempt._id, state: { $in: ['prepared', 'failed'] } }),
    {
      $set: {
        state: 'provider_call_started',
        started_at: new Date(),
        error: null,
      },
    },
    { returnDocument: 'after' },
  );
  if (!startedAttempt) {
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    state.delivered = true;
    return { ok: false, reason: 'in_flight' };
  }

  let sendResult: Awaited<ReturnType<typeof adapter.send>>;
  try {
    sendResult = await adapter.send({
      to: recipient,
      body: draft.body,
      account_id: draft.account_id ? String(draft.account_id) : '',
      ...(waTemplate?.name && {
        template_id: waTemplate.name,
        template_language: waTemplate.language ?? 'en',
        template_params: waTemplate.body_params ?? [],
      }),
      ...(audio && { audio }),
      ...(outreachMeta?.sms_template_key && { sms_template_key: outreachMeta.sms_template_key }),
      metadata: {
        lead_id: String(draft.lead_id),
        draft_id: String(draft._id),
        // intent_id is an ObjectId FK — resolving to string key would require an extra DB lookup.
        // Pass undefined; the email adapter falls back to a generic subject line.
        intent_id: undefined,
        // carry the draft's brand so the adapter's isChannelHeldInShadow()
        // resolves the SAME (brand, channel) shadow decision guardSend just made
        // (guardSend above used draft.brand). Without this the adapter would fall
        // back to defaultBrand() and could diverge from the guard on a per-brand
        // rollout — the exact env-global-vs-per-brand split behind.
        brand: draft.brand,
        // lets the email adapter resolve EMAIL_FROM_WARM vs EMAIL_FROM_COLD
        // off this conversation's total_inbound when the warm/cold split is on.
        conversation_id: draft.conversation_id ? String(draft.conversation_id) : undefined,
        // Email threading + operator-authored subject. The draft carries these
        // on `outreach_metadata.email` — set either by the ops console (an
        // operator typed a subject / hit Reply on a specific message) or by
        // composeReply(), which inherits the parent's `Re: ` subject and
        // reference chain. Absent ⇒ the adapter derives a subject and sends a
        // thread root, exactly as before this field existed.
        ...(draftEnvelope && {
          email: {
            ...(draftEnvelope.subject && { subject: draftEnvelope.subject }),
            ...(draftEnvelope.in_reply_to && { in_reply_to: draftEnvelope.in_reply_to }),
            ...(draftEnvelope.references?.length && { references: draftEnvelope.references }),
          },
        }),
      },
    });
  } catch (err) {
    const error = (err as Error).message;
    // Resend supports a real HTTP idempotency option keyed by draft id, so its
    // network errors can be retried safely. Meta/Exotel-style transports do not
    // offer the same guarantee: a timeout after request submission has an
    // ambiguous outcome, and automatic replay could double-send.
    if (draft.channel === 'email') {
      await DeliveryAttempt.updateOne(
        withBrand(attemptBrand, { _id: startedAttempt._id, state: 'provider_call_started' }),
        { $set: { state: 'prepared', error } },
      );
      log.error({ draft_id, channel: draft.channel, err: error }, 'Idempotent provider send threw — retrying safely');
      throw err;
    }

    await DeliveryAttempt.updateOne(
      withBrand(attemptBrand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      { $set: { state: 'delivery_unknown', error } },
    ).catch((persistErr) =>
      log.error({ draft_id, err: (persistErr as Error).message }, 'Could not persist delivery-unknown state'),
    );
    state.delivered = true;
    log.error(
      { draft_id, channel: draft.channel, err: error },
      'Provider call outcome is ambiguous — automatic resend blocked',
    );
    await sendToOperatorCritical(
      attemptBrand,
      `🚨 *Outbound delivery outcome unknown*\n\nDraft: \`${draft_id}\`\nChannel: \`${draft.channel}\`\n` +
        `A provider call threw after submission. Automatic replay is blocked; reconcile before retrying.`,
    ).catch((alertErr) => log.warn({ draft_id, err: (alertErr as Error).message }, 'Delivery-unknown alert failed'));
    return { ok: false, reason: 'delivery_unknown' };
  }

  // Backstop: the adapter resolved this (brand, channel) as held in shadow
  // via isChannelHeldInShadow (the SINGLE shadow source, shared with guardSend).
  // guardSend's gate-4 normally catches shadow before we reach the adapter; if we
  // land here the adapter AGREED, and we must NOT record a fabricated 'sent'.
  // Revert the claim + roll back the counter and report shadow_mode (non-retryable).
  if (sendResult.shadow) {
    log.info({ draft_id, channel: draft.channel }, 'Adapter reports held-in-shadow — reverting claim, no send recorded');
    await revertSendClaim(draft);
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    await DeliveryAttempt.updateOne(
      withBrand(attemptBrand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      { $set: { state: 'failed', error: 'shadow_mode' } },
    );
    return { ok: false, reason: 'shadow_mode' };
  }

  if (!sendResult.ok) {
    await revertSendClaim(draft);
    await releaseSendCounter(reservation);
    state.counterReservation = null;
    await DeliveryAttempt.updateOne(
      withBrand(attemptBrand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      { $set: { state: 'failed', error: sendResult.error ?? 'provider_rejected' } },
    );
    if (sendResult.rate_limited || sendResult.retryable) {
      log.warn(
        { draft_id, channel: draft.channel, error: sendResult.error },
        'Channel adapter rate-limited — will retry via BullMQ backoff',
      );
      return { ok: false, reason: 'channel_rate_limited' };
    }
    log.error(
      { draft_id, channel: draft.channel, error: sendResult.error },
      'Channel adapter send failed (non-retryable)',
    );
    return { ok: false, reason: 'channel_adapter_error' };
  }

  // Provider accepted the message — from here on the safety net must NOT revert
  // the claim or roll back the counter (that would risk a double-send on retry).
  state.delivered = true;

  const sentAt = new Date();
  try {
    await DeliveryAttempt.updateOne(
      withBrand(attemptBrand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      {
        $set: {
          state: 'accepted',
          accepted_at: sentAt,
          ...(sendResult.provider_message_id && { provider_message_id: sendResult.provider_message_id }),
          error: null,
        },
      },
    );
  } catch (attemptErr) {
    // Keep going: finalizing Message is another independent durable proof. If
    // that also fails, the pre-call `provider_call_started` record prevents an
    // unsafe replay and the reconciliation sweep escalates it.
    log.error(
      { draft_id, err: (attemptErr as Error).message },
      'Provider accepted, but DeliveryAttempt acceptance write failed',
    );
  }
  const postSendFields: Record<string, unknown> = {
    'approval.status': 'sent',
    sent_at: sentAt,
  };
  if (sendResult.provider_message_id) {
    postSendFields['provider_message_id'] = sendResult.provider_message_id;
  }

  // the WA adapter's send-time cost estimate rides on
  // SendResult.cost_inr — record it under the SAME outreach_metadata.
  // wa_delivery.cost_inr key the status webhook (webhooks/whatsapp.ts's
  // handleStatus) later overwrites with Meta's authoritative per-category
  // figure. Without this an in-flight send (webhook not landed yet) showed
  // zero/null cost on the Message. Merged onto the draft's existing
  // outreach_metadata (wa_template / voice_note / sms_template_key), not a
  // blind overwrite.
  if (draft.channel === 'whatsapp' && typeof sendResult.cost_inr === 'number') {
    const existingMeta = ((draft as { outreach_metadata?: Record<string, unknown> }).outreach_metadata ?? {}) as Record<
      string,
      unknown
    >;
    const waDelivery = (existingMeta['wa_delivery'] ?? {}) as Record<string, unknown>;
    waDelivery['cost_inr'] = sendResult.cost_inr;
    waDelivery['cost_source'] = 'estimate';
    existingMeta['wa_delivery'] = waDelivery;
    postSendFields['outreach_metadata'] = existingMeta;
  }

  // Persist the email envelope the adapter actually sent under: the RFC-2822
  // Message-ID it minted (what the NEXT reply threads against) and the resolved
  // subject line (what really landed in the inbox — previously unknowable,
  // since it was derived at send time and discarded). Written as dot-paths so
  // the rest of outreach_metadata is untouched; safe against the whole-object
  // write above because that branch is whatsapp-only and this one is email-only,
  // so the two can never collide in a single update.
  if (draft.channel === 'email') {
    if (sendResult.rfc_message_id) {
      postSendFields['outreach_metadata.email.message_id'] = sendResult.rfc_message_id;
    }
    if (sendResult.subject) {
      postSendFields['outreach_metadata.email.subject'] = sendResult.subject;
    }
  }

  try {
    await Message.updateOne(
      withBrand(draft.brand ?? defaultBrand(), { _id: draft._id }),
      { $set: postSendFields },
    );
  } catch (saveErr) {
    // The message WAS delivered — do NOT decrement counter or revert claim.
    // The draft stays in 'sending'; the recovery path (Change A above) will
    // reconcile it on the next attempt if provider_message_id was written.
    // Return success so BullMQ does not retry (retry would double-send).
    log.error(
      {
        draft_id,
        provider_message_id: sendResult.provider_message_id,
        err: (saveErr as Error).message,
      },
      'Post-send updateOne threw — message was delivered; status stuck in sending until recovery',
    );
    return { ok: true, provider_message_id: sendResult.provider_message_id };
  }

  await DeliveryAttempt.updateOne(
    withBrand(attemptBrand, { _id: startedAttempt._id, state: { $in: ['accepted', 'provider_call_started'] } }),
    {
      $set: {
        state: 'finalized',
        finalized_at: new Date(),
        ...(sendResult.provider_message_id && { provider_message_id: sendResult.provider_message_id }),
      },
    },
  ).catch((err) =>
    log.warn({ draft_id, err: (err as Error).message }, 'DeliveryAttempt finalization marker failed'),
  );

  // Update the in-memory document to reflect the saved state, so the trace
  // recorder below sees the correct approval.status and sent_at.
  if (draft.approval) draft.approval.status = 'sent';
  draft.sent_at = sentAt;

  // bump the conversation's outbound/turn counters + activity timestamps
  // on every successful send. Best-effort — the message is already delivered and
  // its Message row already saved, so a bookkeeping failure here must never flip
  // this dispatch to failed/retried (that would double-send on BullMQ retry).
  try {
    await Conversation.updateOne(
      withBrand(draft.brand ?? defaultBrand(), { _id: draft.conversation_id }),
      {
        $inc: { total_outbound: 1, total_turns: 1 },
        $set: { last_outbound_at: sentAt, last_activity_at: sentAt },
      },
    );
  } catch (err) {
    log.warn(
      { err: (err as Error).message, draft_id, conversation_id: String(draft.conversation_id) },
      'Conversation outbound-counter update failed — non-fatal',
    );
  }

  // Best-effort training-grade trace capture. Only fires for AI-generated
  // drafts (planner / opener) that have a matching AiCallLog; KB-sourced
  // drafts will short-circuit inside recordTrace and return ok:false.
  try {
    const { recordTrace } = await import('../conversation-traces/trace-recorder.js');
    const original = draft.approval?.original_draft ?? draft.body;
    const decision =
      draft.approval?.mode === 'auto'
        ? 'auto_sent'
        : original === draft.body
          ? 'approved_verbatim'
          : 'edited_and_approved';
    await recordTrace({ message: draft, operator_decision: decision });
  } catch (err) {
    log.warn({ err: (err as Error).message, draft_id }, 'Trace recording failed — non-fatal');
  }

  return { ok: true, provider_message_id: sendResult.provider_message_id };
}

// ============================================================
// Voice dispatch — the claimed-draft branch for a `voice`
// touch. The Message draft that got us here is the approval/dispatch-
// coordination object; the real per-call audit record is the CallLog
// placeCallForLead writes. placeCallForLead runs the ENTIRE voice spine
// (voicePreDialCheck → guardSend → incrementSendCounter → voice adapter), so the
// ONLY thing left to do here is map its result back onto the Message draft's
// approval state + the DispatchResult the outbound path expects.
//
// Counter discipline: placeCallForLead owns its own incrementSendCounter (+ its
// own decrement/rethrow on an adapter network throw). We branch to here BEFORE
// dispatchClaimedDraft's generic incrementSendCounter, so the daily cap is
// consumed exactly once. state.counterReservation therefore stays null: if
// placeCallForLead rethrows, executeDispatch's safety net reverts the claim but
// must NOT decrement (placeCallForLead already did). Dynamic import avoids a
// static import cycle (voice-runner → account-selector → … ).
// ============================================================
async function dispatchVoiceClaimedDraft(
  draft: HydratedDocument<MessageDoc>,
  state: DispatchExecutionState,
): Promise<DispatchResult> {
  const draft_id = String(draft._id);
  const { placeCallForLead } = await import('../outreach/voice-runner.js');

  const brand = draft.brand ?? defaultBrand();
  const attempt = await DeliveryAttempt.findOneAndUpdate(
    withBrand(brand, { draft_id: draft._id }),
    {
      $setOnInsert: {
        brand,
        draft_id: draft._id,
        account_id: draft.account_id,
        channel: 'voice',
        idempotency_key: `draft:${draft_id}`,
        state: 'prepared',
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  const startedAttempt = await DeliveryAttempt.findOneAndUpdate(
    withBrand(brand, { _id: attempt._id, state: { $in: ['prepared', 'failed'] } }),
    { $set: { state: 'provider_call_started', started_at: new Date(), error: null } },
    { returnDocument: 'after' },
  );
  if (!startedAttempt) {
    state.delivered = true;
    return (await recoverDurableDelivery(draft)) ?? { ok: false, reason: 'in_flight' };
  }

  let result: Awaited<ReturnType<typeof placeCallForLead>>;
  try {
    result = await placeCallForLead({
      lead_id: draft.lead_id as Types.ObjectId,
      account_id: draft.account_id as Types.ObjectId,
      brand,
      ...(draft.variant_label && { variant_label: draft.variant_label }),
      body: draft.body,
    });
  } catch (err) {
    state.delivered = true;
    await DeliveryAttempt.updateOne(
      withBrand(brand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      { $set: { state: 'delivery_unknown', error: (err as Error).message } },
    ).catch((persistErr) =>
      log.error({ draft_id, err: (persistErr as Error).message }, 'Voice delivery-unknown write failed'),
    );
    await sendToOperatorCritical(
      brand,
      `🚨 *Voice delivery outcome unknown*\n\nDraft: \`${draft_id}\`\n` +
        `The dial request threw after submission. Automatic redial is blocked; reconcile with Exotel first.`,
    ).catch((alertErr) => log.warn({ draft_id, err: (alertErr as Error).message }, 'Voice delivery-unknown alert failed'));
    return { ok: false, reason: 'delivery_unknown' };
  }

  if (!result.ok) {
    // Every failure reason here is a pre-adapter block (compliance gate, guard,
    // cap, missing account) — no dial happened. Revert the claim so a retry can
    // re-attempt from a clean state; the counter was never consumed here.
    log.info({ draft_id, reason: result.reason }, 'Voice dispatch blocked before dial — reverting claim');
    await DeliveryAttempt.updateOne(
      withBrand(brand, { _id: startedAttempt._id, state: 'provider_call_started' }),
      { $set: { state: 'failed', error: result.reason ?? 'voice_dispatch_failed' } },
    );
    await revertSendClaim(draft);
    return { ok: false, reason: result.reason };
  }

  // Dial accepted by the (mock or real) adapter — the CallLog is written. From
  // here the safety net must NOT revert/roll back (placeCallForLead owns the
  // counter it consumed). Finalize the coordination draft as sent.
  state.delivered = true;

  const sentAt = new Date();
  await DeliveryAttempt.updateOne(
    withBrand(brand, { _id: startedAttempt._id, state: 'provider_call_started' }),
    {
      $set: {
        state: 'accepted',
        accepted_at: sentAt,
        ...(result.provider_message_id && { provider_message_id: result.provider_message_id }),
      },
    },
  ).catch((err) =>
    log.error({ draft_id, err: (err as Error).message }, 'Voice acceptance write failed; pre-call marker retained'),
  );
  try {
    await Message.updateOne(
      withBrand(brand, { _id: draft._id }),
      {
        $set: {
          'approval.status': 'sent',
          sent_at: sentAt,
          ...(result.provider_message_id && { provider_message_id: result.provider_message_id }),
        },
      },
    );
  } catch (saveErr) {
    // The call WAS placed (CallLog written) — do not fail/retry (retry would
    // double-dial). Leave the draft in 'sending'; the recovery path reconciles it.
    log.error(
      { draft_id, provider_message_id: result.provider_message_id, err: (saveErr as Error).message },
      'Voice post-dispatch draft update threw — call was placed; draft status stuck in sending until recovery',
    );
    return { ok: true, provider_message_id: result.provider_message_id };
  }

  await DeliveryAttempt.updateOne(
    withBrand(brand, { _id: startedAttempt._id, state: { $in: ['accepted', 'provider_call_started'] } }),
    {
      $set: {
        state: 'finalized',
        finalized_at: new Date(),
        ...(result.provider_message_id && { provider_message_id: result.provider_message_id }),
      },
    },
  ).catch((err) =>
    log.warn({ draft_id, err: (err as Error).message }, 'Voice DeliveryAttempt finalize marker failed'),
  );

  if (draft.approval) draft.approval.status = 'sent';
  draft.sent_at = sentAt;
  log.info({ draft_id, provider_message_id: result.provider_message_id }, 'Voice touch dispatched via the spine (CallLog written)');
  return { ok: true, provider_message_id: result.provider_message_id };
}

// ============================================================
// Escalate to manual when planner fails or never-auto intents fire
// ============================================================
// Pure text builder — split out so the escaping can be unit-tested without a
// hydrated Lead doc. `lead`/`msg` fields interpolated here are attacker/lead
// -controlled (inbound body) or externally supplied (channel handle, business
// name) and must never reach Telegram unescaped (an unbalanced
// */_/`/[ trips a 400 from sendMessage, which notify() swallows silently).
function buildEscalationText(businessName: string, channel: string, from: string, body: string, error: string): string {
  return (
    `🚨 *Planner failed — manual reply needed*\n\n` +
    `Lead: \`${escapeMarkdownLegacy(businessName)}\`\n` +
    `Channel: \`${channel}\`\n` +
    `From: \`${escapeMarkdownLegacy(from)}\`\n\n` +
    `*Inbound:*\n\`\`\`\n${sanitizeFenceBody(body.slice(0, 400))}\n\`\`\`\n\n` +
    `*Error:* \`${escapeMarkdownLegacy(error.slice(0, 200))}\``
  );
}
export { buildEscalationText as _buildEscalationTextForTest };

async function escalateToManual(
  lead: LeadHydrated,
  msg: InboundMessage,
  error: string
): Promise<void> {
  // This card is the ONLY signal that a lead's inbound went unanswered — a
  // swallowed send ghosts the lead with no operator visibility (
  // retried, loud [ALERT DELIVERY FAILED] on failure once delivered).
  // Per-lead, not systemic (unlike a backup-failure/site-down alert), so it's
  // eligible for founder-state deferral — held if Alex is in
  // a deep_work window and flushed once it ends, still via the same
  // retrying sendToOperatorCritical delivery underneath.
  await notifyOperatorRespectingFounderState(
    lead.brand ?? defaultBrand(),
    buildEscalationText(lead.business_name, msg.channel, msg.from, msg.body, error),
  );
}

// ============================================================
// Soft-match proposal (operator-confirmed, never auto-merge)
// ============================================================

// Pure text builder — split out so the escaping can be unit-tested. claimedPerson
// / claimedBusiness are AI-extracted from lead-authored inbound text (an
// unbalanced */_/`/[ trips a 400 from sendMessage, which notify() swallows silently).
function buildSoftMatchText(
  claimedPerson: string | undefined,
  claimedBusiness: string,
  matchBusinessName: string,
  matchScore: number,
  leadId: string,
  matchLeadId: string,
): string {
  return (
    `🔗 *Possible same business*\n\n` +
    `${claimedPerson ? `*${escapeMarkdownLegacy(claimedPerson)}* ` : 'A new contact '}messaged from a provisional lead ` +
    `and said they're from *${escapeMarkdownLegacy(claimedBusiness)}*.\n\n` +
    `That looks like an existing business we already track:\n` +
    `• \`${escapeMarkdownLegacy(matchBusinessName)}\` (match ${(matchScore * 100).toFixed(0)}%)\n\n` +
    `If it's the same shop, link them:\n` +
    `\`/contact link ${leadId} ${matchLeadId}\`\n\n` +
    `_This re-parents the new contact + conversation onto \`${escapeMarkdownLegacy(matchBusinessName)}\` and retires the provisional lead. Ignore if it's a different shop._`
  );
}
export { buildSoftMatchText as _buildSoftMatchTextForTest };

/**
 * Ask the operator whether there is room to discount, when a draft tried to.
 *
 * NON-BLOCKING on purpose. The draft is already forced to `review` by the price
 * guard, so nothing can reach the customer while this sits unanswered — pausing
 * the lead on top of that would stall a live negotiation to no benefit. The
 * value here is that the ANSWER persists into `operator_briefings` and conditions
 * every later turn, instead of the operator re-approving the same concession.
 *
 * Deduped per lead: a negotiation produces several discount-shaped drafts, and
 * one open question about the floor is enough.
 */
async function maybeAskAboutDiscount(
  r: DraftRouting,
  brand: string,
  priceMismatches: string[],
): Promise<void> {
  // Only DISCOUNT language, not a stale-tier quote. A wrong price is a bug to
  // fix in the copy; a discount is a decision only the operator can make.
  const discountFlags = detectDiscountLanguage(r.body);
  if (discountFlags.length === 0) return;

  const { askOperator } = await import('../manual/questions.js');
  await askOperator({
    brand,
    lead_id: String(r.lead._id),
    conversation_id: String(r.conversation._id),
    question: `I drafted a discount for ${r.lead.business_name}. Do I have room below the configured price, and how much?`, // allowlist: escaped at every Telegram render site (notifyQuestion/taskLine/reminders all call escapeMarkdownLegacy); the console renders via preact
    options: ['no — hold the list price', 'yes — tell me the floor'],
    detail: [...discountFlags, ...priceMismatches].slice(0, 6).join('\n'),
    // One per lead. Re-asking on every re-draft is how an alert channel dies.
    dedupe_key: `discount-room:${String(r.lead._id)}`,
  });
}

async function maybeProposeSoftMatch(
  lead: LeadHydrated,
  contact: HydratedDocument<ContactDoc>,
  plan: PlannerOutput,
): Promise<void> {
  const claimedBusiness = plan.claimed_identity?.business_name?.trim();
  const claimedPerson = plan.claimed_identity?.person_name?.trim();

  // If they named themselves, capture it on the contact (cheap win, always safe).
  if (claimedPerson && !contact.name) {
    await Contact.updateOne(
      withBrand(lead.brand ?? defaultBrand(), { _id: contact._id }),
      { $set: { name: claimedPerson } },
    ).catch(() => {});
  }

  // Only propose a business link for PROVISIONAL leads — established leads where
  // someone merely mentions another business shouldn't trigger merge proposals.
  if (!claimedBusiness) return;
  if (!lead.business_name?.startsWith(PROVISIONAL_NAME_PREFIX)) return;

  const match = await proposeBusinessMatch(claimedBusiness, lead._id as Types.ObjectId, lead.brand ?? defaultBrand());
  if (!match) return;

  const brand = lead.brand ?? defaultBrand();

  // Tracked, answerable, and actionable — rather than a one-shot Telegram
  // message that is gone the moment it scrolls away.
  //
  // The old text asked the operator to go and type `/contact link A B`. If they
  // were driving, or simply missed it, the provisional lead stayed orphaned
  // forever with its own contact and conversation, quietly splitting one
  // business in two. As a question it sits in the queue, gets chased by the
  // reminder sweep, and a single tap performs the merge (question-actions.ts).
  //
  // Non-blocking: a provisional lead is at the very start of its life, and
  // pausing outreach over a name-similarity guess would punish the common case
  // where it IS a different shop.
  const SAME_SHOP = 'yes — same shop';
  const { askOperator } = await import('../manual/questions.js');
  const asked = await askOperator({
    brand,
    lead_id: String(lead._id),
    question: `Is "${claimedBusiness}" the same business as ${match.business_name}?`, // allowlist: escaped at every Telegram render site (notifyQuestion/taskLine/reminders all call escapeMarkdownLegacy); the console renders via preact
    options: [SAME_SHOP, 'no — different shop'],
    detail: [
      `${claimedPerson ? `${claimedPerson} ` : ''}messaged from a new contact and named their business as "${claimedBusiness}".`,
      `That is a ${(match.score * 100).toFixed(0)}% name match for ${match.business_name}.`, // allowlist: `detail` renders only in the web console (preact-inert) — it is never sent to Telegram
      'Saying yes merges this provisional lead into that one, moving its contact, conversation and messages across.',
    ].join(' '),
    dedupe_key: `soft-match:${String(lead._id)}:${String(match.lead_id)}`,
    on_answer: {
      kind: 'soft_match_link',
      affirmative: SAME_SHOP,
      payload: { target_lead_id: String(match.lead_id) },
    },
  });

  if (!asked.ok) {
    // Fall back to the original Telegram text so the operator still learns about
    // it — a failed question must not silently lose the proposal.
    const softMatchSent = await sendToOperator(
      brand,
      buildSoftMatchText(
        claimedPerson,
        claimedBusiness,
        match.business_name,
        match.score,
        String(lead._id),
        String(match.lead_id),
      ),
    );
    if (!softMatchSent) {
      log.warn({ lead: String(lead._id), match: String(match.lead_id) }, 'Soft-match proposal not delivered — non-fatal');
    }
  }
  log.info(
    { provisional: String(lead._id), target: String(match.lead_id), score: match.score },
    'Soft-match link proposed to operator',
  );
}

// ============================================================
// Helpers
// ============================================================
export function intentToApprovalStage(
  intent: string,
  currentStage: PipelineStage,
  source?: DraftRouting['source'],
  brand?: string,
): string {
  // Direct match against the brand-overlaid matrix. `brand` is
  // optional/defaulted so the cron caller (approval-autoflip) compiles unchanged.
  const matrix = (config().forBrand(brand ?? defaultBrand()).approvalMatrix as { approval_matrix?: Record<string, unknown> })
    ?.approval_matrix;

  // KB/cache/semantic-sourced objections have a curated, vetted answer — route
  // them to the `objection_known_in_kb` (auto) stage instead of forcing manual
  // review. AI-generated objection replies still fall through to objection_unknown.
  // (All three KB layers set source: 'kb'.)
  if (source === 'kb' && intent.startsWith('objection_')) return 'objection_known_in_kb';

  if (matrix && intent in matrix) return intent;

  // Common mappings
  if (intent === 'greeting' || intent === 'small_talk') return 'reply_engagement';
  if (intent === 'demo_request') {
    return currentStage === 'cold' || currentStage === 'touched'
      ? 'demo_link_share'
      : 'meeting_booking_attempt';
  }
  if (intent === 'cancel_my_account' || intent === 'churn_risk') return 'founder_persona_message';
  if (intent.startsWith('objection_')) {
    return intent in (matrix ?? {}) ? intent : 'objection_unknown';
  }

  // Default
  return currentStage === 'cold' || currentStage === 'touched'
    ? 'first_touch_cold'
    : 'reply_engagement';
}

/**
 * Brand-derived persona for the planner. Replaces
 * the old hardcoded `persona: 'brand_team'`. The selected account is already
 * brand-scoped (selectAccount filters by brand), so ITS persona is the receiving
 * brand's persona — a Globex account carries a Globex persona, never an Acme
 * one. Falls back to the brand's configured `identity.default_persona` (via the
 * per-brand config view) when an account somehow has no persona, and finally to
 * 'brand_team' so the single-brand path resolves to the same value as before.
 * Exported for unit-testing the derivation in isolation.
 */
export function brandPersona(accountPersona: string | undefined, brand: string): string {
  if (accountPersona && accountPersona.trim()) return accountPersona;
  const configured = (config().forBrand(brand).agent as { identity?: { default_persona?: string } })
    .identity?.default_persona;
  return configured ?? 'brand_team';
}

export function detectChannelFromLead(lead: LeadHydrated): ChannelKind {
  if (lead.channels?.whatsapp?.number) return 'whatsapp';
  if (lead.channels?.instagram?.handle) return 'instagram';
  if (lead.channels?.email?.address) return 'email';
  return 'whatsapp';
}

/** The channel a reply should go out on: the inbound channel (r.channel) when
 *  known, else the lead's detected default. Threading the inbound channel here
 *  is what stops a multi-channel lead's email from being answered on WhatsApp. */
export function resolveReplyChannel(r: Pick<DraftRouting, 'channel' | 'lead'>): ChannelKind {
  return r.channel ?? detectChannelFromLead(r.lead);
}

export async function recipientForChannel(lead: LeadHydrated, channel: ChannelKind): Promise<string | null> {
  if (channel === 'whatsapp') {
    const wa = lead.channels?.whatsapp;
    if (!wa?.number) return null;
    // Honour WABA opt-out: opted_in===false means the lead sent STOP (or was
    // manually marked). Only explicit false triggers suppression; undefined
    // (unknown/legacy) is allowed through — matches channel-selector.ts:148.
    if (wa.opted_in === false) {
      log.info(
        { lead_id: String(lead._id) },
        'WA dispatch suppressed — lead opted out (channels.whatsapp.opted_in === false)',
      );
      return null;
    }
    // Check global phone suppression — catches duplicate lead docs with the same number
    if (await isPhoneSuppressed(wa.number)) {
      log.warn(
        { lead_id: String(lead._id), number: wa.number },
        'WA dispatch suppressed — number is globally suppressed (PhoneSuppression)',
      );
      return null;
    }
    return wa.number;
  }
  if (channel === 'instagram') {
    // Prefer the @handle; fall back to the stored IGSID. The IG adapter accepts
    // a bare numeric IGSID directly (numeric short-circuit), so an igsid-only
    // lead (resolved from a first-time DM) is still replyable. `||` (not `??`)
    // so a stray empty-string handle also falls through to the IGSID instead of
    // becoming an empty, unwhitelistable, unsendable recipient (
    // — igsid-fallback correctness; loader.ts's isContactAllowed pairs with this
    // by digit-normalizing an igsid-shaped contact against whitelist entries).
    return lead.channels?.instagram?.handle || lead.channels?.instagram?.igsid || null;
  }
  if (channel === 'sms') {
    // SMS targets the SAME phone number WhatsApp uses (Lead
    // has no separate "sms number" field). Honours the ONE global phone
    // suppression list; does NOT gate on WA opted_in (that's WA-specific
    // consent, distinct from SMS's own DLT/DND compliance, checked upstream
    // by demo-reminder-runner.ts before a draft is ever created).
    const wa = lead.channels?.whatsapp;
    if (!wa?.number) return null;
    if (await isPhoneSuppressed(wa.number)) {
      log.warn(
        { lead_id: String(lead._id), number: wa.number },
        'SMS dispatch suppressed — number is globally suppressed (PhoneSuppression)',
      );
      return null;
    }
    return wa.number;
  }
  if (channel === 'email') {
    return guardedEmailRecipient(lead.channels?.email, { lead_id: String(lead._id) });
  }
  return null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Read the kb.semantic_match.enabled flag from config.
 * Defaults to true if the section is absent.
 */
function semanticMatchEnabled(): boolean {
  return config().agent.kb.semantic_match?.enabled !== false;
}

/**
 * Background task: classify sentiment of an inbound message and persist
 * to message.sentiment. Runs after the reply pipeline so it doesn't block
 * latency-critical work. The next turn's planner + scoring will read this.
 */
async function classifyAndPersistSentiment(
  message_id: Types.ObjectId,
  body: string,
  lead_id: string,
  brand?: string,
): Promise<void> {
  const result = await classifySentiment(body, lead_id, brand);
  if (!result) return;

  await Message.updateOne(
    withBrand(brand ?? defaultBrand(), { _id: message_id }),
    {
      $set: {
        sentiment: {
          label: result.label,
          confidence: result.confidence,
          classified_at: new Date(),
          classifier_model: result.model,
        },
      },
    },
  );

  log.debug(
    { message_id: String(message_id), label: result.label, confidence: result.confidence },
    'Sentiment persisted',
  );
}
