/**
 * Booking flow — the layer between the calendar engine and
 * its two callers: the human-in-the-loop Telegram tap
 * (src/telegram/handlers/booking-handler.ts) and — — the
 * autonomous VOICE agent booking live mid-call (src/webhooks/voice.ts).
 *
 * Two "agentic tools" the booking flow exposes: `getSlotsForLead` (read-only —
 * look up real bookable slots) and `bookSlotForLead` (write — create the Meet
 * event). `GET_SLOTS_TOOL` / `CREATE_MEETING_TOOL` below are AiTool-shaped
 * schemas documenting that surface.
 *
 * ── WHY booking was human-in-the-loop ONLY (original reasoning — do NOT
 *    delete) ─────────────────────────────────────────────────────────────────
 * For the TEXT channels booking stays strictly human-in-the-loop:
 * the operator taps a slot button; the planner is NEVER given a live
 * create_meeting tool (GET_SLOTS_TOOL/CREATE_MEETING_TOOL are NOT wired into
 * planner.ts's `tools:` array). Handing the text planner autonomous calendar
 * write authority was explicitly ruled out — a mis-classified inbound could book
 * a stranger, and the operator tap is the safety review.
 *
 * ── The VOICE exception — a DELIBERATE, SCOPED grant ────
 * The design explicitly authorizes autonomous booking for the VOICE channel
 * SPECIFICALLY. This is safe where the text path was not, because a voice call
 * only reaches the create_meeting tool AFTER passing every voice compliance gate —
 * consent + recording disclosure confirmed spoken, DND scrub, suppression,
 * call-window, per-lead + daily caps, kill-switch — and only rolls out
 * canary-only with 100% human transcript review. The autonomy is
 * earned, gated, and reversible (kill-switch always armed). `bookDemoForVoiceCall`
 * below is that scoped entry point. This authority does NOT extend to the text
 * planner — it stays human-gated exactly as documented above.
 *
 * ONE booking implementation, TWO entry points: both the human tap
 * (confirmBookingForDraft) and the voice agent (bookDemoForVoiceCall) call the
 * SAME bookSlotForLead() write, the SAME advanceLeadToDemoBooked() pipeline
 * advance, and the SAME sendBookingConfirmation() follow-up. No parallel path.
 *
 * Real Google Calendar network calls only ever happen when GOOGLE_CALENDAR_*
 * OAuth is configured — matching the go-live NFR "real discovery/booking must be
 * off in local (mock default)". With no OAuth (the common dev case), slot search
 * runs the same pure `computeAvailableSlots` algorithm against an empty busy
 * calendar, and booking synthesizes a deterministic mock event instead of
 * throwing — this mirrors AI_PROVIDER_MODE=mock giving deterministic fake AI
 * responses.
 *
 * OAuth presence is NOT the same thing as "this env is allowed to send", though,
 * and the two used to be conflated here: a dev box that happens to carry real
 * GOOGLE_CALENDAR_* vars takes the real branch below even under DRY_RUN, and
 * `sendUpdates:'all'` makes Google email the lead a genuine invite. That is now
 * gated inside `createMeeting` by the same rails guardSend runs (dry-run →
 * persisted halt → non-prod whitelist), which REFUSES by throwing
 * `CalendarWriteBlockedError`. A refusal is never converted into a mock booking
 * here — see bookSlotForLead — because a synthesized event_id persisted onto
 * Lead.meeting / CallLog.booking reads as a real, honoured demo forever.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { env } from '../utils/env.js';
import {
  getCalendarAdapter,
  computeAvailableSlots,
  isCalendarWriteBlocked,
  _toIstParts,
  type AvailableSlot,
  type SlotQuery,
} from '../calendar/google-calendar.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Contact, type ContactDoc } from '../db/models/contact.js';
import { Message } from '../db/models/message.js';
import { Conversation } from '../db/models/conversation.js';
import { CallLog } from '../db/models/call-log.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import type { AiTool } from './ai-client.js';
import { scheduleDemoReminders } from '../outreach/demo-reminder-runner.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';

const log = createLogger('booking-flow');

type LeadHydrated = HydratedDocument<LeadDoc>;
type ContactHydrated = HydratedDocument<ContactDoc>;

export const DEFAULT_SLOT_COUNT = 5;
const MIN_SLOT_COUNT = 3;

/** Documents the read-only slot-lookup surface — NOT wired into planner.ts. */
export const GET_SLOTS_TOOL: AiTool = {
  name: 'get_slots',
  description:
    'Look up real bookable meeting slots for this lead from the Acme calendar, honoring deal-weight gating, advance-notice rules, and per-day/week caps. Read-only — never creates anything.',
  input_schema: {
    type: 'object',
    required: ['meeting_type'],
    properties: {
      meeting_type: {
        type: 'string',
        description:
          "Key into calendar.yaml meeting_types, e.g. 'online_meeting', 'phone_call', 'deep_dive', 'chai_camera'.",
      },
    },
  },
};

