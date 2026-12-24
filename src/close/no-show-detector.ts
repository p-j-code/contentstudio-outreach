/**
 * No-show detection + automatic re-book offer.
 *
 * `detectNoShows()` finds `demo_booked` leads whose stored meeting time
 * (`Lead.meeting`, set by booking-flow.ts's bookSlotForLead — the ONE
 * calendar-write function both booking entry points funnel through) has
 * passed with no positive attend signal, flips them to the `no_show`
 * pipeline_stage via an atomic CAS, and offers a fresh slot pick through the
 * EXACT SAME review-gated `outreach_metadata.booking_slots` mechanism the
 * human tap flow already understands (see booking-flow.ts / draft.ts /
 * booking-handler.ts) — no parallel booking path invented.
 *
 * ── Idempotency — a status TRANSITION, not a separate flag ──────────────────
 * The CAS moves the lead OFF `pipeline_stage:'demo_booked'`. Because
 * detectNoShows() only ever queries `pipeline_stage:'demo_booked'`, a second
 * run's query never matches this lead again — the pipeline_stage transition
 * itself is the idempotency guard (no separate "already flagged" field
 * needed). When the operator later taps a slot on the re-book draft,
 * advanceLeadToDemoBooked's existing CAS (`pipeline_stage: { $ne: 'demo_booked' }`
 * in booking-flow.ts) re-advances no_show -> demo_booked exactly like a first
 * booking — that function was already generic over "any non-demo_booked
 * stage", so no_show needed no special-casing there.
 *
 * ── Positive attend signal (the chosen heuristic) ───────────────────────────
 * Has no dedicated "the lead attended" webhook/marker for TEXT-channel
 * demos (unlike voice calls, which get a structured call_outcome — P2/phase
 * 65). The signal used here: at least one INBOUND Message from the lead
 * timestamped at/after the meeting's start. Rationale — a lead who no-showed
 * never engages again during/after the exact window they were supposed to be
 * on a call; a lead who attended (or who reschedules by replying) will have
 * said SOMETHING back by the time this sweep runs an hour later. This avoids
 * requiring a human to remember to log attendance (a founder who forgets
 * never causes a false no-show flag as long as the lead replies at all).
 *
 * Meeting "has passed" is measured against `meeting.end_at` (falling back to
 * start_at + 30min for older records missing end_at) plus a small grace
 * window, so a meeting that just ended a minute ago isn't flagged before the
 * lead has had a chance to reply.
 */

import { Types, type HydratedDocument } from 'mongoose';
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
import { getSlotsForLead } from '../conversation/booking-flow.js';

const log = createLogger('no-show-detector');

type LeadHydrated = HydratedDocument<LeadDoc>;

/** Grace period after a meeting's end before it's eligible to be flagged —
 *  gives the lead time to reply before the sweep runs (cron is hourly). */
export const NO_SHOW_GRACE_MINUTES = 15;
/** Fallback meeting duration for older records missing `meeting.end_at`. */
export const DEFAULT_MEETING_DURATION_MINUTES = 30;

export const NO_SHOW_REBOOK_VARIANT_LABEL = 'booking:no_show_rebook';

export interface NoShowRebookResult {
  lead_id: string;
  rebook_message_id?: string;
  reason?: 'no_channel_available' | 'no_slots';
}

export interface DetectNoShowsSummary {
  /** Count of demo_booked leads with a stored meeting time examined this run. */
  checked: number;
  /** Count flagged no_show this run (excludes leads already past that state). */
  flagged: number;
  /** Count that got a re-book draft created (subset of flagged). */
  rebooked: number;
  /** Count advanced demo_booked -> demo_done this run because the lead left a
   *  positive attend signal. Disjoint from `flagged` — every checked lead whose
   *  meeting has passed goes down exactly one of the two branches. */
  attended_advanced: number;
  results: NoShowRebookResult[];
}

/**
 * Positive attend signal: any inbound Message from this lead at/after the
 * meeting's start. Pure DB read, no side effects.
 */
async function hasAttendSignal(leadId: Types.ObjectId, meetingStart: Date): Promise<boolean> {
  const inbound = await Message.findOne({
    lead_id: leadId,
    direction: 'inbound',
    createdAt: { $gte: meetingStart },
  }).lean();
  return Boolean(inbound);
}

/**
 * Suppression-aware channel pick for the re-book draft: WhatsApp first (if a
 * non-suppressed number is on file), email as fallback. Simpler than
 * demo-reminder-runner's SMS/DND cascade on purpose — this draft is
 * review-gated (an operator inspects/edits before anything sends), so the
 * compliance bar that governs an AUTO-sent reminder doesn't apply the same
 * way; picking a reasonable channel for the operator to review is enough.
 */
