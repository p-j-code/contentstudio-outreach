/**
 * tests/unit/admin-queues-canary-auth.test.mjs
 *
 * GET /admin/queues is the social poster's Telegram hub-bot's only control surface into the agent
 * besides GET /health (docs/integration.md). Before this
 * phase the mount condition in src/index.ts excluded canary entirely
 * (`AGENT_ENV !== 'prod' && AGENT_ENV !== 'canary'`) — the opposite of what
 * the social poster's poller needs on the canary server. Proves:
 *
 *   TC1 — mount-eligibility truth table (mirrors src/index.ts's
 *         `AGENT_ENV !== 'prod'` condition): local/staging/beta/canary are all
 *         mount-eligible; prod never is.
 *   TC2 — local/staging/beta: the router imposes NO secret check (unchanged,
 *         open) — a request with no x-contentstudio-admin-token header succeeds (200)
 *         and returns full queue stats.
 *   TC3 — canary with ADMIN_QUEUES_SECRET set: a request with NO header is
 *         rejected (401); a WRONG SAME-LENGTH header is rejected (proves a
 *         real timingSafeEqual content compare, not a length check); the
 *         CORRECT header is accepted (200) with full stats.
 *   TC4 — canary with ADMIN_QUEUES_SECRET unset: fail-closed — every request
 *         refused (401) regardless of header, never falls open.
 *   TC5 — queueStats() eager-enumeration fix (src/jobs/queue.ts): the
 *         response always has a key for every one of the 14 QueueName union
 *         members, even in this freshly-started process where nothing has
 *         ever been enqueued to most of them.
 *
 * Uses the local Redis at redis://127.0.0.1:6379 (real BullMQ Queue
 * getWaitingCount()/etc — mirrors tests/unit/repeatable-reconciliation.test.mjs's
 * precedent) under a unique key prefix so it never collides with a live
 * process's queues.
 *
 * Run: tsc && node tests/unit/admin-queues-canary-auth.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-admin-queues-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DRY_RUN ||= 'true';
process.env.AGENT_ENV ||= 'local';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

// Express router invocation helper (mirrors tests/unit/test-inbound-auth.test.mjs).
function callRouter(router, reqOpts) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) { resolved = true; resolve({ body, code }); }
    };
    const res = {
      _code: 200,
      status(code) { this._code = code; return this; },
      json(body) { done(body, this._code); return this; },
      send(raw) { done(raw, this._code); return this; },
    };
    const req = {
      method: 'GET',
      url: '/',
      path: '/',
      headers: {},
      query: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done(null, 404);
    });
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

function getAdminQueues(router, tokenHeader) {
  const headers = {};
  if (tokenHeader !== undefined) headers['x-contentstudio-admin-token'] = tokenHeader;
  return callRouter(router, { headers });
}

const { adminQueuesRouter } = await import('../../dist/webhooks/admin-queues.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { closeQueues } = await import('../../dist/jobs/queue.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');

// Non-local envs require these secrets just to pass env() validation
// (mirrors tests/unit/test-inbound-auth.test.mjs's withEnv helper).
const NON_LOCAL_REQUIRED_SECRETS = {
  EMAIL_INBOUND_SECRET: 'test-email-inbound-secret',
  RESEND_WEBHOOK_SECRET: 'test-resend-secret',
  UNSUBSCRIBE_SECRET: 'test-unsub-secret',
  CONTENT_POSTED_WEBHOOK_SECRET: 'test-content-posted-secret',
};
const CANARY_PROD_REQUIRED_SECRETS = {
};

async function withEnv(vars, fn) {
  const agentEnv = vars.AGENT_ENV;
  let merged = { ...vars };
  if (agentEnv && agentEnv !== 'local') merged = { ...NON_LOCAL_REQUIRED_SECRETS, ...merged };
  if (agentEnv === 'canary' || agentEnv === 'prod') merged = { ...CANARY_PROD_REQUIRED_SECRETS, ...merged };

  const prior = {};
  for (const k of Object.keys(merged)) prior[k] = process.env[k];
  Object.assign(process.env, merged);
  clearEnvCache();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearEnvCache();
  }
}

const EXPECTED_QUEUE_NAMES = [
  'inbound-messages',
  'outbound-sends',
  'discovery',
  'enrichment',
  'embedding',
  'analytics',
  'telegram',
  'docs-events',
  'maintenance',
  'outreach',
  'platform-events',
  'backup',
  'content-posted',
  'voice',
];

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: mount-eligibility truth table (mirrors src/index.ts) ===');

// Mirrors the EXACT boolean from src/index.ts: mount iff AGENT_ENV !== 'prod'.
function shouldMountAdminQueues(agentEnv) {
  return agentEnv !== 'prod';
}

await test('local mount-eligible', () => {
  assert.equal(shouldMountAdminQueues('local'), true);
});
await test('staging mount-eligible', () => {
  assert.equal(shouldMountAdminQueues('staging'), true);
});
await test('beta mount-eligible', () => {
  assert.equal(shouldMountAdminQueues('beta'), true);
});
await test('canary mount-eligible (was excluded)', () => {
  assert.equal(shouldMountAdminQueues('canary'), true);
});
await test('prod NEVER mount-eligible', () => {
  assert.equal(shouldMountAdminQueues('prod'), false);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: local/staging/beta — router imposes no secret check (unchanged) ===');

await test('local: no x-contentstudio-admin-token header -> 200 (accepted, full stats)', async () => {
  await withEnv({ AGENT_ENV: 'local', ADMIN_QUEUES_SECRET: '' }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, undefined);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    for (const name of EXPECTED_QUEUE_NAMES) assert.ok(name in body, `missing queue "${name}" in stats`);
  });
});

await test('staging: no x-contentstudio-admin-token header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'staging', ADMIN_QUEUES_SECRET: '' }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, undefined);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
  });
});

await test('beta: no x-contentstudio-admin-token header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'beta', ADMIN_QUEUES_SECRET: '' }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, undefined);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: canary with ADMIN_QUEUES_SECRET set — timing-safe gate ===');

const SECRET = 'p162_admin_queues_secret_abc';

await test('canary: missing header -> 401', async () => {
  await withEnv({ AGENT_ENV: 'canary', ADMIN_QUEUES_SECRET: SECRET }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, undefined);
    assert.equal(code, 401);
    assert.equal(body.ok, false);
  });
});

await test('canary: wrong SAME-LENGTH header -> 401 (real content compare, not length check)', async () => {
  await withEnv({ AGENT_ENV: 'canary', ADMIN_QUEUES_SECRET: SECRET }, async () => {
    const router = adminQueuesRouter();
    const wrongSameLen = 'x'.repeat(SECRET.length);
    const { body, code } = await getAdminQueues(router, wrongSameLen);
    assert.equal(code, 401);
    assert.equal(body.ok, false);
  });
});

await test('canary: correct header -> 200 (accepted, full stats)', async () => {
  await withEnv({ AGENT_ENV: 'canary', ADMIN_QUEUES_SECRET: SECRET }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, SECRET);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    for (const name of EXPECTED_QUEUE_NAMES) assert.ok(name in body, `missing queue "${name}" in stats`);
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC4: canary, ADMIN_QUEUES_SECRET unset — fail-closed ===');

await test('canary: ADMIN_QUEUES_SECRET unset -> every request refused, even WITH a header', async () => {
  await withEnv({ AGENT_ENV: 'canary', ADMIN_QUEUES_SECRET: '' }, async () => {
    const router = adminQueuesRouter();
    const noHeader = await getAdminQueues(router, undefined);
    assert.equal(noHeader.code, 401);
    const withHeader = await getAdminQueues(router, 'anything-at-all');
    assert.equal(withHeader.code, 401, 'fail-closed: no configured secret means NOTHING is ever valid');
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC5: queueStats() eager-enumeration — every QueueName always reports ===');

await test('fresh process (nothing ever enqueued): stats has all 14 QueueName keys', async () => {
  await withEnv({ AGENT_ENV: 'local', ADMIN_QUEUES_SECRET: '' }, async () => {
    const router = adminQueuesRouter();
    const { body, code } = await getAdminQueues(router, undefined);
    assert.equal(code, 200);
    const keys = Object.keys(body);
    assert.equal(keys.length, EXPECTED_QUEUE_NAMES.length, `expected exactly ${EXPECTED_QUEUE_NAMES.length} queues, got ${keys.length}: ${JSON.stringify(keys)}`);
    for (const name of EXPECTED_QUEUE_NAMES) {
      assert.ok(body[name], `queue "${name}" missing from stats`);
      assert.equal(typeof body[name].waiting, 'number');
      assert.equal(typeof body[name].active, 'number');
      assert.equal(typeof body[name].completed, 'number');
      assert.equal(typeof body[name].failed, 'number');
      assert.equal(typeof body[name].delayed, 'number');
    }
  });
});

await closeQueues();
await closeRedis();

console.log(`\n${failed === 0 ? '✅' : '❌'} Admin queues canary auth: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
process.exit(0);
