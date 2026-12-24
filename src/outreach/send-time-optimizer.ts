/**
 * Send-time optimizer — decides WHEN today's first touches go out, from the
 * hour-of-week buckets the send-time miner learned.
 *
 * Pure and side-effect free (no Mongo, no BullMQ, no wall clock: `now` is always
 * passed in), so the whole ranking + placement policy is unit-testable without a
 * database. `planTimedSeedDelays` in the outreach worker is the only caller that
 * supplies real data.
 *
 * The contract with the caller is deliberately narrow: this module returns
 * `null` whenever it does not have the standing to steer, and the caller falls
 * back to the fixed-window `planSeedDelays` pacing that predates it. It refuses
 * in four cases:
 *   1. `enabled: false`,
 *   2. fewer than `min_observations` total sends in the window — a 7x24 grid
 *      over a few dozen sends is noise, and acting on noise is worse than the
 *      hand-picked default window,
 *   3. no allowed slot inside the horizon (e.g. a Friday-evening seed with a
 *      weekday-only window and a horizon shorter than the weekend), or
 *   4. an empty batch.
 * That means switching this feature on can never make the schedule WORSE than
 * the fixed window until there is real evidence behind it.
 *
 * ---- Why a pessimistic bound, not the raw (or even the shrunk) reply rate ----
 * A raw rate ranks "1 reply / 1 send at 3pm" (100%) above "40 replies / 500
 * sends at 11am" (8%), which is exactly backwards. Shrinking toward the
 * channel-wide rate — the obvious fix — is not enough on its own: with a 6%
 * base rate and `k = 25`, that same 1/1 bucket still posts a 10% posterior MEAN
 * and still outranks the proven 8% hour. Ranking by the mean systematically
 * favours whichever bucket has the least evidence.
 *
 * So each bucket is scored by the LOWER bound of its Beta posterior — the reply
 * rate we can defend, not the one it might have:
 *
 *     a = replies + k * globalRate
 *     b = (sends - replies) + k * (1 - globalRate)
 *     score = max(0, mean(a,b) - Z * sd(a,b))
 *
 * with `k = prior_strength` measured in sends. Thin buckets have wide posteriors
 * and are penalised in proportion to that width, so the 1/1 hour lands below the
 * proven one and the ranking rewards evidence rather than luck.
 *
 * Two useful consequences fall out of using ONE formula for every slot:
 *   - a never-tried hour (sends = 0) scores the prior's own lower bound, which
 *     sits below a proven-good hour but ABOVE a proven-bad one. Untried hours
 *     therefore get rotated in occasionally as bad hours are pushed under them,
 *     without any explicit exploration term;
 *   - the ranking is stable day to day, which is what a schedule needs. This is
 *     deliberately NOT the Thompson sampling the variant bandit uses
 *     (`VariantStats.alpha/beta`): re-sampling would move the whole batch to a
 *     different hour every morning for no reason.
 */

/** One learned hour-of-week bucket. Mirrors the persisted SendTimeStats row. */
export interface SendTimeBucket {
  /** 0=Sunday .. 6=Saturday, in the optimizer's tz. */
  weekday: number;
  /** 0..23, in the optimizer's tz. */
  hour: number;
  sends: number;
  replies: number;
}

/** A bucket with its defensible score, ready to rank. */
export interface RankedSlot extends SendTimeBucket {
  /** Lower bound of the Beta posterior reply rate, in [0,1]. The ranking key. */
  score: number;
  /** Posterior mean reply rate — shown by `/sendtime`, never used for ranking. */
  mean_rate: number;
  /** Raw reply rate, for `/sendtime` display only — never used for ranking. */
  raw_rate: number;
}

/**
 * How many standard deviations below the posterior mean a slot is judged at.
 * 1.0 is roughly an 84%-confidence floor — enough pessimism that a 1-send
 * bucket cannot top a 500-send one, without being so severe that a genuinely
 * good but moderately-sampled hour can never win. Not config-exposed: it trades
 * off against `prior_strength`, and two knobs pulling the same rope invites
 * settings that cancel out.
 */
const CONFIDENCE_Z = 1.0;

