// tests/unit/whitelist-normalization.test.mjs
//
// C1 hardening: whitelist entries must be coerced +
// normalized before matching. YAML parses an unquoted `- +910000010001` as the
// NUMBER 910000010001 (YAML 1.2 core-schema int — the '+' silently dropped);
// pre-fix, isContactAllowed() called .toLowerCase() on it and THREW inside
// guardSend, which stranded the claimed draft in 'sending' and made the BullMQ
// retry report already_sent. These tests drive isContactAllowed() through the
// __setWhitelistOverrideForTest seam with every entry shape in circulation:
// YAML-number, quoted E.164, spaced, bare-10-digit, leading-zero, placeholder.
//
// Run: node tests/unit/whitelist-normalization.test.mjs

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { randomMobile } from '../helpers/phone.mjs';

// AGENT_ENV=local (from the preamble) — non-prod, so the whitelist is active.
const { config } = await import('../../dist/config/loader.js');
const cfg = config();
const MOBILE = randomMobile();

// ── T1: YAML-number entry (the unquoted form) matches and never throws ───────
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [910000010001] });
assert.equal(
  cfg.isContactAllowed('whatsapp', '+910000010001'),
  true,
  'numeric (unquoted-YAML) entry must match the E.164 contact',
);
console.log('T1: YAML-number entry matches E.164 contact — no throw');

// ── T2: numeric entry FIRST in the list must not break later entries ─────────
// Pre-fix, .some() threw on the first numeric entry, so a correctly-quoted
// match listed AFTER it could never be reached.
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [910000011111, '+910000010001'] });
assert.equal(
  cfg.isContactAllowed('whatsapp', '+910000010001'),
  true,
  'quoted entry after a numeric entry must still match',
);
assert.equal(
  cfg.isContactAllowed('whatsapp', '+910000010186'),
  false,
  'non-listed contact stays blocked with mixed-type list',
);
console.log('T2: mixed numeric+string list — order-independent, fail-closed');

// ── T3: spaced / formatted entries digit-normalize (voice mirrors whatsapp) ──
cfg.__setWhitelistOverrideForTest({ voice_numbers: ['+91 00000 10001'] });
assert.equal(
  cfg.isContactAllowed('voice', '+910000010001'),
  true,
  'spaced entry must match the E.164 dial target',
);
console.log('T3: spaced entry matches E.164 contact (voice)');

// ── T4: bare-10-digit and leading-zero entries match E.164 contacts ──────────
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [MOBILE] });
assert.equal(cfg.isContactAllowed('whatsapp', `+91${MOBILE}`), true, '10-digit entry matches');
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [`0${MOBILE}`] });
assert.equal(cfg.isContactAllowed('whatsapp', `+91${MOBILE}`), true, '0-prefixed entry matches');
console.log('T4: 10-digit and 0-prefixed entries match E.164 contact');

// ── T5: contact-side normalization (entry in E.164, contact in local forms) ──
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [`+91${MOBILE}`] });
assert.equal(cfg.isContactAllowed('whatsapp', MOBILE), true, 'bare-10-digit contact matches');
assert.equal(cfg.isContactAllowed('whatsapp', `0${MOBILE}`), true, '0-prefixed contact matches');
assert.equal(cfg.isContactAllowed('whatsapp', `91${MOBILE}`), true, 'no-plus contact matches');
console.log('T5: contact-side formats normalize to the E.164 entry');

// ── T6: placeholders and degenerates are fail-closed for REAL contacts ───────
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: ['+91XXXXXXXXXX'] });
assert.equal(
  cfg.isContactAllowed('whatsapp', '+910000010001'),
  false,
  'placeholder entry must never match a real number',
);
// ...but a literal placeholder CONTACT still exact-matches a placeholder entry —
// pre-hardening behavior several test fixtures rely on (e.g. the voice-note
// dispatch test's staging lead). Real leads can never carry a placeholder.
assert.equal(
  cfg.isContactAllowed('whatsapp', '+91XXXXXXXXXX'),
  true,
  'placeholder contact exact-matches a placeholder entry (fixture compat)',
);
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [''] });
assert.equal(cfg.isContactAllowed('whatsapp', ''), false, 'empty-vs-empty must not match');
cfg.__setWhitelistOverrideForTest({ voice_numbers: ['+91XXXXXXXXXX'] });
assert.equal(
  cfg.isContactAllowed('voice', '+910000010001'),
  false,
  'voice placeholder entry must never match a real number',
);
console.log('T6: placeholders fail closed for real contacts; exact-match compat preserved');

// ── T7: '*' wildcard still works (incl. alongside numeric entries) ───────────
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: [910000010001, '*'] });
assert.equal(cfg.isContactAllowed('whatsapp', '+910000000000'), true, 'wildcard allows anything');
console.log('T7: wildcard preserved with mixed-type list');

