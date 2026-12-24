/**
 * Test suite for assorted minor correctness fixes.
 * Sections 1-3 require no Mongo/Redis (pure in-process).
 * Sections 4-5 verify source changes via grep (integration requires live infra).
 *
 * Uses dynamic imports after env stubs are set so the schema validator doesn't
 * fail on missing required vars (same technique as tests/unit/load-smoke.test.mjs's ||= pattern,
 * but with dynamic imports to ensure env is set before module evaluation).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Set env stubs before dynamically importing modules that call env() on load.
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || 'dummy';
process.env.REDIS_URL = process.env.REDIS_URL || 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123:dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS = process.env.TELEGRAM_ALLOWED_CHAT_IDS || '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID = process.env.TELEGRAM_DEFAULT_CHAT_ID || '1';
process.env.AI_PROVIDER_MODE = process.env.AI_PROVIDER_MODE || 'mock';
process.env.AGENT_ENV = process.env.AGENT_ENV || 'local';
process.env.DISABLE_QUEUE = process.env.DISABLE_QUEUE || '1';

const { storeFollowups, findFollowupMatch, invalidateFollowups } = await import(
  '../../dist/conversation/followup-cache.js'
);
const { countVerbatimStreak } = await import('../../dist/conversation/approval-autoflip.js');
const { startOfIstWeek } = await import('../../dist/telegram/digest.js');

// ---------------------------------------------------------------------------
// Section 1 — Followup cache: channel isolation
// ---------------------------------------------------------------------------

// Store WhatsApp predictions for lead X
storeFollowups('lead-x', 'whatsapp', 'engaged', [
  { q: 'What is your price?', a: 'Starting at ₹5000', intent: 'pricing_query' },
]);

// WhatsApp lookup hits
const waHit = findFollowupMatch('lead-x', 'whatsapp', 'engaged', 'What is the price?');
assert(waHit !== null, 'WhatsApp hit should find the cached prediction');
assert.equal(waHit.question.intent, 'pricing_query');

// Email lookup for same lead does NOT hit (different channel)
const emailHit = findFollowupMatch('lead-x', 'email', 'engaged', 'What is the price?');
assert(emailHit === null, 'Email channel should not bleed into WhatsApp cache entry');

// Instagram also misses
const igHit = findFollowupMatch('lead-x', 'instagram', 'engaged', 'What is the price?');
assert(igHit === null, 'Instagram channel should not bleed into WhatsApp cache entry');

// Store separate Instagram entry — should coexist
storeFollowups('lead-x', 'instagram', 'engaged', [
  { q: 'Do you do bulk orders?', a: 'Yes, MOQ 10 pieces', intent: 'bulk_inquiry' },
]);
const igHit2 = findFollowupMatch('lead-x', 'instagram', 'engaged', 'Do you take bulk orders?');
assert(igHit2 !== null, 'Instagram entry stored separately should be findable');
assert.equal(igHit2.question.intent, 'bulk_inquiry');

// WhatsApp still hits its own entry
const waHit2 = findFollowupMatch('lead-x', 'whatsapp', 'engaged', 'What is your price?');
assert(waHit2 !== null, 'WhatsApp entry should still be present after Instagram store');

// invalidateFollowups(leadId) with no channel clears all channels
invalidateFollowups('lead-x');
assert(
  findFollowupMatch('lead-x', 'whatsapp', 'engaged', 'What is the price?') === null,
  'All-channel invalidate should clear WhatsApp entry',
);
assert(
  findFollowupMatch('lead-x', 'instagram', 'engaged', 'Do you take bulk orders?') === null,
  'All-channel invalidate should clear Instagram entry',
);

// invalidateFollowups(leadId, channel) clears only that channel
storeFollowups('lead-y', 'whatsapp', 'engaged', [{ q: 'price?', a: 'ask', intent: 'price' }]);
storeFollowups('lead-y', 'instagram', 'engaged', [{ q: 'bulk?', a: 'yes', intent: 'bulk' }]);
invalidateFollowups('lead-y', 'whatsapp');
assert(
  findFollowupMatch('lead-y', 'whatsapp', 'engaged', 'price?') === null,
  'Per-channel invalidate clears whatsapp',
);
assert(
  findFollowupMatch('lead-y', 'instagram', 'engaged', 'bulk?') !== null,
  'Per-channel invalidate leaves instagram intact',
);

console.log('Section 1 (followup cache): PASSED');

// ---------------------------------------------------------------------------
// Section 2 — auto-flip stage_at_capture default
// ---------------------------------------------------------------------------

const r1 = countVerbatimStreak(['approved_verbatim', 'approved_verbatim', 'rejected']);
assert.equal(r1.consecutive, 2, 'Streak of 2 before rejected');
assert(Math.abs(r1.rate - 2 / 3) < 0.01, 'Rate = 2/3');

const r2 = countVerbatimStreak([]);
assert.equal(r2.consecutive, 0, 'Empty streak');
assert.equal(r2.rate, 0, 'Empty rate');

const autoflipSrc = readFileSync('./src/conversation/approval-autoflip.ts', 'utf8');
assert(!autoflipSrc.includes(`?? 'engaged'`), "stage_at_capture fallback should no longer be 'engaged'");
assert(autoflipSrc.includes(`?? 'unknown'`), "stage_at_capture fallback should be 'unknown'");

console.log('Section 2 (auto-flip stage default): PASSED');

// ---------------------------------------------------------------------------
// Section 3 — digest startOfIstWeek
// ---------------------------------------------------------------------------

// 2026-06-01 is a Monday. IST Monday 00:00 = 2026-05-31 18:30 UTC.
const mon = new Date('2026-06-01T06:00:00Z'); // Monday 11:30 IST
const monStart = startOfIstWeek(mon);
assert.equal(
  monStart.toISOString(),
  '2026-05-31T18:30:00.000Z',
  'Monday 11:30 IST → week starts 2026-05-31T18:30Z',
);

// Wednesday
const wed = new Date('2026-06-03T10:00:00Z'); // Wednesday 15:30 IST
const wedStart = startOfIstWeek(wed);
assert.equal(
  wedStart.toISOString(),
  '2026-05-31T18:30:00.000Z',
  'Wednesday IST → same week start',
);

// Sunday — should map back to the PREVIOUS Monday
const sun = new Date('2026-06-07T05:00:00Z'); // Sunday 10:30 IST
const sunStart = startOfIstWeek(sun);
assert.equal(
  sunStart.toISOString(),
  '2026-05-31T18:30:00.000Z',
  'Sunday IST → previous Monday week start',
);

// Next Monday (2026-06-08) — new week
const nextMon = new Date('2026-06-08T06:00:00Z'); // Monday 11:30 IST
const nextMonStart = startOfIstWeek(nextMon);
assert.equal(
  nextMonStart.toISOString(),
  '2026-06-07T18:30:00.000Z',
  'Next Monday → new week start',
);

// Edge: exactly at Monday 00:00 IST = Sunday 18:30 UTC
const exactMidnight = new Date('2026-06-07T18:30:00Z');
const exactStart = startOfIstWeek(exactMidnight);
assert.equal(
  exactStart.toISOString(),
  '2026-06-07T18:30:00.000Z',
  'Exactly at Monday 00:00 IST → current week',
);

console.log('Section 3 (digest startOfIstWeek): PASSED');

// ---------------------------------------------------------------------------
// Section 4 — decisions status:open guard (source verification)
// ---------------------------------------------------------------------------
const decisionsSrc = readFileSync('./src/telegram/commands/decisions.ts', 'utf8');
assert(
  decisionsSrc.includes(`status: 'open'`),
  'updateOne filter should include status:open guard',
);
assert(decisionsSrc.includes('modifiedCount'), 'Should check modifiedCount to detect already-processed race');
assert(decisionsSrc.includes('.slice(-6)'), 'List should show ID suffix for stable reference');
console.log('Section 4 (decisions guard): source verified PASSED');

// ---------------------------------------------------------------------------
// Section 5 — edit/send guard (source verification)
// ---------------------------------------------------------------------------
const handlerSrc = readFileSync('./src/telegram/handlers/approval-handler.ts', 'utf8');
assert(
  handlerSrc.includes('hasEditSession'),
  'approval-handler should import and call hasEditSession',
);
assert(handlerSrc.includes('Edit in progress'), 'send case should have an edit-in-progress guard reply');
console.log('Section 5 (edit/send guard): source verified PASSED');

console.log('\nAll sections PASSED.');
