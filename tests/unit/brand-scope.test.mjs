/**
 * Mock-mode test: brand runtime foundation.
 *
 * Coverage:
 *   Section 1 — defaultBrand()/pickBrand()/isValidBrandSlug():
 *       precedence, invalid-value fall-through, never-throws, and the fully
 *       wired defaultBrand() returning the configured slug.
 *   Section 2 — withBrand() merges a { brand } clause (new object, brand wins).
 *   Section 3 — attachBrandGuard() pre(/^find/) hook against a LIVE
 *       mongodb-memory-server connection: brand-less find WARNs, withBrand find
 *       is SILENT (dev ON); everything SILENT (dev OFF). Dev mode is flipped by
 *       mutating process.env + clearEnvCache() between assertions (the
 *       guard now reads AGENT_ENV through the memoized env() seam, not raw
 *       process.env, so a cache clear is required for the mutation to land).
 *
 * Warn-capture mechanism: the guard logs via its own pino child, and pino's
 * default destination is a SonicBoom on fd 1 that bypasses process.stdout.write
 * entirely (verified). So we spy on `fs.write` for fd 1 and drain the buffer
 * deterministically via pino's flush() callback (timeout safety net). A unique
 * scratch model name appears in the output ONLY when the guard warns, so
 * `captured.includes(MODEL_NAME)` distinguishes warn vs silent deterministically.
 *
 * Run: node tests/unit/brand-scope.test.mjs
 */

import fs from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
// Hard-pin NODE_ENV (assignment, NOT ||=, so a real .env's NODE_ENV=development
// cannot win). The brand-guard warn capture spies on fs.write for fd 1, which
// only works while pino writes through its main-thread SonicBoom. Under
// NODE_ENV=development src/utils/logger.ts attaches the `pino-pretty` TRANSPORT,
// which emits from a separate WORKER THREAD the fd-1 spy never sees. 'test' is in
// EnvSchema's NODE_ENV enum, and isDevMode() (src/db/brand-scope.ts) keys off
// AGENT_ENV/AI_PROVIDER_MODE — NOT NODE_ENV — so the guard still fires.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand_scope';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

function notThrows(label, fn) {
  try {
    fn();
    console.log(`  ✓ ${label}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${label}: threw ${err?.message ?? err}`);
    fail++;
  }
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { defaultBrand, pickBrand, isValidBrandSlug } = await import('../../dist/config/brand.js');
const { withBrand, attachBrandGuard } = await import('../../dist/db/brand-scope.js');
const { createLogger } = await import('../../dist/utils/logger.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

// A pino child sharing the root destination — used purely to drain SonicBoom.
const flusher = createLogger('test-flusher');

/** Drain pino's async SonicBoom buffer; resolve once fd 1 has been written. */
function flushLogs() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    try {
      if (typeof flusher.flush === 'function') flusher.flush(finish);
    } catch {
      /* fall through to the timeout */
    }
    setTimeout(finish, 120); // safety net if flush(cb) is unavailable / silent
  });
}

/** Run `fn`, capturing everything pino writes to fd 1, then return that text. */
async function captureFd1(fn) {
  let cap = '';
  const orig = fs.write;
  fs.write = function patchedWrite(fd, buf, ...rest) {
    if (fd === 1) {
      try {
        cap += Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      } catch {
        /* ignore non-stringifiable chunk */
      }
    }
    return orig.call(this, fd, buf, ...rest);
  };
  try {
    await fn();
    await flushLogs();
  } finally {
    fs.write = orig;
  }
  return cap;
}

// ============================================================
// Section 1 — defaultBrand / pickBrand / isValidBrandSlug
// ============================================================
console.log('\nSection 1 — resolver: precedence, invalid fall-through, never-throws');

// isValidBrandSlug — total predicate, never throws.
ok('isValidBrandSlug("acme") true', isValidBrandSlug('acme'), true);
ok('isValidBrandSlug("a-b-1") true', isValidBrandSlug('a-b-1'), true);
ok('isValidBrandSlug("UPPER") false', isValidBrandSlug('UPPER'), false);
ok('isValidBrandSlug("has space") false', isValidBrandSlug('has space'), false);
ok('isValidBrandSlug("under_score") false', isValidBrandSlug('under_score'), false);
ok('isValidBrandSlug("") false', isValidBrandSlug(''), false);
ok('isValidBrandSlug(undefined) false', isValidBrandSlug(undefined), false);
ok('isValidBrandSlug(42) false', isValidBrandSlug(42), false);

// pickBrand — precedence: first valid candidate wins.
ok('pickBrand precedence: first valid wins', pickBrand(['flagbrand', 'envbrand']), 'flagbrand');
ok('pickBrand skips undefined sources', pickBrand([undefined, 'envbrand']), 'envbrand');
// Invalid-value fall-through: a present-but-invalid candidate is skipped, not fatal.
ok('pickBrand invalid → falls through to next valid', pickBrand(['BAD!', 'good-brand']), 'good-brand');
ok('pickBrand invalid then undefined then valid', pickBrand(['x_y', undefined, 'ok-brand']), 'ok-brand');
ok('pickBrand all absent → undefined', pickBrand([]), undefined);
ok('pickBrand only undefined → undefined', pickBrand([undefined, undefined]), undefined);
ok('pickBrand only invalid → undefined (no fallback here)', pickBrand(['BAD!', 'also bad']), undefined);