/** Documents the booking surface. NOT wired into planner.ts (the TEXT planner is
 *  never given live create_meeting authority). Two real callers reuse this exact
 *  schema by name: the human operator tap (booking-handler.ts) and —
 *  the VOICE agent's live create_meeting Vapi function (webhooks/voice.ts), the
 *  one deliberately-scoped autonomous grant (see the file header). */
export const CREATE_MEETING_TOOL: AiTool = {
  name: 'create_meeting',
  description:
    'Book a specific calendar slot and create a Google Meet event. On the VOICE channel this is called live by the AI agent (after consent/DND/caps/kill-switch gating); on text channels it requires an explicit operator tap.',
  input_schema: {
    type: 'object',
    required: ['start_iso', 'end_iso', 'meeting_type'],
    properties: {
      start_iso: { type: 'string', description: 'ISO-8601 slot start' },
      end_iso: { type: 'string', description: 'ISO-8601 slot end' },
      meeting_type: { type: 'string' },
    },
  },
};

/** A calendar slot serialized for persistence on Message.outreach_metadata
 *  (Mixed) and for round-tripping through a Telegram callback tap. */
export interface BookingSlot {
  start: string; // ISO-8601
  end: string; // ISO-8601
  meeting_type: string;
  priority: 'primary' | 'urgent_only';
  window_label?: string;
}

export interface BookingOutcome {
  event_id: string;
  meet_link?: string;
  start: Date;
  end: Date;
  meeting_type: string;
  /** True when synthesized locally because Google Calendar OAuth isn't
   *  configured (local/mock default) — never true in prod (fail-closed). */
  mock: boolean;
}

export function toBookingSlot(s: AvailableSlot): BookingSlot {
  return {
    start: s.start.toISOString(),
    end: s.end.toISOString(),
    meeting_type: s.meeting_type,
    priority: s.priority,
    ...(s.window_label ? { window_label: s.window_label } : {}),
  };
}

/** The meeting type flagged `default_for_new_demo_requests` in calendar.yaml
 *  (`online_meeting`), falling back to that literal key if the flag is unset. */
export function meetingTypeForLead(): string {
  const types = config().calendar.calendar.meeting_types;
  for (const [key, mt] of Object.entries(types)) {
    if (mt.default_for_new_demo_requests) return key;
  }
  return 'online_meeting';
}

/** Best-effort geo key matching `offer_only_in_geos` values (e.g.
 *  "Pune-Kothrud"). Only gates chai_camera; the default online_meeting type
 *  has no geo gate, so an imprecise/absent geo never blocks the common path. */
export function leadGeoKey(lead: LeadHydrated): string | undefined {
  const city = (lead.geo as { city?: string } | undefined)?.city;
  const area = (lead.geo as { area?: string } | undefined)?.area;
  if (!city) return undefined;
  return area ? `${city}-${area}` : city;
}

