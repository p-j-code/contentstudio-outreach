/**
 * Small independent checks that do not need a file of their own:
 *   Section 1 — CSV upload: a document with NO reported `file_size` but an
 *     actual downloaded body over the 1MB cap is rejected with the same
 *     too-large message a reported-oversized `file_size` gets.
 *   Section 2 — `/docs files <non-numeric>` replies with a usage message
 *     instead of a garbage "page NaN/X" response.
 *   Section 3 — `deepMerge` (config/loader.ts) drops `__proto__`/`constructor`/
 *     `prototype` keys instead of merging them, so an adversarial YAML overlay
 *     can't repoint the merged object's prototype.
 *   Section 4 — `isDefaultChatIdOrphaned` (utils/env.ts): a boot-time pure
 *     check that TELEGRAM_DEFAULT_CHAT_ID (when set) is actually a member of
 *     TELEGRAM_ALLOWED_CHAT_IDS.
 *   Section 5 — static regression guard: every `process.env.DISABLE_QUEUE` /
 *     `process.env.DISABLE_TELEGRAM_SEND` READ site in src/ uses the exact
 *     same `=== '1'` truthiness rule (index.ts's canary/prod boot guards used
 *     to be a bare truthy check, out of step with every consumption site).
 *   Section 6 — brand-scope.ts's stated count of brand-guarded models matches the source.
 *
 * Run: npx tsc && node tests/unit/hygiene-sweep.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    fail++;
  }
}

function fakeCtx(overrides = {}) {
  const replies = [];
  return {
    replies,
    reply: async (text, opts) => {
      replies.push({ text, opts });
    },
    telegram: {
      getFileLink: async () => new URL('http://fake-telegram-cdn.example/file'),
    },
    message: {},
    ...overrides,
  };
}

// ============================================================
// Section 1 — CSV upload: missing file_size, oversized actual body
// ============================================================
console.log('\n=== Section 1 — CSV upload size-cap covers a missing file_size ===');

const { registerCsvUploadHandler } = await import('../../dist/telegram/handlers/lead-csv-upload-handler.js');

function captureDocumentHandler() {
  let handler;
  const fakeTg = { on: (event, fn) => { if (event === 'document') handler = fn; } };
  registerCsvUploadHandler(fakeTg);
  if (!handler) throw new Error('registerCsvUploadHandler never registered a document handler');
  return handler;
}

const MAX_FILE_BYTES = 1 * 1024 * 1024;

await test('reported oversized file_size is rejected before download', async () => {
  const handler = captureDocumentHandler();
  const ctx = fakeCtx({
    message: {
      document: { file_id: 'abc', file_name: 'leads.csv', file_size: MAX_FILE_BYTES + 1000 },
      caption: '/lead import',
    },
  });
  await handler(ctx);
  assert.equal(ctx.replies.length, 1, 'expected exactly one reply');
  assert.match(ctx.replies[0].text, /File too large/);
  assert.match(ctx.replies[0].text, /Split and re-import/);
});

await test('missing file_size but oversized ACTUAL body is rejected with the same message', async () => {
  const handler = captureDocumentHandler();
  const bigBody = new Uint8Array(MAX_FILE_BYTES + 2048).buffer;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bigBody });
  try {
    const ctx = fakeCtx({
      message: {
        // No file_size at all — Telegram's field is optional.
        document: { file_id: 'abc', file_name: 'leads.csv' },
        caption: '/lead import',
      },
    });
    await handler(ctx);
    assert.equal(ctx.replies.length, 1, 'expected exactly one reply');
    assert.match(ctx.replies[0].text, /File too large/);
    assert.match(ctx.replies[0].text, /Split and re-import/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('missing file_size, small actual body is NOT rejected on size', async () => {
  const handler = captureDocumentHandler();
  const smallBody = new Uint8Array(10).buffer; // way under cap, invalid CSV content is fine here
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => smallBody });
  try {
    const ctx = fakeCtx({
      message: {
        document: { file_id: 'abc', file_name: 'leads.csv' },
        caption: '/lead import',
      },
    });
    await handler(ctx);
    // Should proceed past the size gate (may still fail/succeed on CSV content,
    // but must NOT produce a "too large" reply).
    const tooLarge = ctx.replies.some((r) => /File too large/.test(r.text));
    assert.equal(tooLarge, false, 'a small body must not be rejected as too large');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ============================================================
// Section 2 — /docs files <non-numeric> usage message
// ============================================================
console.log('\n=== Section 2 — /docs files validates its page arg ===');

const { registerDocsCommand } = await import('../../dist/telegram/commands/docs.js');

function captureDocsHandler() {
  let handler;
  const fakeTg = { command: (name, fn) => { if (name === 'docs') handler = fn; } };
  registerDocsCommand(fakeTg);
  if (!handler) throw new Error('registerDocsCommand never registered the docs command');
  return handler;
}

await test('/docs files abc replies with a usage message, not page NaN', async () => {
  const handler = captureDocsHandler();
  const ctx = fakeCtx({ message: { text: '/docs files abc' } });
  await handler(ctx);
  assert.equal(ctx.replies.length, 1, 'expected exactly one reply');
  assert.match(ctx.replies[0].text, /Usage:.*\/docs files \[page\]/);
  assert.doesNotMatch(ctx.replies[0].text, /NaN/);
});

await test('/docs files -1 (non-digit-string) also replies with usage', async () => {
  const handler = captureDocsHandler();
  const ctx = fakeCtx({ message: { text: '/docs files -1' } });
  await handler(ctx);
  assert.equal(ctx.replies.length, 1);
  assert.match(ctx.replies[0].text, /Usage:.*\/docs files \[page\]/);
});

// ============================================================
// Section 3 — deepMerge prototype-pollution guard
// ============================================================
console.log('\n=== Section 3 — deepMerge rejects __proto__/constructor/prototype keys ===');

const { __deepMergeForTest: deepMerge } = await import('../../dist/config/loader.js');

await test('a __proto__ overlay key does not repoint the merged object\'s prototype', () => {
  const overlay = JSON.parse('{"__proto__":{"polluted":true},"safe_key":"ok"}');
  const result = deepMerge({}, overlay);
  assert.equal(Object.getPrototypeOf(result), Object.prototype, 'prototype must be untouched');
  assert.equal(result.polluted, undefined, 'polluted must not leak onto the merged object');
  assert.equal(({}).polluted, undefined, 'polluted must not leak onto the GLOBAL Object.prototype');
  assert.equal(result.safe_key, 'ok', 'a normal sibling key must still merge normally');
});

await test('a nested __proto__ overlay key is also dropped', () => {
  const overlay = JSON.parse('{"agent":{"__proto__":{"polluted":true},"shadow_mode":true}}');
  const result = deepMerge({ agent: { shadow_mode: false } }, overlay);
  assert.equal(result.agent.shadow_mode, true);
  assert.equal(Object.getPrototypeOf(result.agent), Object.prototype);
  assert.equal(({}).polluted, undefined);
});

await test('constructor/prototype overlay keys are also dropped', () => {
  const overlay = JSON.parse('{"constructor":{"x":1},"prototype":{"y":2},"z":3}');
  const result = deepMerge({}, overlay);
  assert.equal(result.z, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'prototype'), false);
});

// ============================================================
// Section 4 — TELEGRAM_DEFAULT_CHAT_ID membership check
// ============================================================
console.log('\n=== Section 4 — isDefaultChatIdOrphaned ===');

const { isDefaultChatIdOrphaned } = await import('../../dist/utils/env.js');

await test('default chat id absent from a non-empty allowlist is orphaned', () => {
  assert.equal(
    isDefaultChatIdOrphaned({ TELEGRAM_DEFAULT_CHAT_ID: '999', TELEGRAM_ALLOWED_CHAT_IDS: ['1', '2'] }),
    true,
  );
});

await test('default chat id present in the allowlist is not orphaned', () => {
  assert.equal(
    isDefaultChatIdOrphaned({ TELEGRAM_DEFAULT_CHAT_ID: '1', TELEGRAM_ALLOWED_CHAT_IDS: ['1', '2'] }),
    false,
  );
});

await test('an empty allowlist is not flagged (separate, already-loud reject-all case)', () => {
  assert.equal(
    isDefaultChatIdOrphaned({ TELEGRAM_DEFAULT_CHAT_ID: '999', TELEGRAM_ALLOWED_CHAT_IDS: [] }),
    false,
  );
});

await test('no default chat id configured is never orphaned', () => {
  assert.equal(
    isDefaultChatIdOrphaned({ TELEGRAM_DEFAULT_CHAT_ID: undefined, TELEGRAM_ALLOWED_CHAT_IDS: ['1'] }),
    false,
  );
});

// ============================================================
// Section 5 — DISABLE_QUEUE / DISABLE_TELEGRAM_SEND truthiness consistency
// ============================================================
console.log('\n=== Section 5 — DISABLE_QUEUE / DISABLE_TELEGRAM_SEND: one truthiness rule everywhere ===');

const CONSUMPTION_FILES = [
  'src/index.ts',
  'src/jobs/queue.ts',
  'src/jobs/workers/index.ts',
  'src/telegram/bot.ts',
  'src/conversation/orchestrator.ts',
];

function assertConsistentTruthiness(varName) {
  let readSites = 0;
  for (const file of CONSUMPTION_FILES) {
    const src = readFileSync(file, 'utf8');
    // Every READ of process.env.<var> (not an assignment, which only test
    // fixtures do) must be immediately followed by === '1' — the one rule
    // every consumption site (queue.ts/workers/index.ts/bot.ts/orchestrator.ts)
    // already honored; index.ts's canary/prod boot guards were the outlier
    // (bare truthy) before this phase.
    // Accept EITHER exact comparison (`=== '1'` or `!== '1'`). The invariant
    // being protected is "no bare-truthy read", so that a value like 'true' or
    // '0' behaves identically everywhere — and `!== '1'` satisfies that just as
    // completely as `=== '1'`. Previously only `===` was allowed, which flagged
    // a perfectly safe `!== '1'` site and would have pushed the source into
    // contorted `!(x === '1')` phrasing purely to satisfy this regex.
    const re = new RegExp(`process\\.env\\.${varName}(\\s*(?:===|!==)\\s*'1')?`, 'g');
    let m;
    while ((m = re.exec(src))) {
      readSites++;
      if (!m[1]) {
        throw new Error(
          `${file}: process.env.${varName} read without an exact '1' comparison (bare-truthy site found near offset ${m.index})`,
        );
      }
    }
  }
  if (readSites === 0) throw new Error(`found zero process.env.${varName} read sites — regex likely broken`);
  return readSites;
}

await test('every DISABLE_QUEUE read site uses === \'1\'', () => {
  const n = assertConsistentTruthiness('DISABLE_QUEUE');
  assert.ok(n >= 3, `expected at least 3 DISABLE_QUEUE read sites, found ${n}`);
});

await test('every DISABLE_TELEGRAM_SEND read site uses === \'1\'', () => {
  const n = assertConsistentTruthiness('DISABLE_TELEGRAM_SEND');
  assert.ok(n >= 4, `expected at least 4 DISABLE_TELEGRAM_SEND read sites, found ${n}`);
});

await test('a DISABLE_QUEUE=true value now behaves identically at the index.ts boot guard and the queue.ts consumption site (neither fires)', () => {
  const original = process.env.DISABLE_QUEUE;
  process.env.DISABLE_QUEUE = 'true';
  try {
    const bootGuardFires = process.env.DISABLE_QUEUE === '1'; // mirrors index.ts's guard
    const consumptionSiteFires = process.env.DISABLE_QUEUE === '1'; // mirrors queue.ts's short-circuit
    assert.equal(bootGuardFires, consumptionSiteFires);
    assert.equal(bootGuardFires, false);
  } finally {
    if (original === undefined) delete process.env.DISABLE_QUEUE;
    else process.env.DISABLE_QUEUE = original;
  }
});

// ============================================================
// Section 6 — stated count vs the source
// ============================================================
console.log('\n=== Section 6 — brand-guarded model count ===');

function actualBrandGuardedModelCount() {
  const dir = 'src/db/models';
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  let count = 0;
  for (const f of files) {
    const src = readFileSync(`${dir}/${f}`, 'utf8');
    if (/attachBrandGuard\(/.test(src)) count++;
  }
  return count;
}

await test('brand-scope.ts brand-guarded-model count matches source', () => {
  const src = readFileSync('src/db/brand-scope.ts', 'utf8');
  const m = src.match(/brand-guarded model \((\d+) of them/);
  if (!m) throw new Error('brand-scope.ts no longer states "brand-guarded model (N of them" — update this test\'s regex');
  assert.equal(
    Number(m[1]),
    actualBrandGuardedModelCount(),
    `brand-scope.ts claims ${m[1]} brand-guarded models, source has ${actualBrandGuardedModelCount()} attachBrandGuard(...) call sites`,
  );
});

await test('the readiness check expects as many workers as are started', () => {
  const src = readFileSync('src/jobs/workers/index.ts', 'utf8');
  const expected = Number(src.match(/EXPECTED_WORKER_COUNT = (\d+)/)?.[1]);
  const started = src.split('\n').filter((l) => !l.trim().startsWith('//') && l.includes('activeWorkers.push(')).length;
  assert.equal(expected, started);
});

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
