/**
 * Google Calendar engine.
 *
 *   - readBusyEvents()     → pull real busy/focus events across the read_calendars
 *   - findAvailableSlots() → deterministic slot search over config/calendar.yaml
 *   - createMeeting()      → insert a Google Meet event, return { event_id, meet_link }
 *
 * OAuth is read fail-closed: with any of GOOGLE_CALENDAR_CLIENT_ID / _SECRET /
 * _REFRESH_TOKEN absent the adapter is "unavailable" — reads return [], slot
 * search offers nothing (never double-books against an un-read calendar), and
 * createMeeting throws. The slot algorithm is a PURE, clock-injected function
 * (`computeAvailableSlots`) so it is unit-testable with no key and no live clock.
 *
 * ── createMeeting is an OUTBOUND SEND, not just a remote DB write ────────────
 * events.insert runs with `sendUpdates: 'all'`, so GOOGLE itself emails a real
 * calendar invite to every attendee. That makes it an egress path exactly like a
 * channel adapter — and it used to be the ONE egress path in the system with no
 * safety rail: presence of the three OAuth vars was the only condition checked.
 * A box with real OAuth in its .env therefore mailed a real invite to a real,
 * non-whitelisted stranger even under DRY_RUN=true or an armed kill switch, from
 * a system the operator believed was sending nothing.
 *
 * (This header used to claim "real OAuth only lights up in staging+; local/mock
 * never touches the network". That was never true and is the reason the hole
 * went unnoticed: nothing here ever consulted AGENT_ENV — only whether the OAuth
 * env VARS happened to be present, which they are on the founder's own box.)
 *
 * createMeeting now runs the SAME rails guardSend() runs, in guardSend's own
 * order (dry-run → persisted halt → non-prod whitelist), through guardSend's own
 * helpers (isDryRun / isHalted / config().isContactAllowed) rather than
 * re-deriving env checks — and REFUSES by throwing CalendarWriteBlockedError.
 */

import { randomUUID } from 'node:crypto';
import { google } from 'googleapis';
import type { CalendarConfig } from '../config/types.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { isDryRun, logDryRun } from '../engagement/dry-run.js';
import { isHalted } from '../engagement/halt-flag.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('calendar');

/** Asia/Kolkata is UTC+5:30 with NO DST (constant since 1945), so a fixed
 *  offset is exact — no Intl round-trips needed for wall-clock <-> instant. */
const IST_OFFSET_MIN = 330;
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

export interface CalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  all_day: boolean;
  busy: boolean;
  /** Extracted tags from title/description like #focus (lower-cased, no '#'). */
  tags: string[];
}

export interface MeetingDraft {
  title: string;
  description: string;
  start: Date;
  end: Date;
  attendees: string[];
  add_google_meet_link: boolean;
  /** Brand the booking belongs to — threaded exactly as guardSend threads
   *  `msg.metadata.brand`, so the halt gate resolves per brand (brand A paused
   *  must not block brand B's bookings). Absent → defaultBrand(). */
  brand?: string;
}

/** Why a calendar write was refused. Mirrors GuardResult's reason union
 *  (whitelist-guard.ts) plus the pre-existing OAuth floor. */
export type CalendarWriteBlockReason = 'not_configured' | 'dry_run' | 'halted' | 'whitelist_block';

/**
 * Thrown INSTEAD of writing to Google when a safety rail refuses.
 *
 * Deliberately an error, not a soft `{ ok: false }` and emphatically not a
 * synthesized `{ event_id, meet_link }`: every caller persists those fields onto
 * Lead.meeting / CallLog.booking / the confirmation Message, so a fabricated id
 * would be indistinguishable from a real, honoured booking forever after — a
 * far worse outcome than a loud failure. Typed (`reason`) so callers can tell a
 * deliberate refusal apart from a transient Google 5xx and word the operator's
 * message accordingly.
 */
