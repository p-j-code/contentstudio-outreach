/**
 * O0-1: shared registry loader (REGISTRY_DIR + zod, fail-loud at boot).
 *
 * Hermetic — registry is FILE + ZOD only, no Mongo/Redis. Writes tmp-dir fixtures
 * and drives the EXPORTED loader directly. Proves:
 *
 *   - Valid load: a valid registry file → typed registry; brands/accounts are
 *     queryable (brand / use / platform); the `${ENV_VAR}` in `identifier` is kept
 *     RAW (NOT interpolated — that's); `registry()` exposes the load.
 *   - Split files merge: brands-only + accounts-only files concatenate.
 *   - Malformed → CATCHABLE FATAL (throw/exit separation in action): a missing
 *     required field / bad `use` enum / out-of-`^[a-z0-9-]+$` brand slug /
 *     unparseable YAML each makes loadRegistry() THROW RegistryValidationError
 *     naming the offending file + path — caught by the test, PROCESS NOT KILLED.
 *   - Only an explicitly unconfigured dir yields the empty single-brand registry;
 *     configured missing/empty/meaningless directories fail closed.
 *   - Duplicate brand slugs, account keys, raw identifiers, and resolved
 *     identifier collisions are rejected deterministically.
 *   - Directory watching observes added/deleted files and atomic replacement.
 *   - Watch keep-previous: a bad reload returns false + retains the previous
 *     registry (non-fatal); a good reload swaps it.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/registry-loader.test.mjs
 */

