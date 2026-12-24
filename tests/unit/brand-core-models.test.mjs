/**
 * Mock-mode test: brand field + default + guard +
 * index fronting on the 4 CORE models (Lead, Conversation, Message, Account).
 *
 * Coverage:
 *   Section 1 — auto-branding: a default-created doc on each model (no explicit
 *       `brand` passed) ends up with `doc.brand === defaultBrand()` ('acme'
 *       in mock mode), driven by the per-document thunk default.
 *   Section 2 — fronted compound indexes: after Model.init() builds indexes
 *       against a live mongodb-memory-server, the exact brand-led compound index
 *       is present on each model's collection (and leads with `brand`).
 *   Section 3 — message.ts channel-widen: a previously-invalid channel value
 *       ('sms') now persists, proving the enum array was dropped.
 *   Section 4 — attachBrandGuard: a brand-less find on a core model (Lead) WARNs
 *       in dev mode; a withBrand find is SILENT.
 *
 * Warn-capture mechanism (proven): the guard logs via its own pino
 * child whose default destination is a SonicBoom on fd 1 that bypasses
 * process.stdout.write. So we spy on `fs.write` for fd 1 and drain the buffer
 * deterministically via pino's flush() callback (timeout safety net). The
 * distinctive warn message substring ("Brand-less Lead query") appears only when
 * the guard fires, distinguishing warn vs silent deterministically.
 *
 * Run: node tests/unit/brand-core-models.test.mjs
 */