export class CalendarWriteBlockedError extends Error {
  readonly reason: CalendarWriteBlockReason;
  constructor(reason: CalendarWriteBlockReason, message: string) {
    super(message);
    this.name = 'CalendarWriteBlockedError';
    this.reason = reason;
  }
}

/** Narrowing helper so callers don't import the class just to `instanceof`. */
export function isCalendarWriteBlocked(err: unknown): err is CalendarWriteBlockedError {
  return err instanceof CalendarWriteBlockedError;
}

/** Render an interpolated value as a Telegram legacy-Markdown code span (the
 *  same style guardSend's whitelist alert uses), stripping the two characters
 *  that could break out of it.
 *
 *  WHY here and not at the render site: `CalendarWriteBlockedError.message` is
 *  shown to the operator VERBATIM by booking-handler.ts
 *  (`❌ Booking failed: ${result.error}` with `parse_mode: 'Markdown'` and no
 *  escaping), so a bare attendee like `first_name@shop.com` would make that
 *  ctx.reply throw "can't parse entities" and the operator would see NOTHING at
 *  all — the exact silence this gate exists to end. Inside a code span, `_` and
 *  `*` are literal, so the address still renders correctly. */
function mdCode(s: string): string {
  return `\`${s.replace(/[`\\]/g, '')}\``;
}

/** Ceiling on the gate-2 Redis halt lookup. Short on purpose: an operator has
 *  tapped a slot and is watching Telegram, so a slow answer is a failed answer. */
const HALT_CHECK_TIMEOUT_MS = 3_000;

/** A bookable slot returned by the availability search. */
export interface AvailableSlot {
  start: Date;
  end: Date;
  priority: 'primary' | 'urgent_only';
  meeting_type: string;
  /** `lead_facing_label` from the window, if any (e.g. "evening slot"). */
  window_label?: string;
}

/** Inputs to a slot search. `now` is the INJECTED clock (never read live). */
export interface SlotQuery {
  /** Key into `calendar.meeting_types` (e.g. 'online_meeting'). */
  meetingType: string;
  dealWeight: number;
  /** Injected clock — the search never reads a live clock. */
  now: Date;
  /** Lead geo — required to pass a meeting type's `offer_only_in_geos` gate. */
  geo?: string;
  /** How far ahead to search, in days. Default `calendar.max_advance_days`. */
  horizonDays?: number;
  /** Max slots to return. Default 20. */
  limit?: number;
  /** Include `urgent_only` (weekday) windows. Default true. */
  includeUrgentWindows?: boolean;
  /** Pre-fetched busy calendar; when omitted, `findAvailableSlots` reads live. */
  busy?: CalendarEvent[];
}

type CalendarCfg = CalendarConfig['calendar'];

// ============================================================
// IST wall-clock helpers (pure, exported for unit tests)
// ============================================================

export interface IstParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  /** 0 = Sunday … 6 = Saturday, in IST. */
  weekday: number;
}

/** Decompose a UTC instant into IST wall-clock parts. */
export function _toIstParts(utc: Date): IstParts {
  const shifted = new Date(utc.getTime() + IST_OFFSET_MIN * MIN_MS);
  return {
    y: shifted.getUTCFullYear(),
    mo: shifted.getUTCMonth(),
    d: shifted.getUTCDate(),
    h: shifted.getUTCHours(),
    mi: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  };
}

/** Compose an IST wall-clock (y, mo, d, h, mi) into a UTC instant. */
export function _istWallToUtc(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(Date.UTC(y, mo, d, h, mi) - IST_OFFSET_MIN * MIN_MS);
}

/** Count business days (Mon–Fri) strictly after `a`'s IST date, up to and
 *  including `b`'s IST date. Date-granular (a "5 business days" concept). */
