/**
 * tests/unit/email-warm-cold-split.test.mjs
 * EMAIL_FROM_WARM/EMAIL_FROM_COLD from-address split.
 *
 * EMAIL_FROM_WARM has existed as an env var since before this phase but was
 * never read (email-adapter.ts:128's TODO — every send used EMAIL_FROM_COLD).
 * This file proves the new outreach.email.warm_from_split_enabled gate:
 *
 *   TC1 — default config (flag unset) → EMAIL_FROM_COLD always, no Conversation
 *         lookup at all (byte-identical to pre-phase behavior)
 *   TC2 — flag enabled + conversation has replied (total_inbound > 0) → EMAIL_FROM_WARM
 *   TC3 — flag enabled + conversation has NOT replied (total_inbound === 0) → EMAIL_FROM_COLD
 *   TC4 — flag enabled + no conversation_id supplied → EMAIL_FROM_COLD (safe fallback)
 *   TC6 — (acceptance fix) resend.emails.send()'s `tags` field is gated behind
 *         the SAME flag — a default-config send carries no tags at all
 *
 * Run:
 *   tsc && AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-warm-cold-split.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI            ??= 'mongodb://localhost:27017/test-email-warm-cold-split';
process.env.REDIS_URL              ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN     ??= 'test-token';
process.env.AI_PROVIDER_MODE        = 'mock';
process.env.AGENT_ENV               = 'local';
process.env.DISABLE_QUEUE           = '1';
process.env.DISABLE_TELEGRAM_SEND  ??= '1';
process.env.EMAIL_FROM_COLD        ??= 'hello@outreach.acme.example';
process.env.EMAIL_FROM_WARM        ??= 'founder@outreach.acme.example';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    if (process.env.VERBOSE) console.error(err.stack);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { resolveFromAddress } = await import('../../dist/channels/email-adapter.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { config } = await import('../../dist/config/loader.js');

const BRAND = 'acme';

async function makeConversation(totalInbound) {
  const lead = await Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: 'Warm Cold Split Test Shop',
    pipeline_stage: 'touched',
    channels: { email: { address: `wc-${totalInbound}-${Date.now()}@smoke.test` } },
  });
  const conv = await Conversation.create({
    lead_id: lead._id,
    brand: BRAND,
    channel: 'email',
    started_at: new Date(),
    last_activity_at: new Date(),
    total_inbound: totalInbound,
  });
  return conv;
}

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — default config: flag OFF, cold-only, no DB lookup at all
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — Default config: warm_from_split_enabled is unset → cold-only, byte-identical to pre-phase');

await test('TC1a: warm_from_split_enabled defaults to false (off) in the base agent config', async () => {
  assert.equal(config().agent.outreach?.email?.warm_from_split_enabled ?? false, false);
});

await test('TC1b: flag OFF + a conversation that HAS replied → still EMAIL_FROM_COLD', async () => {
  const conv = await makeConversation(3); // would be "warm" if the split were on
  const from = await resolveFromAddress(BRAND, String(conv._id));
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

await test('TC1c: flag OFF + a malformed conversation_id never touches the DB (no CastError thrown)', async () => {
  // If resolveFromAddress attempted a Conversation.findById with this value while
  // the flag is off, Mongoose would throw a CastError — proving the short-circuit
  // is a true no-op, not just a value that happens to net out to COLD anyway.
  const from = await resolveFromAddress(BRAND, 'not-a-valid-object-id');
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

await test('TC1d: flag OFF + no conversation_id at all → EMAIL_FROM_COLD', async () => {
  const from = await resolveFromAddress(BRAND, undefined);
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2/TC3/TC4 — flag enabled: warm/cold resolved off Conversation.total_inbound
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2-4 — warm_from_split_enabled:true resolves the from-address off Conversation.total_inbound');

config().__setAgentOverrideForTest({ outreach: { email: { warm_from_split_enabled: true } } });

await test('TC2: flag ON + conversation HAS replied (total_inbound>0) → EMAIL_FROM_WARM', async () => {
  const conv = await makeConversation(2);
  const from = await resolveFromAddress(BRAND, String(conv._id));
  assert.equal(from, process.env.EMAIL_FROM_WARM);
});

await test('TC3: flag ON + conversation has NOT replied (total_inbound===0) → EMAIL_FROM_COLD', async () => {
  const conv = await makeConversation(0);
  const from = await resolveFromAddress(BRAND, String(conv._id));
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

await test('TC4: flag ON + no conversation_id supplied → safe fallback to EMAIL_FROM_COLD', async () => {
  const from = await resolveFromAddress(BRAND, undefined);
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

await test('TC4b: a warm conversation from another brand cannot select this brand\'s warm sender', async () => {
  const conv = await makeConversation(4);
  const from = await resolveFromAddress('globex', String(conv._id));
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

// Restore default (off) so this process's config singleton doesn't leak into
// any test file run later in the same shared integration process.
config().__setAgentOverrideForTest({ outreach: { email: { warm_from_split_enabled: false } } });

await test('TC5: flag restored OFF → back to cold-only even for a warm conversation', async () => {
  const conv = await makeConversation(5);
  const from = await resolveFromAddress(BRAND, String(conv._id));
  assert.equal(from, process.env.EMAIL_FROM_COLD);
});

// ═══════════════════════════════════════════════════════════════════════════
// TC6 — (acceptance fix) the `tags` field on resend.emails.send() is gated
// behind the SAME warm_from_split_enabled flag as resolveFromAddress(), so a
// default-config send carries no `tags` at all — byte-identical to the
// pre-phase payload. Asserted against the compiled source (no Resend network
// test seam exists in this adapter today — mirrors the existing
// source-inspection pattern in tests/unit/send-retry-safety.test.mjs Section 2).
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC6 — resend.emails.send() only carries `tags` when warm_from_split_enabled is on');

await test('TC6a: the tags field is conditionally spread on isWarmFromSplitEnabled(brand), not unconditional', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('./dist/channels/email-adapter.js', 'utf8');
  // Every occurrence of the `tags:` key on the send() payload must be inside
  // this exact conditional spread — if it ever appears as a bare top-level
  // key (`tags: [...],` with no `...(isWarmFromSplitEnabled...` guard), the
  // gate has been removed and the send payload is no longer byte-identical
  // to pre-phase behavior by default.
  const guardedTagsCount = (src.match(/\.\.\.\(isWarmFromSplitEnabled\(brand\)\s*&&\s*\{\s*tags:\s*\[\{\s*name:\s*['"]brand['"]/g) ?? []).length;
  const totalTagsKeyCount = (src.match(/\btags:\s*\[\{\s*name:\s*['"]brand['"]/g) ?? []).length;
  assert.equal(guardedTagsCount, 1, 'expected exactly one guarded `tags` spread in the compiled adapter');
  assert.equal(totalTagsKeyCount, guardedTagsCount, 'every `tags:` occurrence must be inside the isWarmFromSplitEnabled(brand) guard — none unconditional');
});

// ── Teardown ──────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