async function resolveRebookChannel(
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

/** The exact option that authorises reverting the no-show. Shared with the
 *  handler so the tap and the action can never drift apart. */
export const ATTENDANCE_YES = 'yes — it happened';

/**
 * Ask the operator whether a meeting we just flagged as a no-show actually took
 * place, with a one-tap answer that undoes the flag.
 *
 * Deduped per lead + meeting instant, so a re-booked-then-missed-again lead can
 * be asked afresh, but a single missed meeting is only ever asked about once.
 */
async function askAboutAttendance(lead: LeadHydrated, meetingStart: Date): Promise<void> {
  const brand = (lead as { brand?: string }).brand ?? defaultBrand();
  const { askOperator } = await import('../manual/questions.js');
  await askOperator({
    brand,
    lead_id: String(lead._id),
    question: `${lead.business_name} did not show any sign of attending the meeting. Did it actually happen?`, // allowlist: escaped at every Telegram render site (notifyQuestion/taskLine/reminders all call escapeMarkdownLegacy); the console renders via preact
    options: [ATTENDANCE_YES, 'no — they no-showed'],
    detail: `Meeting was set for ${meetingStart.toISOString().slice(0, 16).replace('T', ' ')} UTC. I have flagged it as a no-show and offered a re-book — tell me if I got that wrong.`,
    dedupe_key: `attendance:${String(lead._id)}:${meetingStart.getTime()}`,
    on_answer: { kind: 'meeting_attendance', affirmative: ATTENDANCE_YES },
  });
}

/**
 * Creates the review-gated re-book Message with real bookable slots attached
 * (`outreach_metadata.booking_slots` — the SAME field draft.ts / the
 * `book:slot:` callback already know how to render/act on). NEVER auto-sent:
 * approval.mode is hardcoded 'review', mirroring proposal-generator.ts's /
 * payment-link.ts's "no auto-send bypass" discipline for a money/scheduling-
 * touching action (NFR).
 */
async function offerRebook(lead: LeadHydrated, now: Date): Promise<NoShowRebookResult> {
  const leadId = String(lead._id);
  const dest = await resolveRebookChannel(lead);
  if (!dest) {
    log.warn({ lead_id: leadId }, 'No-show: no channel available to offer a re-book slot');
    return { lead_id: leadId, reason: 'no_channel_available' };
  }

  const slots = await getSlotsForLead(lead, { now });
  if (slots.length === 0) {
    log.warn({ lead_id: leadId }, 'No-show: no bookable slots available to re-offer');
    return { lead_id: leadId, reason: 'no_slots' };
  }

  const brand = lead.brand ?? defaultBrand();
  const conversationId = await resolveConversationId(lead._id as Types.ObjectId, dest.channel, now, brand);
  const body =
    "Hi! Looks like we missed each other for your Acme demo — no worries, let's find a time that works better. " +
    'Pick a slot below and we will lock it in.';

  const draft = await Message.create({
    conversation_id: conversationId,
    lead_id: lead._id,
    account_id: dest.account_id,
    brand,
    channel: dest.channel,
    direction: 'outbound',
    body,
    source: 'manual',
    variant_label: NO_SHOW_REBOOK_VARIANT_LABEL,
    approval: { mode: 'review', status: 'pending', original_draft: body },
    outreach_metadata: { booking_slots: slots },
  });

  log.info(
    { lead_id: leadId, message_id: String(draft._id) },
    'No-show detected — re-book draft created, routed to review (no auto-send path)',
  );

  return { lead_id: leadId, rebook_message_id: String(draft._id) };
}

/**
 * Brand-scoped no-show sweep. Finds `demo_booked` leads with a stored meeting
 * time in the past (+ grace), skips any with a positive attend signal, and
 * atomically flags + re-book-offers the rest.
 */
export async function detectNoShows(opts?: { now?: Date; brand?: string }): Promise<DetectNoShowsSummary> {
  const now = opts?.now ?? new Date();
  const graceMs = NO_SHOW_GRACE_MINUTES * 60_000;

  const baseFilter: Record<string, unknown> = {
    pipeline_stage: 'demo_booked',
    'meeting.start_at': { $exists: true },
  };
  const filter = opts?.brand ? withBrand(opts.brand, baseFilter) : baseFilter;
  const candidates = await Lead.find(filter);

  const results: NoShowRebookResult[] = [];
  let flagged = 0;
  let rebooked = 0;
  let attendedAdvanced = 0;

  for (const lead of candidates) {
    const meeting = lead.meeting as { start_at?: Date; end_at?: Date; meeting_type?: string } | undefined;
    const startAt = meeting?.start_at;
    if (!startAt) continue;

    const passedAt = meeting?.end_at ?? new Date(startAt.getTime() + DEFAULT_MEETING_DURATION_MINUTES * 60_000);
    if (passedAt.getTime() + graceMs > now.getTime()) continue; // meeting (+ grace) hasn't passed yet

    const attended = await hasAttendSignal(lead._id as Types.ObjectId, startAt);
    if (attended) {
      // An attended lead is never flagged no_show — but it must not be silently
      // skipped either. Skipping was the ONLY handling here before, which left
      // `demo_done` with no writer anywhere in src/ (the planner is explicitly
      // barred from setting it by orchestrator.ts's PLANNER_SETTABLE_STAGES), so
      // an attended lead sat at `demo_booked` indefinitely and the funnel's
      // demo_done bucket + score-conversation's `demo_attended` signal (worth 70
      // in the outcome dimension vs 50 for a bare booking) could never fire.
      //
      // Same atomic-CAS discipline as the no_show branch below, and the same
      // idempotency guard: the transition moves the lead OFF `demo_booked`, and
      // this sweep only ever queries `demo_booked`, so a later run can't re-match.
      const advanced = await Lead.findOneAndUpdate(
        { _id: lead._id, pipeline_stage: 'demo_booked' },
        { $set: { pipeline_stage: 'demo_done', 'meeting.attended_at': now } },
      );
      if (advanced) {
        attendedAdvanced++;
        log.info(
          { lead_id: String(lead._id), meeting_start: startAt },
          'Demo attend signal found — advanced demo_booked -> demo_done',
        );
      }
      continue;
    }

    // Atomic CAS off demo_booked — see file header "Idempotency" section. Loses
    // gracefully if a concurrent sweep (or manual action) already moved this
    // lead off demo_booked between the find() above and here.
    const claimed = await Lead.findOneAndUpdate(
      { _id: lead._id, pipeline_stage: 'demo_booked' },
      { $set: { pipeline_stage: 'no_show', 'meeting.no_show_flagged_at': now } },
      { returnDocument: 'after' },
    );
    if (!claimed) continue;
    flagged++;

    // We just GUESSED. `hasAttendSignal` infers attendance from inbound
    // messages and stage movement — a meeting that happened on a call the
    // operator took, or in person, leaves no signal here at all, and the lead is
    // now wrongly flagged and about to be asked to re-book.
    //
    // So ask the one person who knows. Non-blocking: the re-book offer below is
    // still the right default if nobody answers, and pausing outreach on an
    // unanswered question would strand every genuine no-show. Answering "yes"
    // reverts the stage (question-actions.ts) rather than leaving the operator to
    // correct it by hand.
    askAboutAttendance(claimed, startAt).catch((err: Error) =>
      log.warn({ err: err.message, lead_id: String(claimed._id) }, 'Attendance question failed — non-fatal'),
    );

    const rebookResult = await offerRebook(claimed, now);
    results.push(rebookResult);
    if (rebookResult.rebook_message_id) rebooked++;
  }

  return { checked: candidates.length, flagged, rebooked, attended_advanced: attendedAdvanced, results };
}

interface NoShowBrandRow {
  brand: string;
  checked: number;
  flagged: number;
  rebooked: number;
  attended_advanced: number;
}

export interface NoShowSweepSummary {
  checked: number;
  flagged: number;
  rebooked: number;
  /** Total advanced demo_booked -> demo_done across brands this run. */
  attended_advanced: number;
  per_brand: NoShowBrandRow[];
}

/**
 * Cron BODY (hourly, scheduler.ts) — loops brands INSIDE the job so a brand
 * added to the registry is picked up on the next tick with no cron
 * re-registration, mirroring runActiveConversationScoring's discipline.
 * Brand set = enumerateBrands(dataDrivenBrands): registry brands ∪
 * defaultBrand() ∪ Lead.distinct('brand', {pipeline_stage:'demo_booked'})
 * (lossless — a demo_booked lead on a brand not yet in the registry is still
 * checked).
 */
export async function runNoShowSweep(opts?: { now?: Date }): Promise<NoShowSweepSummary> {
  const now = opts?.now ?? new Date();
  const dataDrivenRaw = await Lead.distinct('brand', { pipeline_stage: 'demo_booked' });
  const dataDrivenBrands = dataDrivenRaw.filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  const perBrand: NoShowBrandRow[] = [];
  let checked = 0;
  let flagged = 0;
  let rebooked = 0;
  let attendedAdvanced = 0;

  for (const brand of brands) {
    const summary = await detectNoShows({ now, brand });
    perBrand.push({
      brand,
      checked: summary.checked,
      flagged: summary.flagged,
      rebooked: summary.rebooked,
      attended_advanced: summary.attended_advanced,
    });
    checked += summary.checked;
    flagged += summary.flagged;
    rebooked += summary.rebooked;
    attendedAdvanced += summary.attended_advanced;
  }

  log.info(
    { brands: perBrand.length, checked, flagged, rebooked, attended_advanced: attendedAdvanced },
    'No-show sweep complete (per-brand)',
  );
  return { checked, flagged, rebooked, attended_advanced: attendedAdvanced, per_brand: perBrand };
}
