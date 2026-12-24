/**
 * tests/unit/whitelist-ig-normalization.test.mjs 
 *
 * Two IG whitelist-matching gaps documented:
 *
 *   "IG variant: loader.ts:158 strips `@` only from the contact, never the
 *   list entry. igsid-fallback recipients (orchestrator.ts:1555) are compared
 *   against handles → always blocked."
 *
 * The `@`-stripping half was already fixed (deep-analysis fix-pass, commit
 * fdf0dc6d) — re-asserted here (TC1) so this phase's dedicated test file is
 * self-contained. The igsid-fallback half is fixed THIS phase:
 *
 *   TC1 — isContactAllowed('instagram', ...) normalizes `@` symmetrically on
 *         both the whitelist entry and the incoming contact.
 *   TC2 — isContactAllowed('instagram', ...) digit-normalizes a bare numeric
 *         IGSID contact against a quoted numeric whitelist entry (loader.ts).
 *   TC3 — recipientForChannel(lead, 'instagram') (orchestrator.ts) falls back
 *         to the stored IGSID whenever the handle is absent OR an empty
 *         string (not just null/undefined) — an igsid-fallback recipient must
 *         never resolve to an empty, unwhitelistable string.
 *   TC4 — end-to-end: an igsid-only lead (no handle) whose IGSID is on the
 *         brand's whitelist passes isContactAllowed via the resolved
 *         recipient — proving the two fixes compose correctly.
 *
 * Run: tsc && node tests/unit/whitelist-ig-normalization.test.mjs
 */

import '../helpers/env-preamble.mjs';

import assert from 'node:assert/strict';

const { config } = await import('../../dist/config/loader.js');
const { recipientForChannel } = await import('../../dist/conversation/orchestrator.js');
const cfg = config();

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC1: `@` normalized on BOTH the entry and the contact ===');

test('@-prefixed entry matches a bare contact', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['@acme_demo_store'] });
  assert.equal(cfg.isContactAllowed('instagram', 'acme_demo_store'), true);
});
test('bare entry matches an @-prefixed contact', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['acme_demo_store'] });
  assert.equal(cfg.isContactAllowed('instagram', '@acme_demo_store'), true);
});
test('unlisted handle stays blocked regardless of @ formatting', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['acme_demo_store'] });
  assert.equal(cfg.isContactAllowed('instagram', '@someone_else'), false);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC2: igsid-fallback contact digit-normalizes against a numeric entry ===');

const IGSID = '17840000000000001'; // 17-digit — exceeds Number.MAX_SAFE_INTEGER if unquoted

test('quoted numeric IGSID entry matches the identical bare-numeric contact', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: [IGSID] });
  assert.equal(cfg.isContactAllowed('instagram', IGSID), true);
});
test('handle-only whitelist does NOT match an igsid-only contact (fail-closed, pre-fix behavior preserved)', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['acme_demo_store'] });
  assert.equal(cfg.isContactAllowed('instagram', IGSID), false);
});
test('an unlisted numeric IGSID contact stays blocked (fail-closed, not a wildcard-style pass)', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['99999999999999999'] });
  assert.equal(cfg.isContactAllowed('instagram', IGSID), false, 'a different numeric entry must not match');
});
test('wildcard still short-circuits before any igsid comparison', () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['*'] });
  assert.equal(cfg.isContactAllowed('instagram', IGSID), true);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC3: recipientForChannel falls back to IGSID correctly ===');

test('handle present → recipient is the handle', async () => {
  const lead = { channels: { instagram: { handle: 'acme_founder_demo', igsid: IGSID } } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(to, 'acme_founder_demo');
});
test('handle absent (undefined) → recipient falls back to the IGSID', async () => {
  const lead = { channels: { instagram: { igsid: IGSID } } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(to, IGSID);
});
test('handle is an empty string → recipient still falls back to the IGSID (not "")', async () => {
  const lead = { channels: { instagram: { handle: '', igsid: IGSID } } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(to, IGSID, 'empty-string handle must not win over `||` fallback');
});
test('neither handle nor igsid present → recipient is null', async () => {
  const lead = { channels: { instagram: {} } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(to, null);
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== TC4: end-to-end — igsid-only lead whitelisted by IGSID passes the gate ===');

test('an igsid-only recipient whitelisted by its raw IGSID clears isContactAllowed', async () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: [IGSID] });
  const lead = { channels: { instagram: { igsid: IGSID } } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(to, IGSID, 'recipient resolved to the igsid');
  assert.equal(cfg.isContactAllowed('instagram', to), true, 'igsid-fallback recipient matches the brand whitelist');
});

test('an igsid-only recipient NOT on the whitelist stays blocked (fail-closed)', async () => {
  cfg.__setWhitelistOverrideForTest({ instagram_handles: ['someone_elses_handle'] });
  const lead = { channels: { instagram: { igsid: IGSID } } };
  const to = await recipientForChannel(lead, 'instagram');
  assert.equal(cfg.isContactAllowed('instagram', to), false);
});

console.log(`\n${failed === 0 ? '✅' : '❌'} IG whitelist normalization: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