/**
 * Score one slot: the lower bound of its Beta posterior reply rate. Shared by
 * `rankSendSlots` and the candidate enumeration in `planTimedSendSchedule`, so a
 * never-tried hour and a mined one are judged on exactly the same scale.
 */
function slotScore(
  sends: number,
  replies: number,
  globalRate: number,
  k: number,
): { score: number; mean: number } {
  const a = replies + k * globalRate;
  const b = sends - replies + k * (1 - globalRate);
  const n = a + b;
  if (n <= 0) return { score: 0, mean: 0 };
  const mean = a / n;
  const variance = (a * b) / (n * n * (n + 1));
  return { score: Math.max(0, mean - CONFIDENCE_Z * Math.sqrt(variance)), mean };
}

export interface SendTimingConfig {
  enabled: boolean;
  tz: string;
  /** Inclusive first / EXCLUSIVE last IST hour a touch may be placed in. A slot
   *  is identified by the hour it starts, so `{start:9,end:19}` places touches
   *  from 09:00 up to 18:59 and never at 19:00. */
  allowed_hours: { start: number; end: number };
  /** 0=Sunday .. 6=Saturday. Empty = every day allowed. */
  allowed_weekdays: number[];
  /** Total sends across the whole grid before learned timing may steer at all. */
  min_observations: number;
  /** Shrinkage weight `k`, in sends. Higher = slower to trust a thin bucket. */
  prior_strength: number;
  /** How many distinct hour slots one batch may be spread across. */
  max_slots: number;
  /** How far ahead a touch may be pushed. Bounds the wait when the seed fires
   *  after the day's good hours have already passed. */
  horizon_hours: number;
}

/** Pacing knobs shared with the fixed-window fallback (`planSeedDelays`). */
export interface SendTimingPacing {
  min_gap_seconds: number;
  jitter_seconds: number;
}

export interface TimedSchedule {
  /** Delay in ms from `now`, one per input lead id, in input order. */
  delays: number[];
  /** The chosen slots, chronological, with how many touches each received. */
  slots: Array<{ start: Date; weekday: number; hour: number; score: number; count: number }>;
  /** Total sends the ranking was computed over — what `/sendtime` reports. */
  observations: number;
}

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * Wall-clock weekday + hour of `date` in `tz`.
 *
 * Mirrors voice-runner's `istPartsAt` (same ICU-24 midnight fix, same
 * treat-a-broken-tz-as-unusable sentinel) but is defined here rather than
 * imported: voice-runner pulls in the Lead/CallLog models and the voice adapter
 * stack, and the outreach seed path must not drag those in to place an email.
 * Returns `{weekday:-1, hour:-1}` when the timezone cannot be resolved; callers
 * treat that as "not a usable slot" rather than falling back to host-local time,
 * which on a UTC server would shift every IST hour by 5h30m.
 */
export function slotPartsAt(date: Date, tz: string): { weekday: number; hour: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour12: false,
      hour: 'numeric',
      weekday: 'short',
      timeZone: tz,
    }).formatToParts(date);
    let hour = -1;
    let weekday = -1;
    for (const p of parts) {
      if (p.type === 'hour') hour = parseInt(p.value, 10);
      if (p.type === 'weekday') weekday = WEEKDAY_INDEX[p.value] ?? -1;
    }
    if (hour === 24) hour = 0; // some ICU builds render midnight as 24
    if (hour < 0 || weekday < 0) return { weekday: -1, hour: -1 };
    return { weekday, hour };
  } catch {
    return { weekday: -1, hour: -1 };
  }
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/** Human label for a slot, used by `/sendtime` and the seed's log line. */
export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/**
 * Rank buckets best-first by the lower bound of their posterior reply rate (see
 * the module header for why neither the raw nor the mean rate is used). Ties
 * break on higher send volume, then earlier in the week, so the order is total
 * and deterministic — two callers with the same buckets always get the same
 * ranking.
 */
