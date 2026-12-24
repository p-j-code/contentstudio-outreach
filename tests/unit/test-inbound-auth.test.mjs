/**
 * tests/unit/test-inbound-auth.test.mjs 
 *
 * POST /webhook/test-inbound is a live simulate-inbound endpoint — anyone who
 * finds the URL can inject a fake lead/conversation. Proves:
 *
 *   TC1 — Mount-eligibility truth table (src/index.ts's mount condition, mirrored
 *         inline): local/staging always mount-eligible regardless of secret;
 *         beta/canary only mount-eligible when TEST_INBOUND_SECRET is set; prod
 *         is NEVER mount-eligible.
 *   TC2 — local/staging: the router itself imposes NO secret check (behavior
 *         unchanged) — a request with no header at all succeeds.
 *   TC3 — beta/canary with TEST_INBOUND_SECRET set: a request with NO header is
 *         rejected (403); a WRONG SAME-LENGTH header is rejected (proves a real
 *         timingSafeEqual content compare, not a length check); the CORRECT
 *         header is accepted.
 *   TC4 — beta/canary with TEST_INBOUND_SECRET unset (defense-in-depth backstop:
 *         even if something mounted the router anyway, it still fail-closes):
 *         every request is rejected regardless of header.
 *   TC5 — prod: hard-blocked regardless of header (pre-existing behavior, proven
 *         unchanged).
 *
 * Run: tsc && node tests/unit/test-inbound-auth.test.mjs
 */

import '../helpers/env-preamble.mjs';

import assert from 'node:assert/strict';

process.env.DISABLE_QUEUE ||= '1';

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

// Express router invocation helper (mirrors tests/unit/voice-webhook-idempotency.test.mjs).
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
      method: 'POST',
      url: '/',
      path: '/',
      headers: {},
      query: {},
      header(name) { return this.headers[name.toLowerCase()]; },
      body: { from: '+910000010149', body: 'kitne ka hai bhai', channel: 'whatsapp' },
      ...reqOpts,
    };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done(null, 404);
    });
    setTimeout(() => { if (!resolved) reject(new Error('Router handler timed out after 8s')); }, 8000);
  });
}

function postTestInbound(router, secretHeader) {
  const headers = {};
  if (secretHeader !== undefined) headers['x-test-inbound-secret'] = secretHeader;
  return callRouter(router, { headers });
}

const { testInboundRouter } = await import('../../dist/webhooks/test-inbound.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: mount-eligibility truth table (mirrors src/index.ts) ===');

// Mirrors the EXACT boolean from src/index.ts: mount iff AGENT_ENV !== 'prod'
// AND (local/staging OR TEST_INBOUND_SECRET set).
function shouldMountTestInbound(agentEnv, secretConfigured) {
  const localOrStaging = agentEnv === 'local' || agentEnv === 'staging';
  return agentEnv !== 'prod' && (localOrStaging || !!secretConfigured);
}

await test('local always mount-eligible, no secret', () => {
  assert.equal(shouldMountTestInbound('local', false), true);
});
await test('staging always mount-eligible, no secret', () => {
  assert.equal(shouldMountTestInbound('staging', false), true);
});
await test('beta mount-eligible ONLY when secret configured (unset -> false)', () => {
  assert.equal(shouldMountTestInbound('beta', false), false);
});
await test('beta mount-eligible when secret configured', () => {
  assert.equal(shouldMountTestInbound('beta', true), true);
});
await test('canary mount-eligible ONLY when secret configured (unset -> false)', () => {
  assert.equal(shouldMountTestInbound('canary', false), false);
});
await test('canary mount-eligible when secret configured', () => {
  assert.equal(shouldMountTestInbound('canary', true), true);
});
await test('prod NEVER mount-eligible, even with secret configured', () => {
  assert.equal(shouldMountTestInbound('prod', true), false);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: local/staging — router imposes no secret check (unchanged) ===');

// Env superRefine requires these in every non-local env (see src/utils/env.ts);
// canary/prod require more. Mirrors tests/unit/migrate-add-brand.test.mjs Section 13's staging
// setup, extended to cover beta/canary/prod too.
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

await test('local: no x-test-inbound-secret header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'local', TEST_INBOUND_SECRET: '' }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, undefined);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
  });
});

await test('staging: no x-test-inbound-secret header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'staging', TEST_INBOUND_SECRET: '' }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, undefined);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: beta/canary with TEST_INBOUND_SECRET set — timing-safe gate ===');

const SECRET = 'p7b_test_inbound_secret_abc';

await test('beta: missing header -> 403', async () => {
  await withEnv({ AGENT_ENV: 'beta', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, undefined);
    assert.equal(code, 403);
    assert.equal(body.ok, false);
  });
});

await test('beta: wrong SAME-LENGTH header -> 403 (real content compare, not length check)', async () => {
  await withEnv({ AGENT_ENV: 'beta', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const wrongSameLen = 'x'.repeat(SECRET.length);
    const { body, code } = await postTestInbound(router, wrongSameLen);
    assert.equal(code, 403);
    assert.equal(body.ok, false);
  });
});

await test('beta: correct header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'beta', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, SECRET);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
  });
});

await test('canary: missing header -> 403', async () => {
  await withEnv({ AGENT_ENV: 'canary', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, undefined);
    assert.equal(code, 403);
    assert.equal(body.ok, false);
  });
});

await test('canary: correct header -> 200 (accepted)', async () => {
  await withEnv({ AGENT_ENV: 'canary', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, SECRET);
    assert.equal(code, 200, `expected 200, got ${code}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC4: defense-in-depth — router fail-closes even without index.ts gating ===');

await test('beta: TEST_INBOUND_SECRET unset -> every request refused, even WITH a header', async () => {
  await withEnv({ AGENT_ENV: 'beta', TEST_INBOUND_SECRET: '' }, async () => {
    const router = testInboundRouter();
    const noHeader = await postTestInbound(router, undefined);
    assert.equal(noHeader.code, 403);
    const withHeader = await postTestInbound(router, 'anything-at-all');
    assert.equal(withHeader.code, 403, 'fail-closed: no configured secret means NOTHING is ever valid');
  });
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC5: prod — hard-blocked regardless of header (pre-existing behavior) ===');

await test('prod: correct header still refused (prod hard guard fires first)', async () => {
  await withEnv({ AGENT_ENV: 'prod', TEST_INBOUND_SECRET: SECRET }, async () => {
    const router = testInboundRouter();
    const { body, code } = await postTestInbound(router, SECRET);
    assert.equal(code, 403);
    assert.equal(body.error, 'test webhook disabled in prod');
  });
});

console.log(`\n${failed === 0 ? '✅' : '❌'} test-inbound auth: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
