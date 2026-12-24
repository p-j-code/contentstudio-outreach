import { format, isAfter, parseISO } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { createLogger } from '../utils/logger.js';
import { escapeMarkdownLegacy } from '../telegram/markdown.js';
import { config } from '../config/loader.js';
import {
  _istWallToUtc,
  _toIstParts,
  dayKeyFor,
  getCalendarAdapter,
  parseWindow,
  type CalendarEvent,
} from '../calendar/google-calendar.js';
import type { ManualOverride, FounderState, FounderStateValue } from './types.js';

const log = createLogger('founder-state');
const IST = 'Asia/Kolkata';

/** Window (either side of "now") queried for an in-progress busy event —
 *  generous enough that a real-world event start/end near "now" is still
 *  returned by the calendar read; the actual "is it busy right now" check is
 *  the client-side overlap filter below, not this query window. */
const BUSY_QUERY_PAD_MS = 60_000;

type ReadBusyEventsFn = (from: Date, to: Date) => Promise<CalendarEvent[]>;

/** Production default — a fresh adapter per call (config is hot-reloadable;
 *  see getCalendarAdapter's own doc comment). Test seam below swaps this for
 *  a fake so compute() is unit-testable without live Google OAuth. */
function defaultReadBusyEvents(from: Date, to: Date): Promise<CalendarEvent[]> {
  return getCalendarAdapter().readBusyEvents(from, to);
}

let readBusyEventsFn: ReadBusyEventsFn = defaultReadBusyEvents;

/** Test-only seam — inject a fake calendar read so compute()'s in_meeting
 *  branch is testable without real Google OAuth. Pass null to restore.
 *  Never call in production code (mirrors bot.ts's __setCriticalSendFnForTest). */
export function __setReadBusyEventsForTest(fn: ReadBusyEventsFn | null): void {
  readBusyEventsFn = fn ?? defaultReadBusyEvents;
}

/** A deep-work window active right now, resolved from `founder_state.
 *  deep_work_windows` against the given IST instant. Returns the window's
 *  UTC start/end (same day as `now` — overnight windows are not supported,
 *  matching calendar.yaml's bookable_hours convention) or null when no
 *  window is configured/active. Pure — no I/O, unlike the calendar read. */
function activeDeepWorkWindow(now: Date): { start: Date; end: Date } | null {
  const windows = config().agent.founder_state?.deep_work_windows;
  if (!windows) return null;
  const parts = _toIstParts(now);
  const dayWindows = windows[dayKeyFor(parts.weekday)] ?? [];
  const nowMin = parts.h * 60 + parts.mi;
  for (const w of dayWindows) {
    const parsed = parseWindow(w);
    if (!parsed) continue;
    const [startMin, endMin] = parsed;
    if (nowMin >= startMin && nowMin < endMin) {
      return {
        start: _istWallToUtc(parts.y, parts.mo, parts.d, Math.floor(startMin / 60), startMin % 60),
        end: _istWallToUtc(parts.y, parts.mo, parts.d, Math.floor(endMin / 60), endMin % 60),
      };
    }
  }
  return null;
}

/**
 * Compute Alex's current state.
 * Priority order (strongest signal wins):
 *   1. Manual override (Telegram /status)
 *   2. Calendar — a busy event covering "now" → in_meeting; else inside a
 *      configured `founder_state.deep_work_windows` block → deep_work
 *      (previously stubbed).
 *   3. Time of day (23:00-08:00 IST → asleep)
 *   4. Telegram passive (no activity 4h+ during waking → downgrade)
 */
export class FounderStateMachine {
  private manualOverride: ManualOverride | null = null;
  private lastTelegramActivity: Date = new Date();

  setManualOverride(override: ManualOverride): void {
    this.manualOverride = override;
    log.info({ override }, 'Manual state override set');
  }

  clearManualOverride(): void {
    this.manualOverride = null;
    log.info('Manual state override cleared');
  }

  recordTelegramActivity(): void {
    this.lastTelegramActivity = new Date();
  }

