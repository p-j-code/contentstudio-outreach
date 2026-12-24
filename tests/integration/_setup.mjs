/**
 * Integration test bootstrap.
 *
 * Two ways to run integration tests:
 *
 *   1. With your local Mongo (fastest, recommended for repeated runs):
 *        export MONGODB_TEST_URI=mongodb://localhost:27017/acme-test
 *        npx tsc && node tests/integration/run-all.mjs
 *
 *   2. With mongodb-memory-server (slower first time — downloads MongoDB ~150MB):
 *        npx tsc && node tests/integration/run-all.mjs
 *
 * Both flows give you a clean isolated database per test file. The bootstrap
 * drops all collections at start; **never point this at a production URI**.
 *
 * If the in-memory server can't download the MongoDB binary (e.g. corporate
 * proxy blocking fastdl.mongodb.org), set MONGODB_TEST_URI to your local
 * docker-compose Mongo — the bootstrap auto-prefers it.
 */

import mongoose from 'mongoose';

// mongodb-memory-server registers one process 'exit' listener per
// MongoMemoryServer instance. When multiple test files load the bootstrap,
// we exceed Node's default 10-listener warning threshold. Bumping to 30 is
// well above any realistic test count and silences the noise.
process.setMaxListeners(30);

let memoryServerInstance = null;

/**
 * Install process-wide Redis fakes for modules that use the shared ioredis
 * connection directly instead of going through enqueue().  DISABLE_QUEUE=1
 * protects BullMQ producers, but platform-monitor alerts/limits deliberately
 * call Redis themselves and would otherwise wait forever on the placeholder
 * hostname below.
 *
 * Keep this fake deliberately small and deterministic. Individual tests may
 * replace either seam with a richer fake when they need sorted-set/window
 * behaviour.
 */
export async function installTestRedisFakes() {
  const counters = new Map();
  const values = new Map();
  const fake = {
    incr: async (key) => {
      const next = Number(counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    },
    expire: async () => 1,
    pexpire: async () => 1,
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => {
      values.set(key, String(value));
      return 'OK';
    },
    del: async (key) => {
      const existed = values.delete(key) || counters.delete(key);
      return existed ? 1 : 0;
    },
    zremrangebyscore: async () => 0,
    zcard: async () => 0,
    zadd: async () => 1,
  };

  const [
    { __setAlertsRedis },
    { __setPlatformLimitsRedis },
    { __setBullmqConnectionForTest },
  ] = await Promise.all([
    import('../../dist/platform-monitor/alerts.js'),
    import('../../dist/platform-monitor/limits.js'),
    import('../../dist/jobs/connection.js'),
  ]);
  __setBullmqConnectionForTest(fake);
  __setAlertsRedis(fake);
  __setPlatformLimitsRedis(fake);
}

/**
 * Start a Mongo connection. Returns the URI for logging.
 * Idempotent: calling twice in the same process reuses the same connection.
 */
export async function startTestMongo() {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection.client.s.url;
  }

  let uri = process.env.MONGODB_TEST_URI;
  if (uri) {
    if (uri.includes('production') || uri.includes('prod')) {
      throw new Error(
        `Refusing to run tests against URI containing "prod"/"production": ${uri}`,
      );
    }
    console.log(`[test-setup] Using MONGODB_TEST_URI: ${uri}`);
  } else {
    console.log('[test-setup] No MONGODB_TEST_URI set — starting mongodb-memory-server');
    try {
      // A single-node replica set is required to exercise the same transaction
      // semantics used by operator-confirmed Contact relinks. wiredTiger is
      // explicit because transactions are unavailable on ephemeralForTest.
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      memoryServerInstance = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
      });
      uri = memoryServerInstance.getUri();
      console.log(`[test-setup] In-process Mongo at ${uri}`);
    } catch (err) {
      console.error(
        '[test-setup] Failed to start mongodb-memory-server. Set MONGODB_TEST_URI to your local Mongo to bypass.',
      );
      throw err;
    }
  }

  await mongoose.connect(uri, { dbName: `acme-test-${Date.now()}` });
  return uri;
}

/** Drop every collection in the test DB. Run between test files. */
export async function clearTestDb() {
  if (mongoose.connection.readyState !== 1) return;
  const cols = await mongoose.connection.db.collections();
  for (const c of cols) {
    await c.deleteMany({});
  }
}

export async function stopTestMongo() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }
  if (memoryServerInstance) {
    await memoryServerInstance.stop();
    memoryServerInstance = null;
  }
}

// Always set sane env defaults so the under-test code's env() validation
// doesn't reject. These are dummies — they won't be used to connect anywhere
// real because Mongo is the test instance and all queue/Telegram calls are
// either avoided in tests or mocked out per-test.
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
// CRITICAL: short-circuit BullMQ enqueue() so tests don't spin retrying Redis
// at the placeholder URL. The under-test code calls enqueue('enrichment') for
// each new lead created by discovery; with DISABLE_QUEUE=1 the queue module
// logs the call and returns a fake job ID without touching Redis.
// To run integration tests against a real Redis (rare — exercising the worker
// chain end-to-end), unset DISABLE_QUEUE and ensure REDIS_URL points at a
// reachable instance.
process.env.DISABLE_QUEUE ||= '1';
// Integration tests must never hit the live Telegram API (notify() short-circuits
// on this). Set before any module that might call notify() is imported.
process.env.DISABLE_TELEGRAM_SEND ||= '1';