export function _businessDaysBetween(a: Date, b: Date): number {
  const aP = _toIstParts(a);
  const bP = _toIstParts(b);
  const startIdx = Date.UTC(aP.y, aP.mo, aP.d);
  const endIdx = Date.UTC(bP.y, bP.mo, bP.d);
  let count = 0;
  for (let t = startIdx + DAY_MS; t <= endIdx; t += DAY_MS) {
    const wd = new Date(t).getUTCDay();
    if (wd >= 1 && wd <= 5) count++;
  }
  return count;
}

/** Exported so founder-state.ts can bucket a wall-clock day into the
 *  SAME sat/sun/mon-fri keys `founder_state.deep_work_windows` and calendar's
 *  own `bookable_hours` share — one day-bucketing rule, not two. */
export function dayKeyFor(weekday: number): 'sat' | 'sun' | 'mon-fri' {
  if (weekday === 6) return 'sat';
  if (weekday === 0) return 'sun';
  return 'mon-fri';
}

/** Monday-anchored (Mon–Sun) IST week key, so a Sat+Sun share the preceding
 *  Mon–Fri's week — matching the per-week cap (weekend 4+4 = 8 = week cap). */
function istWeekKey(y: number, mo: number, d: number): string {
  const idx = Date.UTC(y, mo, d);
  const wd = new Date(idx).getUTCDay();
  const isoDow = wd === 0 ? 7 : wd; // 1 = Mon … 7 = Sun
  return String(idx - (isoDow - 1) * DAY_MS);
}

/** Parse "HH:MM-HH:MM" → [startMinsOfDay, endMinsOfDay] or null if malformed.
 *  Exported — reused by founder-state.ts to parse
 *  `founder_state.deep_work_windows` entries with the same window-string
 *  format as calendar.yaml's `bookable_hours`. */
export function parseWindow(w: string): [number, number] | null {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(w.trim());
  if (!m) return null;
  const h1 = Number(m[1]);
  const m1 = Number(m[2]);
  const h2 = Number(m[3]);
  const m2 = Number(m[4]);
  if ([h1, m1, h2, m2].some((n) => Number.isNaN(n))) return null;
  return [h1 * 60 + m1, h2 * 60 + m2];
}

function extractTags(text: string): string[] {
  const tags: string[] = [];
  const re = /#(\w+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const tag = m[1];
    if (tag) tags.push(tag.toLowerCase());
  }
  return tags;
}

// ============================================================
// The slot algorithm — PURE. Injected clock (`now`) + busy calendar.
// ============================================================

/**
 * Compute available meeting slots against the full calendar.yaml constraint set:
 * bookable_hours windows, per-meeting-type duration + advance-notice (business
 * days), the calendar-level notice floor, deal-weight gating (per-window AND
 * per-type), IST wall-clock, per-day / per-week / per-window caps, before/after
 * buffers, and focus-tag blocking. Deterministic given `now` + `busy`.
 */
