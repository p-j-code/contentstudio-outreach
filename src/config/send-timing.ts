/**
 * Resolved `outreach.send_timing` config — one place that turns the YAML block
 * into effective values, so the miner, the optimizer, the seed and `/sendtime`
 * can never disagree about the window, the shrinkage prior or the tz.
 *
 * Brand-aware (`config().forBrand(brand)`): a second brand can run a different
 * send window without touching the first's.
 */

import { config } from './loader.js';
import { defaultBrand } from './brand.js';
import type { SendTimingConfig } from '../outreach/send-time-optimizer.js';

/** Mining knobs — not needed by the pure optimizer, so kept off SendTimingConfig. */
export interface ResolvedSendTiming extends SendTimingConfig {
  /** Rolling lookback the miner recomputes over, in days. */
  window_days: number;
  /** How long after a send an inbound still counts as that send's reply. */
  attribution_hours: number;
}

/**
 * Defaults are chosen so that switching `enabled: true` with an EMPTY grid
 * changes nothing: `min_observations` holds the optimizer off until there is
 * real evidence, and until then the seed keeps its fixed-window pacing.
 *
 * `allowed_hours` 9–19 IST and Mon–Fri mirror the existing outreach posture
 * (the seed cron is already `1-5`, and every email account's working_hours in
 * accounts.yaml sits inside 10:00–21:00). They are a HARD outer bound, not a
 * preference: a small-sample fluke that ranks 03:00 highest can never place a
 * touch there, because 03:00 is not an eligible slot in the first place.
 */
const DEFAULTS = {
  enabled: false,
  tz: 'Asia/Kolkata',
  allowed_hours: { start: 9, end: 19 },
  allowed_weekdays: [1, 2, 3, 4, 5], // Mon-Fri
  min_observations: 150,
  prior_strength: 25,
  max_slots: 4,
  horizon_hours: 30,
  window_days: 90,
  attribution_hours: 72,
} as const;

export function sendTimingConfig(brand: string = defaultBrand()): ResolvedSendTiming {
  const st = config().forBrand(brand).agent.outreach?.send_timing ?? {};
  const start = intIn(st.allowed_hours?.start, 0, 23, DEFAULTS.allowed_hours.start);
  const end = intIn(st.allowed_hours?.end, 0, 24, DEFAULTS.allowed_hours.end);
  return {
    enabled: st.enabled === true,
    tz: st.tz ?? config().forBrand(brand).agent.scheduling?.timezone ?? DEFAULTS.tz,
    // A window that would admit nothing (start === end) is treated as unset
    // rather than silently blocking every send — the optimizer would return null
    // for every batch and the fallback would quietly own scheduling forever.
    allowed_hours:
      start === end ? { ...DEFAULTS.allowed_hours } : { start, end },
    allowed_weekdays: Array.isArray(st.allowed_weekdays)
      ? st.allowed_weekdays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6)
      : [...DEFAULTS.allowed_weekdays],
    min_observations: intIn(st.min_observations, 0, 1_000_000, DEFAULTS.min_observations),
    prior_strength: intIn(st.prior_strength, 0, 100_000, DEFAULTS.prior_strength),
    max_slots: intIn(st.max_slots, 1, 24, DEFAULTS.max_slots),
    horizon_hours: intIn(st.horizon_hours, 1, 24 * 14, DEFAULTS.horizon_hours),
    window_days: intIn(st.window_days, 1, 3650, DEFAULTS.window_days),
    attribution_hours: intIn(st.attribution_hours, 1, 24 * 90, DEFAULTS.attribution_hours),
  };
}

function intIn(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}
