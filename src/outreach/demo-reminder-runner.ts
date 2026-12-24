/**
 * Transactional demo-reminder scheduling + firing.
 *
 * `scheduleDemoReminders(lead, meeting)` is called from a SINGLE call site —
 * booking-flow.ts's `bookSlotForLead()`, the one calendar-write function both
 * the human Telegram tap (booking-handler.confirmBookingForDraft) AND the
 * voice agent (voice-runner.bookDemoForVoiceCall) funnel through. It enqueues
 * up to two DELAYED jobs (24h-before, 1h-before the meeting) onto the
 * EXISTING 'outreach' BullMQ queue (new job kind `demo_reminder` — see
 * src/jobs/queue.ts's comment on why this reuses 'outreach' rather than adding
 * a new queue/worker).
 *
 * `fireDemoReminder(data)` is what the outreach worker calls when a delayed
 * job fires. It NEVER calls a channel adapter directly — it creates a Message
 * draft and dispatches it through the SAME executeDispatch() every other
 * outbound send uses (guardSend → incrementSendCounter → adapter.send), so
 * the whitelist/dry-run/shadow/suppression/cap machinery is never bypassed.
 *
 * Compliance ordering at fire time, cheapest/safest first:
 *   1. Quiet-hours gate  — reuses the voice Account's working_hours (the SAME
 *      construct voice compliance uses: "do NOT add a separate call_hours key
 *      — the account working_hours window is the right granularity"). Outside
 *      the window, the job re-enqueues itself for the next allowed window
 *      (reusing voice-runner.ts's computeCallbackDelayMs — not reinvented).
 *   2. Suppression / DND gate — a globally-suppressed number (PhoneSuppression
 *      — the ONE list every channel already honours) blocks SMS AND WhatsApp
 *      (same number, same list) → only email is attempted. A DND-registry-only
 *      flag (isDndRegistered — the config-seeded regulatory scrub, distinct
 *      from the persisted suppression list) blocks SMS/calls specifically but
 *      NOT WhatsApp (an opt-in warm channel, not a telemarketing call/SMS) →
 *      WhatsApp then email are attempted. Neither flagged → SMS is attempted
 *      first, with email kept as a final fallback in every case — never a
 *      silent drop.
 */

import { Types } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Account, type AccountDoc } from '../db/models/account.js';
import { Conversation } from '../db/models/conversation.js';
import { Contact } from '../db/models/contact.js';
import { Message } from '../db/models/message.js';
import { isPhoneSuppressed } from '../db/models/phone-suppression.js';
import { isDndRegistered } from '../engagement/voice-compliance.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';
import { selectAccount, _checkWorkingHoursWindow, type WorkingHoursLike } from '../engagement/account-selector.js';
import { withBrand } from '../db/brand-scope.js';
import { enqueue } from '../jobs/queue.js';
import type { JobPayloads } from '../jobs/queue.js';
import { computeCallbackDelayMs, istPartsAt } from './voice-runner.js';
import type { HydratedDocument } from 'mongoose';

const log = createLogger('demo-reminder-runner');

type LeadHydrated = HydratedDocument<LeadDoc>;

/**
 * Whether `at` (NOT necessarily "now" — a job can fire with a synthetic clock
 * in tests) falls inside `wh`. Deliberately NOT account-selector's
 * isWithinCallWindow(), which is hardcoded to the REAL wall clock (fine for
 * its own live-dial callers, wrong here where `fireDemoReminder` accepts an
 * injectable `now`). Built from the SAME two exported primitives every other
 * window check in the codebase uses — voice-runner.ts's istPartsAt (tz
 * resolution for an arbitrary instant) and account-selector.ts's
 * _checkWorkingHoursWindow (the pure HH:MM comparison) — so this is
 * composition, not a second window implementation.
 */
