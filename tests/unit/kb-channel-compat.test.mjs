/**
 * Smoke test for pickVariant channel-compatibility fix.
 * Loads a synthetic KB in-process, no Mongo or API keys needed for the
 * channel-incompatible path. Bandit paths degrade gracefully (Mongo unavailable
 * → catch block fires → compatible[0] returned; no test failure).
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/kb-channel-compat.test.mjs
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadKb, matchInbound, reloadKb } from '../../dist/conversation/kb-matcher.js';
import { defaultBrand } from '../../dist/config/brand.js';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

// ── Build a temporary KB directory with synthetic intents ────────────────────
const tmpBase = join(tmpdir(), `kb-channel-test-${Date.now()}`);
const intentsDir = join(tmpBase, 'kb', 'intents');
mkdirSync(intentsDir, { recursive: true });
mkdirSync(join(tmpBase, 'kb', 'learned'), { recursive: true });

// Intent A: all variants constrained to whatsapp only
writeFileSync(join(intentsDir, 'wa_only.yaml'), `
intent_key: wa_only_greeting
description: A greeting that only exists for WhatsApp
triggers:
  - namaste bhai
  - salam
variants:
  - variant_letter: A
    copy_template: "Namaste! 🙏 WhatsApp only copy"
    language: hinglish
    channel_constraints: [whatsapp]
`.trim());

// Intent B: unconstrained single variant (matches any channel)
writeFileSync(join(intentsDir, 'universal.yaml'), `
intent_key: universal_price_query
description: Price inquiry handled on any channel
triggers:
  - kitne ka hai
  - price kya hai
  - rate batao
variants:
  - variant_letter: A
    copy_template: "Hum aapko pricing details bhej rahe hain."
    language: hinglish
`.trim());

// Intent C: two variants, email-constrained and unconstrained — for channel-filter test
writeFileSync(join(intentsDir, 'mixed_constraints.yaml'), `
intent_key: mixed_channel_intent
description: Mixed channel constraints
triggers:
  - demo chahiye
variants:
  - variant_letter: A
    copy_template: "WhatsApp demo copy"
    language: hinglish
    channel_constraints: [whatsapp]
  - variant_letter: B
    copy_template: "Email demo copy"
    language: english
    channel_constraints: [email]
`.trim());

// Load synthetic KB under the default brand (whose dir is config/kb/intents,
// derived under the tmp configDir). matchInbound() with no brand arg uses the
// same defaultBrand(), so loader and reader agree.
loadKb(defaultBrand(), tmpBase);

// ── Test 1: Channel-incompatible intent → matchInbound returns null ──────────
console.log('\n=== 1: whatsapp-only intent queried on email channel → null ===\n');
{
  const result = await matchInbound('namaste bhai', 'email');
  check(result === null, 'wa_only intent + email channel → no KB match (falls through to next layer)');
}

{
  const result = await matchInbound('salam', 'email');
  check(result === null, 'wa_only trigger "salam" + email channel → no KB match');
}

// ── Test 2: Same intent on its native channel → match found ─────────────────
console.log('\n=== 2: whatsapp-only intent queried on whatsapp channel → match ===\n');
{
  // Bandit will fail (no Mongo) → catch block fires → compatible[0] returned
  const result = await matchInbound('namaste bhai', 'whatsapp');
  check(result !== null, 'wa_only intent + whatsapp channel → KB match found');
  if (result !== null) {
    check(result.variant.variant_letter === 'A', 'selected variant is the only compatible one (A)');
    check(result.intent.intent_key === 'wa_only_greeting', 'correct intent');
  }
}

// ── Test 3: Unconstrained intent → match on any channel ─────────────────────
console.log('\n=== 3: unconstrained intent → match on email AND whatsapp ===\n');
{
  const email = await matchInbound('kitne ka hai', 'email');
  check(email !== null, 'universal intent + email → match');
  check(email?.intent.intent_key === 'universal_price_query', 'correct intent on email');
}
{
  const wa = await matchInbound('kitne ka hai', 'whatsapp');
  check(wa !== null, 'universal intent + whatsapp → match');
}

// ── Test 4: Mixed constraint intent — each channel gets only its variant ─────
console.log('\n=== 4: mixed_channel_intent — channel routing ===\n');
{
  const emailResult = await matchInbound('demo chahiye', 'email');
  check(emailResult !== null, 'mixed intent + email → match found');
  if (emailResult !== null) {
    // email-constrained variant B should be selected; A is whatsapp-only
    check(
      emailResult.variant.channel_constraints?.includes('email') ||
        !emailResult.variant.channel_constraints?.length,
      'email match returns email-compatible variant'
    );
    check(emailResult.variant.variant_letter === 'B', 'email channel picks variant B (email-constrained)');
  }
}
{
  const waResult = await matchInbound('demo chahiye', 'whatsapp');
  check(waResult !== null, 'mixed intent + whatsapp → match found');
  if (waResult !== null) {
    check(waResult.variant.variant_letter === 'A', 'whatsapp channel picks variant A (whatsapp-constrained)');
  }
}

// ── Test 5: Instagram falls back to null if all variants are channel-locked ──
console.log('\n=== 5: wa_only intent queried on instagram channel → null ===\n');
{
  const result = await matchInbound('namaste bhai', 'instagram');
  check(result === null, 'wa_only intent + instagram channel → null (falls through)');
}

// ── Restore real KB for any downstream calls ────────────────────────────────
reloadKb();

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ pickVariant channel-compatibility correct.');
console.log('\nNote: recordVariantUse fire-and-forget in fallback paths was called');
console.log('(you may see Mongo-unavailable warnings in the log above — expected in mock mode).');
