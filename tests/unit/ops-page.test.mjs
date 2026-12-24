/**
 * Serving tests for the ops console page (/ops).
 *
 * The failure this is really guarding against is the one the Dockerfile warns
 * about twice: assets that exist in the repo but never reach the running
 * process, giving a console whose API answers while every module 404s. So this
 * boots a real server and actually fetches each asset the shell references.
 *
 * Run: node tests/unit/ops-page.test.mjs
 */

import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_ops_page';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'test-ops-page-token-0123456789';

const TOKEN = process.env.DASHBOARD_TOKEN;

const { createOpsPageRouter, resolveOpsAssetDir } = await import('../../dist/ops/page.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
__setDashboardBrandsForTest(['acme']);

const app = express();
app.use('/ops', createOpsPageRouter());
const server = await new Promise((resolve) => {
  const s = app.listen(0, () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg ?? 'mismatch'} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

const auth = { 'x-dashboard-token': TOKEN };

await check('asset directory resolves to a real shipped location', async () => {
  const dir = resolveOpsAssetDir();
  const { existsSync } = await import('node:fs');
  assert(existsSync(`${dir}/app.js`), `app.js not found under ${dir} — public/ is not reachable from dist/`);
});

await check('the shell requires auth', async () => {
  const res = await fetch(`${base}/ops/?brand=acme`);
  eq(res.status, 401, 'an unauthenticated visitor must get 401, not the console');
});

await check('assets require auth too', async () => {
  // Otherwise the app source is readable by anyone who can reach the port.
  const res = await fetch(`${base}/ops/app.js`);
  eq(res.status, 401);
});

await check('the shell renders for an authenticated operator', async () => {
  const res = await fetch(`${base}/ops/?brand=acme`, { headers: auth });
  eq(res.status, 200);
  const html = await res.text();
  assert(html.includes('<div id="root">'), 'mount point missing');
  assert(html.includes('/ops/app.js'), 'entry module not referenced');
  assert(html.includes('importmap'), 'import map missing — vendored preact hooks would fail to resolve');
});

await check('CSP allows self-hosted modules and blocks framing', async () => {
  const res = await fetch(`${base}/ops/?brand=acme`, { headers: auth });
  const csp = res.headers.get('content-security-policy');
  assert(csp.includes("script-src 'self'"), `script-src must allow 'self' or every module is blocked — got: ${csp}`);
  assert(csp.includes("frame-ancestors 'none'"), 'console must not be framable');
  assert(csp.includes("connect-src 'self'"), 'API calls must be same-origin only');
});

await check('every module the app imports is actually served', async () => {
  // Walks the real import graph from the entry point, so a typo'd or
  // unshipped path fails here instead of as a blank screen in production.
  const seen = new Set();
  const queue = ['/ops/app.js'];
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);

    const res = await fetch(`${base}${path}`, { headers: auth });
    eq(res.status, 200, `${path} did not serve`);
    const src = await res.text();

    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = m[1];
      const dir = path.slice(0, path.lastIndexOf('/'));
      const resolved = new URL(spec, `http://x${dir}/`).pathname;
      queue.push(resolved);
    }
  }
  assert(seen.size >= 6, `expected the full module graph, only walked ${seen.size}: ${[...seen].join(', ')}`);
  for (const required of ['/ops/app.js', '/ops/api.js', '/ops/ui.js', '/ops/vendor/preact.mjs', '/ops/vendor/htm.mjs']) {
    assert(seen.has(required), `${required} was never reached from the entry point`);
  }
});

await check('the stylesheet serves', async () => {
  const res = await fetch(`${base}/ops/styles.css`, { headers: auth });
  eq(res.status, 200);
  assert((await res.text()).includes('.msg'), 'stylesheet looks wrong');
});

await check('the vendored hooks build resolves its bare specifier via the import map', async () => {
  const res = await fetch(`${base}/ops/vendor/hooks.mjs`, { headers: auth });
  eq(res.status, 200);
  const src = await res.text();
  assert(src.includes('"preact"') || src.includes("'preact'"), 'hooks build should import the bare specifier');
  const shell = await (await fetch(`${base}/ops/?brand=acme`, { headers: auth })).text();
  assert(shell.includes('"preact":"/ops/vendor/preact.mjs"'), 'import map must map the bare specifier the build needs');
});

await check('dotfiles are not served', async () => {
  const res = await fetch(`${base}/ops/.env`, { headers: auth });
  assert(res.status >= 400, 'dotfiles must not be readable');
});

server.close();

if (failures.length > 0) {
  console.error(`\n❌ test-ops-page: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-ops-page: all ${passed} checks passed`);
