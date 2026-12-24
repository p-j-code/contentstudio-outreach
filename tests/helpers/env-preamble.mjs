/**
 * Shared hermetic-env preamble for the root `test-*.mjs` chain.
 *
 * WHY THIS EXISTS — the long-standing BR-3 env-provisioning gap. Almost every
 * `dist/**` module has a top-level `const log = createLogger(...)`, and
 * `createLogger` → `getRoot()` → `env()` validates `process.env` against the
 * zod EnvSchema at IMPORT time (and `process.exit(1)`s on a miss). ESM hoists
 * static `import` statements above any top-level `process.env.X = …` in the same
 * file, so a per-file header placed *after* the imports runs too late — the dist
 * module already evaluated env() and exited. Tests written dodged
 * this by setting env then `await import()`-ing under-test modules dynamically;
 * the older (pre-29) pure-logic tests use plain static imports and so exit 1 in a
 * bare shell with no `.env`.
 *
 * THE FIX — import THIS module as the FIRST import line of an affected test:
 *     import './env-preamble.mjs';
 *     import { thing } from '../../dist/…';   // env is already provisioned here
 * ESM evaluates sibling dependencies in source order (depth-first, post-order),
 * so this preamble's body runs to completion — provisioning env — before the
 * dist import is evaluated. One shared file, one line per test, no import-style
 * surgery.
 *
 * `||=` (not `=`) so a REAL value from the operator's `.env`/CI shell always
 * wins: hermetic runs get the placeholders below; provisioned runs are
 * byte-identical to before. That reasoning holds for the CONNECTION/identity
 * vars set here — Mongo-touching tests spin up mongodb-memory-server, queue
 * calls are short-circuited by DISABLE_QUEUE, Telegram by DISABLE_TELEGRAM_SEND.
 *
 * It did NOT hold for outbound PROVIDER credentials, and that was a real bug:
 * `src/utils/env.ts` opens with `import 'dotenv/config'`, so on a provisioned box
 * the operator's real token was already in `process.env` before any `||=` ran and
 * the adapter took its REAL send branch under `DRY_RUN=false`. Those are now
 * hard-cleared by tests/helpers/env-guard.mjs (imported below and also preloaded via
 * NODE_OPTIONS from the test:* npm scripts, which covers the tests that don't
 * import this preamble). See that file for the full rationale.
 */
import './env-guard.mjs';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