import fs from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
// Hard-pin NODE_ENV (assignment, NOT ||=, so a real .env's NODE_ENV=development
// cannot win). The Section-4 warn capture below spies on fs.write for fd 1,
// which only works while pino writes through its main-thread SonicBoom. Under
// NODE_ENV=development src/utils/logger.ts attaches the `pino-pretty` TRANSPORT,
// which emits from a separate WORKER THREAD — the fd-1 spy never sees it, so the
// capture came back empty and 'brand-less Lead.find WARNs' failed even though
// the warn was firing correctly (it was plainly visible in the test output).
// 'test' is in EnvSchema's NODE_ENV enum, and isDevMode() (src/db/brand-scope.ts)
// keys off AGENT_ENV/AI_PROVIDER_MODE — NOT NODE_ENV — so the guard still fires.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_brand_core';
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

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { defaultBrand } = await import('../../dist/config/brand.js');
const { withBrand } = await import('../../dist/db/brand-scope.js');
const { createLogger } = await import('../../dist/utils/logger.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();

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

/** True iff `indexes` contains an index whose key matches `expected` exactly
 *  (same keys, same order, same directions). */
function hasExactIndex(indexes, expected) {
  return indexes.some((ix) => JSON.stringify(ix.key) === JSON.stringify(expected));
}

/** True iff `indexes` contains a multi-key compound index whose FIRST key is brand. */
function hasBrandLedCompound(indexes) {
  return indexes.some((ix) => {
    const keys = Object.keys(ix.key);
    return keys.length > 1 && keys[0] === 'brand';
  });
}

// autoIndex ON so Model.init() builds the schema indexes we assert on.
mongoose.set('autoIndex', true);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_brand_core' });

const oid = () => new mongoose.Types.ObjectId();

// ============================================================
// Section 1 — auto-branding (thunk default per document)
// ============================================================
console.log('\nSection 1 — default-created docs auto-brand to defaultBrand()');

ok('defaultBrand() resolves to "acme" in mock mode', BRAND, 'acme');

const lead = await Lead.create({ source: 'mock', business_name: 'Test Bakes' });
ok('Lead auto-brands (no brand passed)', lead.brand, BRAND);

const conv = await Conversation.create({ lead_id: oid(), channel: 'whatsapp' });
ok('Conversation auto-brands (no brand passed)', conv.brand, BRAND);

const msg = await Message.create({
  conversation_id: oid(),
  lead_id: oid(),
  account_id: oid(),
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'hi',
});
ok('Message auto-brands (no brand passed)', msg.brand, BRAND);

const acct = await Account.create({
  account_key: 'wa_test_brand',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000010075',
  display_name: 'Test WA',
});
ok('Account auto-brands (no brand passed)', acct.brand, BRAND);

// An explicit brand still wins over the default.
const leadExplicit = await Lead.create({ source: 'mock', business_name: 'Explicit Co', brand: 'other-brand' });
ok('explicit brand overrides the default', leadExplicit.brand, 'other-brand');

// ============================================================
// Section 2 — fronted compound indexes present (brand-led)
// ============================================================
console.log('\nSection 2 — fronted compound indexes present after Model.init()');

await Promise.all([Lead.init(), Conversation.init(), Message.init(), Account.init()]);

const leadIdx = await Lead.collection.indexes();
ok(
  'Lead has { brand:1, pipeline_stage:1, deal_weight:-1 }',
  hasExactIndex(leadIdx, { brand: 1, pipeline_stage: 1, deal_weight: -1 }),
  true,
);
ok(
  'Lead has { brand:1, first_discovered_via:1, createdAt:-1 }',
  hasExactIndex(leadIdx, { brand: 1, first_discovered_via: 1, createdAt: -1 }),
  true,
);
ok(
  'Lead has { brand:1, first_discovered_strategy:1, createdAt:-1 }',
  hasExactIndex(leadIdx, { brand: 1, first_discovered_strategy: 1, createdAt: -1 }),
  true,
);
ok(
  'Lead has { brand:1, engagement.review_status:1, tier:1, createdAt:-1 }',
  hasExactIndex(leadIdx, { brand: 1, 'engagement.review_status': 1, tier: 1, createdAt: -1 }),
  true,
);
// Channel-identifier single-field indexes stay brand-agnostic.
ok(
  'Lead keeps brand-agnostic channels.whatsapp.number index',
  hasExactIndex(leadIdx, { 'channels.whatsapp.number': 1 }),
  true,
);

const convIdx = await Conversation.collection.indexes();
ok(
  'Conversation has { brand:1, lead_id:1, channel:1 }',
  hasExactIndex(convIdx, { brand: 1, lead_id: 1, channel: 1 }),
  true,
);
// The contact_id partial-unique stays unchanged (no brand prefix).
ok(
  'Conversation keeps unchanged { contact_id:1, channel:1 } unique',
  hasExactIndex(convIdx, { contact_id: 1, channel: 1 }),
  true,
);

const msgIdx = await Message.collection.indexes();
ok(
  'Message has { brand:1, approval.status:1, createdAt:-1 }',
  hasExactIndex(msgIdx, { brand: 1, 'approval.status': 1, createdAt: -1 }),
  true,
);

const acctIdx = await Account.collection.indexes();
ok(
  'Account has { brand:1, channel:1, status:1, persona:1 }',
  hasExactIndex(acctIdx, { brand: 1, channel: 1, status: 1, persona: 1 }),
  true,
);
// account_key uniqueness is now TENANT-LOCAL. deliberately left the
// global `account_key_1` unique in place; it has since been replaced by a
// { brand, account_key } unique, because an account key is per-tenant — under a
// global unique, brand B could never reuse a key brand A already had (e.g. both
// wanting `wa_official`). This asserts the CURRENT intent; the two checks it
// replaces asserted the pre-migration state and started failing on that change.
ok(
  'Account has a UNIQUE { brand, account_key } compound (tenant-local keys)',
  acctIdx.some(
    (ix) =>
      JSON.stringify(ix.key) === JSON.stringify({ brand: 1, account_key: 1 }) && ix.unique === true,
  ),
  true,
);
// The schema must no longer DECLARE the global unique — otherwise a fresh DB
// would still block cross-brand key reuse. Existing databases keep the legacy
// `account_key_1` until `migrate:brand --drop-account-key` removes it, which is
// what makes this a staged rollout rather than a breaking change.
ok(
  'Account no longer declares a global unique account_key index',
  acctIdx.some(
    (ix) => JSON.stringify(ix.key) === JSON.stringify({ account_key: 1 }) && ix.unique === true,
  ),
  false,
);

// Every core model carries at least one brand-led compound index.
ok('Lead has a brand-led compound index', hasBrandLedCompound(leadIdx), true);
ok('Conversation has a brand-led compound index', hasBrandLedCompound(convIdx), true);
ok('Message has a brand-led compound index', hasBrandLedCompound(msgIdx), true);
ok('Account has a brand-led compound index', hasBrandLedCompound(acctIdx), true);

// ============================================================
// Section 3 — message.ts channel enum widened to bare String
// ============================================================
console.log('\nSection 3 — message.ts channel enum widened to bare String');

// 'sms' was NOT in the old enum ['whatsapp','instagram','email']; it must persist
// now that the enum array is dropped. (Inert widens producers.)
const smsMsg = await Message.create({
  conversation_id: oid(),
  lead_id: oid(),
  account_id: oid(),
  channel: 'sms',
  direction: 'outbound',
  body: 'channel-widen proof',
});
ok('Message accepts a non-legacy channel value ("sms")', smsMsg.channel, 'sms');
ok('Message channel path has no enumValues', (Message.schema.path('channel').enumValues ?? []).length, 0);

// ============================================================
// Section 4 — attachBrandGuard warns on brand-less core-model find
// ============================================================
console.log('\nSection 4 — attachBrandGuard warn/silent on a core model (Lead)');

const capBrandless = await captureFd1(() => Lead.find({}).exec());
ok('dev ON: brand-less Lead.find WARNs', capBrandless.includes('Brand-less Lead query'), true);

const capBranded = await captureFd1(() => Lead.find(withBrand(BRAND, {})).exec());
ok('dev ON: withBrand Lead.find is SILENT', capBranded.includes('Brand-less Lead query'), false);

// The guard is advisory — neither find threw, and both returned arrays.
const branded = await Lead.find(withBrand(BRAND, {})).exec();
ok('guard never breaks the query (returns an array)', Array.isArray(branded), true);

// ── Teardown ──────────────────────────────────────────────────────────────────
await mongoose.disconnect();
await mongod.stop();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