// ── T8: email behavior unchanged (exact match, internal domain, coercion) ────
cfg.__setWhitelistOverrideForTest({
  email_addresses: ['Alex.Test@Example.com'],
  allow_any_internal_domain: true,
});
assert.equal(cfg.isContactAllowed('email', 'alex.test@example.com'), true, 'case-insensitive email match');
assert.equal(cfg.isContactAllowed('email', 'anyone@acme.example'), true, 'internal domain passes');
assert.equal(cfg.isContactAllowed('email', 'stranger@example.com'), false, 'unlisted email blocked');
console.log('T8: email matching unchanged');

// ── T8b: BOTH Acme domains clear allow_any_internal_domain ────────────────
// Regression guard for the silent-zero-send bug: the real Resend-verified
// sending domain is outreach.acme-mail.example, but
// the gate only listed the .com pair. Canary ships `email_addresses: []`, so
// NO address could clear the gate — every canary email was whitelist-blocked
// with no error surfaced. Both domains are internal; both must pass.
cfg.__setWhitelistOverrideForTest({ email_addresses: [], allow_any_internal_domain: true });
for (const addr of [
  'founder@acme.example',
  'founder@outreach.acme.example',
  'founder@acme-mail.example',
  'founder@outreach.acme-mail.example',
]) {
  assert.equal(
    cfg.isContactAllowed('email', addr),
    true,
    `${addr} must clear allow_any_internal_domain with an EMPTY email_addresses list`,
  );
}
// Still fail-closed: the flag must not turn into a wildcard, and a lookalike
// domain that merely CONTAINS an internal domain must not pass.
assert.equal(
  cfg.isContactAllowed('email', 'stranger@example.com'),
  false,
  'external address stays blocked with an empty list',
);
assert.equal(
  cfg.isContactAllowed('email', 'attacker@acme-mail.example.evil.com'),
  false,
  'lookalike domain must not clear the internal-domain gate',
);
// And with the flag OFF, an internal address needs an explicit listing.
cfg.__setWhitelistOverrideForTest({ email_addresses: [], allow_any_internal_domain: false });
assert.equal(
  cfg.isContactAllowed('email', 'founder@outreach.acme-mail.example'),
  false,
  'internal address is blocked when allow_any_internal_domain is false',
);
console.log('T8b: .com AND .in internal domains pass; lookalikes + flag-off fail closed');

// ── T8c: effectivePhoneEntryCount excludes unmatchable placeholders ──────────
// The boot-time "Whitelist loaded" line counted raw array length, so a file
// carrying only `+91XXXXXXXXXX` placeholders logged `wa: 1` — reading like a
// live entry during exactly the go-live check where it matters, even though
// phoneKey() reduces it to '91' and phoneListAllows fails closed under 10 digits.
const { effectivePhoneEntryCount } = await import('../../dist/config/loader.js');
assert.equal(effectivePhoneEntryCount(['+91XXXXXXXXXX']), 0, 'placeholder is not an effective entry');
assert.equal(effectivePhoneEntryCount(['+910000010001']), 1, 'a real E.164 number counts');
assert.equal(effectivePhoneEntryCount([MOBILE]), 1, 'a bare 10-digit number counts');
assert.equal(effectivePhoneEntryCount([910000010001]), 1, 'a YAML-number entry counts');
assert.equal(effectivePhoneEntryCount(['*']), 1, 'a wildcard IS effective — it admits everything');
assert.equal(
  effectivePhoneEntryCount(['+91XXXXXXXXXX', '+910000010001', '+91YYYYYYYYYY']),
  1,
  'mixed list counts only the real number',
);
assert.equal(effectivePhoneEntryCount([]), 0, 'empty list is 0');
assert.equal(effectivePhoneEntryCount(undefined), 0, 'absent list is 0, not a throw');
// The count must agree with what the gate actually allows — otherwise the log is
// still lying, just differently.
cfg.__setWhitelistOverrideForTest({ whatsapp_numbers: ['+91XXXXXXXXXX'] });
assert.equal(
  cfg.isContactAllowed('whatsapp', '+910000010001'),
  false,
  'placeholder-only list admits nobody — matching its effective count of 0',
);
console.log('T8c: effectivePhoneEntryCount excludes placeholders, keeps wildcard + real entries');

// ── T9: instagram '@' stripped on BOTH sides ─────────────────────────────────
cfg.__setWhitelistOverrideForTest({ instagram_handles: ['@acme_demo_store'] });
assert.equal(cfg.isContactAllowed('instagram', 'acme_demo_store'), true, '@entry matches bare contact');
cfg.__setWhitelistOverrideForTest({ instagram_handles: ['acme_demo_store'] });
assert.equal(cfg.isContactAllowed('instagram', '@acme_demo_store'), true, 'bare entry matches @contact');
assert.equal(cfg.isContactAllowed('instagram', '@someone_else'), false, 'unlisted handle blocked');
console.log('T9: instagram @-normalization both sides');

console.log('\nwhitelist-normalization: all checks passed');
process.exit(0);
