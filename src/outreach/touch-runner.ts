/**
 * Touch runner — shared step execution for the outreach engine.
 *
 * Both the outreach worker (first_touch / next_touch) and the operator-facing
 * /outreach approve command go through these helpers, so the auto-send and
 * manual-approval paths stay consistent.
 *
 * The functions here mutate the OutreachSequence document and the Message draft,
 * but they don't make their own scheduling decisions — the worker decides when
 * to call them; this module just executes "do step N for sequence S" cleanly.
 */

import { Types } from 'mongoose';
import type { HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { OutreachSequence, type OutreachSequenceDoc } from '../db/models/outreach-sequence.js';
import { enqueue } from '../jobs/queue.js';
import { selectAccount } from '../engagement/account-selector.js';
import {
  generateOpener,
  loadOpenerFamilies,
  creditOpenerReply,
  sampleWhatsAppTemplateVariant,
} from '../conversation/opener-generator.js';
import {
  renderWhatsAppTemplate,
  listWhatsAppTemplateVariants,
  type RenderedTemplate,
} from '../channels/whatsapp-templates.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { env } from '../utils/env.js';
import { notify, notifyOperatorRespectingFounderState } from '../telegram/bot.js';
import { escapeMarkdownLegacy, sanitizeFenceBody } from '../telegram/escape.js';
import { createLogger } from '../utils/logger.js';
import { selectOutreachChannel } from './channel-selector.js';
import {
  getSequenceStrategy,
  type SequenceStrategy,
  type SequenceStep,
  DISPATCH_RETRY_LIMIT,
  DISPATCH_RETRY_DELAY_MS,
} from './sequences.js';
import { ensurePrimaryContactId } from '../conversation/contact-resolver.js';
import { sampleVariant } from '../learning/bandit.js';
import { isAgentOutreachHeld, readOutreachControl } from '../manual/ownership-state.js';

const log = createLogger('outreach:touch-runner');

type LeadHydrated = HydratedDocument<LeadDoc>;
type SequenceHydrated = HydratedDocument<OutreachSequenceDoc>;

/** Every channel a touch can actually dispatch on. Widened to add
 *  `voice` — the channel-selector can now propose it and executeStep
 *  routes it through the SAME dispatch spine as the text channels. */
type DispatchChannel = 'whatsapp' | 'instagram' | 'email' | 'voice';

// ============================================================
// Voice opener scripts
// ============================================================
// A touch-runner-initiated voice touch Thompson-samples one of these arms so
// 171's bandit wiring credits a GENUINE arm (not the adapter's static
// `VOICE:mock_opener/A` placeholder). The label round-trips through
// parseVariantLabel (`VOICE:<intent>/<letter>`); the sampled letter's opener body
// is what the voice adapter speaks. Real live-agent script generation is Vapi's
// (out-of-band) job — these are the deterministic cold-opener lines the mock
// dials and the eval harness credits. Add a letter here to grow the arm set.
const VOICE_OPENER_INTENT = 'cold_opener';
const VOICE_OPENER_SCRIPTS: Record<string, string> = {
  A: 'Namaste! Acme se baat kar rahi hoon — aapki bakery ke liye do minute ka time milega?',
  B: 'Namaste! Main Acme ki AI assistant — ek chhoti si baat aapki bakery ke liye share karni thi, do minute?',
};

/** Thompson-sample a voice opener arm for this touch and return the real
 *  `VOICE:<intent>/<letter>` label + the opener body to dial. Falls back to
 *  letter 'A' if sampling yields nothing (empty/failed) — never throws. */
async function buildVoiceTouch(brand: string): Promise<{ variant_label: string; body: string }> {
  const candidates = Object.keys(VOICE_OPENER_SCRIPTS).map((letter) => ({
    intent_key: VOICE_OPENER_INTENT,
    variant_letter: letter,
  }));
  let letter = 'A';
  try {
    const picked = await sampleVariant(candidates, brand);
    if (picked?.variant_letter && VOICE_OPENER_SCRIPTS[picked.variant_letter]) {
      letter = picked.variant_letter;
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, brand }, 'Voice arm sampling failed — defaulting to letter A');
  }
  return {
    variant_label: `VOICE:${VOICE_OPENER_INTENT}/${letter}`,
    body: VOICE_OPENER_SCRIPTS[letter] ?? VOICE_OPENER_SCRIPTS.A!,
  };
}

// Make sure opener templates are loaded; cheap idempotent call.
let openersLoaded = false;
function ensureOpenersLoaded(): void {
  if (!openersLoaded) {
    try { loadOpenerFamilies(); } catch (err) {
      log.warn({ err: (err as Error).message }, 'loadOpenerFamilies threw — continuing');
    }
    openersLoaded = true;
  }
}