function isWithinWindowAt(wh: WorkingHoursLike, at: Date): boolean {
  if (!wh?.start || !wh?.end) return true;
  const tz = wh.tz || 'Asia/Kolkata';
  const { hour, minute } = istPartsAt(at, tz);
  if (hour < 0) return false;
  return _checkWorkingHoursWindow(wh.start, wh.end, hour * 60 + minute);
}

export const DEMO_REMINDER_KINDS = ['24h', '1h'] as const;
export type DemoReminderKind = (typeof DEMO_REMINDER_KINDS)[number];

const REMINDER_OFFSET_MS: Record<DemoReminderKind, number> = {
  '24h': 24 * 3600 * 1000,
  '1h': 1 * 3600 * 1000,
};

export interface DemoReminderMeeting {
  start: Date;
  meeting_type: string;
  meet_link?: string;
}

type DemoReminderJob = Extract<JobPayloads['outreach'], { kind: 'demo_reminder' }>;

// ============================================================
// Scheduling — called once per successful booking (bookSlotForLead)
// ============================================================

/**
 * Enqueues 24h-before / 1h-before reminder jobs for a just-booked demo.
 * Skips an offset that has already passed (a meeting booked <1h out never
 * gets a "1h before" reminder scheduled — better to skip than send late).
 * Idempotent per (lead, meeting.start, kind) via a deterministic BullMQ jobId.
 */
export async function scheduleDemoReminders(
  lead: Pick<LeadHydrated, '_id' | 'brand'>,
  meeting: DemoReminderMeeting,
  opts?: { now?: Date },
): Promise<{ scheduled: DemoReminderKind[] }> {
  const now = (opts?.now ?? new Date()).getTime();
  const brand = lead.brand ?? defaultBrand();
  const leadId = String(lead._id);
  const scheduled: DemoReminderKind[] = [];

  for (const kind of DEMO_REMINDER_KINDS) {
    const fireAt = meeting.start.getTime() - REMINDER_OFFSET_MS[kind];
    const delayMs = fireAt - now;
    if (delayMs <= 0) {
      log.info({ lead_id: leadId, kind }, 'Meeting too close (or past) for this reminder offset — skipping');
      continue;
    }
    try {
      await enqueue(
        'outreach',
        {
          kind: 'demo_reminder',
          lead_id: leadId,
          reminder: kind,
          meeting: {
            start_iso: meeting.start.toISOString(),
            meeting_type: meeting.meeting_type,
            ...(meeting.meet_link ? { meet_link: meeting.meet_link } : {}),
          },
          brand,
        },
        {
          delay_ms: delayMs,
          jobId: `demo-reminder:${leadId}:${meeting.start.getTime()}-${kind}`,
        },
      );
      scheduled.push(kind);
    } catch (err) {
      log.warn({ lead_id: leadId, kind, err: (err as Error).message }, 'scheduleDemoReminders: enqueue failed');
    }
  }

  log.info({ lead_id: leadId, scheduled }, 'Demo reminders scheduled');
  return { scheduled };
}

// ============================================================
// Firing — called by the outreach worker when a delayed job fires
// ============================================================

export interface FireDemoReminderResult {
  ok: boolean;
  reason?:
    | 'lead_not_found'
    | 'meeting_passed'
    | 'no_channel_available'
    | 'enqueue_failed';
  deferred?: boolean;
  delay_ms?: number;
  channel_used?: string;
  message_id?: string;
}

/** Local IST formatter — deliberately NOT imported from booking-flow.ts's
 *  formatIstDateTime to avoid a static import cycle (booking-flow.ts already
 *  imports scheduleDemoReminders from this file). Uses Intl directly to keep
 *  this file free of a calendar-module dependency it doesn't otherwise need. */