/**
 * Real 3-5 bookable slots for a lead, sourced from findAvailableSlots.
 * Off in local/mock by construction: with no GOOGLE_CALENDAR_* OAuth configured
 * (the local/dev default), the live-read branch of findAvailableSlots never
 * runs — instead the same pure computeAvailableSlots algorithm is evaluated
 * against an empty busy calendar, so the flow is fully testable with no key.
 */
export async function getSlotsForLead(
  lead: LeadHydrated,
  opts?: { now?: Date; limit?: number; meetingType?: string },
): Promise<BookingSlot[]> {
  const adapter = getCalendarAdapter();
  const meetingType = opts?.meetingType ?? meetingTypeForLead();
  const query: SlotQuery = {
    meetingType,
    dealWeight: lead.deal_weight ?? 0,
    now: opts?.now ?? new Date(),
    geo: leadGeoKey(lead),
    limit: opts?.limit ?? DEFAULT_SLOT_COUNT,
  };

  if (!adapter.isConfigured()) {
    log.debug({ lead_id: String(lead._id) }, 'Calendar not configured — mock slot search (empty busy calendar)');
    return computeAvailableSlots(config().calendar.calendar, { ...query, busy: [] }).map(toBookingSlot);
  }

  const slots = await adapter.findAvailableSlots(query);
  return slots.map(toBookingSlot);
}

/**
 * Defense-in-depth re-check at tap time: re-derives eligible slots against the
 * lead's CURRENT deal_weight/geo and `now`, ignoring busy-calendar conflicts
 * (that dimension is Google Calendar's own concern), and confirms the tapped
 * slot is still among them. Catches a deal_weight that dropped below a
 * weekday window's gate (or an advance-notice window that has since closed)
 * between draft-creation and the operator's tap — the exact "a <70 lead
 * cannot book a weekday slot" guarantee, enforced end-to-end, not just at
 * render time.
 */
export function isSlotWithinPolicy(
  slot: BookingSlot,
  dealWeight: number,
  geo: string | undefined,
  now: Date,
): boolean {
  const cfg = config().calendar.calendar;
  const candidates = computeAvailableSlots(cfg, {
    meetingType: slot.meeting_type,
    dealWeight,
    now,
    geo,
    busy: [],
    limit: 500,
    horizonDays: cfg.max_advance_days,
  });
  const start = new Date(slot.start).getTime();
  const end = new Date(slot.end).getTime();
  return candidates.some((c) => c.start.getTime() === start && c.end.getTime() === end);
}

/**
 * Book a specific slot. Real Google Calendar write only when OAuth is
 * configured; otherwise a deterministic mock event (local/mock default —
 * "real booking must be off in local"). In prod with no OAuth this fails
 * closed (throws) rather than fabricating a booking.
 *
 * Everything BEFORE the calendar write is a read (config, contact/lead fields,
 * the suppression lookup); every state mutation — Lead.meeting, the reminder
 * jobs, and in the callers the demo_booked advance and the confirmation Message
 * — happens strictly AFTER it. So a throw from `createMeeting` (transient Google
 * error OR a deliberate safety-rail refusal) leaves nothing half-written here.
 * Keep that ordering.
 */
