/**
 * Integration test for The design's surfacing half —
 * `getSourceRoiPanel()` (src/dashboard/api.ts), `GET /api/dashboard/source-roi`,
 * and the `/sources` Telegram command (src/telegram/commands/sources.ts).
 *
 * Coverage:
 *   Section 1 — getSourceRoiPanel(): per-source leads/demos/won/cost_per_demo/
 *       cost_per_won/allocation_share, hand-computed against seeded
 *       DiscoveryRun + Lead fixtures for two sources of differing quality.
 *       cost_per_demo/cost_per_won are proven null (not Infinity/NaN — JSON
 *       has no Infinity) for the zero-conversion source. Allocation shares
 *       are proven to sum to ~1 and respect the configured floor.
 *   Section 2 — brand isolation: a second, distinctly-named brand's discovery
 *       activity never leaks into the first brand's panel.
 *   Section 3 — GET /api/dashboard/source-roi: auth gating (mirrors every
 *       other dashboard route) and an EXACT reconciliation against a direct
 *       getSourceRoiPanel() call over the same brand/window.
 *   Section 4 — /sources Telegram command: usage-free default, explicit
 *       days + brand, empty-window message.
 *   Section 5 — reconciliation: /sources's reply numbers match a direct
 *       getSourceRoiPanel() call (the SAME reader the dashboard endpoint
 *       calls) — proves the command and the dashboard panel can never
 *       disagree, mirroring tests/unit/calls-command.test.mjs Section 4's convention.
 *   Section 6 — static check: sources.ts imports no aiClient (zero-AI-cost
 *       read command, matching the /score / /cost / /calls convention).
 *
 * Run: npx tsc && node tests/unit/sources-command.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
const TOKEN = 'sources-test-token-32chars-aaaaaaaaa';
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

function okApprox(label, value, expected, tolerance = 0.001) {
  if (typeof value === 'number' && Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value} ≈ ${expected})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected}, got ${JSON.stringify(value)}`);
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { getSourceRoiPanel, createDashboardRouter, __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { registerSourcesCommand, formatSourceRoi } = await import('../../dist/telegram/commands/sources.js');

// ============================================================
// Fixtures — SOURCE_A: two sources of differing quality/conversion.
// ============================================================
console.log('\n=== Section 1 — getSourceRoiPanel() ===');

const SOURCE_A = 'sources-brand-a';
const SOURCE_B = 'sources-brand-b';
const now = new Date();
__setDashboardBrandsForTest(['acme', SOURCE_A, SOURCE_B]);

// 'mock' — high quality, converts (1 demo_booked + 1 won).
await DiscoveryRun.create({
  brand: SOURCE_A, source: 'mock', geo: 'Pune', started_at: now,
  cost_inr: 100, candidates_found: 10, duplicates_skipped: 0,
});
await Lead.create({
  brand: SOURCE_A, source: 'mock', business_name: 'Mock Demo Co',
  first_discovered_via: 'mock', icp_score: 80, tier: 'A',
  pipeline_stage: 'demo_booked', createdAt: now, updatedAt: now,
});
await Lead.create({
  brand: SOURCE_A, source: 'mock', business_name: 'Mock Won Co',
  first_discovered_via: 'mock', icp_score: 90, tier: 'A',
  pipeline_stage: 'won', createdAt: now, updatedAt: now,
});

// 'gmaps' — lower quality, zero conversions yet.
await DiscoveryRun.create({
  brand: SOURCE_A, source: 'gmaps', geo: 'Pune', started_at: now,
  cost_inr: 200, candidates_found: 20, duplicates_skipped: 0,
});
await Lead.create({
  brand: SOURCE_A, source: 'gmaps', business_name: 'Gmaps Cold Co',
  first_discovered_via: 'gmaps', icp_score: 30, tier: 'C',
  pipeline_stage: 'cold', createdAt: now, updatedAt: now,
});

{
  const panel = await getSourceRoiPanel(SOURCE_A, 30);
  ok('window_days echoed', panel.window_days, 30);
  ok('two sources present', panel.sources.length, 2);

  const mock = panel.sources.find((s) => s.source === 'mock');
  const gmaps = panel.sources.find((s) => s.source === 'gmaps');
  okTrue('mock source present', !!mock);
  okTrue('gmaps source present', !!gmaps);

  ok('mock: leads=2', mock.leads, 2);
  ok('mock: demos=2 (demo_booked + won both count as demo-or-beyond)', mock.demos, 2);
  ok('mock: won=1', mock.won, 1);
  okApprox('mock: cost_per_demo=100/2=50', mock.cost_per_demo, 50);
  okApprox('mock: cost_per_won=100/1=100', mock.cost_per_won, 100);

  ok('gmaps: leads=1', gmaps.leads, 1);
  ok('gmaps: demos=0', gmaps.demos, 0);
  ok('gmaps: won=0', gmaps.won, 0);
  ok('gmaps: cost_per_demo=null (zero demos, not Infinity/NaN)', gmaps.cost_per_demo, null);
  ok('gmaps: cost_per_won=null (zero closes, not Infinity/NaN)', gmaps.cost_per_won, null);

  // Allocation shares: both sources have runs>0 so both are eligible; shares
  // sum to ~1 and each respects the configured floor (default 10%).
  const shareSum = panel.sources.reduce((s, r) => s + r.allocation_share, 0);
  okApprox('allocation shares sum to ~1', shareSum, 1, 0.01);
  okTrue('mock allocation_share >= 0.10 floor', mock.allocation_share >= 0.0999);
  okTrue('gmaps allocation_share >= 0.10 floor', gmaps.allocation_share >= 0.0999);
  okTrue(
    'mock (higher quality/conversion) share >= gmaps share',
    mock.allocation_share >= gmaps.allocation_share,
  );
}

// ============================================================
// Section 2 — brand isolation
// ============================================================
console.log('\n=== Section 2 — brand isolation ===');

await DiscoveryRun.create({
  brand: SOURCE_B, source: 'referral', geo: 'Delhi', started_at: now,
  cost_inr: 50, candidates_found: 5, duplicates_skipped: 0,
});
await Lead.create({
  brand: SOURCE_B, source: 'referral', business_name: 'Other Brand Co',
  first_discovered_via: 'referral', icp_score: 60, tier: 'B',
  pipeline_stage: 'cold', createdAt: now, updatedAt: now,
});

{
  const panelA = await getSourceRoiPanel(SOURCE_A, 30);
  okTrue(
    'brand isolation: brand-B source (referral) never leaks into brand-A panel',
    !panelA.sources.some((s) => s.source === 'referral'),
  );
  const panelB = await getSourceRoiPanel(SOURCE_B, 30);
  ok('brand isolation: brand-B panel has exactly its own source', panelB.sources.length, 1);
  ok('brand isolation: brand-B source is referral', panelB.sources[0].source, 'referral');
  ok('brand isolation: brand-B leads=1 (not polluted by brand A)', panelB.sources[0].leads, 1);
}

// ============================================================
// Section 3 — GET /api/dashboard/source-roi
// ============================================================
console.log('\n=== Section 3 — dashboard endpoint ===');

const router = createDashboardRouter();

function callRouter(method, path, query, headers = {}) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const done = (body, code) => {
      if (!resolved) {
        resolved = true;
        resolve({ body, code });
      }
    };
    const res = {
      _code: 200,
      _headers: {},
      status(code) { this._code = code; return this; },
      setHeader(name, value) { this._headers[name.toLowerCase()] = value; return this; },
      json(body) { done(body, this._code); return this; },
    };
    const req = { method, url: path, path, headers, query, header(name) { return headers[name.toLowerCase()]; } };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else done({ ok: false, error: 'not_found' }, 404);
    });
    setTimeout(() => {
      if (!resolved) reject(new Error(`Router handler timed out for ${path}`));
    }, 8000);
  });
}

function get(path, query = {}) {
  return callRouter('GET', path, query, { 'x-dashboard-token': TOKEN });
}

{
  const resp = await callRouter('GET', '/source-roi', { brand: SOURCE_A });
  ok('no token → 401', resp.code, 401);
}
{
  const resp = await callRouter('GET', '/source-roi', { token: 'wrong', brand: SOURCE_A });
  ok('wrong token → 401', resp.code, 401);
}
{
  const resp = await get('/source-roi', { brand: SOURCE_A, days: '30' });
  ok('correct token → 200', resp.code, 200);
  ok('endpoint echoes brand', resp.body.brand, SOURCE_A);
  ok('endpoint echoes window_days', resp.body.window_days, 30);

  const direct = await getSourceRoiPanel(SOURCE_A, 30);
  ok(
    'endpoint sources EXACTLY reconcile with a direct getSourceRoiPanel() call',
    resp.body.sources,
    direct.sources,
  );
}

// ============================================================
// Section 4 — /sources Telegram command
// ============================================================
console.log('\n=== Section 4 — /sources subcommands ===');

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      const names = Array.isArray(name) ? name : [name];
      for (const n of names) handlers[n] = handler;
    },
    catch() {},
    _handlers: handlers,
  };
}

const tg = fakeTelegraf();
registerSourcesCommand(tg);
const handler = tg._handlers.sources;
okTrue('registerSourcesCommand registered a "sources" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = { message: { text } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

{
  const reply = await invoke(`/sources 30 ${SOURCE_A}`);
  okTrue('/sources shows the header', reply.msg.includes('Source ROI'));
  okTrue('/sources shows the mock source', reply.msg.includes('`mock`'));
  okTrue('/sources shows the gmaps source', reply.msg.includes('`gmaps`'));
  okTrue('/sources shows cost/demo for mock', reply.msg.includes('₹50.00'));
  okTrue('/sources shows cost/won for mock', reply.msg.includes('₹100.00'));
  okTrue('/sources shows — for gmaps (no conversions yet)', reply.msg.includes('—'));
}

{
  const emptyBrand = 'sources-empty-brand';
  const reply = await invoke(`/sources 30 ${emptyBrand}`);
  okTrue('/sources on an empty brand says so', reply.msg.includes('No discovery activity'));
}

// ============================================================
// Section 5 — /sources reconciles with getSourceRoiPanel()
// ============================================================
console.log('\n=== Section 5 — reconciliation ===');

{
  const direct = await getSourceRoiPanel(SOURCE_A, 30);
  const expected = formatSourceRoi(direct.sources, SOURCE_A, direct.window_days);
  const reply = await invoke(`/sources 30 ${SOURCE_A}`);
  ok(
    '/sources reply is byte-identical to formatSourceRoi() over a direct getSourceRoiPanel() call (same reader backs both surfaces)',
    reply.msg,
    expected,
  );
}

// ============================================================
// Section 6 — static check: zero-AI-cost convention
// ============================================================
console.log('\n=== Section 6 — zero-AI-cost convention ===');

{
  const src = readFileSync('./src/telegram/commands/sources.ts', 'utf8');
  okTrue('sources.ts does not import aiClient (Mongo-only read command)', !src.includes('aiClient'));
  okTrue('sources.ts does not import ai-client.js', !src.includes('ai-client.js'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