  /**
   * Compute current state. Async since the calendar signal (priority 2) may
   * hit Google Calendar — everything else here is a pure read of injected/
   * in-memory state. `now` is an injectable clock (default: live) so tests
   * can time-travel into a configured deep_work window or a mocked calendar
   * event without faking the system clock.
   */
  async compute(now: Date = new Date()): Promise<FounderState> {

    // 1. Manual override
    if (this.manualOverride) {
      const expiresAt = parseISO(this.manualOverride.expires_at);
      if (isAfter(expiresAt, now)) {
        return {
          value: this.manualOverride.value,
          source: 'manual_override',
          expires_at: this.manualOverride.expires_at,
          reason: this.manualOverride.note
            ? `Manual: ${this.manualOverride.note}`
            : `Manual override set ${format(parseISO(this.manualOverride.set_at), 'HH:mm')}`,
        };
      } else {
        // Expired — clear
        log.info('Manual override expired, clearing');
        this.manualOverride = null;
      }
    }

    // 2. Calendar. readBusyEventsFn already fails closed (unconfigured →
    // [], per google-calendar.ts's readBusyEvents contract) — a live read
    // error is caught here too so a Calendar API hiccup never breaks
    // /status or any other compute() caller.
    try {
      const busy = await readBusyEventsFn(
        new Date(now.getTime() - BUSY_QUERY_PAD_MS),
        new Date(now.getTime() + BUSY_QUERY_PAD_MS),
      );
      const busyNow = busy.some(
        (ev) => ev.busy && ev.start.getTime() <= now.getTime() && ev.end.getTime() >= now.getTime(),
      );
      if (busyNow) {
        return { value: 'in_meeting', source: 'calendar', reason: 'Busy calendar event in progress' };
      }
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Calendar busy-event read failed — skipping calendar signal');
    }

    const deepWork = activeDeepWorkWindow(now);
    if (deepWork) {
      return {
        value: 'deep_work',
        source: 'calendar',
        expires_at: deepWork.end.toISOString(),
        reason: `Inside configured deep-work window (until ${format(toZonedTime(deepWork.end, IST), 'HH:mm')} IST)`,
      };
    }

    // 3. Time of day
    const istNow = toZonedTime(now, IST);
    const istHour = istNow.getHours();
    if (istHour >= 23 || istHour < 8) {
      return {
        value: 'asleep',
        source: 'time_of_day',
        reason: `Outside waking hours (${format(istNow, 'HH:mm')} IST)`,
        next_check_at: this.nextMorningISO(),
      };
    }

    // 4. Telegram passive signal
    const hoursSinceLastTelegram = (now.getTime() - this.lastTelegramActivity.getTime()) / 3_600_000;
    if (hoursSinceLastTelegram > 4) {
      return {
        value: 'available_approve',
        source: 'telegram_activity',
        reason: `No Telegram activity for ${hoursSinceLastTelegram.toFixed(1)}h — hold non-urgent`,
      };
    }

    // Default
    return {
      value: 'available_chat',
      source: 'telegram_activity',
      reason: `Last Telegram activity ${this.minsAgo(this.lastTelegramActivity)} min ago`,
    };
  }

  private nextMorningISO(): string {
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const ist8am = toZonedTime(tomorrow, IST);
    ist8am.setHours(8, 0, 0, 0);
    return ist8am.toISOString();
  }

  private minsAgo(d: Date): number {
    return Math.floor((Date.now() - d.getTime()) / 60_000);
  }

  /**
   * Human-readable summary used in /status command.
   */
  async describeForUser(): Promise<string> {
    const state = await this.compute();
    const emoji = stateEmoji(state.value);
    // `reason` and `source` used to sit inside _italic_ spans, escaped with
    // escapeMarkdownLegacy. That did NOT work, and `/status` returned silence:
    //
    //   escapeMarkdownLegacy emits a BACKSLASH escape (`telegram\_activity`),
    //   but legacy `parse_mode: 'Markdown'` does not honour backslash escaping
    //   — that is a MarkdownV2 feature. The underscore therefore still opened
    //   an italic run inside the outer italic run, and Telegram rejected the
    //   whole reply with "can't parse entities ... byte offset 93".
    //
    // Inside a BACKTICK code span, `_` and `*` are genuinely literal, so that
    // is the only reliable way to render an underscore-bearing value under
    // legacy Markdown. `reason` is free text (operator note / calendar event
    // title) so it keeps escaping AND drops the italics — belt and braces.
    const lines = [
      `${emoji} STATE: \`${state.value}\``,
      '',
      escapeMarkdownLegacy(state.reason),
    ];

    if (state.expires_at) {
      const expiresAtIst = toZonedTime(parseISO(state.expires_at), IST);
      lines.push(`Expires: ${format(expiresAtIst, 'EEE HH:mm')} IST`);
    }
    if (state.next_check_at) {
      const nextIst = toZonedTime(parseISO(state.next_check_at), IST);
      lines.push(`Next auto-check: ${format(nextIst, 'EEE HH:mm')} IST`);
    }

    // Code span, not italics — every source value contains an underscore
    // (telegram_activity, manual_override, time_of_day, calendar_event).
    lines.push('', `Source: \`${state.source}\``);
    return lines.join('\n');
  }
}

export function stateEmoji(s: FounderStateValue): string {
  const map: Record<FounderStateValue, string> = {
    available_chat: '🟢',
    available_approve: '🟡',
    deep_work: '🔵',
    in_meeting: '🟣',
    traveling: '🟠',
    asleep: '⚫',
    holiday: '🏖️',
  };
  return map[s];
}

// Singleton
let instance: FounderStateMachine | null = null;
export function founderState(): FounderStateMachine {
  if (!instance) instance = new FounderStateMachine();
  return instance;
}
