/**
 * Integration: graceful degradation. When local platform-state says a cold
 * WhatsApp send would be refused (template PAUSED), the channel-selector skips
 * WhatsApp and falls to the next channel (email) — no throw, no failed send.
 * With the monitor disabled the same lead selects WhatsApp, proving the skip is
 * the monitor's doing and the behavior is fully additive.
 */
process.env.WHATSAPP_OFFICIAL_PHONE_NUMBER_ID ||= 'PN_TEST';

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: graceful WhatsApp degradation ===\n');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { config } = await import('../../dist/config/loader.js');
const { upsertTemplate } = await import('../../dist/platform-monitor/store.js');
const { __setPlatformLimitsRedis } = await import('../../dist/platform-monitor/limits.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { Lead } = await import('../../dist/db/models/lead.js');

// Fake Redis so canSend's tier counter / window reads never touch real Redis.
__setPlatformLimitsRedis({
  zremrangebyscore: async () => 0,
  zcard: async () => 0,
  zadd: async () => 1,
  pexpire: async () => 1,
  del: async () => 1,
  get: async () => null,
  set: async () => 'OK',
});

// The 'direct_ask' angle maps to template demo_demo_ask_v1 (see agent.yaml).
// Seed it PAUSED so the cold WhatsApp path is denied.
await upsertTemplate({ name: 'demo_demo_ask_v1', language: 'en', status: 'PAUSED' }, new Date(), 'reconcile');

const lead = await Lead.create({
  source: 'mock',
  business_name: 'Degrade Co',
  pipeline_stage: 'cold',
  deal_weight: 10,
  tier: 'B',
  channels: { whatsapp: { number: '+910000014959' }, email: { address: 'lead@example.com' } },
});

const selectArgs = {
  lead,
  priority: ['whatsapp', 'email'],
  used: [],
  liveAdapters: ['whatsapp', 'email'],
  whatsappAngle: 'direct_ask',
};

// ---- monitor ON: WhatsApp denied (PAUSED template) → degrade to email ----
config().agent.platform_monitor = { enabled: true, shadow_in_nonprod: true, pause_quality_threshold: 'RED', tier_cap_buffer_pct: 90 };
const degraded = await selectOutreachChannel(selectArgs);
assert.ok(degraded, 'a channel should still be selected (not null)');
assert.equal(degraded.channel, 'email', 'denied WhatsApp degrades to email');
console.log('  ✓ PAUSED template → WhatsApp skipped, email selected (no throw)');

// ---- monitor OFF: same lead selects WhatsApp (additive — no gating) ----
config().agent.platform_monitor = { enabled: false };
const normal = await selectOutreachChannel(selectArgs);
assert.equal(normal.channel, 'whatsapp', 'with monitor disabled, WhatsApp is selected as before');
console.log('  ✓ monitor disabled → WhatsApp selected (behavior unchanged)');

console.log('\n✅ graceful degradation integration passed\n');
