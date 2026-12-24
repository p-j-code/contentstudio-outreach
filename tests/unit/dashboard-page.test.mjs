/**
 * Smoke test for the `/dashboard` HTML page
 * (src/dashboard/page.ts — GET /dashboard).
 *
 * Coverage:
 *   Section 1 — auth: no token / wrong token / DASHBOARD_TOKEN unset all 401;
 *       a correct compatibility query token is exchanged for an HttpOnly
 *       cookie via a clean-URL redirect.
 *   Section 2 — content: the session cookie serves self-contained HTML (no
 *       external CDN <script src=/<link href=), fetches the /api/dashboard/*
 *       endpoints client-side, including the `/eval` pass-rate trend tile
 *       (fills the placeholder — see tests/unit/eval-surfacing.test.mjs for the
 *       endpoint + /eval command coverage) and the Calls panel tile (see
 *       tests/unit/dashboard-api.test.mjs Section 11 + tests/unit/calls-command.test.mjs for the
 *       endpoint + /calls command coverage).
 *   Section 3 — perf: building + serving the page (pure string return, zero
 *       Mongo/AI work) completes in well under the <1s budget.
 *
 * No mongodb-memory-server needed — the page route does zero DB work, it
 * only gates on the token and returns a static HTML string; the underlying
 * numbers are already proven to reconcile with their Telegram-command
 * equivalents by tests/unit/dashboard-api.test.mjs (this page is a pure client of that
 * API, it computes nothing itself).
 *
 * Run: npx tsc && node tests/unit/dashboard-page.test.mjs
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
const TOKEN = 'dashboard-page-test-token-32chars-aa';
process.env.DASHBOARD_TOKEN = TOKEN;

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { createDashboardPageRouter } = await import('../../dist/dashboard/page.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

__setDashboardBrandsForTest(['acme', 'page-brand']);

const router = createDashboardPageRouter();

// Express Router needs req.query PRE-populated (there's no app-level query()
// middleware when calling router.handle() directly) — mirrors
// tests/unit/dashboard-api.test.mjs's callRouter() convention, extended with .type()
// support since this router serves HTML, not JSON.
function callRouter(method, path, query, headers = {}) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code, contentType, responseHeaders) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code, contentType, headers: responseHeaders });
      }
    };
    const res = {
      _code: 200,
      _type: undefined,
      _headers: {},
      status(code) { this._code = code; return this; },
      type(t) { this._type = t; return this; },
      setHeader(name, value) { this._headers[name.toLowerCase()] = value; return this; },
      append(name, value) {
        const key = name.toLowerCase();
        const prior = this._headers[key];
        this._headers[key] = prior === undefined ? value : ([]).concat(prior, value);
        return this;
      },
      json(body) { done(body, this._code, this._type ?? 'application/json', this._headers); return this; },
      send(body) { done(body, this._code, this._type ?? 'text/html', this._headers); return this; },
      redirect(code, location) {
        this._code = code;
        this._headers.location = location;
        done('', this._code, 'text/plain', this._headers);
        return this;
      },
    };
    const req = { method, url: path, path, headers, query, secure: false, header(name) { return headers[name.toLowerCase()]; } };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done({ ok: false, error: 'not_found' }, 404, 'application/json');
    });
    setTimeout(() => {
      if (!resolved) reject(new Error(`Router handler timed out for ${path}`));
    }, 8000);
  });
}

// ============================================================
// Section 1 — auth + clean-URL session exchange
// ============================================================
console.log('\n=== Section 1 — auth ===');

{
  const resp = await callRouter('GET', '/', {}); // no token key at all
  ok('no token → 401', resp.code, 401);
  ok('no token → ok:false', resp.body.ok, false);
}
{
  const resp = await callRouter('GET', '/', { token: 'totally-wrong' });
  ok('wrong token → 401', resp.code, 401);
}
{
  const resp = await callRouter('GET', '/', { token: TOKEN, brand: 'page-brand' });
  ok('correct bootstrap token → 303', resp.code, 303);
  ok('redirect preserves known brand but removes token', resp.headers.location, '/dashboard?brand=page-brand');
  okTrue('bootstrap sets HttpOnly session cookie', String(resp.headers['set-cookie']).includes('HttpOnly'));
  okTrue('bootstrap session cookie is SameSite=Strict', String(resp.headers['set-cookie']).includes('SameSite=Strict'));
}

const bootstrap = await callRouter('GET', '/', { token: TOKEN });
const sessionCookie = String(bootstrap.headers['set-cookie']).split(';')[0];

function get(query = {}) {
  return callRouter('GET', '/', query, { cookie: sessionCookie });
}

{
  const resp = await get();
  ok('session cookie → 200', resp.code, 200);
}
{
  delete process.env.DASHBOARD_TOKEN;
  clearEnvCache();
  const resp = await get();
  ok('DASHBOARD_TOKEN unset → existing session fails closed', resp.code, 401);
  process.env.DASHBOARD_TOKEN = TOKEN;
  clearEnvCache();
}

// ============================================================
// Section 2 — content
// ============================================================
console.log('\n=== Section 2 — content ===');

const resp = await get();
const html = resp.body;

ok('content-type is text/html', resp.contentType, 'text/html');
okTrue('body is a non-empty string', typeof html === 'string' && html.length > 0);
okTrue('starts with <!DOCTYPE html>', html.trim().startsWith('<!DOCTYPE html>'));

// Self-contained: dependency-light, no external CDN <script src=/<link href=.
okTrue('no external <script src=', !/<script[^>]+src=/i.test(html));
okTrue('no external <link ...href="http', !/<link[^>]+href=["']https?:\/\//i.test(html));
okTrue('has an inline <style> block', /<style>/.test(html));
okTrue('has an inline <script> block (vanilla JS, no framework)', /<script>/.test(html));

// Fetches the API endpoints client-side — every number is computed there,
// not duplicated here (see tests/unit/dashboard-api.test.mjs for number-parity coverage).
for (const path of ['/funnel', '/today', '/demos', '/spend', '/kb-hit-rate', '/sequences', '/channels', '/whatsapp', '/calls', '/eval', '/close', '/activity']) {
  okTrue(`references /api/dashboard${path}`, html.includes(`'${path}'`));
}
okTrue("builds API URLs under '/api/dashboard'", html.includes("'/api/dashboard'"));

// The secret is exchanged server-side; browser JS neither reads nor forwards it.
okTrue('does not read token from location.search', !html.includes("params.get('token')"));
okTrue('does not append token to API URLs', !html.includes("qs.set('token'"));
okTrue('API fetches use the same-origin session cookie', html.includes("credentials: 'same-origin'"));
ok('dashboard response is no-store', resp.headers['cache-control'], 'no-store, max-age=0');
ok('dashboard response suppresses referrers', resp.headers['referrer-policy'], 'no-referrer');

// Renders via textContent, not innerHTML, for Mongo-sourced strings (XSS safety).
okTrue('renders dynamic fields via textContent (not innerHTML)', html.includes('.textContent'));
okTrue('never uses innerHTML for dynamic content', !html.includes('innerHTML'));

// the eval pass-rate trend tile is now live (fills the placeholder).
okTrue('renders the eval pass-rate trend tile (no longer a placeholder)', /[Ee]val pass-rate trend/.test(html));

// the WhatsApp funnel panel tile is now live.
okTrue('renders the WhatsApp panel tile', /<h2>WhatsApp<\/h2>/.test(html));

// the Calls panel tile is now live.
okTrue('renders the Calls panel tile', /<h2>Calls<\/h2>/.test(html));

// the Close (revenue/close-stage) panel tile is now live.
okTrue('renders the Close panel tile', /<h2>Close<\/h2>/.test(html));

// Every acceptance-criteria section has a DOM anchor to render into.
for (const id of [
  'funnel-body', 'today-discovery-runs', 'today-enriched', 'today-sends',
  'demos-count', 'spend-total', 'spend-ceiling', 'kb-hit-rate', 'planner-share',
  'seq-top', 'seq-bottom', 'channels-body', 'eval-routing', 'eval-copy',
  'eval-regression-note', 'eval-trend-body', 'activity-body',
  'wa-sends', 'wa-delivered', 'wa-read', 'wa-replies', 'wa-window-open', 'wa-demos',
  'wa-optin-rate', 'wa-optin-count', 'wa-templates-approved', 'wa-templates-attention',
  'wa-spend', 'wa-spend-pct',
  'calls-placed', 'calls-connect-rate', 'calls-booking-rate', 'calls-avg-duration',
  'calls-dnc-hits', 'calls-escalations', 'calls-transcripts-body',
  'close-proposals-sent', 'close-rate', 'close-revenue', 'close-no-show-rate',
  'close-avg-demo-to-won', 'close-tier-body', 'close-sequence-body',
]) {
  okTrue(`has DOM anchor id="${id}"`, html.includes(`id="${id}"`));
}

// ============================================================
// Section 3 — perf (<1s to build + serve; zero Mongo/AI work in the route)
// ============================================================
console.log('\n=== Section 3 — perf ===');

{
  const t0 = Date.now();
  const r = await get();
  const elapsedMs = Date.now() - t0;
  ok('perf: 200 on correct token', r.code, 200);
  okTrue(`perf: served in well under 1000ms budget (${elapsedMs}ms)`, elapsedMs < 1000);
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
if (fail > 0) process.exit(1);
process.exit(0);