import { mkdirSync, mkdtempSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── Env setup — MUST be before any project module import ──────────────────────
// REGISTRY_DIR is intentionally left UNSET — proves the absent ⇒ empty path.
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_registry';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
delete process.env.REGISTRY_DIR;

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

function noThrow(label, fn) {
  try {
    const v = fn();
    console.log(`  ✓ ${label}`);
    pass++;
    return v;
  } catch (err) {
    console.error(`  ✗ ${label}: threw ${err?.name ?? ''} ${err?.message ?? err}`);
    fail++;
    return undefined;
  }
}

// Assert loadRegistry(dir) throws a *typed* RegistryValidationError that names the
// offending file. The throw is caught HERE — the test process keeps running, which
// is the whole point of separating throw (registry.ts) from process.exit (index.ts).
function throwsTypedFatal(label, fn, expectFile) {
  try {
    fn();
    console.error(`  ✗ ${label}: expected RegistryValidationError, returned normally`);
    fail++;
  } catch (err) {
    if (err instanceof RegistryValidationError) {
      const fileOk = !expectFile || err.file === expectFile;
      if (fileOk) {
        console.log(`  ✓ ${label} (file: ${err.file})`);
        pass++;
      } else {
        console.error(`  ✗ ${label}: error.file ${JSON.stringify(err.file)} !== ${JSON.stringify(expectFile)}`);
        fail++;
      }
    } else {
      console.error(`  ✗ ${label}: threw ${err?.name ?? err} (not RegistryValidationError)`);
      fail++;
    }
  }
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const {
  loadRegistry,
  registry,
  reloadRegistryFrom,
  watchRegistry,
  closeRegistryWatcher,
  RegistryValidationError,
  __setRegistryForTest,
} =
  await import('../../dist/config/registry.js');

// ── tmp-dir fixture helpers ───────────────────────────────────────────────────
const roots = [];
function newDir() {
  const d = mkdtempSync(join(tmpdir(), 'outreach-registry-'));
  roots.push(d);
  return d;
}
function writeFixture(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, body, 'utf-8');
  return p;
}

const VALID_YAML = `
brands:
  - slug: acme
    name: Acme
  - slug: globex
accounts:
  - account_key: acme_wa_main
    brand: acme
    identifier: "\${WHATSAPP_OFFICIAL_PHONE_NUMBER_ID}"
    use: [outbound]
    platform: whatsapp
  - account_key: globex_ig_post
    brand: globex
    identifier: globex_ig_handle
    use: [posting, outbound]
    platform: instagram
`;

// ============================================================
// Section 1 — valid load + queryable + RAW identifier (no interpolation)
// ============================================================
console.log('\nSection 1 — valid load is typed + queryable');

const validDir = newDir();
writeFixture(validDir, 'registry.yaml', VALID_YAML);
const reg = noThrow('loadRegistry(validDir) does not throw', () => loadRegistry(validDir));

ok('2 brands loaded', reg?.brands.length, 2);
ok('brand[0].slug', reg?.brands[0]?.slug, 'acme');
ok('brand[0].name', reg?.brands[0]?.name, 'Acme');
ok('brand[1].name optional → undefined', reg?.brands[1]?.name, undefined);
ok('2 accounts loaded', reg?.accounts.length, 2);

const wa = reg?.accounts.find((a) => a.account_key === 'acme_wa_main');
ok('account brand queryable', wa?.brand, 'acme');
ok('account platform queryable', wa?.platform, 'whatsapp');
ok('account use queryable', wa?.use.includes('outbound'), true);
// SCOPE BOUNDARY: identifier is kept RAW — ${ENV_VAR} is NOT expanded here.
ok('identifier ${ENV_VAR} kept RAW (not interpolated)', wa?.identifier, '${WHATSAPP_OFFICIAL_PHONE_NUMBER_ID}');

const ig = reg?.accounts.find((a) => a.account_key === 'globex_ig_post');
ok('multi-use account use length', ig?.use.length, 2);

// registry() exposes the boot-loaded singleton.
ok('registry() returns the loaded registry', registry().brands.length, 2);

// ============================================================
// Section 2 — split files merge (brands-only + accounts-only)
// ============================================================
console.log('\nSection 2 — split files merge');

const splitDir = newDir();
writeFixture(splitDir, '10-brands.yaml', `brands:\n  - slug: acme\n  - slug: globex\n  - slug: aurora\n`);
writeFixture(splitDir, '20-accounts.yaml', `accounts:\n  - account_key: a1\n    brand: acme\n    identifier: id1\n    use: [posting]\n    platform: instagram\n`);
const split = noThrow('loadRegistry(splitDir) does not throw', () => loadRegistry(splitDir));
ok('merged brands from brands-only file', split?.brands.length, 3);
ok('merged accounts from accounts-only file', split?.accounts.length, 1);

// ============================================================
// Section 3 — malformed → CATCHABLE typed fatal (throw/exit separation)
// ============================================================
console.log('\nSection 3 — malformed registry → catchable RegistryValidationError (process NOT killed)');

// Each malformed fixture lives in its OWN dir so the offending file is unambiguous.
const missDir = newDir();
const missPath = writeFixture(
  missDir,
  'bad-missing-field.yaml',
  `accounts:\n  - account_key: x\n    brand: acme\n    identifier: y\n    use: [outbound]\n`, // missing platform
);
throwsTypedFatal('missing required field (platform) → throws, names file', () => loadRegistry(missDir), missPath);

const enumDir = newDir();
const enumPath = writeFixture(
  enumDir,
  'bad-use-enum.yaml',
  `accounts:\n  - account_key: x\n    brand: acme\n    identifier: y\n    use: [broadcast]\n    platform: whatsapp\n`, // 'broadcast' not in enum
);
throwsTypedFatal('bad use enum → throws, names file', () => loadRegistry(enumDir), enumPath);

const slugDir = newDir();
const slugPath = writeFixture(
  slugDir,
  'bad-slug.yaml',
  `brands:\n  - slug: Acme_Bad\n`, // uppercase + underscore → fails ^[a-z0-9-]+$
);
throwsTypedFatal('out-of-^[a-z0-9-]+$ brand slug → throws, names file', () => loadRegistry(slugDir), slugPath);

const yamlDir = newDir();
const yamlPath = writeFixture(yamlDir, 'bad-yaml.yaml', `brands:\n  - slug: [unterminated\n`);
throwsTypedFatal('unparseable YAML → throws, names file', () => loadRegistry(yamlDir), yamlPath);

// We are still alive here — the typed throws were all caught (no process.exit in registry.ts).
console.log('  ✓ test process still running after 4 fatal-path throws (throw/exit separated)');
pass++;

// ============================================================
// Section 4 — only explicitly unconfigured registry mode is empty/safe
// ============================================================
console.log('\nSection 4 — configured paths fail closed; unconfigured mode remains optional');

const emptyDir = newDir(); // exists, no *.yaml
throwsTypedFatal('configured empty dir → typed fatal', () => loadRegistry(emptyDir), emptyDir);

const absentPath = join(emptyDir, 'does-not-exist');
throwsTypedFatal('configured missing path → typed fatal', () => loadRegistry(absentPath), absentPath);

// Absent REGISTRY_DIR (env var unset) → empty via the lazy registry() accessor.
__setRegistryForTest(null);
const e3 = noThrow('absent REGISTRY_DIR (unset) → registry() lazy-loads empty', () => registry());
ok('absent REGISTRY_DIR → 0 brands', e3?.brands.length, 0);

// A configured YAML directory that resolves to no registry records is ambiguous.
const strayDir = newDir();
writeFixture(strayDir, 'stray.yaml', `note: hello\n`);
throwsTypedFatal('stray-only configured registry → typed fatal', () => loadRegistry(strayDir), strayDir);

// ============================================================
// Section 5 — merged uniqueness and resolved-identifier collision rejection
// ============================================================
console.log('\nSection 5 — ambiguous duplicate registry entries are rejected');

const duplicateBrandDir = newDir();
writeFixture(duplicateBrandDir, '10.yaml', `brands:\n  - slug: acme\n`);
writeFixture(duplicateBrandDir, '20.yaml', `brands:\n  - slug: acme\n`);
throwsTypedFatal('duplicate brand slug → typed fatal', () => loadRegistry(duplicateBrandDir), duplicateBrandDir);

const duplicateAccountDir = newDir();
writeFixture(duplicateAccountDir, 'registry.yaml', `accounts:
  - account_key: same
    brand: acme
    identifier: id-one
    use: [outbound]
    platform: whatsapp
  - account_key: same
    brand: globex
    identifier: id-two
    use: [posting]
    platform: instagram
`);
throwsTypedFatal('duplicate account_key → typed fatal', () => loadRegistry(duplicateAccountDir), duplicateAccountDir);

process.env.REGISTRY_TEST_ID_A = 'resolved-collision';
process.env.REGISTRY_TEST_ID_B = 'resolved-collision';
const resolvedCollisionDir = newDir();
writeFixture(resolvedCollisionDir, 'registry.yaml', `accounts:
  - account_key: first
    brand: acme
    identifier: "\${REGISTRY_TEST_ID_A}"
    use: [outbound]
    platform: whatsapp
  - account_key: second
    brand: globex
    identifier: "\${REGISTRY_TEST_ID_B}"
    use: [outbound]
    platform: whatsapp
`);
throwsTypedFatal(
  'different templates resolving to one identifier → typed fatal',
  () => loadRegistry(resolvedCollisionDir),
  resolvedCollisionDir,
);
delete process.env.REGISTRY_TEST_ID_A;
delete process.env.REGISTRY_TEST_ID_B;

// ============================================================
// Section 6 — watch keep-previous (non-fatal reload) + good reload swaps
// ============================================================
console.log('\nSection 6 — runtime reload: bad keeps previous, good swaps');

loadRegistry(validDir); // instance = the 2-brand valid registry
ok('precondition: registry() has 2 brands', registry().brands.length, 2);

const badReload = reloadRegistryFrom(enumDir); // malformed → must be rejected
ok('bad reload returns false (kept previous)', badReload, false);
ok('registry() UNCHANGED after bad reload (keep-previous)', registry().brands.length, 2);

const goodReload = reloadRegistryFrom(splitDir); // valid → must swap
ok('good reload returns true (swapped)', goodReload, true);
ok('registry() swapped to reloaded value (3 brands)', registry().brands.length, 3);

// ============================================================
// Section 7 — live directory watcher handles add/delete/replacement
// ============================================================
console.log('\nSection 7 — directory watcher observes topology changes');

async function waitFor(label, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      console.log(`  ✓ ${label}`);
      pass++;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  console.error(`  ✗ ${label}: timed out`);
  fail++;
}

const watchDir = newDir();
writeFixture(watchDir, '10-base.yaml', `brands:\n  - slug: acme\n`);
loadRegistry(watchDir);
const stopWatching = watchRegistry(watchDir);

writeFixture(watchDir, '20-added.yaml', `brands:\n  - slug: globex\n`);
await waitFor('new yaml file is loaded without restart', () => registry().brands.length === 2);

rmSync(join(watchDir, '20-added.yaml'));
await waitFor('deleted yaml file is removed from registry', () => registry().brands.length === 1);

const movedDir = `${watchDir}-old`;
roots.push(movedDir);
renameSync(watchDir, movedDir);
await new Promise((resolve) => setTimeout(resolve, 250));
ok('temporary directory loss keeps previous registry', registry().brands[0]?.slug, 'acme');
mkdirSync(watchDir);
writeFixture(watchDir, 'replacement.yaml', `brands:\n  - slug: aurora\n`);
await waitFor('atomic registry directory replacement is detected', () => registry().brands[0]?.slug === 'aurora');
stopWatching();
closeRegistryWatcher();

// ── Cleanup ───────────────────────────────────────────────────────────────────
for (const d of roots) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log('\n✅ Registry loader: fail-closed configured paths, deterministic uniqueness, safe topology-aware reload.');
