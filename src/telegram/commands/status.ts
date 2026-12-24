import type { Telegraf } from 'telegraf';
import { addHours, parseISO, format } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { founderState } from '../../state/founder-state.js';
import type { FounderStateValue, ManualOverride } from '../../state/types.js';
import { createLogger } from '../../utils/logger.js';
import { defaultBrand } from '../../config/brand.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:status');
const IST = 'Asia/Kolkata';

/**
 * /status                              — show current state
 * /status back                         — clear all manual overrides
 * /status focus [Nh|Nm]                — deep_work for N hours/min
 * /status afk [till HH:MM | Nh]        — available_approve
 * /status sleep                        — asleep until tomorrow 8am
 * /status holiday DD-MM[-YYYY] [DD-MM] — holiday range
 * /status traveling [till DD-MM]       — traveling
 */
export function registerStatusCommand(tg: Telegraf): void {
  tg.command('status', async (ctx) => {
    const text = ctx.message.text.replace('/status', '').trim();
    const state = founderState();

    if (!text) {
      // No args — show current state, tagged with the active brand (
      //) so brand-scoped status is unambiguous. Single-brand → the `acme`
      // tag (harmless/consistent). Display only — no brand-logic change.
      return ctx.reply(
        `${await state.describeForUser()}\n\nBrand: ${brandTag(defaultBrand())}`,
        { parse_mode: 'Markdown' },
      );
    }

    if (text === 'back') {
      state.clearManualOverride();
      return ctx.reply(`✅ Cleared manual override.\n\n${await state.describeForUser()}`, {
        parse_mode: 'Markdown',
      });
    }

    if (text === 'sleep') {
      const tomorrow8am = new Date();
      tomorrow8am.setDate(tomorrow8am.getDate() + 1);
      const ist8 = toZonedTime(tomorrow8am, IST);
      ist8.setHours(8, 0, 0, 0);
      applyOverride(state, 'asleep', ist8, 'sleep until tomorrow 8am');
      return ctx.reply(
        `🌙 Sleep mode on. Will wake at ${format(ist8, 'EEE HH:mm')} IST.`,
        { parse_mode: 'Markdown' }
      );
    }

    const focusMatch = text.match(/^focus\s+(\d+)([hm])$/);
    if (focusMatch) {
      const n = parseInt(focusMatch[1]!, 10);
      const unit = focusMatch[2];
      const expires = unit === 'h' ? addHours(new Date(), n) : new Date(Date.now() + n * 60_000);
      applyOverride(state, 'deep_work', expires, `focus ${n}${unit}`);
      return ctx.reply(
        `🔵 Deep work mode until ${format(toZonedTime(expires, IST), 'HH:mm')} IST. Pings queued.`,
        { parse_mode: 'Markdown' }
      );
    }

    const afkMatch = text.match(/^afk(?:\s+(?:till\s+(\d{1,2}):(\d{2})|(\d+)([hm])))?$/);
    if (afkMatch) {
      let expires: Date;
      if (afkMatch[1]) {
        // "afk till 18:00"
        const h = parseInt(afkMatch[1]!, 10);
        const m = parseInt(afkMatch[2]!, 10);
        expires = new Date();
        const ist = toZonedTime(expires, IST);
        ist.setHours(h, m, 0, 0);
        if (ist.getTime() < Date.now()) ist.setDate(ist.getDate() + 1);
        expires = ist;
      } else if (afkMatch[3]) {
        const n = parseInt(afkMatch[3]!, 10);
        expires = afkMatch[4] === 'h' ? addHours(new Date(), n) : new Date(Date.now() + n * 60_000);
      } else {
        // Default 2h
        expires = addHours(new Date(), 2);
      }
      applyOverride(state, 'available_approve', expires, 'AFK');
      return ctx.reply(
        `🟡 AFK until ${format(toZonedTime(expires, IST), 'EEE HH:mm')} IST. Only urgent pings.`,
        { parse_mode: 'Markdown' }
      );
    }

    const holidayMatch = text.match(/^holiday\s+(\d{1,2})-(\d{1,2})(?:-(\d{4}))?(?:\s+(\d{1,2})-(\d{1,2})(?:-(\d{4}))?)?$/);
    if (holidayMatch) {
      // Parse end date if given, else assume same day
      const endDay = parseInt(holidayMatch[4] ?? holidayMatch[1]!, 10);
      const endMonth = parseInt(holidayMatch[5] ?? holidayMatch[2]!, 10);
      const endYear = parseInt(holidayMatch[6] ?? holidayMatch[3] ?? String(new Date().getFullYear()), 10);
      const endDate = new Date(endYear, endMonth - 1, endDay, 23, 59, 59);
      applyOverride(state, 'holiday', endDate, `holiday until ${format(endDate, 'dd MMM')}`);
      return ctx.reply(
        `🏖️ Holiday mode until ${format(endDate, 'dd MMM yyyy')}. Won't book new demos. Will keep light digest.`,
        { parse_mode: 'Markdown' }
      );
    }

    const travelMatch = text.match(/^traveling(?:\s+till\s+(\d{1,2})-(\d{1,2})(?:-(\d{4}))?)?$/);
    if (travelMatch) {
      let until: Date;
      if (travelMatch[1]) {
        const day = parseInt(travelMatch[1]!, 10);
        const month = parseInt(travelMatch[2]!, 10);
        const year = parseInt(travelMatch[3] ?? String(new Date().getFullYear()), 10);
        until = new Date(year, month - 1, day, 23, 59, 59);
      } else {
        until = addHours(new Date(), 24);
      }
      applyOverride(state, 'traveling', until, 'traveling');
      return ctx.reply(
        `🟠 Traveling mode until ${format(until, 'EEE dd MMM HH:mm')} IST. Auto-replies use travel framing.`,
        { parse_mode: 'Markdown' }
      );
    }

    if (text === 'learn') {
      return ctx.reply(
        `📊 *Responsiveness learning* (stub)\n\nOnce activity history accumulates, this will show your typical responsiveness map per hour-of-day.`,
        { parse_mode: 'Markdown' }
      );
    }

    return ctx.reply(
      `Unknown /status command.\n\n*Available:*\n` +
        '`/status` — show current\n' +
        '`/status focus 3h` — deep work 3 hours\n' +
        '`/status afk till 18:00` — AFK until 6pm\n' +
        '`/status sleep` — until tomorrow 8am\n' +
        '`/status holiday 28-05 30-05` — holiday range\n' +
        '`/status traveling till 30-05` — travel mode\n' +
        '`/status back` — clear override\n' +
        '`/status learn` — show learned patterns',
      { parse_mode: 'Markdown' }
    );
  });
}

function applyOverride(state: ReturnType<typeof founderState>, value: FounderStateValue, expires: Date, note: string): void {
  const override: ManualOverride = {
    value,
    expires_at: expires.toISOString(),
    set_at: new Date().toISOString(),
    note,
  };
  state.setManualOverride(override);
  log.info({ override }, 'Manual override applied via Telegram');
}

// Suppress unused-import warning for parseISO (kept for future use)
void parseISO;