export function computeAvailableSlots(
  cfg: CalendarCfg,
  query: SlotQuery & { busy: CalendarEvent[] }
): AvailableSlot[] {
  const { meetingType, dealWeight, now, geo, busy } = query;
  const limit = query.limit ?? 20;
  const includeUrgent = query.includeUrgentWindows ?? true;
  const horizonDays = query.horizonDays ?? cfg.max_advance_days;

  const mt = cfg.meeting_types[meetingType];
  if (!mt) {
    log.warn({ meetingType }, 'Unknown meeting type — no slots');
    return [];
  }

  // Meeting-type deal-weight gate (chai_camera = 80).
  if (mt.min_deal_weight != null && dealWeight < mt.min_deal_weight) return [];
  // Meeting-type geo gate (chai_camera in-person clusters).
  if (mt.offer_only_in_geos && mt.offer_only_in_geos.length > 0) {
    if (!geo || !mt.offer_only_in_geos.includes(geo)) return [];
  }

  const durationMin = mt.duration_min;
  const durationMs = durationMin * MIN_MS;
  const noticeDays = mt.min_advance_notice_business_days ?? cfg.min_advance_notice_business_days;
  const bufferBeforeMs = (cfg.buffer_before_min ?? 0) * MIN_MS;
  const bufferAfterMs = (cfg.buffer_after_min ?? 0) * MIN_MS;

  // Blocking events = anything busy, plus focus-tagged when configured.
  const blockFocus = cfg.block_focus_tagged_events === true;
  const blockers = busy.filter((ev) => ev.busy || (blockFocus && ev.tags?.includes('focus')));

  const slots: AvailableSlot[] = [];
  const perDay = new Map<string, number>();
  const perWeek = new Map<string, number>();
  const perWindowWeek = new Map<string, number>();
  const nowMs = now.getTime();
  const probeStepMs = 15 * MIN_MS;

  const base = _toIstParts(now);
  const baseIdx = Date.UTC(base.y, base.mo, base.d);

  for (let dayOffset = 0; dayOffset <= horizonDays && slots.length < limit; dayOffset++) {
    const dayIdx = baseIdx + dayOffset * DAY_MS;
    const day = new Date(dayIdx);
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth();
    const d = day.getUTCDate();
    const dayKey = dayKeyFor(day.getUTCDay());
    const dateKey = `${y}-${mo}-${d}`;
    const weekKey = istWeekKey(y, mo, d);

    const dayCap = cfg.max_meetings_per_day[dayKey] ?? Infinity;
    const weekCap = cfg.max_meetings_per_week ?? Infinity;

    const windows = cfg.bookable_hours[dayKey] ?? [];
    for (let winIdx = 0; winIdx < windows.length && slots.length < limit; winIdx++) {
      const win = windows[winIdx];
      if (!win) continue;
      if (win.priority === 'urgent_only' && !includeUrgent) continue;
      if (win.meeting_types_allowed && !win.meeting_types_allowed.includes(meetingType)) continue;
      // Window deal-weight gate (weekday guard = 70).
      if (win.min_deal_weight != null && dealWeight < win.min_deal_weight) continue;

      const parsed = parseWindow(win.window);
      if (!parsed) continue;
      const [winStartMin, winEndMin] = parsed;
      const winStartMs = _istWallToUtc(y, mo, d, 0, winStartMin).getTime();
      const winEndMs = _istWallToUtc(y, mo, d, 0, winEndMin).getTime();
      const windowWeekKey = `${weekKey}|${dayKey}|${winIdx}`;
      const winWeekCap = win.max_per_week ?? Infinity;

      let cursor = winStartMs;
      while (cursor + durationMs <= winEndMs && slots.length < limit) {
        // Caps — checked before spending effort on a candidate.
        if ((perDay.get(dateKey) ?? 0) >= dayCap) break; // day full → also blocks later windows
        if ((perWeek.get(weekKey) ?? 0) >= weekCap) break;
        if ((perWindowWeek.get(windowWeekKey) ?? 0) >= winWeekCap) break;

        const startMs = cursor;
        const endMs = cursor + durationMs;

        // Must be in the future and satisfy the business-day notice floor.
        if (startMs <= nowMs) {
          cursor += probeStepMs;
          continue;
        }
        if (_businessDaysBetween(now, new Date(startMs)) < noticeDays) {
          cursor += probeStepMs;
          continue;
        }

        // Buffer-aware conflict check against busy/focus events.
        const reservedStart = startMs - bufferBeforeMs;
        const reservedEnd = endMs + bufferAfterMs;
        const conflict = blockers.some(
          (ev) => ev.start.getTime() < reservedEnd && ev.end.getTime() > reservedStart
        );
        if (conflict) {
          cursor += probeStepMs;
          continue;
        }

        slots.push({
          start: new Date(startMs),
          end: new Date(endMs),
          priority: win.priority,
          meeting_type: meetingType,
          ...(win.lead_facing_label ? { window_label: win.lead_facing_label } : {}),
        });
        perDay.set(dateKey, (perDay.get(dateKey) ?? 0) + 1);
        perWeek.set(weekKey, (perWeek.get(weekKey) ?? 0) + 1);
        perWindowWeek.set(windowWeekKey, (perWindowWeek.get(windowWeekKey) ?? 0) + 1);

        // Advance past this slot + both buffers so offered slots never overlap.
        cursor = endMs + bufferAfterMs + bufferBeforeMs;
      }
    }
  }

  return slots.slice(0, limit);
}

