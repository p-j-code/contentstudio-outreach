/**
 * Instagram DM sliding-window rate limiter.
 *
 * Meta enforces a hard cap of **200 automated DMs/hour per IG account** (cut
 * from 5,000 in October 2024 — a 96% reduction). After 200 sends in a rolling
 * 60-minute window, the Graph API responds with error `4` / `2018028`
 * ("Application request limit reached"). The error is NOT permanent — back
 * off and retry — but we don't want to discover the limit by tripping it,
 * because a tripped limit affects all sends from that account for the next
 * hour.
 *
 * This module enforces a self-throttle BELOW Meta's cap (default 180/hr; tune
 * via `outreach.instagram.rate_limit_per_hour` in agent.yaml, never above 200).
 *
 * Storage: Redis sorted set, one per IG account.
 *   Key:    {prefix}ig_rate:{account_id}
 *   Score:  timestamp (ms)
 *   Member: a unique-enough nonce (timestamp + random suffix so concurrent
 *           sends in the same millisecond don't collide on member uniqueness,
 *           which would silently merge entries and undercount).
 *
 * On each check:
 *   1. ZREMRANGEBYSCORE — drop entries older than now − window
 *   2. ZCARD — count remaining (= sends in the last hour)
 *   3. If count < capacity → ZADD this send → return ok
 *   4. Else → ZRANGE 0 0 WITHSCORES (oldest entry) → compute retry_after
 *
 * Two Redis round-trips on the happy path (ZREMRANGEBYSCORE + ZADD; the
 * ZADD's return value tells us the new cardinality via the count param).
 * Three on the rejected path (need ZRANGE for retry hint).
 *
 * Concurrency: Redis primitives are atomic per command, but the "check then
 * add" sequence is not. Two concurrent senders at count=199 can both observe
 * count=199 and both ZADD → count=201. That's a one-over-cap miss in the
 * worst case, which is fine: the headroom config (180 vs 200) absorbs it.
 *
 * Idempotency: this is consumption-only. If the actual Graph API call fails,
 * the quota has already been spent. That's deliberate — retrying a failed
 * send would otherwise double-spend the quota. The docs flag this as
 * a known design choice.
 */

import type { Redis } from 'ioredis';
import { bullmqConnection } from '../jobs/connection.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('ig-rate-limiter');

const WINDOW_MS = 60 * 60 * 1000;          // 1 hour
const META_HARD_CEILING = 200;             // Meta's 2026 cap, do not exceed
const DEFAULT_CAPACITY = 180;              // headroom below the hard ceiling

export interface RateCheckResult {
  ok: boolean;
  /** Count after this send was admitted (or attempted). Useful for `/cost` style dashboards. */
  count?: number;
  /** Milliseconds until the oldest in-window entry ages out. Only set when ok=false. */
  retry_after_ms?: number;
}

// ============================================================
// Test seam — override the Redis client in unit tests.
// ============================================================
let redisOverride: Redis | null = null;
export function __setIgRateLimiterRedis(client: Redis | null): void {
  redisOverride = client;
}

function getRedis(): Redis {
  return redisOverride ?? bullmqConnection();
}

function keyFor(accountId: string): string {
  // Manual prefix because the shared bullmqConnection() does not apply a
  // keyPrefix (BullMQ rejects ioredis clients that have one). We still want
  // namespacing when this app shares a Redis instance with other services.
  const prefix = env().REDIS_KEY_PREFIX;
  return `${prefix}ig_rate:${accountId}`;
}

/** Hard-cap-aware capacity from config. Never returns >200, never <1. */
export function configuredCapacity(): number {
  const raw = config().agent.outreach?.instagram?.rate_limit_per_hour;
  const v = typeof raw === 'number' && raw > 0 ? raw : DEFAULT_CAPACITY;
  return Math.min(META_HARD_CEILING, Math.max(1, Math.floor(v)));
}

/**
 * Check the IG send quota for `accountId` and, if room remains, atomically
 * consume one slot. Returns `{ ok: true }` on success, or
 * `{ ok: false, retry_after_ms }` if the window is full.
 *
 * The `now` parameter is for tests; production callers omit it.
 */
