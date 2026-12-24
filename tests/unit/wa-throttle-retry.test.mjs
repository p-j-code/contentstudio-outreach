/**
 * WhatsApp adapter throttle mapping.
 *
 * Meta/WhatsApp Cloud API throttle codes (generic Graph app-level limit `4`,
 * WhatsApp-specific message-rate-limit `130429`) were previously falling
 * through to a generic non-retryable-or-not classification via
 * isPermanentWaError(), same as instagram-adapter.ts's pre-fix behavior.
 * Mirrors instagram-adapter.ts:156's rate_limited mapping so a throttled send
 * retries via BullMQ backoff instead of dying as a permanent failure.
 *
 * Requires AGENT_ENV='prod' to reach the real send path — WhatsAppAdapter.send()
 * self-shadows (returns ok:true, no network call) in any non-prod env.
 *
 * Run: tsc && node tests/unit/wa-throttle-retry.test.mjs
 */

import assert from 'node:assert/strict';
import { randomMobile } from '../helpers/phone.mjs';

// Env stubs BEFORE importing modules that call env() — mirrors
// tests/unit/instagram-adapter.test.mjs's Section-3 prod-mode placeholder block.
process.env.MONGODB_URI ??= 'mongodb://stub/';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AGENT_ENV = 'prod';
process.env.AI_PROVIDER_MODE ??= 'mock';
process.env.DISABLE_QUEUE = '1';
// `||=`, NOT `??=`: tests/helpers/env-guard.cjs blanks every real outbound credential to
// the EMPTY STRING, and `??=` only assigns on null/undefined — so `??=` left
// these '' and the prod-env flip below failed validation. `||=` replaces '' too; a real .env value still wins.
process.env.EMAIL_INBOUND_SECRET ??= 'placeholder-email-secret';
process.env.RESEND_WEBHOOK_SECRET ??= 'placeholder-resend-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ??= 'placeholder-content-posted-secret';
process.env.UNSUBSCRIBE_SECRET ??= 'placeholder-unsubscribe-secret';
process.env.WHATSAPP_ACCESS_TOKEN ||= 'placeholder-wa-token';  // guard-blanked to '' — see above
process.env.WHATSAPP_OFFICIAL_PHONE_NUMBER_ID ??= '910000000001';

const { WhatsAppAdapter, __setWhatsAppFetch } = await import('../../dist/channels/whatsapp-adapter.js');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    if (err.stack) console.error(`     ${err.stack.split('\n').slice(1, 3).join('\n     ')}`);
    failed++;
  }
}

function makeFetch(handler) {
  return async (...args) => handler(...args);
}

const baseMsg = {
  to: `91${randomMobile()}`,
  body: 'Hi',
  account_id: '',
  metadata: { lead_id: 'l1', draft_id: 'd1' },
};

await test('WA error code 4 (generic Graph throttle) -> rate_limited:true', async () => {
  __setWhatsAppFetch(
    makeFetch(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { code: 4, message: 'Application request limit reached' } }),
    })),
  );
  const adapter = new WhatsAppAdapter();
  const r = await adapter.send(baseMsg);
  assert.equal(r.ok, false);
  assert.equal(r.rate_limited, true, `got ${JSON.stringify(r)}`);
});

await test('WA error code 130429 (Cloud API rate limit) -> rate_limited:true', async () => {
  __setWhatsAppFetch(
    makeFetch(async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { code: 130429, message: 'Rate limit hit' } }),
    })),
  );
  const adapter = new WhatsAppAdapter();
  const r = await adapter.send(baseMsg);
  assert.equal(r.ok, false);
  assert.equal(r.rate_limited, true, `got ${JSON.stringify(r)}`);
});

await test('WA error code 190 (permanent, invalid OAuth token) -> rate_limited:false, NOT swallowed by the throttle branch', async () => {
  __setWhatsAppFetch(
    makeFetch(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 190, message: 'Invalid OAuth access token' } }),
    })),
  );
  const adapter = new WhatsAppAdapter();
  const r = await adapter.send(baseMsg);
  assert.equal(r.ok, false);
  // Assert the INTENT — a permanent error must not be re-driven — rather than one
  // specific marker field. The adapter now signals retryability positively
  // (`retryable: true` on a non-permanent 5xx) instead of negatively
  // (`rate_limited: false` on a permanent one), so `rate_limited` is simply
  // absent here. Both encodings are equivalent to the only consumer
  // (orchestrator.ts: `sendResult.rate_limited || sendResult.retryable`), and
  // pinning the old field made this fail on a behaviour-preserving refactor.
  assert.ok(
    !r.rate_limited && !r.retryable,
    `got ${JSON.stringify(r)} — a permanent error must be neither rate_limited nor retryable`,
  );
});

__setWhatsAppFetch(fetch);

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
