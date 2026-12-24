/**
 * Environment schema checks: what each AGENT_ENV requires, and safe defaults.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

// Minimal object that satisfies ALL required fields for AGENT_ENV=prod.
// Used as the base for all env parse tests — subtract fields to test failure.
function validProdEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    AGENT_ENV: 'prod',
    MONGODB_URI: 'mongodb://localhost:27017/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'token123',
    // Required in all non-local envs :
    EMAIL_INBOUND_SECRET: 'email-secret',
    RESEND_WEBHOOK_SECRET: 'resend-secret',
    UNSUBSCRIBE_SECRET: 'unsubscribe-secret',
    CONTENT_POSTED_WEBHOOK_SECRET: 'content-posted-secret',
    // Required in canary/prod :
    RAZORPAY_WEBHOOK_SECRET: 'test-razorpay-webhook-secret',
    ...overrides,
  };
}

test('A: prod env with all required vars set passes EnvSchema.safeParse', async () => {
  const { EnvSchema } = await import('../../dist/utils/env.js');

  const result = EnvSchema.safeParse(validProdEnv());
  assert.equal(result.success, true, `Expected success, got: ${JSON.stringify(result.error?.flatten())}`);
});

test('B: canary env with all required vars set passes EnvSchema.safeParse', async () => {
  const { EnvSchema } = await import('../../dist/utils/env.js');

  const result = EnvSchema.safeParse(validProdEnv({ AGENT_ENV: 'canary' }));
  assert.equal(result.success, true, `Expected success, got: ${JSON.stringify(result.error?.flatten())}`);
});

test('C: minimal local env passes EnvSchema.safeParse', async () => {
  const { EnvSchema } = await import('../../dist/utils/env.js');

  const localEnv = {
    NODE_ENV: 'development',
    AGENT_ENV: 'local',
    MONGODB_URI: 'mongodb://localhost:27017/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'token123',
    // Deliberately absent: EMAIL_INBOUND_SECRET, RESEND_WEBHOOK_SECRET (not required in local)
  };

  const result = EnvSchema.safeParse(localEnv);
  assert.equal(result.success, true, `Expected success for local, got: ${JSON.stringify(result.error?.flatten())}`);
});

test('D: staging env with its required secrets passes EnvSchema.safeParse', async () => {
  const { EnvSchema } = await import('../../dist/utils/env.js');

  const stagingEnv = {
    NODE_ENV: 'production',
    AGENT_ENV: 'staging',
    MONGODB_URI: 'mongodb://localhost:27017/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'token123',
    EMAIL_INBOUND_SECRET: 'email-secret',
    RESEND_WEBHOOK_SECRET: 'resend-secret',
    UNSUBSCRIBE_SECRET: 'unsubscribe-secret',
    CONTENT_POSTED_WEBHOOK_SECRET: 'content-posted-secret',
  };

  const result = EnvSchema.safeParse(stagingEnv);
  assert.equal(result.success, true, `Expected success for staging, got: ${JSON.stringify(result.error?.flatten())}`);
});

test('E: mock mode and dry run are the defaults', async () => {
  const { EnvSchema } = await import('../../dist/utils/env.js');
  const base = {
    AGENT_ENV: 'local',
    MONGODB_URI: 'mongodb://localhost:27017/test',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'token123',
  };

  const unset = EnvSchema.parse(base);
  assert.equal(unset.AI_PROVIDER_MODE, 'mock');
  assert.equal(unset.DRY_RUN, true);

  // Only the exact text "false" turns dry run off.
  for (const value of ['', 'true', 'TRUE', '0', 'no', 'flase']) {
    assert.equal(EnvSchema.parse({ ...base, DRY_RUN: value }).DRY_RUN, true, `DRY_RUN=${JSON.stringify(value)}`);
  }
  for (const value of ['false', 'FALSE', ' false ']) {
    assert.equal(EnvSchema.parse({ ...base, DRY_RUN: value }).DRY_RUN, false, `DRY_RUN=${JSON.stringify(value)}`);
  }
});