export class GoogleCalendarAdapter {
  constructor(private readonly cfg: CalendarCfg) {}

  /** True only when all three OAuth env vars are present (fail-closed floor). */
  isConfigured(): boolean {
    const e = env();
    return Boolean(
      e.GOOGLE_CALENDAR_CLIENT_ID &&
        e.GOOGLE_CALENDAR_CLIENT_SECRET &&
        e.GOOGLE_CALENDAR_REFRESH_TOKEN
    );
  }

  private authClient() {
    const e = env();
    const client = new google.auth.OAuth2(
      e.GOOGLE_CALENDAR_CLIENT_ID,
      e.GOOGLE_CALENDAR_CLIENT_SECRET
    );
    client.setCredentials({ refresh_token: e.GOOGLE_CALENDAR_REFRESH_TOKEN });
    return client;
  }

  /**
   * Pull busy (and focus-tagged) events across every read_calendar in [from, to].
   * Uses events.list (not freebusy) because #focus blocking needs event
   * titles/descriptions, which freebusy does not return. Fail-closed: unconfigured
   * → [] (with the caller offering no slots); a per-calendar read error rethrows
   * rather than silently under-counting busy time.
   */
  async readBusyEvents(from: Date, to: Date): Promise<CalendarEvent[]> {
    if (!this.isConfigured()) {
      log.warn('Calendar not configured (missing GOOGLE_CALENDAR_* OAuth) — readBusyEvents → []');
      return [];
    }
    const cal = google.calendar({ version: 'v3', auth: this.authClient() });
    const out: CalendarEvent[] = [];
    for (const calendarId of this.cfg.read_calendars) {
      try {
        const res = await cal.events.list({
          calendarId,
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          singleEvents: true,
          orderBy: 'startTime',
          maxResults: 2500,
          timeZone: this.cfg.timezone,
        });
        for (const ev of res.data.items ?? []) {
          if (ev.status === 'cancelled') continue;
          const startStr = ev.start?.dateTime ?? ev.start?.date;
          const endStr = ev.end?.dateTime ?? ev.end?.date;
          if (!startStr || !endStr) continue;
          const title = ev.summary ?? '';
          const tags = extractTags(`${title} ${ev.description ?? ''}`);
          out.push({
            id: ev.id ?? `${calendarId}:${startStr}`,
            title,
            start: new Date(startStr),
            end: new Date(endStr),
            all_day: Boolean(ev.start?.date),
            // Only an explicit transparency:'transparent' is free; default is busy.
            busy: ev.transparency !== 'transparent',
            tags,
          });
        }
      } catch (err) {
        log.error(
          { err: err instanceof Error ? err.message : String(err), calendarId },
          'Failed to read calendar events — failing closed'
        );
        throw err;
      }
    }
    return out;
  }

  /**
   * Find bookable slots for a meeting type honoring the full calendar.yaml
   * constraint set. `query.now` is the injected clock; `query.busy` (when
   * provided) bypasses the live read for deterministic testing. Fail-closed:
   * unconfigured AND no injected busy → [] (never offers un-verified time).
   */
  async findAvailableSlots(query: SlotQuery): Promise<AvailableSlot[]> {
    let busy = query.busy;
    if (!busy) {
      if (!this.isConfigured()) {
        log.warn('Calendar unavailable (no OAuth) — offering no slots (fail-closed)');
        return [];
      }
      const horizonDays = query.horizonDays ?? this.cfg.max_advance_days;
      const to = new Date(query.now.getTime() + horizonDays * DAY_MS);
      busy = await this.readBusyEvents(query.now, to);
    }
    return computeAvailableSlots(this.cfg, { ...query, busy });
  }