// ============================================================
// Reply detection
// ============================================================
export async function detectReplyOrAdvance(seq: SequenceHydrated, lead: LeadHydrated): Promise<boolean> {
  if (seq.replied) return true;
  const brand = seq.brand ?? lead.brand ?? defaultBrand();
  const since = seq.last_touch_at ?? seq.started_at ?? new Date(0);
  // 1. Inbound message after our last touch? (strongest signal)
  const inbound = await Message.findOne(withBrand(brand, {
    lead_id: lead._id,
    direction: 'inbound',
    createdAt: { $gt: since },
  }))
    .select('_id createdAt')
    .lean();
  if (inbound) {
    seq.replied = true;
    seq.first_reply_at = inbound.createdAt as Date;
    await creditReplyToLastTouch(seq, since, inbound.createdAt as Date, brand);
    return true;
  }
  // 2. Pipeline stage advanced past initial states since we started?
  // 'no_show' included: the sequence DID advance the lead to a booking, which is
  // what this reply-credit check is measuring. Excluding it lost the credit
  // entirely once the no-show sweep flipped the stage off 'demo_booked'.
  const advancedStages = ['engaged', 'demo_booked', 'no_show', 'demo_done', 'negotiating', 'verbal_yes', 'won'];
  const stage = (lead as { pipeline_stage?: string }).pipeline_stage;
  if (stage && advancedStages.includes(stage)) {
    seq.replied = true;
    seq.advanced_to_stage = stage;
    return true;
  }
  return false;
}

// Matches the field's "_7d" naming (mirrors progressed_to_demo_within_7d /
// won_within_60d elsewhere in the OpenerVariant schema — a within-N-days-of-send
// count, not a lifetime tally).
const OPENER_REPLY_CREDIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Attribute a just-detected reply to the touch that most plausibly
 *  earned it — the most recently sent one, since next_touch jobs (the only
 *  caller of detectReplyOrAdvance) only ever run after that touch actually
 *  dispatched. Best-effort: a credit-write failure must never stop the
 *  sequence from closing out as replied. */
async function creditReplyToLastTouch(
  seq: SequenceHydrated,
  sentAt: Date,
  repliedAt: Date,
  brand: string,
): Promise<void> {
  if (repliedAt.getTime() - sentAt.getTime() > OPENER_REPLY_CREDIT_WINDOW_MS) return;
  const touches = seq.touches ?? [];
  const last = touches[touches.length - 1];
  if (!last?.message_id) return;
  try {
    const msg = await Message.findOne(withBrand(brand, { _id: last.message_id }))
      .select('variant_label approval')
      .lean();
    // a touch only earns bandit credit for a reply if the
    // message it attributes to was actually accepted by the provider — never
    // credit a draft that's still pending approval, was rejected, or failed
    // dispatch. Ghost sends must not teach the bandit anything.
    const approvalStatus = (msg as { approval?: { status?: string } } | null)?.approval?.status;
    if (approvalStatus !== 'sent') return;
    const variantLabel = (msg as { variant_label?: string } | null)?.variant_label;
    if (!variantLabel) return;
    // A voice touch's reply/outcome credit is owned by creditVoiceCallOutcome
    // (voice-runner) off the CallLog — never the text opener-reply
    // path (creditOpenerReply expects an `opener:` label, not a `VOICE:` one).
    if ((last.channel as DispatchChannel) === 'voice') return;
    await creditOpenerReply(variantLabel, last.channel as 'whatsapp' | 'instagram' | 'email', brand);
  } catch (err) {
    log.warn({ err: (err as Error).message, sequence_id: String(seq._id) }, 'Opener reply credit failed — non-fatal');
  }
}

// ============================================================
// Execute one step → create draft + (optionally) dispatch
// ============================================================
export interface ExecuteResult {
  ok: boolean;
  reason?: string;
  message_id?: Types.ObjectId;
  channel?: DispatchChannel;
  auto_sent?: boolean;
  /** True when `!ok` because channel-selector returned a hold (no live channel
   *  for this lead yet, e.g. phone-only awaiting a later WA) — a graceful
   *  park, not an execution error. Callers should park, not fail, the sequence. */
  hold?: boolean;
}

