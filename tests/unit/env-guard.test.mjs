/**
 * tests/unit/env-guard.test.mjs — the hermetic-credential guard (tests/helpers/env-guard.mjs).
 *
 * THE BUG THIS LOCKS DOWN: every test stubs credentials with
 * `process.env.X ||= 'stub'`, and `src/utils/env.ts` opens with
 * `import 'dotenv/config'`. On a machine with a populated `.env` the operator's
 * REAL token was therefore already in `process.env` before any `||=` ran, the
 * stub never applied, and adapters took their real send branch. Observed
 * concretely: `tests/unit/single-shadow-owner.test.mjs` (AGENT_ENV=staging, DRY_RUN=false)
 * asserts the WhatsApp adapter "fails on missing token" — with a real token that
 * became a live POST to graph.facebook.com, bypassing guardSend/whitelist/caps,
 * and it hung `npm run test:compliance` indefinitely.
 *
 * Sections:
 *   1 — the guard hard-clears every outbound provider credential even when the
 *       surrounding shell exports a real-looking one.
 *   2 — cleared-to-empty is what makes the existing `||=` convention work: the
 *       stub now actually applies.
 *   3 — dotenv cannot resurrect a cleared credential (it is non-override by
 *       default and skips keys already present in process.env). This is the
 *       ordering property the whole fix rests on.
 *   4 — connection/identity vars are deliberately NOT cleared — `_env-preamble`
 *       still owns those, and "a real value wins" is correct for them.
 *   5 — the guard is actually preloaded by the test:* npm scripts.
 *
 * Run: node tests/unit/env-guard.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { OUTBOUND_PROVIDER_CREDENTIALS, NEUTERED_CREDENTIALS } from '../helpers/env-guard.mjs';

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  const record = (err) => {
    if (err) {
      console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
      failed++;
    } else {
      console.log(`  ✓ ${name}`);
      passed++;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pending.push(out.then(() => record(null), record));
    } else {
      record(null);
    }
  } catch (err) {
    record(err);
  }
}

/** Run a snippet in a child node process, optionally preloading the guard —
 *  via the SAME `--require` CJS mechanism the npm scripts use.
 *
 *  NODE_OPTIONS is deliberately stripped from the child's env. Under
 *  `npm run test:gate` the parent already carries
 *  `NODE_OPTIONS=--require=<abs>/tests/helpers/env-guard.cjs`, and NODE_OPTIONS is
 *  inherited — so a `withGuard:false` control would silently run WITH the guard
 *  and its "this is the bug" assertions would fail for the wrong reason (which is
 *  exactly what happened: green standalone, red inside the gate). Stripping it
 *  makes both branches mean what they say regardless of how this file is invoked. */
function probe(snippet, { withGuard, env }) {
  const args = withGuard ? ['--require', './tests/helpers/env-guard.cjs', '-e', snippet] : ['-e', snippet];
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_OPTIONS;
  return execFileSync(process.execPath, args, {
    env: childEnv,
    encoding: 'utf8',
  });
}

const READ_WA = 'process.stdout.write(String(process.env.WHATSAPP_ACCESS_TOKEN))';

console.log('Section 1 — hard-clears provider credentials exported by the shell');

test('without the guard a shell-exported token survives (the bug)', () => {
  const out = probe(READ_WA, { withGuard: false, env: { WHATSAPP_ACCESS_TOKEN: 'fake_real_secret' } });
  assert.equal(out, 'fake_real_secret');
});

test('with the guard the same token is cleared to empty', () => {
  const out = probe(READ_WA, { withGuard: true, env: { WHATSAPP_ACCESS_TOKEN: 'fake_real_secret' } });
  assert.equal(out, '');
});

test('clears every credential on the list, not just WhatsApp', () => {
  const snippet =
    'process.stdout.write(JSON.stringify(' +
    JSON.stringify(OUTBOUND_PROVIDER_CREDENTIALS) +
    '.map((k) => process.env[k])))';
  const seeded = Object.fromEntries(OUTBOUND_PROVIDER_CREDENTIALS.map((k) => [k, 'fake_real_secret']));
  const values = JSON.parse(probe(snippet, { withGuard: true, env: seeded }));
  assert.equal(values.length, OUTBOUND_PROVIDER_CREDENTIALS.length);
  for (const [i, v] of values.entries()) {
    assert.equal(v, '', `${OUTBOUND_PROVIDER_CREDENTIALS[i]} was not cleared`);
  }
});

test('covers the credentials behind every real send path', () => {
  // Each of these gates a real outbound call in src/channels or src/close.
  for (const key of [
    'WHATSAPP_ACCESS_TOKEN',
    'RESEND_API_KEY',
    'IG_BRAND_ACCESS_TOKEN',
    'RAZORPAY_KEY_ID',
    'RAZORPAY_KEY_SECRET',
    'VOICE_TELEPHONY_API_KEY',
    'VOICE_AGENT_API_KEY',
    'GOOGLE_CALENDAR_REFRESH_TOKEN',
  ]) {
    assert.ok(OUTBOUND_PROVIDER_CREDENTIALS.includes(key), `${key} missing from the guard list`);
  }
});

