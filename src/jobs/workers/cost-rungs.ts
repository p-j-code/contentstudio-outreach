/**
 * Pure cost-rung threshold helper.
 * No BullMQ, no env, no config — safe to import in tests without any environment.
 */

/**
 * Returns the rungs (as % of ceiling) newly crossed by totalInr that have not already fired.
 * @param totalInr - Total spend in INR for the period.
 * @param ceiling - Daily cost ceiling in INR (from config).
 * @param alreadyFired - Rungs already alerted this period (from DailyCostRollup.alerts_fired).
 * @param rungs - Alert thresholds as percentages. Default [80, 100, 150].
 */
export function computeCrossedRungs(
  totalInr: number,
  ceiling: number,
  alreadyFired: number[],
  rungs: number[] = [80, 100, 150],
): number[] {
  if (ceiling <= 0) return [];
  const pct = (totalInr / ceiling) * 100;
  return rungs.filter((rung) => pct >= rung && !alreadyFired.includes(rung));
}

const ESCALATION_STEP = 100; // re-alert every +100% of ceiling above 150%
const MAX_ESCALATION_RUNGS = 3; // max rungs appended beyond 150 (200, 300, 400)

export function costAlertRungs(alertAtPct: number | undefined, currentPct?: number): number[] {
  const base = alertAtPct ?? 80; // default 80 when config field is absent
  const ladder: number[] = [base, 100, 150];
  if (currentPct !== undefined && currentPct > 150) {
    const topRung = Math.ceil(currentPct / ESCALATION_STEP) * ESCALATION_STEP;
    let added = 0;
    for (let r = 200; r <= topRung && added < MAX_ESCALATION_RUNGS; r += ESCALATION_STEP) {
      ladder.push(r);
      added++;
    }
  }
  return [...new Set(ladder)].sort((a, b) => a - b);
}

/** Give up after this many consecutive send failures for a (day, rung) pair. */
export const MAX_ALERT_ATTEMPTS = 3;

/**
 * True while attempts < max — retry is still warranted.
 * False at/after max — give up and leave the rung claimed.
 */
export function shouldRetryAlert(attempts: number, max: number): boolean {
  if (max <= 1) return false;
  return attempts < max;
}

/**
 * True once cumulative spend for a single provider run has reached the hard
 * cap. Used by discovery providers (gmaps pagination loop
 * checks) to abort early and persist a partial result instead of continuing
 * to spend. `capInr <= 0` disables the cap (unlimited — matches the
 * `ceiling <= 0` convention in computeCrossedRungs above).
 */
export function costCapReached(spentInr: number, capInr: number): boolean {
  if (capInr <= 0) return false;
  return spentInr >= capInr;
}