export async function bookSlotForLead(
  lead: LeadHydrated,
  contact: ContactHydrated | null | undefined,
  slot: BookingSlot,
): Promise<BookingOutcome> {
  const adapter = getCalendarAdapter();
  const brand = lead.brand ?? defaultBrand();
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  const contactEmailChannel = (contact?.channels as { email?: { address?: string } } | undefined)?.email;
  const leadEmailChannel = (lead.channels as
    | { email?: { address?: string; verified?: boolean; unsubscribed?: boolean } }
    | undefined)?.email;
  // guarded before the address ever reaches the
  // calendar invite's attendees list; this is a live send path that fully
  // bypasses executeDispatch/recipientForChannel.
  const attendeeEmail = await guardedEmailRecipient(
    contactEmailChannel?.address ? contactEmailChannel : leadEmailChannel,
    { lead_id: String(lead._id) },
  );

  let outcome: BookingOutcome;
  if (!adapter.isConfigured()) {
    if (env().AGENT_ENV === 'prod') {
      throw new Error('Google Calendar is not configured (missing GOOGLE_CALENDAR_* OAuth env vars) — cannot book in prod');
    }
    // Mock branch: no OAuth means no network call and no invite email, so there
    // is nothing for the dry-run/halt/whitelist rails to protect against here —
    // the fake event never leaves the box, and the confirmation message it
    // triggers still goes out through executeDispatch → guardSend like any other
    // send. Deliberately left ungated so `AGENT_ENV=local` stays fully
    // exercisable end-to-end with no key.
    log.info({ lead_id: String(lead._id) }, 'Calendar not configured — mock booking (non-prod default)');
    outcome = {
      event_id: `mock_event_${String(lead._id)}_${start.getTime()}`,
      meet_link: `https://meet.google.com/mock-${String(lead._id).slice(-6)}`,
      start,
      end,
      meeting_type: slot.meeting_type,
      mock: true,
    };
  } else {
    // The real write. createMeeting runs guardSend's rails and throws
    // CalendarWriteBlockedError when one refuses. That is NOT caught into the
    // mock branch above and NOT swallowed into a synthesized outcome: a
    // `mock_event_*` id minted for a refused write would be persisted onto
    // Lead.meeting / CallLog.booking / the confirmation copy and read as a real,
    // honoured booking forever. Log it as the loud failure it is and let it
    // propagate — both entry points turn it into an explicit "nothing was
    // booked, here's why" for the operator.
    let meeting: { event_id: string; meet_link?: string };
    try {
      meeting = await adapter.createMeeting({
        title: `Acme demo — ${lead.business_name}`,
        description: `Demo call with ${lead.business_name}${contact?.name ? ` (${contact.name})` : ''}. Booked via the outreach agent.`,
        start,
        end,
        attendees: attendeeEmail ? [attendeeEmail] : [],
        add_google_meet_link: true,
        brand,
      });
    } catch (err) {
      if (isCalendarWriteBlocked(err)) {
        log.error(
          { reason: err.reason, lead_id: String(lead._id), brand, slot: slot.start },
          'Calendar write REFUSED by a safety rail — no event created, no invite emailed',
        );
      }
      throw err;
    }
    outcome = { ...meeting, start, end, meeting_type: slot.meeting_type, mock: false };
  }

  // persist the meeting time onto the Lead so the no-show
  // detector has something to compare against "now". Same single-call-site
  // reasoning as the reminder scheduling below: bookSlotForLead is the ONE
  // calendar write both entry points funnel through, so this covers a first
  // booking AND a post-no-show re-book identically. $set on the whole
  // sub-object (not dot-paths) so a re-book always starts a clean slate —
  // no stale no_show_flagged_at survives onto the new meeting.
  try {
    await Lead.updateOne(
      withBrand(brand, { _id: lead._id }),
      { $set: { meeting: { start_at: outcome.start, end_at: outcome.end, meeting_type: outcome.meeting_type } } },
    );
  } catch (err) {
    log.warn(
      { err: (err as Error).message, lead_id: String(lead._id) },
      'Failed to persist meeting time on lead — no-show detection may miss this booking',
    );
  }

  // THE single call site for demo-reminder scheduling.
  // bookSlotForLead is the ONE calendar-write function both entry points funnel
  // through (the human Telegram tap via booking-handler.confirmBookingForDraft,
  // AND the voice agent via bookDemoForVoiceCall — see this file's header "ONE
  // booking implementation, TWO entry points"), so a single call here covers
  // every successful booking exactly once, regardless of channel — no second
  // call is added in voice-runner.ts (that would duplicate the two reminder
  // jobs for every voice booking, since bookDemoForVoiceCall calls this
  // function). Fire-and-forget: a reminder-scheduling hiccup must never fail
  // the booking that already succeeded.
  scheduleDemoReminders(lead, outcome).catch((err) => {
    log.warn(
      { err: (err as Error).message, lead_id: String(lead._id) },
      'scheduleDemoReminders failed — non-fatal (booking stands)',
    );
  });

  return outcome;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Human-readable IST date+time, e.g. "Sat 25 Jul, 6:00 PM IST". Exported so
 *  other callers needing the SAME IST formatting (e.g. demo-reminder-runner.ts's
 *  reminder copy) don't re-derive weekday/month names in a second place. */
export function formatIstDateTime(date: Date): string {
  const p = _toIstParts(date);
  const hour12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const ampm = p.h < 12 ? 'AM' : 'PM';
  const minStr = String(p.mi).padStart(2, '0');
  return `${WEEKDAY_NAMES[p.weekday]} ${p.d} ${MONTH_NAMES[p.mo]}, ${hour12}:${minStr} ${ampm} IST`;
}

/** Human-readable IST label for a slot, e.g. "Sat 25 Jul, 6:00 PM IST · 30min". */
export function formatSlotLabel(slot: BookingSlot): string {
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  const durationMin = Math.round((end.getTime() - start.getTime()) / 60_000);
  return `${formatIstDateTime(start)} · ${durationMin}min`;
}

// ============================================================
// Shared post-booking path — ONE implementation, TWO entry points
// ============================================================
//
// Extracted from booking-handler.confirmBookingForDraft so the voice agent
// (bookDemoForVoiceCall) advances the pipeline and fires the follow-up through
// the EXACT SAME code the human Telegram tap uses — no parallel Lead.updateOne,
// no duplicated confirmation dispatch.

/** Pure builder — split out so the confirmation copy is unit-testable and shared
 *  by both booking entry points. business_name is lead-authored; the Telegram
 *  caller escapes it separately before rendering. */
export function buildConfirmationBody(
  lead: Pick<LeadHydrated, 'business_name'>,
  slot: BookingSlot,
  outcome: { meet_link?: string },
): string {
  const label = formatSlotLabel(slot);
  const linkLine = outcome.meet_link ? `\nGoogle Meet: ${outcome.meet_link}` : '';
  return (
    `Confirmed! ${label} lock kar diya hai — calendar invite bhej diya hai.${linkLine}\n\n` +
    `Agar kuch change karna ho toh bata dena, reschedule kar denge.`
  );
}

/**
 * THE single pipeline_stage → demo_booked write site. Both the human
 * tap flow and the voice live-booking flow call this — there is no other place
 * that advances a lead to demo_booked, so the advance can never drift between the
 * two entry points.
 *
 * An atomic compare-and-swap: it flips ANY non-demo_booked stage → demo_booked
 * and returns the updated lead, OR returns null when the lead was ALREADY
 * demo_booked. That null is the race guard the voice path relies on: two
 * near-simultaneous interested outcomes for one lead both reach here, but Mongo
 * serializes the CAS so exactly ONE wins and proceeds to create a calendar event;
 * the loser gets null and books nothing (at most ONE event per lead).
 */
export async function advanceLeadToDemoBooked(
  leadId: string | Types.ObjectId,
  brand: string = defaultBrand(),
): Promise<LeadHydrated | null> {
  const _id = typeof leadId === 'string' ? new Types.ObjectId(leadId) : leadId;
  return Lead.findOneAndUpdate(
    withBrand(brand, { _id, pipeline_stage: { $ne: 'demo_booked' } }),
    { $set: { pipeline_stage: 'demo_booked' } },
    { returnDocument: 'after' },
  );
}

/**
 * Roll the demo_booked claim back to `toStage` — used ONLY when the winning
 * caller's calendar write fails AFTER it won the advanceLeadToDemoBooked CAS, so
 * a transient Google Calendar error never strands a lead as demo_booked with no
 * event. Guarded on the current stage still being demo_booked so it can't clobber
 * a concurrent legitimate advance. In mock/local booking never throws, so this is
 * defensive for the real-calendar path.
 */
async function revertLeadDemoBooked(
  leadId: string | Types.ObjectId,
  toStage: string,
  brand: string,
): Promise<void> {
  const _id = typeof leadId === 'string' ? new Types.ObjectId(leadId) : leadId;
  await Lead.updateOne(
    withBrand(brand, { _id, pipeline_stage: 'demo_booked' }),
    { $set: { pipeline_stage: toStage } },
  ).catch((err) => {
    log.warn({ err: (err as Error).message, lead_id: String(_id) }, 'Failed to revert demo_booked claim');
  });
}

/**
 * Create the demo-confirmation Message (with the Meet link) and dispatch it
 * through the NORMAL dispatchApprovedDraft → executeDispatch → guardSend path
 * (never a direct channel-adapter call). Shared by the human tap and the voice
 * agent so the "WhatsApp/email follow-up fires" behaviour is identical for both.
 * `dispatchApprovedDraft` is imported dynamically to avoid a static import cycle
 * (orchestrator.ts already imports this module for getSlotsForLead).
 */
export async function sendBookingConfirmation(params: {
  lead: Pick<LeadHydrated, 'business_name' | '_id'>;
  slot: BookingSlot;
  outcome: { meet_link?: string };
  conversation_id?: Types.ObjectId | string | null;
  account_id: Types.ObjectId | string;
  brand?: string;
  /** Follow-up channel — the human path passes the draft's channel; the voice
   *  path passes 'whatsapp' (voice leads have a phone) so the Meet link is
   *  delivered on a text channel, not spoken. */
  channel: string;
}): Promise<{ confirmation_draft_id: string }> {
  const brand = params.brand ?? defaultBrand();
  const body = buildConfirmationBody(params.lead, params.slot, params.outcome);
  const confirmation = await Message.create({
    ...(params.conversation_id ? { conversation_id: params.conversation_id } : {}),
    lead_id: params.lead._id,
    account_id: params.account_id,
    brand,
    channel: params.channel,
    direction: 'outbound',
    body,
    source: 'manual',
    variant_label: 'booking:meeting_confirmation',
    approval: {
      mode: 'auto',
      status: 'approved',
      original_draft: body,
    },
  });
  const { dispatchApprovedDraft } = await import('./orchestrator.js');
  await dispatchApprovedDraft(String(confirmation._id), {
    brand,
  });
  return { confirmation_draft_id: String(confirmation._id) };
}

export interface VoiceBookingResult {
  ok: boolean;
  reason?:
    | 'lead_not_found'
    | 'no_slots'
    | 'slot_no_longer_valid'
    | 'already_booked'
    /** A safety rail (dry-run / halt / non-prod whitelist) refused the calendar
     *  write — kept DISTINCT from `booking_failed` (a transient Google error)
     *  because the fix is an operator action, not a retry. */
    | 'booking_blocked'
    | 'booking_failed';
  event_id?: string;
  meet_link?: string;
  /** ISO start of the booked slot (for the agent to confirm verbally). */
  start_iso?: string;
  meeting_type?: string;
  mock?: boolean;
  confirmation_draft_id?: string;
  error?: string;
}

/**
 * VOICE-channel autonomous booking — the scoped exception
 * to the human-in-the-loop rule (see file header). Invoked from the create_meeting
 * Vapi function mid-call (webhooks/voice.ts) once the agent and lead have agreed a
 * slot. Reuses the EXACT same functions the human tap uses:
 *   - isSlotWithinPolicy  (re-check deal-weight/notice at write time)
 *   - advanceLeadToDemoBooked  (atomic claim → race guard → pipeline advance)
 *   - bookSlotForLead     (the ONE calendar write — mock in local, real with OAuth)
 *   - sendBookingConfirmation  (WhatsApp/email follow-up with the Meet link)
 *
 * Ordering matters for race-safety: the atomic claim happens BEFORE the calendar
 * write, so a loser never creates a second event. If the (real-calendar) write
 * then fails, the claim is rolled back.
 *
 * When `call_log_id` is supplied the booked event is stamped onto that CallLog
 * (CallLog.booking) as the per-call audit record the transcript-review gate reads.
 */
export async function bookDemoForVoiceCall(params: {
  lead_id: string | Types.ObjectId;
  account_id: string | Types.ObjectId;
  slot?: BookingSlot;
  conversation_id?: string | Types.ObjectId | null;
  call_log_id?: string | Types.ObjectId | null;
  brand?: string;
  /** Follow-up channel for the confirmation (default 'whatsapp'). */
  channel?: string;
  now?: Date;
}): Promise<VoiceBookingResult> {
  const now = params.now ?? new Date();
  const leadId = typeof params.lead_id === 'string' ? new Types.ObjectId(params.lead_id) : params.lead_id;
  const brand = params.brand ?? defaultBrand();

  const lead = await Lead.findOne(withBrand(brand, { _id: leadId }));
  if (!lead) {
    log.warn({ lead_id: String(leadId) }, 'bookDemoForVoiceCall: lead not found');
    return { ok: false, reason: 'lead_not_found' };
  }
  const previousStage = String(lead.pipeline_stage ?? 'cold');

  // Resolve the slot: the agent may pass an explicit (start,end) it agreed on the
  // call; otherwise take the soonest currently-bookable slot.
  let slot = params.slot;
  if (!slot) {
    const slots = await getSlotsForLead(lead, { now, limit: 1 });
    if (slots.length === 0) return { ok: false, reason: 'no_slots' };
    slot = slots[0]!;
  }

  // Re-check deal-weight/notice policy at WRITE time (defense in depth — the exact
  // discipline the human tap uses; a slot the agent proposed a few turns ago may
  // no longer qualify).
  if (!isSlotWithinPolicy(slot, lead.deal_weight ?? 0, leadGeoKey(lead), now)) {
    log.warn({ lead_id: String(leadId) }, 'bookDemoForVoiceCall: slot no longer within policy — refusing');
    return { ok: false, reason: 'slot_no_longer_valid' };
  }

  // Atomic claim (race guard) BEFORE the calendar write — see advanceLeadToDemoBooked.
  const claimed = await advanceLeadToDemoBooked(leadId, brand);
  if (!claimed) {
    log.info({ lead_id: String(leadId) }, 'bookDemoForVoiceCall: lead already demo_booked — skipping (at most one event)');
    return { ok: false, reason: 'already_booked' };
  }

  const contact = await Contact.findOne(
    withBrand(brand, { business_id: leadId, is_primary: true }),
  ).catch(() => null);

  let outcome: BookingOutcome;
  try {
    outcome = await bookSlotForLead(claimed, contact, slot);
  } catch (err) {
    // Winner's calendar write failed — release the claim so the lead isn't
    // stranded at demo_booked with no event. Runs for a REFUSAL too: a rail
    // saying "don't write" must leave the pipeline exactly where it was.
    await revertLeadDemoBooked(leadId, previousStage, brand);
    // Aliased as a const (not a boolean) so the narrowing survives into the
    // alert closure below — a `let`/catch-binding narrowing would not.
    const blockedErr = isCalendarWriteBlocked(err) ? err : null;
    log.error(
      { err: (err as Error).message, lead_id: String(leadId), ...(blockedErr ? { reason: blockedErr.reason } : {}) },
      blockedErr
        ? 'bookDemoForVoiceCall: calendar write REFUSED by a safety rail — demo_booked claim rolled back'
        : 'bookDemoForVoiceCall: calendar write failed',
    );
    if (blockedErr) {
      // Unlike the Telegram tap (booking-handler replies the refusal straight
      // back into the chat), NOBODY is watching this path: the agent just gets a
      // JSON `booked:false` and the lead was told on the call that a slot was
      // held. Without this alert the operator would never learn the demo does
      // not exist — the same reasoning as guardSend's whitelist-block alert.
      // Fire-and-forget + dynamic import: telegram/bot.ts reaches back into this
      // module via booking-handler, so a static import would close a cycle (the
      // same reason sendBookingConfirmation imports orchestrator dynamically).
      const alertText =
        `🛑 *Voice booking refused*\n\nLead: \`${String(leadId)}\`\nSlot: ${formatSlotLabel(slot)}\n\n` +
        `${blockedErr.message}\n\nThe lead was told on the call that this slot is held — it is NOT booked.`;
      void import('../telegram/bot.js')
        .then(({ sendToOperatorCritical }) => sendToOperatorCritical(brand, alertText))
        .catch((alertErr: unknown) => {
          log.warn({ err: (alertErr as Error).message }, 'Failed to alert operator about refused voice booking');
        });
    }
    return {
      ok: false,
      reason: blockedErr ? 'booking_blocked' : 'booking_failed',
      error: (err as Error).message,
    };
  }

  // Stamp the per-call audit record.
  if (params.call_log_id) {
    await CallLog.updateOne(
      withBrand(brand, { _id: params.call_log_id }),
      {
        $set: {
          booking: {
            event_id: outcome.event_id,
            ...(outcome.meet_link ? { meet_link: outcome.meet_link } : {}),
            meeting_type: outcome.meeting_type,
            start: outcome.start,
            mock: outcome.mock,
            booked_at: now,
          },
        },
      },
    ).catch((err) => {
      log.warn({ err: (err as Error).message, call_log_id: String(params.call_log_id) }, 'bookDemoForVoiceCall: CallLog.booking stamp failed (non-fatal)');
    });
  }

  // The confirmation Message needs a conversation (Message.conversation_id is
  // required). A voice call has no text thread of its own, so reuse the lead's
  // most-recent conversation on the follow-up channel, or open one — keyed the
  // same way lookupOrCreateConversation (orchestrator.ts) keys it: per PERSON
  // (contact_id, channel) when a primary contact is known, else (lead_id,
  // channel). Stamping brand + contact_id here (not just lead_id/channel) is
  // what keeps a voice-booked conversation brand-scoped (a wrong-
  // brand conversation would credit the wrong brand's scoring/bandit) and
  // contact-attributed (so per-person conversation history is complete).
  const channel = params.channel ?? 'whatsapp';
  const contactId = contact?._id as Types.ObjectId | undefined;
  let conversationId = params.conversation_id ?? null;
  if (!conversationId) {
    const existing = contactId
      ? await Conversation.findOne(withBrand(brand, { contact_id: contactId, channel })).sort({ updatedAt: -1 })
      : await Conversation.findOne(withBrand(brand, { lead_id: leadId, channel })).sort({ updatedAt: -1 });
    conversationId =
      existing?._id ??
      (
        await Conversation.create({
          lead_id: leadId,
          ...(contactId ? { contact_id: contactId } : {}),
          channel,
          brand,
          started_at: now,
        })
      )._id;
  }

  // Fire the SAME follow-up the human tap fires (pipeline already advanced above).
  let confirmationDraftId: string | undefined;
  try {
    const sent = await sendBookingConfirmation({
      lead: claimed,
      slot,
      outcome,
      conversation_id: conversationId,
      account_id: params.account_id,
      brand,
      channel,
    });
    confirmationDraftId = sent.confirmation_draft_id;
  } catch (err) {
    // The event IS booked and the pipeline advanced — a follow-up dispatch failure
    // must not undo that. Log and return success with the booking details.
    log.warn({ err: (err as Error).message, lead_id: String(leadId) }, 'bookDemoForVoiceCall: confirmation follow-up failed (booking stands)');
  }

  log.info(
    { lead_id: String(leadId), event_id: outcome.event_id, mock: outcome.mock },
    'Voice agent booked a demo live — pipeline advanced to demo_booked, follow-up dispatched',
  );
  return {
    ok: true,
    event_id: outcome.event_id,
    ...(outcome.meet_link ? { meet_link: outcome.meet_link } : {}),
    start_iso: outcome.start.toISOString(),
    meeting_type: outcome.meeting_type,
    mock: outcome.mock,
    ...(confirmationDraftId ? { confirmation_draft_id: confirmationDraftId } : {}),
  };
}

export { MIN_SLOT_COUNT };