console.log('Section 1b — credentials that must stay non-empty are neutered, not cleared');

test('TELEGRAM_BOT_TOKEN is replaced with a fake, never left real', () => {
  const out = probe('process.stdout.write(String(process.env.TELEGRAM_BOT_TOKEN))', {
    withGuard: true,
    env: { TELEGRAM_BOT_TOKEN: '123456:REAL-LOOKING-BOT-TOKEN' },
  });
  assert.equal(out, NEUTERED_CREDENTIALS.TELEGRAM_BOT_TOKEN);
});

test('it stays NON-empty — 14 root tests neither stub it nor use the preamble', () => {
  // Clearing it to '' would fail the zod EnvSchema at import time for those.
  assert.ok(NEUTERED_CREDENTIALS.TELEGRAM_BOT_TOKEN.length > 0);
});

test('a test that deletes DISABLE_TELEGRAM_SEND still cannot reach the real bot', () => {
  // tests/unit/voice-note-sequence-step.test.mjs does exactly this to exercise the send
  // path; with the operator's real token that became a live Telegram API call.
  const out = probe(
    "delete process.env.DISABLE_TELEGRAM_SEND; process.stdout.write(String(process.env.TELEGRAM_BOT_TOKEN))",
    { withGuard: true, env: { TELEGRAM_BOT_TOKEN: '123456:REAL-LOOKING-BOT-TOKEN' } },
  );
  assert.equal(out, NEUTERED_CREDENTIALS.TELEGRAM_BOT_TOKEN);
});

console.log('Section 2 — cleared-to-empty makes the existing `||=` convention work');

test('a test’s `||=` stub applies once the guard has cleared the real value', () => {
  const out = probe(
    "process.env.WHATSAPP_ACCESS_TOKEN ||= 'stub-wa-token'; process.stdout.write(process.env.WHATSAPP_ACCESS_TOKEN)",
    { withGuard: true, env: { WHATSAPP_ACCESS_TOKEN: 'fake_real_secret' } },
  );
  assert.equal(out, 'stub-wa-token');
});

test('without the guard the same `||=` is a no-op — the real value wins', () => {
  const out = probe(
    "process.env.WHATSAPP_ACCESS_TOKEN ||= 'stub-wa-token'; process.stdout.write(process.env.WHATSAPP_ACCESS_TOKEN)",
    { withGuard: false, env: { WHATSAPP_ACCESS_TOKEN: 'fake_real_secret' } },
  );
  assert.equal(out, 'fake_real_secret');
});

console.log('Section 3 — dotenv cannot resurrect a cleared credential');

test('dotenv/config leaves a present-but-empty key alone (non-override default)', () => {
  // The ordering property the fix depends on: the guard runs first via --import,
  // so by the time any dist module triggers dotenv the key already exists.
  const out = probe(
    "import('dotenv/config').then(() => process.stdout.write(String(process.env.WHATSAPP_ACCESS_TOKEN)))",
    { withGuard: true, env: {} },
  );
  assert.equal(out, '', 'dotenv overrode a guard-cleared credential — the whole guard is defeated');
});

console.log('Section 4 — connection/identity vars are intentionally left alone');

test('MONGODB_URI / REDIS_URL are not cleared (preamble still owns them)', () => {
  const out = probe(
    'process.stdout.write(JSON.stringify([process.env.MONGODB_URI, process.env.REDIS_URL]))',
    { withGuard: true, env: { MONGODB_URI: 'mongodb://real:27017/x', REDIS_URL: 'redis://real:6379' } },
  );
  assert.deepEqual(JSON.parse(out), ['mongodb://real:27017/x', 'redis://real:6379']);
});

console.log('Section 5 — the guard is actually wired into the test scripts');

test('every test:* npm script goes through the runner, and the runner preloads the guard', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  for (const script of ['test', 'test:unit', 'test:safety', 'test:integration']) {
    assert.ok(pkg.scripts[script]?.includes('tests/run.mjs'), `npm script "${script}" bypasses tests/run.mjs`);
  }
  const runner = readFileSync(new URL('../run.mjs', import.meta.url), 'utf8');
  assert.ok(runner.includes("'env-guard.cjs'"), 'tests/run.mjs does not preload env-guard.cjs');
  // NODE_OPTIONS is inherited by spawned children, and node rejects `--import`
  // whenever a child also passes `--input-type=module`, so the preload must be CJS.
  assert.ok(runner.includes('--require=') && !runner.includes('--import='), 'the preload must be --require');
});

test('the ESM wrapper re-exports the same list as the CJS guard', async () => {
  const { createRequire } = await import('node:module');
  const cjs = createRequire(import.meta.url)('../helpers/env-guard.cjs');
  assert.deepEqual(cjs.OUTBOUND_PROVIDER_CREDENTIALS, OUTBOUND_PROVIDER_CREDENTIALS);
});

test('tests/helpers/env-preamble.mjs imports the guard for direct `node test-x.mjs` runs', () => {
  const preamble = readFileSync(new URL('../helpers/env-preamble.mjs', import.meta.url), 'utf8');
  assert.ok(preamble.includes("import './env-guard.mjs'"));
});

await Promise.all(pending);

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
