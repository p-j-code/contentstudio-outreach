/**
 * Test runner: every test file runs in its own Node process.
 *
 *   node tests/run.mjs                 # unit + integration
 *   node tests/run.mjs unit            # tests/unit/*.test.mjs
 *   node tests/run.mjs integration     # tests/integration/run-all.mjs
 *   node tests/run.mjs safety          # the guards that stop an unwanted send
 *   node tests/run.mjs unit whitelist  # only files whose name contains "whitelist"
 *
 * Tests import the compiled output, so run `npm run build` first (the npm
 * scripts do). `tests/helpers/env-guard.cjs` is preloaded into every process:
 * it blanks provider credentials so a real `.env` can never cause a real send.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'tests', 'helpers', 'env-guard.cjs');
const TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS ?? 180_000);
const WORKERS = Number(process.env.TEST_WORKERS ?? Math.max(1, Math.min(6, availableParallelism() - 1)));

/** File-name fragments that make up the `safety` group. */
const SAFETY = [
  'suppression', 'unsub', 'whitelist', 'draft-status-gate', 'approval-timeout-sweep', 'fail-closed-secrets',
  'send-counter', 'send-retry-safety', 'channel-caps', 'compliance-gates', 'canary-email-send', 'dispatch-hardening',
  'env-guard', 'review-gate', 'inbound-pause', 'consent', 'safe-defaults', 'content-posted', 'template-blanks',
];

const [group = 'all', filter = ''] = process.argv.slice(2);
const unit = readdirSync(path.join(ROOT, 'tests', 'unit'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => `tests/unit/${f}`);
const integration = ['tests/integration/run-all.mjs'];

const groups = {
  all: [...integration, ...unit],
  unit,
  integration,
  safety: unit.filter((f) => SAFETY.some((s) => f.includes(s))),
};
if (!groups[group]) {
  console.error(`Unknown group "${group}". Use one of: ${Object.keys(groups).join(', ')}`);
  process.exit(2);
}
const files = groups[group].filter((f) => f.includes(filter));

const env = {
  ...process.env,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${JSON.stringify(GUARD)}`].filter(Boolean).join(' '),
};

function run(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [file], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => {
      output += `\nTimed out after ${TIMEOUT_MS} ms`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ file, ok: code === 0, output, seconds: ((Date.now() - started) / 1000).toFixed(1) });
    });
  });
}

const failures = [];
const queue = [...files];
await Promise.all(
  Array.from({ length: Math.min(WORKERS, files.length) }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const result = await run(file);
      console.log(`${result.ok ? 'pass' : 'FAIL'}  ${file} (${result.seconds}s)`);
      if (!result.ok) failures.push(result);
    }
  }),
);

for (const { file, output } of failures) {
  console.error(`\n--- ${file} ---\n${output.slice(-6000)}`);
}
console.log(`\n${files.length} test files: ${files.length - failures.length} passed, ${failures.length} failed`);
process.exit(failures.length > 0 || files.length === 0 ? 1 : 0);