  /**
   * Insert an event (with a Google Meet link when requested) on write_to and
   * return { event_id, meet_link }.
   *
   * This is a SEND (sendUpdates:'all' → Google emails the attendees), so it runs
   * the same rails guardSend() runs, in guardSend's order and via guardSend's
   * helpers. Every refusal — including the pre-existing unconfigured-OAuth floor
   * — throws CalendarWriteBlockedError and writes nothing. See the class comment
   * for why a refusal is never a fabricated event.
   */
  async createMeeting(draft: MeetingDraft): Promise<{ event_id: string; meet_link?: string }> {
    // 0. OAuth floor — unchanged behaviour (still throws), and kept FIRST so the
    //    unconfigured path stays byte-identical: pure env reads, no config
    //    resolution and no Redis round-trip on a box that could not write anyway.
    if (!this.isConfigured()) {
      throw new CalendarWriteBlockedError(
        'not_configured',
        'Google Calendar is not configured (missing GOOGLE_CALENDAR_* OAuth env vars)'
      );
    }

    const e = env();
    // Brand of the booking (mirrors guardSend's `msg.metadata.brand ?? defaultBrand()`).
    const brand = draft.brand ?? defaultBrand();
    const logCtx = { brand, attendees: draft.attendees.length, start: draft.start.toISOString() };

    // 1. Dry-run — the whole-env "this box never really sends" switch. Same
    //    env-global reading as guardSend gate 1 (dry-run is an environment
    //    switch, not a per-brand rollout stage), and the same logDryRun line so a
    //    refused invite shows up in the operator's dry-run trail like any other
    //    would-be send.
    if (isDryRun()) {
      logDryRun('google-calendar', { ...logCtx, title: draft.title });
      throw new CalendarWriteBlockedError(
        'dry_run',
        // mdCode() is NOT cosmetic here: both consumers (booking-handler.ts and
        // the voice-path critical alert) render this message VERBATIM under
        // parse_mode 'Markdown'. A bare DRY_RUN carries one unpaired '_', which
        // Telegram reads as an italic delimiter and rejects with "can't parse
        // entities" — the reply throws, tg.catch swallows it, and the operator
        // sees the "Booking…" toast and then silence. This gate is the ONLY one
        // that fires on a dev box (DRY_RUN=true + real GOOGLE_CALENDAR_* creds),
        // so an unrenderable message here is a mute button on the exact rail
        // that protects you locally.
        `Calendar write refused: ${mdCode('DRY_RUN')} is on — no Google event was created and no invite was emailed. Nothing is booked.`
      );
    }

    // 2. Persisted halt / kill switch (paused | forced_shadow), per brand —
    //    guardSend gate 2. The kill switch is the operator's "stop everything
    //    NOW" lever and it survives restart; a calendar invite mailing out from
    //    under it is exactly the surprise it exists to prevent.
    //    isHalted() is a Redis GET, and this gate must FAIL rather than HANG when
    //    Redis is unreachable. bullmqConnection() sets maxRetriesPerRequest: null
    //    (BullMQ requires it) with ioredis offline queueing on, so a down Redis
    //    makes the GET queue and retry forever instead of rejecting — observed as
    //    a multi-minute hang during verification. That is worst on the voice path,
    //    where bookDemoForVoiceCall() stamps demo_booked BEFORE this call and only
    //    unwinds in its catch: a hang strands the lead at demo_booked with no
    //    meeting and no CallLog.booking, the exact state the rollback prevents.
    //    Racing a timeout and treating the timeout as HALTED is the fail-closed
    //    reading — an unverifiable kill switch must be assumed armed.
    let halted: boolean;
    try {
      halted = await Promise.race([
        isHalted(brand),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('isHalted timed out')), HALT_CHECK_TIMEOUT_MS).unref(),
        ),
      ]);
    } catch (err) {
      log.error(
        { ...logCtx, err: (err as Error).message },
        'Halt check unavailable (Redis down or slow) — refusing the calendar write fail-closed',
      );
      throw new CalendarWriteBlockedError(
        'halted',
        `Calendar write refused: the kill-switch state could not be read (Redis unreachable), so nothing was booked — an unverifiable kill switch is treated as armed. Check Redis, then re-tap the slot.`
      );
    }
    if (halted) {
      log.warn(logCtx, 'HALT: calendar write blocked by persisted halt flag (paused or forced_shadow)');
      throw new CalendarWriteBlockedError(
        'halted',
        `Calendar write refused: the kill switch is armed for brand ${mdCode(brand)} — nothing was booked. Lift it with /resume (see /status for active halt reasons), then re-tap the slot.`
      );
    }

    // 3. Non-prod whitelist — guardSend gate 3, resolved through the SAME
    //    config().isContactAllowed('email', …) the email adapter passes through,
    //    because the attendee list IS the recipient list here (Google mails each
    //    one). An empty attendee list is allowed through deliberately: it means
    //    the lead had no usable address (suppressed/absent), so the event is
    //    self-only and reaches no outside inbox.
    //    NOTE: there is no shadow-mode gate (guardSend gate 4) — shadow mode
    //    means "queue a draft for the operator to send by hand", which has no
    //    meaning for a calendar insert. Shadow-mode brands are already covered
    //    by forced_shadow at gate 2 when the operator arms it.
    if (e.AGENT_ENV !== 'prod') {
      const blocked = draft.attendees.filter(
        (address) => !config().isContactAllowed('email', address, brand)
      );
      if (blocked.length > 0) {
        log.warn(
          { ...logCtx, env: e.AGENT_ENV, blocked },
          'WHITELIST BLOCK: calendar attendee not allowed in this env — no invite mailed'
        );
        throw new CalendarWriteBlockedError(
          'whitelist_block',
          `Calendar write refused: attendee ${mdCode(blocked.join(', '))} is not whitelisted in env ${mdCode(e.AGENT_ENV)} — nothing was booked and no invite was emailed. Add it to ${mdCode('email_addresses')} in ${mdCode(`config/whitelist/contacts.${e.AGENT_ENV}.yaml`)} if intentional.`
        );
      }
    }

    const cal = google.calendar({ version: 'v3', auth: this.authClient() });
    const res = await cal.events.insert({
      calendarId: this.cfg.write_to,
      conferenceDataVersion: draft.add_google_meet_link ? 1 : 0,
      sendUpdates: 'all',
      requestBody: {
        summary: draft.title,
        description: draft.description,
        start: { dateTime: draft.start.toISOString(), timeZone: this.cfg.timezone },
        end: { dateTime: draft.end.toISOString(), timeZone: this.cfg.timezone },
        attendees: draft.attendees.map((email) => ({ email })),
        ...(draft.add_google_meet_link
          ? {
              conferenceData: {
                createRequest: {
                  requestId: randomUUID(),
                  conferenceSolutionKey: { type: 'hangoutsMeet' },
                },
              },
            }
          : {}),
      },
    });
    const event_id = res.data.id;
    if (!event_id) throw new Error('Calendar event insert returned no id');
    const meet_link =
      res.data.hangoutLink ??
      res.data.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri ??
      undefined;
    return meet_link ? { event_id, meet_link } : { event_id };
  }
}

/**
 * Returns a fresh adapter bound to the CURRENT config().calendar.calendar
 * (config.yaml is hot-reloadable — no cached singleton, matching the pattern
 * elsewhere of resolving config live). Construction is cheap (no I/O), so a
 * fresh instance per call is simpler than staleness bookkeeping.
 */
export function getCalendarAdapter(): GoogleCalendarAdapter {
  return new GoogleCalendarAdapter(config().calendar.calendar);
}