function formatIstLabel(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} ${get('dayPeriod')} IST`;
}

function reminderBody(channel: string, kind: DemoReminderKind, meeting: DemoReminderJob['meeting']): string {
  const label = formatIstLabel(new Date(meeting.start_iso));
  const linkLine = channel !== 'sms' && meeting.meet_link ? `\nGoogle Meet: ${meeting.meet_link}` : '';
  if (kind === '24h') {
    return `Reminder: your Acme demo is tomorrow — ${label}. Reply if you need to reschedule.${linkLine}`;
  }
  return `Reminder: your Acme demo starts in 1 hour — ${label}.${linkLine}`;
}

/** Exported (not just internal) — src/close/no-show-detector.ts reuses this
 *  exact "find the most recent conversation on this channel, else start one"
 *  resolution for its own proactive re-book draft, rather than re-deriving it. */
export async function resolveConversationId(
  leadId: Types.ObjectId,
  channel: string,
  now: Date,
  brand: string = defaultBrand(),
): Promise<Types.ObjectId> {
  const primary = await Contact.findOne(withBrand(brand, { business_id: leadId, is_primary: true }))
    .select('_id')
    .lean();
  const identityFilter: Record<string, unknown> = primary
    ? { contact_id: primary._id, channel }
    : { lead_id: leadId, channel, contact_id: { $exists: false } };

  try {
    const conversation = await Conversation.findOneAndUpdate(
      withBrand(brand, identityFilter),
      {
        $setOnInsert: {
          brand,
          lead_id: leadId,
          ...(primary && { contact_id: primary._id }),
          channel,
          started_at: now,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    return conversation._id as Types.ObjectId;
  } catch (err) {
    // A unique-index winner may land between the upsert query and insert. Read
    // that winner rather than creating another conversation.
    if ((err as { code?: number }).code === 11000) {
      const winner = await Conversation.findOne(withBrand(brand, identityFilter)).lean();
      if (winner) return winner._id as Types.ObjectId;
    }
    throw err;
  }
}

/**
 * Fires one demo-reminder job. Never calls a channel adapter directly — every
 * attempt goes through executeDispatch() (dynamically imported to avoid a
 * static cycle with orchestrator.ts, mirroring booking-flow.ts's own
 * precedent). Returns a diagnostic result; never throws.
 */
export async function fireDemoReminder(
  data: DemoReminderJob,
  opts?: { now?: Date },
): Promise<FireDemoReminderResult> {
  const now = opts?.now ?? new Date();
  const leadId = new Types.ObjectId(data.lead_id);
  const brand = data.brand ?? defaultBrand();

  const lead = await Lead.findOne(withBrand(brand, { _id: leadId }));
  if (!lead) {
    log.warn({ lead_id: data.lead_id }, 'fireDemoReminder: lead not found');
    return { ok: false, reason: 'lead_not_found' };
  }
  const meetingStart = new Date(data.meeting.start_iso);
  if (meetingStart.getTime() <= now.getTime()) {
    log.info({ lead_id: data.lead_id, reminder: data.reminder }, 'fireDemoReminder: meeting already passed — not sending late');
    return { ok: false, reason: 'meeting_passed' };
  }

  // 1. Quiet-hours gate — reuses the voice account's working_hours (
  // precedent: no separate send-window config key). Resolved via a DIRECT
  // query, not selectAccount() — selectAccount() itself filters OUT any
  // account outside its own working_hours, which would return null exactly
  // when we need working_hours to DECIDE whether we're outside them.
  const voiceAccount: HydratedDocument<AccountDoc> | null = await Account.findOne(
    withBrand(brand, { channel: 'voice', status: { $in: ['active', 'warming_up'] } }),
  );
  const workingHours = voiceAccount?.working_hours;
  if (!isWithinWindowAt(workingHours, now)) {
    const delayMs = computeCallbackDelayMs(workingHours, now, 60_000);
    try {
      await enqueue('outreach', data, {
        delay_ms: delayMs,
        jobId: `demo-reminder-deferred:${data.lead_id}:${meetingStart.getTime()}-${data.reminder}-${now.getTime()}`,
      });
    } catch (err) {
      log.warn({ lead_id: data.lead_id, err: (err as Error).message }, 'fireDemoReminder: deferral re-enqueue failed');
      return { ok: false, reason: 'enqueue_failed' };
    }
    log.info(
      { lead_id: data.lead_id, reminder: data.reminder, delay_ms: delayMs },
      'Demo reminder deferred to next allowed send window (outside quiet hours)',
    );
    return { ok: true, deferred: true, delay_ms: delayMs };
  }

  // 2. Suppression / DND gate — decide the channel fallback order.
  const phone = lead.channels?.whatsapp?.number;
  const globallySuppressed = phone ? await isPhoneSuppressed(phone) : true;
  const dndFlagged = phone && !globallySuppressed ? await isDndRegistered(phone) : false;
  const smsBlocked = !phone || globallySuppressed || dndFlagged;

  // SMS has no dedicated Account channel in accounts.yaml (Q-precedent: SMS
  // reuses the voice Exotel account, not a duplicate credential set) — a
  // missing voice account means SMS has nothing to attribute the send to, so
  // it's dropped from the candidate list, not attempted with a null account.
  const smsAvailable = !smsBlocked && Boolean(voiceAccount);

  const candidates: Array<'sms' | 'whatsapp' | 'email'> = [];
  if (smsAvailable) {
    candidates.push('sms');
  } else if (!globallySuppressed) {
    // SMS unavailable — either DND-flagged (blocks SMS/calls, a telemarketing-
    // regulation concern WhatsApp is unaffected by) or simply no voice account
    // to attribute it to. Either way, a number that ISN'T globally suppressed
    // is still fine to reach on WhatsApp (opt-in, a separate consent surface).
    candidates.push('whatsapp');
  }
  candidates.push('email'); // final fallback in every case — never a silent drop

  for (const channel of candidates) {
    const recipient =
      channel === 'email'
        ? await guardedEmailRecipient(lead.channels?.email, { lead_id: data.lead_id })
        : phone;
    if (!recipient) continue;

    const acctSel =
      channel === 'sms'
        ? voiceAccount
          ? { account: voiceAccount }
          : null
        : await selectAccount({ lead_id: leadId, channel, brand });
    if (!acctSel) continue;

    const conversationId = await resolveConversationId(leadId, channel, now, brand);
    const body = reminderBody(channel, data.reminder, data.meeting);

    const draft = await Message.create({
      conversation_id: conversationId,
      lead_id: leadId,
      account_id: acctSel.account._id,
      brand,
      channel,
      direction: 'outbound',
      body,
      source: 'manual',
      variant_label: `booking:demo_reminder_${data.reminder}`,
      approval: { mode: 'auto', status: 'approved', original_draft: body },
      // every non-local real SMS must dispatch under a registered
      // DLT template — name the registry key (outreach.sms.dlt_templates.
      // demo_reminder, base agent.yaml); executeDispatch threads it to the
      // sms adapter's refuse-gate. Other channels ignore it.
      ...(channel === 'sms' && { outreach_metadata: { sms_template_key: 'demo_reminder' } }),
    });

    const { executeDispatch } = await import('../conversation/orchestrator.js');
    const result = await executeDispatch(String(draft._id), brand);
    if (result.ok) {
      log.info(
        { lead_id: data.lead_id, reminder: data.reminder, channel, message_id: String(draft._id) },
        'Demo reminder dispatched',
      );
      return { ok: true, channel_used: channel, message_id: String(draft._id) };
    }
    log.warn(
      { lead_id: data.lead_id, channel, reason: result.reason },
      'Demo reminder attempt failed on this channel — trying fallback',
    );
  }

  log.warn(
    { lead_id: data.lead_id, reminder: data.reminder },
    'Demo reminder: no channel available to deliver on — not silently dropped, logged here',
  );
  return { ok: false, reason: 'no_channel_available' };
}
