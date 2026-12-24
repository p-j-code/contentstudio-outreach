/**
 * Shared Redis connection for BullMQ.
 * Uses ioredis (BullMQ's required client).
 * Single connection shared by all queues + workers in the process.
 *
 * NOTE: BullMQ v5+ does NOT accept an ioredis client that has `keyPrefix` set —
 * it breaks BullMQ's internal Lua scripts. For namespacing on shared Redis,
 * pass `prefix: bullmqPrefix()` to each Queue / Worker constructor instead.
 */

import { Redis } from "ioredis";
import { env } from "../utils/env.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("redis");

let connection: Redis | null = null;
let connectionOverride: Redis | null = null;

/**
 * Test-only seam for code paths that use the shared Redis client directly
 * rather than enqueue(). Integration tests set this before importing runtime
 * modules so a placeholder REDIS_URL can never start an unbounded ioredis
 * reconnect loop. Production never calls it.
 */
export function __setBullmqConnectionForTest(client: Redis | null): void {
  connectionOverride = client;
}

export function bullmqConnection(): Redis {
  if (connectionOverride) return connectionOverride;
  if (connection) return connection;

  const e = env();
  connection = new Redis(e.REDIS_URL, {
    maxRetriesPerRequest: null, // required by BullMQ
    enableReadyCheck: false, // required by BullMQ
    // keyPrefix intentionally NOT set — BullMQ rejects ioredis prefixes.
    // Use bullmqPrefix() on Queue/Worker options when you want namespacing.
  });

  connection.on("connect", () => log.info("BullMQ Redis connected"));
  connection.on("error", (err: Error) =>
    log.error({ err }, "BullMQ Redis error"),
  );
  connection.on("close", () => log.warn("BullMQ Redis disconnected"));

  return connection;
}

/**
 * Returns the BullMQ key prefix derived from REDIS_KEY_PREFIX env var.
 * Strips any trailing ":" because BullMQ adds its own separator.
 *
 * Pass this to Queue / Worker constructors as `prefix: bullmqPrefix()`
 * to isolate this app's keys on a shared Redis instance.
 *
 * On local dev with dedicated Redis, you can ignore it — keys default to `bull:*`.
 */
export function bullmqPrefix(): string {
  return env().REDIS_KEY_PREFIX.replace(/:+$/, "");
}

export async function closeRedis(): Promise<void> {
  if (connection) {
    await connection.quit();
    connection = null;
  }
}
