/**
 * tests/unit/dashboard-funnel-no-show.test.mjs 
 *
 * The dashboard funnel (src/dashboard/api.ts's PIPELINE_STAGES / getFunnel())
 * previously omitted `no_show` (lead.ts's demo_booked -> no_show CAS
 * transition) from its stage list. A lead sitting in `no_show` still
 * matched getFunnel's `{brand, deleted_at:null}` aggregate `$match`, so it was
 * silently dropped from every stage bucket — the funnel's own stage counts
 * summed to LESS than the brand's total active lead count.
 *
 * Proves: for a brand with a lead in every pipeline_stage INCLUDING no_show,
 * the funnel response's stage counts sum EXACTLY to the brand's total active
 * (non-soft-deleted) lead count — no stage's leads vanish from the total.
 *
 * Run: npx tsc && node tests/unit/dashboard-funnel-no-show.test.mjs
 */

import mongoose from 'mongoose';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
const TOKEN = 'dashboard-funnel-no-show-token-32ch';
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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { createDashboardRouter, __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');

__setDashboardBrandsForTest(['acme', 'funnel-no-show-brand']);

const router = createDashboardRouter();

// Express Router needs req.query PRE-populated (mirrors tests/unit/dashboard-api.test.mjs's
// callRouter() convention — no app-level query() middleware here).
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

const BRAND = 'funnel-no-show-brand';

// One lead per every Lead.pipeline_stage enum value (lead.ts), including
// no_show — plus a soft-deleted lead that must stay excluded from the total.
const ALL_STAGES = [
  'cold', 'touched', 'engaged', 'demo_booked', 'demo_done', 'negotiating',
  'verbal_yes', 'won', 'onboarding_kickoff', 'onboarding_in_progress',
  'activated', 'healthy', 'expansion_ready', 'at_risk', 'churned',
  'lost', 'parked', 'do_not_contact', 'no_show',
];

for (const stage of ALL_STAGES) {
  await Lead.create({ brand: BRAND, source: 'mock', business_name: `${stage} Co`, pipeline_stage: stage });
}
await Lead.create({ brand: BRAND, source: 'mock', business_name: 'Soft Deleted Co', pipeline_stage: 'cold', deleted_at: new Date() });

const resp = await get('/funnel', { brand: BRAND });
ok('funnel 200', resp.code, 200);

const byStage = Object.fromEntries(resp.body.funnel.map((r) => [r.stage, r.count]));
ok('no_show stage present in funnel response', 'no_show' in byStage, true);
ok('no_show count is 1', byStage.no_show, 1);

const sumOfStages = resp.body.funnel.reduce((sum, r) => sum + r.count, 0);
const totalActiveLeads = await Lead.countDocuments({ brand: BRAND, deleted_at: null });

ok(`funnel stage counts sum to ${ALL_STAGES.length} (one lead per stage)`, sumOfStages, ALL_STAGES.length);
ok('funnel stage sum EXACTLY equals total active lead count (no leads dropped)', sumOfStages, totalActiveLeads);

const totalIncludingDeleted = await Lead.countDocuments({ brand: BRAND });
ok('soft-deleted lead correctly excluded from the funnel total', sumOfStages, totalIncludingDeleted - 1);

await stopTestMongo();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