// Never-throws: invalid candidates must not throw.
notThrows('pickBrand never throws on invalid candidates', () =>
  pickBrand(['Bad!', 'with space', 'UP', undefined, '']),
);
notThrows('pickBrand never throws on empty array', () => pickBrand([]));

// Fully wired path: defaultBrand() resolves the configured slug (agent.yaml →
// identity.brand_slug: acme), and never throws.
let resolved;
notThrows('defaultBrand() never throws', () => {
  resolved = defaultBrand();
});
ok('defaultBrand() returns configured slug "acme"', resolved, 'acme');
ok('defaultBrand() output is a valid slug', isValidBrandSlug(resolved), true);

// ============================================================
// Section 2 — withBrand merges a { brand } clause
// ============================================================
console.log('\nSection 2 — withBrand merges a { brand } clause');

ok(
  'withBrand("acme", { x: 1 }) deep-equals { x: 1, brand: "acme" }',
  JSON.stringify(withBrand('acme', { x: 1 })),
  JSON.stringify({ x: 1, brand: 'acme' }),
);
ok(
  'withBrand("acme") defaults to empty filter',
  JSON.stringify(withBrand('acme')),
  JSON.stringify({ brand: 'acme' }),
);
// Supplied brand wins over a pre-existing brand key; original is untouched.
const src = { brand: 'old', y: 2 };
const merged = withBrand('new-brand', src);
ok('withBrand: supplied brand wins', merged.brand, 'new-brand');
ok('withBrand: other keys preserved', merged.y, 2);
ok('withBrand: returns a new object (no mutation of input)', src.brand, 'old');

// ============================================================
// Section 3 — attachBrandGuard pre(/^find/) hook (live connection)
// ============================================================
console.log('\nSection 3 — attachBrandGuard warn/silent against a live connection');

// Stale single-field unique indexes elsewhere are irrelevant here; the scratch
// model has none. autoIndex off keeps the setup deterministic (mirrors
// tests/unit/migrate-add-brand.test.mjs).
mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_brand_scope' });

const MODEL_NAME = 'BrandScopeScratch';
const ScratchSchema = new mongoose.Schema({ brand: String, name: String });
attachBrandGuard(ScratchSchema, MODEL_NAME);
const Scratch = mongoose.model(MODEL_NAME, ScratchSchema);

// Sanity: dev mode is ON (preamble set AGENT_ENV=local + AI_PROVIDER_MODE=mock).
ok('dev ON precondition: AGENT_ENV', process.env.AGENT_ENV, 'local');
ok('dev ON precondition: AI_PROVIDER_MODE', process.env.AI_PROVIDER_MODE, 'mock');

// Dev ON — brand-less find WARNs (mentions modelName).
const capBrandless = await captureFd1(() => Scratch.find({}).exec());
ok('dev ON: brand-less find WARNs (mentions modelName)', capBrandless.includes(MODEL_NAME), true);

// Dev ON — findOne also matches /^find/ and WARNs when brand-less.
const capFindOne = await captureFd1(() => Scratch.findOne({}).exec());
ok('dev ON: brand-less findOne WARNs', capFindOne.includes(MODEL_NAME), true);

// Dev ON — withBrand find is SILENT (brand clause present).
const capBranded = await captureFd1(() => Scratch.find(withBrand('acme', {})).exec());
ok('dev ON: withBrand find is SILENT', capBranded.includes(MODEL_NAME), false);

// Flip dev mode OFF — BOTH signals must be cleared. isDevMode() now reads
// through the memoized env() seam (closes the AGENT_ENV split-brain
// against email-adapter.ts), so a raw process.env mutation alone is not
// enough; clearEnvCache() is required to make env() re-parse. Re-parsing
// validates the FULL env schema, not just AGENT_ENV — AGENT_ENV!=='local'
// requires these four secrets (env.ts's superRefine) or env() exits(1).
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';
process.env.AGENT_ENV = 'staging';
process.env.AI_PROVIDER_MODE = 'live';
clearEnvCache();

const capDevOff = await captureFd1(() => Scratch.find({}).exec());
ok('dev OFF: brand-less find is SILENT', capDevOff.includes(MODEL_NAME), false);

// Restore dev ON and confirm the flip — not a one-shot — controls the warn.
process.env.AGENT_ENV = 'local';
process.env.AI_PROVIDER_MODE = 'mock';
clearEnvCache();

const capRestored = await captureFd1(() => Scratch.find({}).exec());
ok('dev ON (restored): brand-less find WARNs again', capRestored.includes(MODEL_NAME), true);

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
