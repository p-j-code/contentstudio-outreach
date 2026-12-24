/**
 * IST (Asia/Kolkata, UTC+5:30) calendar-boundary helpers.
 *
 * The business day/week boundary for every cap in this repo is IST midnight, not
 * host-local and not UTC. These two functions used to be re-implemented in three
 * places (account-selector.ts's private `startOfDayIST`, discovery.ts's copy with
 * a comment apologising for the duplication, digest.ts's `startOfIstWeek`); they
 * live here now so a boundary fix lands once.
 *
 * Both return a **UTC `Date`** that is the instant of the IST boundary, which is
 * what Mongo comparisons want — never a "shifted" date used as if it were local.
 */

const IST_OFFSET_MS = 5.5 * 3600_000;

/** Midnight IST of the IST day containing `now`, as a UTC Date. */
export function startOfDayIST(now: Date = new Date()): Date {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const istMidnight = new Date(
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()),
  );
  return new Date(istMidnight.getTime() - IST_OFFSET_MS);
}

/**
 * Monday 00:00 IST of the IST week containing `now`, as a UTC Date.
 * Weeks start Monday (ISO), matching the weekly digest's window.
 */
export function startOfWeekIST(now: Date = new Date()): Date {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const dayOfWeek = istNow.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const istMonday = new Date(
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() - daysToMonday),
  );
  return new Date(istMonday.getTime() - IST_OFFSET_MS);
}
