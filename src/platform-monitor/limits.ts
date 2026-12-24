/**
 * WhatsApp send-volume + window tracking in Redis.
 *
 * Two concerns, both backed by the shared bullmqConnection() ioredis client
 * (no keyPrefix; we namespace manually with REDIS_KEY_PREFIX) — mirroring
 * src/channels/instagram-rate-limiter.ts:
 *
 *  1. Rolling 24h business-initiated send count per phone_number_id, as a
 *     sorted set scored by timestamp. canSend() compares the live count to the
 *     tier limit (minus a configured buffer) to decide deny/allow.
 *
 *  2. The 24h customer-service window per recipient: the timestamp of the last
 *     inbound message from that recipient. Free-form (non-template) sends are
 *     only legal while this is < 24h old. We record it from the inbound webhook
 *     path's sibling (the platform monitor doesn't touch inbound), but expose a
 *     setter so the orchestrator/webhook can stamp it cheaply.
 *
 * Failure mode: if Redis is unavailable we FAIL OPEN on the tier counter (the
 * Meta API is the authoritative throttle; losing Redis shouldn't lose the
 * channel) but FAIL CLOSED on the window read for freeform (sending outside the
 * window gets the number flagged — the expensive mistake). Both log loudly.
 */

import type { Redis } from 'ioredis';
import { bullmqConnection } from '../jobs/connection.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('platform-monitor:limits');

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

// Test seam — override the Redis client in unit tests.
let redisOverride: Redis | null = null;
export function __setPlatformLimitsRedis(client: Redis | null): void {
  redisOverride = client;
}
function getRedis(): Redis {
  return redisOverride ?? bullmqConnection();
}

function tierKey(phoneNumberId: string): string {
  return `${env().REDIS_KEY_PREFIX}wa_send24h:${phoneNumberId}`;
}
function windowKey(recipient: string): string {
  return `${env().REDIS_KEY_PREFIX}wa_window:${recipient}`;
}

// ============================================================
// Rolling 24h business-initiated send count
// ============================================================

/** Read the live 24h count without consuming. Fails open (returns 0) on error. */
export async function get24hSendCount(
  phoneNumberId: string,
  now: number = Date.now(),
): Promise<number> {
  const redis = getRedis();
  const key = tierKey(phoneNumberId);
  try {
    await redis.zremrangebyscore(key, 0, now - WINDOW_24H_MS);
    return await redis.zcard(key);
  } catch (err) {
    log.error({ phoneNumberId, err: (err as Error).message }, '24h count read failed — failing open (0)');
    return 0;
  }
}

/** Record one business-initiated send. Best-effort; a miss only undercounts. */
export async function record24hSend(
  phoneNumberId: string,
  now: number = Date.now(),
): Promise<void> {
  const redis = getRedis();
  const key = tierKey(phoneNumberId);
  try {
    const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;
    await redis.zadd(key, now, member);
    await redis.pexpire(key, WINDOW_24H_MS * 2);
  } catch (err) {
    log.warn({ phoneNumberId, err: (err as Error).message }, 'record24hSend failed (non-fatal)');
  }
}

/** Operator/test reset. */
export async function reset24hSendCount(phoneNumberId: string): Promise<void> {
  await getRedis().del(tierKey(phoneNumberId));
}

// ============================================================
// 24h customer-service window (freeform legality)
// ============================================================

/** Stamp the last-inbound time for a recipient (called from the inbound path). */
export async function recordInboundWindow(
  recipient: string,
  at: number = Date.now(),
): Promise<void> {
  const redis = getRedis();
  try {
    // Store the ms timestamp; expire after the window so a stale key auto-closes.
    await redis.set(windowKey(recipient), String(at), 'PX', WINDOW_24H_MS);
  } catch (err) {
    log.warn({ recipient, err: (err as Error).message }, 'recordInboundWindow failed (non-fatal)');
  }
}

/**
 * Is the 24h customer-service window open for this recipient? Fails CLOSED
 * (returns false) on Redis error — sending freeform outside the window is the
 * mistake that flags the number.
 */
export async function isWindowOpen(
  recipient: string,
  now: number = Date.now(),
): Promise<boolean> {
  const redis = getRedis();
  try {
    const raw = await redis.get(windowKey(recipient));
    if (!raw) return false;
    const last = Number(raw);
    if (!Number.isFinite(last)) return false;
    return now - last < WINDOW_24H_MS;
  } catch (err) {
    log.error({ recipient, err: (err as Error).message }, 'isWindowOpen read failed — failing closed');
    return false;
  }
}

export const WA_WINDOW_24H_MS = WINDOW_24H_MS;
