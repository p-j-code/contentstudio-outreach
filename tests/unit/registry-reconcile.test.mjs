/**
 * O0-2: accounts.yaml reconcile + ${ENV_VAR} interpolation +
 * identifier→{brand,account_key} reverse index + brandForAccount().
 *
 * Two parts:
 *   Sections 1–3 are HERMETIC (registry is FILE/ZOD + an injected singleton, no
 *   Mongo). They prove `${ENV_VAR}` interpolation, the reverse index, the
 *   non-vacuous `globex`→id mapping vs the `defaultBrand()` fallback, and the
 *   onRegistryReload rebuild.
 *   Sections 4–5 need Mongo (mongodb-memory-server) to drive `syncAccountsFromYaml`
 *   and prove the reconcile (registry-authoritative brand/identifier + accounts.yaml
 *   operational fields) and that a registry-empty boot is unchanged (yaml drives,
 *   brand defaults) while identifiers are STILL interpolated (the bug fix).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/registry-reconcile.test.mjs
 *      (build dist first: tsc)
 */

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── Env setup — MUST precede any project module import ────────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okTrue(label, value) {
  ok(label, Boolean(value), true);
}

// ── tmp-dir fixture helpers (for the reload-from-disk proof) ──────────────────
const roots = [];
function newDir() {
  const d = mkdtempSync(join(tmpdir(), 'outreach-reconcile-'));
  roots.push(d);
  return d;
}
function writeFixture(dir, name, body) {
  writeFileSync(join(dir, name), body, 'utf-8');
  return dir;
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const {
  interpolateEnvVars,
  brandForAccount,
  accountForIdentifier,
  __setRegistryForTest,
  loadRegistry,
  reloadRegistryFrom,
} = await import('../../dist/config/registry.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const DEFAULT = defaultBrand();
ok('precondition: defaultBrand() resolves to acme', DEFAULT, 'acme');

// ============================================================
// Section 1 — interpolateEnvVars: resolves, reports missing, never leaves ${...}
// ============================================================
console.log('\nSection 1 — ${ENV_VAR} interpolation (the bug fix, single home)');

process.env.SOME_VAR = '99887766';
const resolved = interpolateEnvVars('${SOME_VAR}');
ok('resolved value is the real id (not the literal ${...})', resolved.value, '99887766');
ok('resolved → no missing vars', resolved.missing.length, 0);

const embedded = interpolateEnvVars('pre-${SOME_VAR}-post');
ok('embedded token interpolates in place', embedded.value, 'pre-99887766-post');

delete process.env.UNSET_VAR_ABC;
const missing = interpolateEnvVars('${UNSET_VAR_ABC}');
okTrue('missing var is REPORTED in the return signal', missing.missing.includes('UNSET_VAR_ABC'));
okTrue('missing var → value carries NO literal ${...}', !missing.value.includes('${'));

// ============================================================
// Section 2 — reverse index + brandForAccount (NON-VACUOUS) + Q6 fallback
// ============================================================
console.log('\nSection 2 — reverse index: globex mapping vs defaultBrand() fallback');

process.env.GLOBEX_VAR = '99887766';
delete process.env.UNSET_MISSING_XYZ;
__setRegistryForTest({
  brands: [{ slug: 'acme' }, { slug: 'globex' }],
  accounts: [
    { account_key: 'globex_wa', brand: 'globex', identifier: '${GLOBEX_VAR}', use: ['outbound'], platform: 'whatsapp' },
    { account_key: 'ash_wa', brand: 'acme', identifier: 'plain_id_123', use: ['outbound'], platform: 'whatsapp' },
    // references an UNSET var → must be EXCLUDED from the index (not a real id)
    { account_key: 'broken_wa', brand: 'globex', identifier: '${UNSET_MISSING_XYZ}', use: ['outbound'], platform: 'whatsapp' },
  ],
});

// Non-vacuous: a NON-default brand resolves from an INTERPOLATED identifier.
ok('brandForAccount(real interpolated id) === globex (non-default)', brandForAccount('99887766'), 'globex');
ok('brandForAccount(unmapped) === defaultBrand() (Q6 — never undefined)', brandForAccount('does-not-exist'), DEFAULT);
ok('brandForAccount(unmapped) literally === acme', brandForAccount('does-not-exist'), 'acme');

const map = accountForIdentifier('99887766');
ok('accountForIdentifier(real id).brand', map?.brand, 'globex');
ok('accountForIdentifier(real id).account_key', map?.account_key, 'globex_wa');
ok('a non-${} identifier maps too', accountForIdentifier('plain_id_123')?.brand, 'acme');

// The ${...} literal is NEVER a key; the missing-var account is excluded.
ok('literal ${...} is never indexed', accountForIdentifier('${UNSET_MISSING_XYZ}'), undefined);
ok('missing-var account excluded (empty key not present)', accountForIdentifier(''), undefined);
ok('excluded account → brandForAccount falls back to default', brandForAccount(''), DEFAULT);

// ============================================================
// Section 3 — reload rebuild (onRegistryReload) + empty registry single-brand-safe
// ============================================================
console.log('\nSection 3 — reload rebuilds the index; empty registry ⇒ defaultBrand()');

// 3a — rebuild on a real on-disk reload (exercises the onRegistryReload listener).
process.env.RELOAD_VAR = '55554444';
const reloadA = writeFixture(
  newDir(),
  'reg.yaml',
  `accounts:\n  - account_key: reload_a\n    brand: aurora\n    identifier: "\${RELOAD_VAR}"\n    use: [outbound]\n    platform: whatsapp\n`,
);
loadRegistry(reloadA);
ok('after loadRegistry: id → aurora', brandForAccount('55554444'), 'aurora');

const reloadB = writeFixture(
  newDir(),
  'reg.yaml',
  `accounts:\n  - account_key: reload_b\n    brand: acme\n    identifier: "\${RELOAD_VAR}"\n    use: [outbound]\n    platform: whatsapp\n`,
);
const swapped = reloadRegistryFrom(reloadB);
ok('reloadRegistryFrom returns true (swapped)', swapped, true);
ok('after reload: SAME id now → acme (onRegistryReload rebuilt the index)', brandForAccount('55554444'), 'acme');

// 3b — __setRegistryForTest also invalidates the derived index.
__setRegistryForTest({
  brands: [],
  accounts: [{ account_key: 'x', brand: 'globex', identifier: 'abc', use: ['outbound'], platform: 'whatsapp' }],
});
ok('test-seam swap reflected: abc → globex', brandForAccount('abc'), 'globex');
__setRegistryForTest({
  brands: [],
  accounts: [{ account_key: 'x', brand: 'acme', identifier: 'abc', use: ['outbound'], platform: 'whatsapp' }],
});
ok('test-seam re-swap reflected: abc → acme', brandForAccount('abc'), 'acme');

// 3c — empty registry ⇒ everything resolves to defaultBrand() (single-brand unchanged).
__setRegistryForTest({ brands: [], accounts: [] });
ok('empty registry: any id → defaultBrand()', brandForAccount('whatever-id'), DEFAULT);
ok('empty registry: accountForIdentifier → undefined', accountForIdentifier('whatever-id'), undefined);

// ============================================================
// Section 4 + 5 — Mongo: syncAccountsFromYaml reconcile
// ============================================================
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { syncAccountsFromYaml } = await import('../../dist/engagement/account-selector.js');

// ─────────────────────────────────────────────────────────────────────────────
// Section 4 — registry PRESENT: registry-authoritative brand+identifier,
//             accounts.yaml-authoritative operational fields, matched by key.
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 4 — reconcile: registry wins brand+identifier, accounts.yaml wins operational');

// Registry claims accounts.yaml's `wa_official` for a NON-default brand, with an
// interpolated identifier. It does NOT claim `wa_extra` (→ yaml drives + default brand).
process.env.RECON_PHONE_ID = '77778888';
delete process.env.WHATSAPP_EXTRA_PHONE_NUMBER_ID; // ensure wa_extra falls back to placeholder
__setRegistryForTest({
  brands: [{ slug: 'acme' }, { slug: 'globex' }],
  accounts: [
    { account_key: 'wa_official', brand: 'globex', identifier: '${RECON_PHONE_ID}', use: ['outbound'], platform: 'whatsapp' },
  ],
});

await syncAccountsFromYaml();

const waOfficial = await Account.findOne({ account_key: 'wa_official' }).lean();
okTrue('wa_official persisted', waOfficial);
ok('registry-authoritative brand persisted (globex)', waOfficial?.brand, 'globex');
ok('registry-authoritative identifier interpolated (77778888)', waOfficial?.identifier, '77778888');
ok('accounts.yaml operational persona preserved', waOfficial?.persona, 'brand_team');
ok('accounts.yaml operational daily_cap preserved', waOfficial?.daily_cap, 80);
okTrue('no literal ${...} in wa_official.identifier', !String(waOfficial?.identifier).includes('${'));

const waExtra = await Account.findOne({ account_key: 'wa_extra' }).lean();
okTrue('wa_extra persisted (unmatched by registry)', waExtra);
ok('unmatched account → brand defaults (acme)', waExtra?.brand, 'acme');
ok('unmatched account, unset var → identifier falls back to account_key placeholder', waExtra?.identifier, 'wa_extra');
okTrue('no literal ${...} in wa_extra.identifier', !String(waExtra?.identifier).includes('${'));

// ─────────────────────────────────────────────────────────────────────────────
// Section 5 — registry EMPTY: accounts.yaml drives (current behavior), brand
//             defaults, identifiers STILL interpolated (the bug fix, no registry).
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 5 — registry empty ⇒ accounts.yaml drives + brand default + interpolation still applies');

await clearTestDb();
__setRegistryForTest({ brands: [], accounts: [] });
process.env.WHATSAPP_OFFICIAL_PHONE_NUMBER_ID = '12345678'; // prove interpolation works WITHOUT a registry

await syncAccountsFromYaml();

const waOfficial2 = await Account.findOne({ account_key: 'wa_official' }).lean();
ok('registry-empty: brand defaults to acme (thunk)', waOfficial2?.brand, 'acme');
ok('registry-empty: yaml identifier STILL interpolated (the bug fix)', waOfficial2?.identifier, '12345678');
okTrue('registry-empty: no literal ${...} in wa_official.identifier', !String(waOfficial2?.identifier).includes('${'));

// Hard invariant: NO Account anywhere carries a literal ${...} identifier.
const all = await Account.find({}).lean();
const literals = all.filter((a) => String(a.identifier).includes('${'));
ok('AC1 — zero accounts carry a literal ${...} identifier', literals.length, 0);

// ── Teardown ──────────────────────────────────────────────────────────────────
await stopTestMongo();
for (const d of roots) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log(
  '\n✅ ${ENV_VAR} interpolation + identifier→{brand,account_key} reverse index + brandForAccount (Q6 default) + accounts.yaml reconcile (registry-authoritative brand/identifier; empty registry ⇒ single-brand unchanged).',
);