export async function checkAndConsumeIgQuota(
  accountId: string,
  now: number = Date.now(),
): Promise<RateCheckResult> {
  if (!accountId) {
    // Defensive — shouldn't happen, but if it does, fail closed so we don't
    // hammer the API with un-attributable sends.
    log.warn('checkAndConsumeIgQuota called with empty accountId');
    return { ok: false, retry_after_ms: WINDOW_MS };
  }
  const redis = getRedis();
  const key = keyFor(accountId);
  const capacity = configuredCapacity();
  const windowStart = now - WINDOW_MS;

  try {
    const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;
    // Prune + count + admission happen in one Redis script. No pair of workers
    // can both observe capacity-1 and over-admit the account.
    const raw = await redis.eval(
      `
        redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])
        local count = redis.call('ZCARD', KEYS[1])
        if count >= tonumber(ARGV[2]) then
          local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
          local score = tonumber(oldest[2]) or tonumber(ARGV[1])
          return {0, count, score}
        end
        redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
        redis.call('PEXPIRE', KEYS[1], ARGV[5])
        return {1, count + 1, 0}
      `,
      1,
      key,
      String(windowStart),
      String(capacity),
      String(now),
      member,
      String(WINDOW_MS * 2),
    ) as [number, number, number];
    const admitted = Number(raw[0]) === 1;
    const count = Number(raw[1]);
    if (!admitted) {
      const oldestScore = Number(raw[2]) || windowStart;
      const retryAfter = Math.max(1000, oldestScore + WINDOW_MS - now);
      log.warn({ accountId, count, capacity, retry_after_ms: retryAfter }, 'IG quota exhausted');
      return { ok: false, retry_after_ms: retryAfter };
    }
    return { ok: true, count };
  } catch (err) {
    // If Redis is down we have a choice: fail OPEN (let the send through and risk
    // Meta tripping us) or fail CLOSED (refuse the send). We fail CLOSED: an
    // unavailable local limiter must not let a burst trip the provider-wide Meta
    // cap, which would degrade every sender on the account, not just this one.
    //
    // The caller sees a normal quota denial with a retry_after_ms, so the send is
    // deferred and retried rather than lost. Trade-off to know: with Redis down,
    // IG sending stops entirely until it returns.
    log.error({ accountId, err: (err as Error).message }, 'IG rate-limit check threw — failing closed');
    return { ok: false, retry_after_ms: WINDOW_MS };
  }
}

/** Inspect current usage without consuming. Useful for status commands. */
export async function getIgQuotaUsage(
  accountId: string,
  now: number = Date.now(),
): Promise<{ count: number; capacity: number; window_ms: number }> {
  const redis = getRedis();
  const key = keyFor(accountId);
  const capacity = configuredCapacity();
  try {
    await redis.zremrangebyscore(key, 0, now - WINDOW_MS);
    const count = await redis.zcard(key);
    return { count, capacity, window_ms: WINDOW_MS };
  } catch (err) {
    log.warn({ accountId, err: (err as Error).message }, 'getIgQuotaUsage failed');
    return { count: 0, capacity, window_ms: WINDOW_MS };
  }
}

/** Reset usage for an account. Only for tests / operator intervention. */
export async function resetIgQuota(accountId: string): Promise<void> {
  const redis = getRedis();
  await redis.del(keyFor(accountId));
}

// ============================================================
// Pure-function sliding-window math — exposed for the unit test.
// Reimplemented in tests/unit/instagram-rate-limiter.test.mjs to pin the formula
// independent of Redis behavior.
// ============================================================
export interface PureSlidingWindowInput {
  timestamps: number[];   // sorted ascending; entries currently in the set
  now: number;
  capacity: number;
  window_ms?: number;     // default 1h
}

/** Pure decision logic, no Redis. Returns the same shape as checkAndConsumeIgQuota. */
export function decideSlidingWindow(input: PureSlidingWindowInput): RateCheckResult {
  const windowMs = input.window_ms ?? WINDOW_MS;
  const windowStart = input.now - windowMs;
  const live = input.timestamps.filter((t) => t > windowStart);
  if (live.length >= input.capacity) {
    const oldest = live[0] ?? windowStart;
    return { ok: false, retry_after_ms: Math.max(1000, oldest + windowMs - input.now) };
  }
  return { ok: true, count: live.length + 1 };
}

// Re-export constants for tests + dashboards.
export const IG_WINDOW_MS = WINDOW_MS;
export const IG_META_HARD_CEILING = META_HARD_CEILING;