export async function executeStep(
  seq: SequenceHydrated,
  lead: LeadHydrated,
  stepIndex: number, // 1-indexed; matches SequenceStep.step
): Promise<ExecuteResult> {
  ensureOpenersLoaded();

  // The operator holds this lead. A touch scheduled BEFORE the takeover is still
  // sitting in Redis as a delayed job — it must not fire now. Declining here
  // (rather than at enqueue time) is what makes the takeover effective
  // retroactively: nothing already in flight can slip past it.
  //
  // Declined, not failed: the sequence stays `active` with its step counter
  // intact, so a hand-back re-arms exactly where it left off.
  if (isAgentOutreachHeld(lead as Parameters<typeof isAgentOutreachHeld>[0])) {
    const control = readOutreachControl(lead as Parameters<typeof readOutreachControl>[0]);
    log.info(
      { sequence_id: String(seq._id), lead_id: String(lead._id), mode: control.mode, owner: control.owner },
      'Touch skipped — lead is held by the operator',
    );
    return { ok: false, reason: `lead_held:${control.mode}` };
  }

  const strategy = getSequenceStrategy(seq.strategy_name);
  if (!strategy) return { ok: false, reason: `unknown_strategy:${seq.strategy_name}` };
  const step = strategy.steps.find((s) => s.step === stepIndex);
  if (!step) return { ok: false, reason: `no_such_step:${stepIndex}` };

  // a voice_note step is a completely different modality
  // (WhatsApp voice note, not a text opener) — route it through its own
  // dedicated path BEFORE any of the text-touch machinery below (auto-send
  // retry re-entry, opener generation, WA template selection all assume a
  // text body and don't apply here).
  if (step.step_type === 'voice_note') {
    return executeVoiceNoteStep(seq, lead, step, stepIndex);
  }

  // bounded dispatch retry re-entry. An auto-send touch for
  // THIS step already exists, already failed dispatch at least once, and hasn't
  // exhausted its retry budget yet (dispatch_attempts > 0 only ever happens on
  // the auto-send path below — a manual-review touch never sets it, so this can
  // never hijack an approval-pending draft into an unapproved auto-dispatch).
  // Re-attempt the SAME draft instead of generating a fresh opener/channel/account.
  const existingTouch = (seq.touches ?? []).find((t) => t.step === stepIndex);
  if (existingTouch?.message_id && (existingTouch.dispatch_attempts ?? 0) > 0 && existingTouch.approval_status === 'pending') {
    return attemptAutoDispatch(
      seq,
      lead,
      strategy,
      stepIndex,
      existingTouch.message_id as Types.ObjectId,
      existingTouch.channel as DispatchChannel,
    );
  }

  // 1. Channel
  const used = (seq.touches ?? []).map((t) => t.channel as DispatchChannel);
  const choice = await selectOutreachChannel({
    lead,
    brand: lead.brand ?? defaultBrand(),
    priority: step.channel_priority,
    used,
    allowRepeat: step.allow_repeat_channel,
    liveAdapters: liveAdaptersFromConfig(),
    whatsappAngle: step.angle,
    // WA-first: default true; operator can disable via config.
    whatsappFirst: config().agent.outreach?.whatsapp?.prefer_for_validated_leads !== false,
  });
  if (choice.hold) {
    log.info(
      { lead_id: String(lead._id), sequence_id: String(seq._id), step: stepIndex, reason: choice.reason },
      'Touch held — no live channel available for this lead yet',
    );
    return { ok: false, reason: `hold:${choice.reason}`, hold: true };
  }
  // voice is now a first-class dispatch channel. The
  // channel-selector proposes it; from here it flows through the
  // EXACT same account-selection → draft-create → dispatch path as text, and
  // executeDispatch's voice branch runs placeCallForLead's
  // voicePreDialCheck/guardSend/daily-cap gauntlet. "Selector proposes,
  // placeCallForLead still disposes."
  const channel: DispatchChannel = choice.channel;

  // 2. Opener — branch by channel + 24h-window state.
  //    - Voice                   → sample a real VOICE:<script>/<letter> arm.
  //    - WhatsApp out-of-window  → MUST use an approved template (skip generateOpener).
  //    - WhatsApp in-window      → free-form via generateOpener.
  //    - Email                   → free-form via generateOpener.
  //    - Instagram               → free-form via generateOpener. IG has NO
  //      template path at all — there's no cold-outreach equivalent. The
  //      channel-selector's isInInstagramWindow check already guarantees
  //      we're inside the lead's 24h window before we get here, so a plain
  //      free-form send is safe. (If somehow not, the adapter's canSend()
  //      will refuse with ig_outside_24h_window / ig_no_igsid_for_handle.)
  const tier = ((lead as { tier?: string }).tier as 'A' | 'B' | 'C' | 'rejected' | undefined) ?? 'C';
  if (tier === 'rejected') return { ok: false, reason: 'tier_rejected' };

  let renderedBody = '';
  let waTemplate: RenderedTemplate | null = null;
  let variantLabel = 'opener:unknown';

  if (channel === 'voice') {
    // Voice: sample a genuine bandit arm + its opener body HERE so
    // 171's creditVoiceCallOutcome credits a real arm, not the adapter's static
    // placeholder. The label + body ride on the draft → executeDispatch's voice
    // branch → placeCallForLead → the CallLog the adapter writes.
    const voice = await buildVoiceTouch(lead.brand ?? defaultBrand());
    renderedBody = voice.body;
    variantLabel = voice.variant_label;
  } else if (
    channel === 'whatsapp' &&
    !(await isInWhatsAppWindow(lead._id as Types.ObjectId, lead.brand ?? defaultBrand()))
  ) {
    // Cold WhatsApp: require an approved template for this angle.
    const variants = listWhatsAppTemplateVariants(step.angle);
    if (variants.length === 0) return { ok: false, reason: `no_wa_template_for_angle:${step.angle}` };
    if (variants.length === 1) {
      // Single approved template → legacy behaviour, unchanged: no bandit arm,
      // non-crediting `opener:wa_template/<angle>` label (nothing to learn).
      waTemplate = renderWhatsAppTemplate(step.angle, lead);
      if (!waTemplate) return { ok: false, reason: `no_wa_template_for_angle:${step.angle}` };
      renderedBody = waTemplate.preview; // human-readable preview for approval card / DB
      variantLabel = `opener:wa_template/${step.angle}`;
    } else {
      // >=2 approved templates → Thompson-sample a real OpenerVariant arm
      // (channel='whatsapp'); the picked letter's reply gets credited via
      // creditOpenerReply on the `opener:wa_template:<angle>/<letter>` label.
      const picked = await sampleWhatsAppTemplateVariant(
        step.angle,
        variants.map((v) => ({ letter: v.letter, language: v.spec.language })),
        channel,
      );
      if (!picked) return { ok: false, reason: `no_wa_template_for_angle:${step.angle}` };
      waTemplate = renderWhatsAppTemplate(step.angle, lead, picked.letter);
      if (!waTemplate) return { ok: false, reason: `no_wa_template_for_angle:${step.angle}` };
      renderedBody = waTemplate.preview;
      variantLabel = `opener:${picked.template_family}/${picked.letter}`;
    }
  } else {
    const wr = (lead.enrichment_data as { web_research?: Record<string, unknown> } | undefined)?.web_research;
    const enrichment: Record<string, string> = { angle: step.angle };
    if (wr?.business_summary) enrichment.business_summary = String(wr.business_summary);
    if (Array.isArray(wr?.product_focus)) enrichment.product_focus = (wr.product_focus as string[]).join(', ');
    if (wr?.owner_or_decision_maker) enrichment.decision_maker = String(wr.owner_or_decision_maker);

    const opener = await generateOpener({
      lead_id: String(lead._id),
      brand: lead.brand ?? defaultBrand(),
      business_name: lead.business_name ?? 'there',
      ...((lead as { owner_name?: string }).owner_name && { owner_name: (lead as { owner_name?: string }).owner_name }),
      tier,
      channel,
      detected_pains: (lead.signals as { detected_pains?: string[] } | undefined)?.detected_pains ?? [],
      enrichment,
    });
    if (!opener) return { ok: false, reason: 'opener_generation_failed' };
    renderedBody = opener.rendered_body;
    variantLabel = `opener:${opener.template_family}/${opener.variant_letter}`;
  }

  // Account must be selected before draft creation — account_id is required on
  // Message. THE single selectAccount() call for this touch:
  // dispatchDraft() below reuses this exact account_id off the persisted draft
  // rather than re-selecting, so capacity is validated against the SAME account
  // that ends up sending — never two independently-picked accounts for one touch.
  //
  // role_hint is LOAD-BEARING, not a preference. Without it this call scored
  // email_cold and email_warm identically (both at 0/cap, so capacityScore is
  // 1.0 for each) and a hash tiebreaker decided — so roughly half of all COLD
  // first touches were assigned `email_warm`, whose roles are
  // [warm_followup, meeting_ops, founder_touch] and which explicitly excludes
  // cold_outbound.
  //
  // That silently bypassed the whole point of `email_cold`: its
  // warmup_curve (15 → 30 → 50 → 80/day). email_warm has NO curve and a
  // 150/day cap, so cold mail from a domain with no sending history could go
  // out at 10x the intended week-1 volume — the fastest way to burn a new
  // sending domain. It also mismatched persona: the opener copy signs off as
  // `brand_team` while the account is `founder_personal`.
  //
  // selectAccount falls back to all-with-capacity when no account carries the
  // role, so this is safe on channels whose accounts use different role names
  // (the WhatsApp accounts use `tier_a_outbound`; add `cold_outbound` to
  // wa_official in accounts.yaml if you want the hint to bind there too).
  const acctSel = await selectAccount({
    lead_id: lead._id as Types.ObjectId,
    channel,
    brand: lead.brand ?? defaultBrand(),
    role_hint: 'cold_outbound',
  });
  if (!acctSel) return { ok: false, reason: 'no_account_available' };

  // 3. Conversation + draft Message. Conversations are keyed per PERSON now;
  //    outbound cold sequences target the business's PRIMARY contact (created
  //    from the lead if one somehow doesn't exist yet).
  const primaryContactId = await ensurePrimaryContactId(lead);
  const brand = lead.brand ?? defaultBrand();
  const conv = await Conversation.findOneAndUpdate(
    withBrand(brand, { contact_id: primaryContactId, channel }),
    {
      $setOnInsert: {
        lead_id: lead._id,
        contact_id: primaryContactId,
        channel,
        brand,
        started_at: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  const autoSend = config().agent.outreach?.auto_send === true;
  const draft = await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: acctSel.account._id,
    channel,
    direction: 'outbound',
    brand,
    body: renderedBody,
    variant_label: variantLabel,
    approval: {
      mode: autoSend ? 'auto' : 'review',
      status: autoSend ? 'approved' : 'pending',
      original_draft: renderedBody,
    },
    // `cold_outbound` marks this draft as proactive outreach, which is what
    // `outreach.channel_caps` counts (replies and transactional sends are
    // exempt — see ReserveSendCounterOptions.cold_outbound). A key on the
    // already-Mixed `outreach_metadata` bag, so no message.ts schema change —
    // the approval_timeout_sweep precedent.
    outreach_metadata: {
      cold_outbound: true,
      ...(waTemplate && {
        wa_template: {
          name: waTemplate.template_name,
          language: waTemplate.language,
          body_params: waTemplate.body_params,
        },
      }),
    },
  });

  // 4. Record the touch on the sequence. approval_status starts 'pending' for
  // BOTH modes — nothing is confirmed sent yet, whether it's
  // awaiting manual approval or about to be auto-dispatched below; sent_at is
  // only filled in once a dispatch is actually confirmed.
  seq.touches = seq.touches ?? [];
  seq.touches.push({
    step: stepIndex,
    channel,
    message_id: draft._id as Types.ObjectId,
    body_preview: renderedBody.slice(0, 140),
    angle: step.angle,
  } as never);

  // 5. Dispatch or notify for approval.
  if (!autoSend) {
    // Review mode: current_step tracks "which step is being proposed" —
    // advanced immediately since there is no dispatch attempt to confirm here;
    // approveTouch() owns confirming the actual send later and never re-derives
    // this step number itself.
    seq.current_step = stepIndex;
    await seq.save();
    await notifyForApproval(seq, lead, draft._id as Types.ObjectId, channel, renderedBody, step.angle);
    return { ok: true, message_id: draft._id as Types.ObjectId, channel, auto_sent: false };
  }

  await seq.save();
  return attemptAutoDispatch(seq, lead, strategy, stepIndex, draft._id as Types.ObjectId, channel);
}

/**
 * Voice-note step. Routes through
 * createVoiceNoteTouchAndRoute (orchestrator.ts) instead of the text opener
 * path — voice notes are a MODALITY layered on the whatsapp channel, not a
 * separate channel, so eligibility is pinned to `['whatsapp']` rather than
 * trusting the step's (possibly multi-channel) `channel_priority`. Reuses
 * selectOutreachChannel so a voice-note touch gets the SAME opt-in/
 * suppression/live-adapter gates a text WhatsApp touch gets.
 *
 * NO auto-send bypass: `config().agent.outreach?.auto_send` is never read
 * here — createVoiceNoteTouchAndRoute hardcodes `approval.mode:'review'`
 * itself (mirrors expansion-nudge.ts's proposal/nudge discipline), so a
 * voice-note touch is always review-gated regardless of the sequence's
 * auto-send config.
 *
 * Honest sent-stamping (mirrors expansion-nudge.ts:427-435's claim-then-draft
 * CAS + stamp-after-send discipline): the touch is only recorded on the
 * sequence — and current_step only advanced — once the operator was actually
 * notified (`result.card_sent`). A failed generation (no draft created) or a
 * failed card send (draft orphaned but still reachable via `/draft pending`)
 * both leave this step un-recorded, so it isn't falsely counted as proposed;
 * the sequence parks (hold:true) instead of silently skipping ahead.
 */
async function executeVoiceNoteStep(
  seq: SequenceHydrated,
  lead: LeadHydrated,
  step: SequenceStep,
  stepIndex: number,
): Promise<ExecuteResult> {
  const brand = lead.brand ?? defaultBrand();
  const used = (seq.touches ?? []).map((t) => t.channel as DispatchChannel);
  const choice = await selectOutreachChannel({
    lead,
    brand,
    priority: ['whatsapp'],
    used,
    allowRepeat: step.allow_repeat_channel,
    liveAdapters: liveAdaptersFromConfig(),
    whatsappAngle: step.angle,
  });
  if (choice.hold) {
    log.info(
      { lead_id: String(lead._id), sequence_id: String(seq._id), step: stepIndex, reason: choice.reason },
      'Voice-note touch held — WhatsApp not eligible for this lead yet',
    );
    return { ok: false, reason: `hold:${choice.reason}`, hold: true };
  }

  const acctSel = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel: 'whatsapp', brand });
  if (!acctSel) return { ok: false, reason: 'no_account_available' };

  const primaryContactId = await ensurePrimaryContactId(lead);
  const conv = await Conversation.findOneAndUpdate(
    withBrand(brand, { contact_id: primaryContactId, channel: 'whatsapp' }),
    {
      $setOnInsert: {
        lead_id: lead._id,
        contact_id: primaryContactId,
        channel: 'whatsapp',
        brand,
        started_at: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  // Dynamic import (mirrors dispatchDraft's executeDispatch import below) —
  // avoids a static import cycle with conversation/orchestrator.ts.
  const { createVoiceNoteTouchAndRoute } = await import('../conversation/orchestrator.js');
  const result = await createVoiceNoteTouchAndRoute({
    lead,
    account_id: acctSel.account._id as Types.ObjectId,
    angle: step.angle,
    conversation_id: conv._id as Types.ObjectId,
    brand,
  });

  if (!result.ok || !result.card_sent || !result.draft_id) {
    log.info(
      {
        lead_id: String(lead._id),
        sequence_id: String(seq._id),
        step: stepIndex,
        reason: result.reason,
        card_sent: result.card_sent,
      },
      'Voice-note touch not recorded — generation or card-send did not complete; sequence will park, step stays retriable',
    );
    return {
      ok: false,
      reason: result.ok ? 'voice_note_card_not_sent' : `voice_note_unavailable:${result.reason}`,
      hold: true,
    };
  }

  // Review mode: current_step tracks "which step is being proposed" — same
  // convention as the text path (`:392` above). approveTouch()/dispatchDraft()
  // own confirming the actual send later.
  seq.touches = seq.touches ?? [];
  seq.touches.push({
    step: stepIndex,
    channel: 'whatsapp',
    message_id: new Types.ObjectId(result.draft_id),
    angle: step.angle,
  } as never);
  seq.current_step = stepIndex;
  await seq.save();

  return { ok: true, message_id: new Types.ObjectId(result.draft_id), channel: 'whatsapp', auto_sent: false };
}

/**
 * Auto-send dispatch + bounded retry. Shared by executeStep's
 * fresh-touch path and its retry-re-entry path above — both end up here with
 * the SAME draft id, so a retry re-dispatches the original message instead of
 * generating a new opener/selecting a new channel+account.
 *
 * current_step / last_touch_at / scheduleNextTouch only fire on a CONFIRMED
 * dispatch (dispatchDraft's ok:true, meaning the provider actually accepted the
 * send) — never on enqueue success, never speculatively. A failed dispatch
 * leaves current_step untouched and the touch's approval_status 'pending',
 * schedules a bounded retry via the existing 'next_touch' cadence, and — once
 * DISPATCH_RETRY_LIMIT is exhausted — alerts the operator exactly once and
 * returns ok:false so the caller (handleFirstTouch/handleNextTouch) parks the
 * sequence, same as any other unrecoverable executeStep failure.
 */
async function attemptAutoDispatch(
  seq: SequenceHydrated,
  lead: LeadHydrated,
  strategy: SequenceStrategy,
  stepIndex: number,
  messageId: Types.ObjectId,
  channel: DispatchChannel,
): Promise<ExecuteResult> {
  const dispatch = await dispatchDraft(messageId, lead, channel);
  const touch = (seq.touches ?? []).find((t) => t.step === stepIndex);

  if (dispatch.ok) {
    const now = new Date();
    if (touch) {
      touch.approval_status = 'sent';
      touch.sent_at = now;
    }
    seq.current_step = stepIndex;
    seq.last_touch_at = now;
    seq.markModified('touches');
    await seq.save();
    // Schedule the NEXT step's next_touch.
    await scheduleNextTouch(seq, strategy, stepIndex);
    return { ok: true, message_id: messageId, channel, auto_sent: true };
  }

  const attempts = (touch?.dispatch_attempts ?? 0) + 1;
  if (touch) touch.dispatch_attempts = attempts;
  seq.markModified('touches');

  if (attempts < DISPATCH_RETRY_LIMIT) {
    await seq.save();
    try {
      await enqueue(
        'outreach',
        { kind: 'next_touch', sequence_id: String(seq._id), brand: seq.brand ?? lead.brand ?? defaultBrand() },
        { delay_ms: DISPATCH_RETRY_DELAY_MS },
      );
    } catch (err) {
      log.warn(
        { sequence_id: String(seq._id), err: (err as Error).message },
        'Failed to schedule bounded dispatch retry — touch stays pending with no further attempt queued',
      );
    }
    log.info(
      { sequence_id: String(seq._id), lead_id: String(lead._id), step: stepIndex, attempts, reason: dispatch.reason },
      'Auto-dispatch failed — bounded retry scheduled, sequence step not advanced',
    );
    // ok:true — the step EXECUTION succeeded (a retry is now queued); this is
    // NOT a claim that the message sent. Callers only branch on ok, so this
    // keeps the sequence 'active' instead of being parked after a single
    // transient failure. auto_sent:false + reason surfaces the real outcome.
    return { ok: true, message_id: messageId, channel, auto_sent: false, reason: dispatch.reason };
  }

  // Retries exhausted — alert exactly once per touch, mark it terminally failed.
  if (touch && !touch.dispatch_alerted) {
    touch.dispatch_alerted = true;
    touch.approval_status = 'failed';
    await seq.save();
    const brand = lead.brand ?? defaultBrand();
    await notifyOperatorRespectingFounderState(
      brand,
      `🚨 *Outreach touch dispatch failed (max retries)*\n\n` +
        `Lead: \`${escapeMarkdownLegacy(String(lead.business_name ?? lead._id))}\`\n` +
        `Sequence: \`${seq._id}\` step ${stepIndex} (${channel})\n` +
        `Reason: \`${dispatch.reason}\`\n\n` +
        `Sequence will be parked. Investigate, then use /outreach approve or re-seed once resolved.`,
    );
  } else {
    await seq.save();
  }
  return { ok: false, reason: `dispatch_retries_exhausted:${dispatch.reason}`, message_id: messageId, channel };
}

/** True if the lead has sent us a WhatsApp message within the last 24 hours
 *  (the "customer-service window" — free-form text is legal). */
async function isInWhatsAppWindow(
  leadId: Types.ObjectId,
  brand: string = defaultBrand(),
): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const inbound = await Message.findOne(withBrand(brand, {
    lead_id: leadId,
    channel: 'whatsapp',
    direction: 'inbound',
    createdAt: { $gt: since },
  }))
    .select('_id')
    .lean();
  return Boolean(inbound);
}

// ============================================================
// Dispatch a draft (used by auto-send AND by /outreach approve)
//
// calls executeDispatch() directly instead of enqueueing to
// 'outbound-sends' — the SAME pattern demo-reminder-runner.ts and
// onboarding/workflow-runner.ts already use to get a real, synchronous
// provider-acceptance outcome back instead of an "it's queued" guess.
// executeDispatch's own atomic claim (approval.status: queued/approved →
// sending) makes this safe even if something else races to dispatch the same
// draft. Dynamic import avoids a static cycle with conversation/orchestrator.ts.
//
// Account selection: deliberately does NOT call selectAccount() again — the
// account is chosen exactly once, by executeStep before the draft is created,
// and persisted as the draft's account_id. Re-selecting here (the old
// behaviour) could pick a DIFFERENT account than the one already on the
// draft, so capacity would be validated against one account while the send
// happened from another (the double-selection this phase kills).
// ============================================================
export async function dispatchDraft(
  messageId: Types.ObjectId,
  lead: LeadHydrated,
  channel: DispatchChannel,
): Promise<{ ok: boolean; reason?: string }> {
  const brand = lead.brand ?? defaultBrand();
  const draft = await Message.findOne(withBrand(brand, { _id: messageId }))
    .select('account_id')
    .lean();
  if (!draft?.account_id) return { ok: false, reason: 'no_account_available' };

  // A direct/manual approval owns only the pending|edited -> approved
  // transition. Never rewrite queued/sending: executeDispatch is the sole owner
  // of the approved|queued -> sending claim.
  await Message.updateOne(
    withBrand(brand, {
      _id: messageId,
      'approval.status': { $in: ['pending', 'edited'] },
    }),
    { $set: { 'approval.status': 'approved', 'approval.approver_action_at': new Date() } },
  );

  let result: { ok: boolean; reason?: string };
  try {
    const { executeDispatch } = await import('../conversation/orchestrator.js');
    result = await executeDispatch(String(messageId), brand);
  } catch (err) {
    // executeDispatch's own safety net already reverted the claim + rolled back
    // the counter before rethrowing (see orchestrator.ts) — this is a genuinely
    // transient failure (adapter network/timeout), so treat it exactly like any
    // other retryable dispatch outcome for the bounded-retry accounting above.
    log.warn(
      { draft_id: String(messageId), err: (err as Error).message },
      'executeDispatch threw — treating as a retryable dispatch failure',
    );
    return { ok: false, reason: 'adapter_error_retryable' };
  }
  if (!result.ok) {
    return { ok: false, reason: result.reason };
  }

  // Mark the business as cold-touched. Done here (post-confirmed-dispatch)
  // rather than at draft creation so a draft the operator rejects — or one
  // that never actually sends — never counts as a touch. First dispatch
  // stamps cold_touched_at race-safely (filter on null/missing); every
  // dispatch bumps the counter. Best-effort — a write miss here must not
  // fail an otherwise-successful dispatch.
  try {
    const now = new Date();
    await Lead.updateOne(
      withBrand(brand, { _id: lead._id, cold_touched_at: null }),
      { $set: { cold_touched_at: now } },
    );
    await Lead.updateOne(withBrand(brand, { _id: lead._id }), { $inc: { cold_touch_count: 1 } });
  } catch (err) {
    log.warn(
      { lead_id: String(lead._id), err: (err as Error).message },
      'cold_touched_at update failed — non-fatal',
    );
  }

  return { ok: true };
}

// ============================================================
// Approve / Reject (used by /outreach commands)
// ============================================================
export async function approveTouch(
  sequenceId: Types.ObjectId,
  brand: string = defaultBrand(),
): Promise<{ ok: boolean; reason?: string }> {
  const seq = await OutreachSequence.findOne(withBrand(brand, { _id: sequenceId }));
  if (!seq) return { ok: false, reason: 'sequence_not_found' };
  if (seq.status !== 'active') return { ok: false, reason: `sequence_${seq.status}` };
  const touches = seq.touches ?? [];
  const last = touches[touches.length - 1];
  if (!last || !last.message_id) return { ok: false, reason: 'no_pending_touch' };
  if (last.approval_status !== 'pending') return { ok: false, reason: `already_${last.approval_status}` };

  const lead = await Lead.findOne(withBrand(brand, { _id: seq.lead_id }));
  if (!lead) return { ok: false, reason: 'lead_not_found' };

  // Touch.channel is bare String post-; outreach touches only ever
  // persist a real dispatch channel (choice.channel), so narrow back to the
  // dispatch union here — same idiom as the `used` map above (`:101`).
  const dispatch = await dispatchDraft(
    last.message_id as Types.ObjectId,
    lead,
    last.channel as DispatchChannel,
  );
  if (!dispatch.ok) {
    // leave the touch pending — no advance, no fake 'sent'.
    // Track the attempt for parity with the auto-send bounded-retry accounting;
    // the operator sees dispatch.reason directly and can just re-run /outreach
    // approve, so no separate alert here (this IS a synchronous operator action).
    last.dispatch_attempts = (last.dispatch_attempts ?? 0) + 1;
    await seq.save();
    return dispatch;
  }

  // Persist the touch's CONFIRMED send time + advance the sequence's
  // last_touch_at. approval_status mirrors Message.approval.status ('sent'),
  // not the operator's 'approved' action — the touch schema comment is explicit
  // about this.
  const now = new Date();
  last.sent_at = now;
  last.approval_status = 'sent';
  seq.last_touch_at = now;
  await seq.save();

  // Capture training-grade trace — operator's explicit approval is the signal.
  // Best-effort: a trace miss never blocks dispatch.
  try {
    const { recordTrace } = await import('../conversation-traces/trace-recorder.js');
    const message = await Message.findOne(withBrand(brand, { _id: last.message_id }));
    if (message) {
      const original = message.approval?.original_draft ?? message.body;
      const decision = original === message.body ? 'approved_verbatim' : 'edited_and_approved';
      await recordTrace({ message, operator_decision: decision });
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Trace recording failed — non-fatal');
  }

  // Schedule the NEXT step now that this one is live.
  const strategy = getSequenceStrategy(seq.strategy_name);
  if (strategy) await scheduleNextTouch(seq, strategy, last.step);

  return { ok: true };
}

export async function rejectSequence(
  sequenceId: Types.ObjectId,
  note?: string,
  brand: string = defaultBrand(),
): Promise<{ ok: boolean; reason?: string }> {
  const seq = await OutreachSequence.findOne(withBrand(brand, { _id: sequenceId }));
  if (!seq) return { ok: false, reason: 'sequence_not_found' };
  if (seq.status !== 'active') return { ok: false, reason: `sequence_${seq.status}` };
  seq.status = 'failed';
  seq.ended_at = new Date();
  seq.ended_reason = note ?? 'operator_rejected';
  const touches = seq.touches ?? [];
  const last = touches[touches.length - 1];
  if (last && last.approval_status === 'pending') {
    last.approval_status = 'rejected';
    if (last.message_id) {
      await Message.updateOne(
        withBrand(brand, { _id: last.message_id }),
        { $set: { 'approval.status': 'rejected', 'approval.approver_action_at': new Date() } },
      );
    }
  }
  await seq.save();
  return { ok: true };
}

// ============================================================
// Scheduling next touch
// ============================================================
/**
 * Stable BullMQ job id for "advance this sequence to step N".
 *
 * Shared by the forward schedule (scheduleNextTouch, below) and the
 * stalled-sequence reconciler (outreach/sequence-reconciler.ts) so the two can
 * never both queue the same step. enqueue()'s jobId path (jobs/queue.ts) gives
 * exactly the semantics needed: a genuinely in-flight job (delayed/waiting/
 * active) makes the second add a no-op, while a completed/failed remnant is
 * removed so real recovery still works.
 *
 * Without this the reconciler could double-send: its "is the job lost?" test is
 * time-based (due + grace), and a job that is merely LATE — a worker restart
 * with a delayed backlog — looks identical to a lost one. Both would then run
 * executeStep for the same step, and the outreach worker's concurrency is 2, so
 * they can overlap.
 *
 * Deliberately NOT used by executeStep's bounded dispatch retry: that retry is
 * enqueued from INSIDE the job it would collide with (state 'active'), so a
 * shared id would dedupe the retry away and silently drop it.
 */
export function nextTouchJobId(sequenceId: string, step: number): string {
  return `next_touch:${sequenceId}:${step}`;
}

export async function scheduleNextTouch(
  seq: SequenceHydrated,
  strategy: SequenceStrategy,
  justCompletedStep: number,
): Promise<void> {
  const nextStep = strategy.steps.find((s) => s.step === justCompletedStep + 1);
  if (!nextStep) {
    // Last step done. We'll let next_touch close it out, OR close it here.
    seq.status = 'completed';
    seq.ended_at = new Date();
    seq.ended_reason = 'all_steps_completed';
    await seq.save();
    return;
  }
  const delayMs = Math.max(0, nextStep.days_after_prev * 24 * 60 * 60 * 1000);
  await enqueue(
    'outreach',
    { kind: 'next_touch', sequence_id: String(seq._id), brand: seq.brand ?? defaultBrand() },
    { delay_ms: delayMs, jobId: nextTouchJobId(String(seq._id), nextStep.step) },
  );
}

// ============================================================
// Approval notification
// ============================================================
async function notifyForApproval(
  seq: SequenceHydrated,
  lead: LeadHydrated,
  messageId: Types.ObjectId,
  channel: string,
  body: string,
  angle: string,
): Promise<void> {
  const chat = env().TELEGRAM_DEFAULT_CHAT_ID;
  if (!chat) return;
  const lines = [
    `✉️ *Outreach draft ready — step ${seq.current_step}/${seq.total_steps}*`,
    `Lead: \`${escapeMarkdownLegacy(String(lead.business_name ?? '?'))}\` (${(lead as { tier?: string }).tier ?? '?'})`,
    `Channel: \`${channel}\` · Angle: \`${angle}\` · Strategy: \`${seq.strategy_name}\``,
    '',
    '```',
    sanitizeFenceBody(body.length > 800 ? body.slice(0, 800) + '…' : body),
    '```',
    '',
    `Approve: \`/outreach approve ${seq._id}\``,
    `Reject:  \`/outreach reject ${seq._id}\``,
    `(msg \`${messageId}\`)`,
  ];
  const sent = await notify(chat, lines.join('\n'));
  if (!sent) {
    log.warn(
      { sequence_id: String(seq._id), message_id: String(messageId) },
      'Outreach approval notification not delivered — draft is pending with no operator alert',
    );
  }
}

// ============================================================
// Config readers
// ============================================================
function liveAdaptersFromConfig(): DispatchChannel[] {
  const c = config().agent.outreach?.live_adapters as DispatchChannel[] | undefined;
  return c && c.length > 0 ? c : ['email'];
}
