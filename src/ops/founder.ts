/**
 * Founder availability state — the /status state machine.
 *
 * This gates how the agent escalates to the operator: `deep_work` in particular
 * makes `notifyOperatorRespectingFounderState` defer non-critical alerts rather
 * than pinging immediately.
 *
 * IMPORTANT STORAGE CAVEAT. `founderState()` is a module-level singleton holding
 * the override in PROCESS MEMORY — not Redis, not Mongo. That is fine here only
 * because the ops console is mounted in the SAME Express process as the
 * Telegram bot (see src/index.ts), so both surfaces mutate the same object and
 * agree. Two consequences the UI must be honest about:
 *   - the override does NOT survive a restart;
 *   - if the agent were ever split across processes, this surface would silently
 *     diverge from Telegram's.
 * Both are stated in the status payload rather than left for someone to
 * discover during an incident.
 */

import { addHours } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { founderState } from '../state/founder-state.js';
import type { FounderStateValue } from '../state/types.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:founder');

const IST = 'Asia/Kolkata';

/** The presets Telegram's /status exposes, as a data table the UI can render. */
export const FOUNDER_PRESETS = [
  { key: 'back', label: 'Back / available', description: 'Clear any manual override' },
  { key: 'sleep', label: 'Asleep', description: 'Until 08:00 IST tomorrow' },
  { key: 'focus', label: 'Deep work', description: 'Defers non-critical alerts', needsDuration: true },
  { key: 'afk', label: 'AFK', description: 'Away but reachable for approvals', needsDuration: true },
  { key: 'holiday', label: 'Holiday', description: 'Until an end date', needsDate: true },
  { key: 'traveling', label: 'Traveling', description: 'Until an end date', needsDate: true },
] as const;

export interface FounderStatus {
  value: string;
  source: string;
  reason: string;
  expires_at: string | null;
  next_check_at: string | null;
  /** True when the current state comes from an operator override, not a computed default. */
  overridden: boolean;
  /** Surfaced so the UI can warn: this lives in memory and is lost on restart. */
  volatile: true;
}

export async function getFounderStatus(): Promise<OpsResult<FounderStatus>> {
  const state = await founderState().compute();
  return opsOk({
    value: state.value,
    source: state.source,
    reason: state.reason,
    expires_at: state.expires_at ?? null,
    next_check_at: state.next_check_at ?? null,
    overridden: state.source === 'manual_override',
    volatile: true,
  });
}

/** Tomorrow at 08:00 IST — the /status sleep expiry. */
function tomorrowMorningIst(now: Date): Date {
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const ist = toZonedTime(tomorrow, IST);
  ist.setHours(8, 0, 0, 0);
  return ist;
}

function durationExpiry(now: Date, amount: number, unit: 'h' | 'm'): Date {
  return unit === 'h' ? addHours(now, amount) : new Date(now.getTime() + amount * 60_000);
}

export interface SetFounderStateInput {
  preset: string;
  /** For focus/afk: how long. */
  duration?: { amount: number; unit: 'h' | 'm' };
  /** For holiday/traveling: ISO date the state ends (inclusive, end of day IST). */
  until?: string;
}

/**
 * Apply one of the presets. Mirrors the semantics of the Telegram forms exactly
 * — same state values, same defaults (afk 2h, traveling 24h, sleep to 08:00) —
 * so the two surfaces cannot drift.
 */
export async function setFounderState(
  input: SetFounderStateInput,
  actor: OpsActor,
): Promise<OpsResult<FounderStatus>> {
  const now = new Date();
  const state = founderState();

  if (input.preset === 'back') {
    state.clearManualOverride();
    log.info({ actor: actor.label }, 'Founder override cleared from ops console');
    return getFounderStatus();
  }

  let value: FounderStateValue;
  let expires: Date;
  let note: string;

  switch (input.preset) {
    case 'sleep':
      value = 'asleep';
      expires = tomorrowMorningIst(now);
      note = 'sleep until tomorrow 8am';
      break;

    case 'focus': {
      if (!input.duration) return opsFail('invalid', 'focus requires a duration');
      value = 'deep_work';
      expires = durationExpiry(now, input.duration.amount, input.duration.unit);
      note = `focus ${input.duration.amount}${input.duration.unit}`;
      break;
    }

    case 'afk': {
      // Telegram's bare `/afk` defaults to 2h; keep that default here.
      const d = input.duration ?? { amount: 2, unit: 'h' as const };
      value = 'available_approve';
      expires = durationExpiry(now, d.amount, d.unit);
      note = 'AFK';
      break;
    }

    case 'holiday': {
      if (!input.until) return opsFail('invalid', 'holiday requires an end date');
      const end = new Date(input.until);
      if (isNaN(end.getTime())) return opsFail('invalid', 'until is not a valid date');
      end.setHours(23, 59, 59, 999);
      value = 'holiday';
      expires = end;
      note = `holiday until ${end.toDateString()}`;
      break;
    }

    case 'traveling': {
      value = 'traveling';
      if (input.until) {
        const end = new Date(input.until);
        if (isNaN(end.getTime())) return opsFail('invalid', 'until is not a valid date');
        end.setHours(23, 59, 59, 999);
        expires = end;
      } else {
        // Telegram's bare `/traveling` defaults to +24h.
        expires = addHours(now, 24);
      }
      note = 'traveling';
      break;
    }

    default:
      return opsFail('invalid', `unknown preset "${input.preset}"`);
  }

  if (expires.getTime() <= now.getTime()) {
    return opsFail('invalid', 'the expiry is already in the past');
  }

  state.setManualOverride({
    value,
    expires_at: expires.toISOString(),
    set_at: now.toISOString(),
    note,
  });

  log.info({ actor: actor.label, value, expires: expires.toISOString() }, 'Founder state set from ops console');
  return getFounderStatus();
}