export function rankSendSlots(buckets: SendTimeBucket[], priorStrength: number): RankedSlot[] {
  const k = Math.max(0, priorStrength);
  const globalRate = globalReplyRate(buckets);

  return buckets
    .map((b) => {
      const sends = Math.max(0, b.sends);
      // replies > sends is impossible from the miner, but a hand-edited or
      // half-migrated row must not be able to produce a score above 1.
      const replies = Math.min(Math.max(0, b.replies), sends);
      const { score, mean } = slotScore(sends, replies, globalRate, k);
      return { ...b, sends, replies, score, mean_rate: mean, raw_rate: sends > 0 ? replies / sends : 0 };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.sends - a.sends ||
        a.weekday - b.weekday ||
        a.hour - b.hour,
    );
}

/** Channel-wide reply rate across every bucket — the prior every slot shrinks toward. */
function globalReplyRate(buckets: SendTimeBucket[]): number {
  const sends = buckets.reduce((n, b) => n + Math.max(0, b.sends), 0);
  if (sends === 0) return 0;
  const replies = buckets.reduce((n, b) => n + Math.min(Math.max(0, b.replies), Math.max(0, b.sends)), 0);
  return replies / sends;
}

/**
 * Place `leadIds` onto learned-good hour slots, returning a per-lead delay in ms.
 * Returns `null` when learned timing must not steer — see the module header for
 * the four refusal cases; the caller falls back to fixed-window pacing.
 *
 * Slots are enumerated by walking hour-by-hour forward from `now` (the same
 * forward-walk voice-runner's `computeCallbackDelayMs` uses) rather than by
 * constructing an instant from a target IST hour. Walking forward is immune to
 * the DST/offset arithmetic that constructing-backwards invites, and it makes
 * "the current partial hour is still usable" fall out naturally instead of being
 * a special case.
 *
 * Leads are assigned to slots in INPUT order across chronologically sorted
 * slots, so the batch's highest-ICP leads (the seed sorts by `icp_score` desc)
 * are contacted soonest. Deliberately not "best leads into the best-scoring
 * slot": the score gap between good hours is small and measured with wide error
 * bars, while a half-day delay on a tier-A lead is a real, certain cost.
 */
export function planTimedSendSchedule(opts: {
  leadIds: string[];
  now: Date;
  buckets: SendTimeBucket[];
  timing: SendTimingConfig;
  pacing: SendTimingPacing;
}): TimedSchedule | null {
  const { leadIds, now, buckets, timing, pacing } = opts;
  if (!timing.enabled) return null;
  if (leadIds.length === 0) return null;

  const observations = buckets.reduce((n, b) => n + Math.max(0, b.sends), 0);
  if (observations < timing.min_observations) return null;

  const ranked = rankSendSlots(buckets, timing.prior_strength);
  const scoreOf = new Map(ranked.map((r) => [`${r.weekday}-${r.hour}`, r.score]));
  // An hour we have never sent in is scored by the SAME formula with zero
  // evidence — the prior's own lower bound. That places it under a proven-good
  // hour and over a proven-bad one, which is what rotates untried hours into the
  // schedule as bad ones fall away. Averaging the known scores instead would
  // make the fallback drift with whatever happens to have been measured.
  const unseenScore = slotScore(0, 0, globalReplyRate(buckets), Math.max(0, timing.prior_strength)).score;

  // 1. Candidate slots inside the horizon, chronological. The first candidate is
  //    the CURRENT hour when it is allowed — its usable span starts at `now`, not
  //    at the top of the hour that has already partly elapsed.
  const candidates: Array<{ start: number; end: number; weekday: number; hour: number; score: number }> = [];
  const horizonMs = Math.max(1, timing.horizon_hours) * MS_PER_HOUR;
  const firstHourTop = Math.floor(now.getTime() / MS_PER_HOUR) * MS_PER_HOUR;
  for (let t = firstHourTop; t <= now.getTime() + horizonMs; t += MS_PER_HOUR) {
    const { weekday, hour } = slotPartsAt(new Date(t), timing.tz);
    if (weekday < 0) continue; // unusable tz — never guess
    if (!isAllowedSlot(weekday, hour, timing)) continue;
    const start = Math.max(t, now.getTime());
    const end = t + MS_PER_HOUR;
    if (end - start < 60_000) continue; // <1 min of the hour left — not worth a slot
    candidates.push({
      start,
      end,
      weekday,
      hour,
      score: scoreOf.get(`${weekday}-${hour}`) ?? unseenScore,
    });
  }
  if (candidates.length === 0) return null;

  // 2. Keep the best `max_slots` by score (ties → earlier, so we never delay for
  //    a tie), then restore chronological order for placement.
  const maxSlots = Math.max(1, timing.max_slots);
  const chosen = [...candidates]
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .slice(0, maxSlots)
    .sort((a, b) => a.start - b.start);

  // 3. Apportion the batch across chosen slots ∝ score, via largest remainder so
  //    the counts sum EXACTLY to leadIds.length with no float drift. A degenerate
  //    all-zero-score set falls back to an even split rather than dumping
  //    everything into slot 0.
  const counts = apportion(leadIds.length, chosen.map((c) => c.score));

  // 4. Place each slot's leads evenly across its usable span, with deterministic
  //    per-lead jitter (FNV-1a — same no-Math.random discipline as planSeedDelays,
  //    so a re-run of the same seed reproduces the same schedule and two workers
  //    can never diverge). Jitter is clamped to half a gap so placement order
  //    inside a slot can never invert.
  const delays: number[] = new Array(leadIds.length).fill(0);
  const minGapMs = Math.max(0, pacing.min_gap_seconds) * 1000;
  const jitterCapMs = Math.max(0, pacing.jitter_seconds) * 1000;
  let cursor = 0;
  const slotsOut: TimedSchedule['slots'] = [];

  for (let s = 0; s < chosen.length; s++) {
    const slot = chosen[s]!;
    const count = counts[s]!;
    slotsOut.push({
      start: new Date(slot.start),
      weekday: slot.weekday,
      hour: slot.hour,
      score: slot.score,
      count,
    });
    if (count === 0) continue;

    const span = slot.end - slot.start;
    const steps = Math.max(1, count - 1);
    // Same two-pass gap/jitter fit as planSeedDelays: the usable span depends on
    // the jitter headroom and the jitter clamp depends on the gap, so both are
    // shrunk (never grown) until `(count-1)*gap + maxJitter <= span` holds and
    // the last touch still lands inside the hour it was assigned to.
    let gapMs = Math.min(minGapMs > 0 ? minGapMs : span / steps, span / steps);
    let maxJitter = Math.min(jitterCapMs, gapMs / 2);
    gapMs = Math.min(gapMs, Math.max(0, span - maxJitter) / steps);
    maxJitter = Math.min(maxJitter, gapMs / 2);

    for (let i = 0; i < count; i++) {
      const leadId = leadIds[cursor]!;
      const offset = maxJitter >= 1 ? fnv1a32(leadId) % Math.floor(maxJitter + 1) : 0;
      const at = slot.start + i * gapMs + offset;
      delays[cursor] = Math.max(0, Math.round(at - now.getTime()));
      cursor++;
    }
  }

  return { delays, slots: slotsOut, observations };
}

/** Whether a (weekday, hour) pair is inside the configured send window. */
export function isAllowedSlot(weekday: number, hour: number, timing: SendTimingConfig): boolean {
  const days = timing.allowed_weekdays;
  if (days.length > 0 && !days.includes(weekday)) return false;
  const { start, end } = timing.allowed_hours;
  // Midnight-crossing windows (e.g. 22->06) are supported for symmetry with
  // account-selector's working_hours, though no sane outbound window uses one.
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * Split `total` into `weights.length` non-negative integers proportional to
 * `weights`, summing to exactly `total` (largest-remainder / Hamilton method).
 * All-zero (or empty) weights split evenly. Deterministic: remainder ties break
 * on the earlier index, so the earlier slot wins the spare touch.
 */
export function apportion(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  if (total <= 0) return new Array<number>(n).fill(0);
  const safe = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = safe.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? safe.map((w) => (w / sum) * total) : safe.map(() => total / n);

  const base = shares.map((s) => Math.floor(s));
  let assigned = base.reduce((a, b) => a + b, 0);
  const order = shares
    .map((s, i) => ({ i, rem: s - Math.floor(s) }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; assigned < total; k++, assigned++) {
    base[order[k % n]!.i] = base[order[k % n]!.i]! + 1;
  }
  return base;
}

/** FNV-1a 32-bit. Same hash the seed's fixed-window pacing uses — deterministic
 *  spreading without Math.random. */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
