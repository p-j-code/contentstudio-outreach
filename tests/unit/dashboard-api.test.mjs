/**
 * Integration test for the visibility-dashboard API
 * (src/dashboard/api.ts — GET /api/dashboard/*).
 *
 * Coverage:
 *   Section 1 — auth: no token / wrong token / DASHBOARD_TOKEN unset all 401;
 *       correct token passes through to the route handler.
 *   Section 2 — /funnel: pipeline_stage counts, soft-deleted leads excluded,
 *       brand isolation ($match:{brand} on the aggregate proven non-vacuously
 *       with a second, distinctly-named brand).
 *   Section 3 — /today: discovery runs/leads + enrichment-proxy + sends, scoped
 *       to the IST calendar day (yesterday's rows excluded).
 *   Section 4 — /demos: this-week count reconciles with a direct
 *       rankSequenceStrategies() call.
 *   Section 5 — /spend: total_inr/ceiling_inr reconcile EXACTLY with the same
 *       todaySpend()/config().forBrand() calls that back /cost.
 *   Section 6 — /kb-hit-rate: kb vs ai outbound-source percentages.
 *   Section 7 — /sequences: top/bottom strategy reconciles with a direct
 *       rankSequenceStrategies() call (same composite_score).
 *   Section 8 — /channels: outbound breakdown by channel, sorted desc.
 *   Section 9 — /whatsapp: sends/delivered/read/replies windowed counts,
 *       opt-in rate, template health (reuses listState() from /platform),
 *       24h-window-open conversation count, demos booked (channel-attributed via
 *       OutreachSequence touches + DEMO_STAGES), and WA spend reconciled EXACTLY
 *       against a direct getSpend()-equivalent total. Brand isolation proven with
 *       a second, distinctly-named brand across every sub-metric.
 *   Section 10 — /activity: recent feed sorted desc, joined to Lead.business_name.
 *   Section 11 — /calls: calls_placed/connect_rate/booking_rate/
 *       avg_duration_sec/dnc_hits/escalations windowed counts, reconciled EXACTLY
 *       against a direct getCallsSummaryForBrand() call (the same fn /calls today
 *       uses — see tests/unit/calls-command.test.mjs Section 4 for the Telegram-side half of
 *       this reconciliation); recent_transcripts joined to Lead.business_name.
 *       Brand isolation proven with a second, distinctly-named brand.
 *   Section 12 — /close: proposals_sent (only Proposals whose
 *       linked Message actually dispatched — approval.status:'sent'),
 *       close_rate, revenue_won_inr (sourced from Lead.revenue_inr, the SAME
 *       field the paid-webhook stamps), no_show_rate,
 *       avg_demo_to_won_days, win_loss_by_tier and win_loss_by_sequence — all
 *       hand-computed against seeded fixtures, not just "endpoint returns
 *       200". A proposal outside the window is proven excluded from the tier
 *       breakdown. Brand isolation proven with a second, distinctly-named
 *       brand.
 *   Section 13 — /retention (part 1): lifecycle_stages counts (7 post-won
 *       pipeline_stage values), health_distribution (a reuse of the SAME
 *       counts, not a second query), and milestone_completion_rate (avg
 *       sent/expected across ONBOARDING_SWEEP_STAGES leads, using the SAME
 *       resolveMilestonesForLead()/milestoneDueAt() functions the daily
 *       onboarding sweep calls) — hand-computed against seeded won_at +
 *       milestones_sent fixtures. A fresh-won lead (nothing due yet) is
 *       proven excluded from the average rather than counted as 0%. Auth
 *       gating and brand isolation proven the same way as every other panel.
 *   Section 13b — /retention (part 2): at_risk_churn_trend (window-over-
 *       window at_risk_since/churned_at event counts, hand-computed against
 *       seeded current-window/prior-window/outside-both-windows fixtures),
 *       expansion_pipeline (expansion_ready/nudges_sent/converted_to_proposal
 *       counts against seeded nudged/converted/not-nudged/proposal-predates-
 *       nudge fixtures), and won_lost_reasons (reconciled EXACTLY against a
 *       direct mineOutcomes() call — the same fn the weekly digest's "Top
 *       signals" line already uses, never re-derived here). Brand isolation
 *       proven for each of the three new aggregations with a second,
 *       distinctly-named brand.
 *
 * Each section uses its OWN throwaway brand slug so aggregate windows can't
 * pick up another section's seed data — assertions are exact counts, not
 * "contains" checks.
 *
 * Run: npx tsc && node tests/unit/dashboard-api.test.mjs
 */

import assert from 'node:assert/strict';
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
const TOKEN = 'dashboard-test-token-32chars-aaaaaaaa';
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

function okApprox(label, value, expected, tolerance = 0.01) {
  if (typeof value === 'number' && Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value.toFixed(3)} ≈ ${expected.toFixed(3)})`);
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

const { createDashboardRouter, __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { PlatformState } = await import('../../dist/db/models/platform-state.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Proposal } = await import('../../dist/db/models/proposal.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { mineOutcomes } = await import('../../dist/learning/outcome-mining.js');
const { todaySpend } = await import('../../dist/telegram/commands/cost.js');
const { getCallsSummaryForBrand } = await import('../../dist/telegram/commands/calls.js');
const { rankSequenceStrategies } = await import('../../dist/outreach/sequence-ranker.js');
const { config } = await import('../../dist/config/loader.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

__setDashboardBrandsForTest([
  'acme', 'auth-check', 'funnel-brand-a', 'funnel-brand-b', 'today-brand',
  'demo-brand', 'spend-brand', 'spend-brand-other', 'kb-brand', 'seq-brand',
  'chan-brand', 'chan-brand-other', 'wa-brand', 'wa-brand-other', 'activity-brand',
  'dash-calls-brand-a', 'dash-calls-brand-b', 'close-brand-a', 'close-brand-b',
  'retention-brand-a', 'retention-brand-b', 'trend-brand-a', 'trend-brand-b',
  'expansion-pipeline-brand-a', 'expansion-pipeline-brand-b', 'wonlost-brand-a',
  'wonlost-brand-b',
]);

const router = createDashboardRouter();

// Express Router needs req.query PRE-populated (there's no app-level query()
// middleware when calling router.handle() directly) — mirrors
// tests/unit/content-posted-webhook.test.mjs's callRouter() convention.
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

function oid() {
  return new mongoose.Types.ObjectId();
}

// ============================================================
// Section 1 — auth
// ============================================================
console.log('\n=== Section 1 — auth ===');

{
  const resp = await callRouter('GET', '/funnel', {}); // no token key at all
  ok('no token → 401', resp.code, 401);
  ok('no token → ok:false', resp.body.ok, false);
}
{
  const resp = await callRouter('GET', '/funnel', { token: 'totally-wrong' });
  ok('wrong token → 401', resp.code, 401);
}
{
  const resp = await callRouter('GET', '/funnel', { token: TOKEN, brand: 'auth-check' });
  ok('query token is not accepted by API routes', resp.code, 401);
}
{
  const resp = await get('/funnel', { brand: 'auth-check' });
  ok('correct token → not 401', resp.code === 401, false);
}
{
  const resp = await get('/funnel', { brand: 'not-in-the-brand-catalog' });
  ok('unknown brand → 400', resp.code, 400);
  ok('unknown brand → stable error', resp.body.error, 'unknown_brand');
}
{
  delete process.env.DASHBOARD_TOKEN;
  clearEnvCache();
  const resp = await get('/funnel', { brand: 'auth-check' }); // "correct" token, but server has none configured
  ok('DASHBOARD_TOKEN unset → fail-closed 401 even with the right-looking token', resp.code, 401);
  process.env.DASHBOARD_TOKEN = TOKEN;
  clearEnvCache();
}

// ============================================================
// Section 2 — /funnel
// ============================================================
console.log('\n=== Section 2 — /funnel ===');

const FUNNEL_A = 'funnel-brand-a';
const FUNNEL_B = 'funnel-brand-b';
await Lead.create({ brand: FUNNEL_A, source: 'mock', business_name: 'Cold Co', pipeline_stage: 'cold' });
await Lead.create({ brand: FUNNEL_A, source: 'mock', business_name: 'Touched Co', pipeline_stage: 'touched' });
await Lead.create({ brand: FUNNEL_A, source: 'mock', business_name: 'Booked Co', pipeline_stage: 'demo_booked' });
await Lead.create({ brand: FUNNEL_A, source: 'mock', business_name: 'No Show Co', pipeline_stage: 'no_show' });
await Lead.create({ brand: FUNNEL_A, source: 'mock', business_name: 'Deleted Co', pipeline_stage: 'cold', deleted_at: new Date() });
await Lead.create({ brand: FUNNEL_B, source: 'mock', business_name: 'Other Brand Co', pipeline_stage: 'cold' });

{
  const resp = await get('/funnel', { brand: FUNNEL_A });
  ok('funnel 200', resp.code, 200);
  const byStage = Object.fromEntries(resp.body.funnel.map((r) => [r.stage, r.count]));
  ok('funnel: 19 stages present (no_show included)', resp.body.funnel.length, 19);
  ok('funnel: cold=1 (soft-deleted excluded)', byStage.cold, 1);
  ok('funnel: touched=1', byStage.touched, 1);
  ok('funnel: demo_booked=1', byStage.demo_booked, 1);
  ok('funnel: no_show=1', byStage.no_show, 1);
  ok('funnel: engaged=0 (zero-count stage still present)', byStage.engaged, 0);
  const totalActive = await Lead.countDocuments({ brand: FUNNEL_A, deleted_at: null });
  const sumOfStages = resp.body.funnel.reduce((s, r) => s + r.count, 0);
  ok('funnel: stage counts sum to total active lead count (no_show not silently dropped)', sumOfStages, totalActive);
}
{
  const resp = await get('/funnel', { brand: FUNNEL_B });
  const byStage = Object.fromEntries(resp.body.funnel.map((r) => [r.stage, r.count]));
  ok('funnel brand isolation: brand-b cold=1, not 2 (brand-a rows excluded)', byStage.cold, 1);
}

// ============================================================
// Section 3 — /today
// ============================================================
console.log('\n=== Section 3 — /today ===');

const TODAY_BRAND = 'today-brand';
const now = new Date();
const yesterday = new Date(now.getTime() - 25 * 60 * 60 * 1000);

await DiscoveryRun.create({ brand: TODAY_BRAND, source: 'mock', geo: 'Pune', started_at: now, new_leads_created: 3 });
await DiscoveryRun.create({ brand: TODAY_BRAND, source: 'mock', geo: 'Pune', started_at: yesterday, new_leads_created: 99 });

await Lead.create({ brand: TODAY_BRAND, source: 'mock', business_name: 'Enriched Today', icp_score: 80, createdAt: now, updatedAt: now });
await Lead.create({ brand: TODAY_BRAND, source: 'mock', business_name: 'Never Enriched', icp_score: 0, createdAt: now, updatedAt: now });
await Lead.create({ brand: TODAY_BRAND, source: 'mock', business_name: 'Enriched Yesterday', icp_score: 50, createdAt: yesterday, updatedAt: yesterday });

await Message.create({ brand: TODAY_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'x', sent_at: now });
await Message.create({ brand: TODAY_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'y', sent_at: now });
await Message.create({ brand: TODAY_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'old', sent_at: yesterday });
await Message.create({ brand: TODAY_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'inbound', body: 'reply', createdAt: now });

{
  const resp = await get('/today', { brand: TODAY_BRAND });
  ok('today 200', resp.code, 200);
  ok('today: discovery.runs=1 (yesterday excluded)', resp.body.discovery.runs, 1);
  ok('today: discovery.new_leads=3 (99 from yesterday excluded)', resp.body.discovery.new_leads, 3);
  ok('today: enrichment.leads_enriched=1 (icp_score=0 and yesterday excluded)', resp.body.enrichment.leads_enriched, 1);
  ok('today: sends.outbound=2 (yesterday + inbound excluded)', resp.body.sends.outbound, 2);
}

// ============================================================
// Section 4 — /demos (this week)
// ============================================================
console.log('\n=== Section 4 — /demos ===');

const DEMO_BRAND = 'demo-brand';
const demoLead = await Lead.create({ brand: DEMO_BRAND, source: 'mock', business_name: 'Demo Lead', pipeline_stage: 'demo_booked' });
await OutreachSequence.create({
  brand: DEMO_BRAND,
  lead_id: demoLead._id,
  strategy_name: 'book_demo_v1',
  total_steps: 3,
  started_at: now,
  status: 'active',
});

{
  const resp = await get('/demos', { brand: DEMO_BRAND });
  ok('demos 200', resp.code, 200);
  const { startOfIstWeek } = await import('../../dist/telegram/digest.js');
  const direct = await rankSequenceStrategies({ since: startOfIstWeek(now), until: now, brand: DEMO_BRAND });
  const expectedDemos = direct.reduce((s, r) => s + (r.demo ?? 0), 0);
  ok('demos: endpoint reconciles with a direct rankSequenceStrategies() call', resp.body.demos, expectedDemos);
  ok('demos: at least the one seeded demo_booked lead counted', resp.body.demos >= 1, true);
}

// ============================================================
// Section 5 — /spend (reconciles with /cost's todaySpend())
// ============================================================
console.log('\n=== Section 5 — /spend ===');

const SPEND_BRAND = 'spend-brand';
const OTHER_SPEND_BRAND = 'spend-brand-other';
await AiCallLog.create({ brand: SPEND_BRAND, task: 'planner', provider: 'anthropic', model: 'claude-x', mode: 'mock', cost_inr: 12, createdAt: now });
await AiCallLog.create({ brand: OTHER_SPEND_BRAND, task: 'planner', provider: 'anthropic', model: 'claude-x', mode: 'mock', cost_inr: 999, createdAt: now });

{
  const resp = await get('/spend', { brand: SPEND_BRAND });
  ok('spend 200', resp.code, 200);
  const direct = await todaySpend(SPEND_BRAND);
  ok('spend: total_inr reconciles EXACTLY with todaySpend() (the same fn /cost uses)', resp.body.total_inr, direct.total);
  ok('spend: other brand\'s ₹999 not leaked in', resp.body.total_inr, 12);
  const expectedCeiling = config().forBrand(SPEND_BRAND).agent.ai.cost_ceiling_inr_per_day;
  ok('spend: ceiling_inr matches config().forBrand()', resp.body.ceiling_inr, expectedCeiling);
}

// ============================================================
// Section 6 — /kb-hit-rate
// ============================================================
console.log('\n=== Section 6 — /kb-hit-rate ===');

const KB_BRAND = 'kb-brand';
await Message.create({ brand: KB_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'email', direction: 'outbound', body: 'a', source: 'kb', createdAt: now });
await Message.create({ brand: KB_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'email', direction: 'outbound', body: 'b', source: 'kb', createdAt: now });
await Message.create({ brand: KB_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'email', direction: 'outbound', body: 'c', source: 'ai', createdAt: now });

{
  const resp = await get('/kb-hit-rate', { brand: KB_BRAND, days: '7' });
  ok('kb-hit-rate 200', resp.code, 200);
  ok('kb-hit-rate: kb_count=2', resp.body.kb_count, 2);
  ok('kb-hit-rate: ai_count=1', resp.body.ai_count, 1);
  okApprox('kb-hit-rate: kb_hit_rate_pct ≈ 66.67', resp.body.kb_hit_rate_pct, (2 / 3) * 100);
  okApprox('kb-hit-rate: planner_share_pct ≈ 33.33', resp.body.planner_share_pct, (1 / 3) * 100);
}

// ============================================================
// Section 7 — /sequences (top/bottom reconciles with rankSequenceStrategies)
// ============================================================
console.log('\n=== Section 7 — /sequences ===');

const SEQ_BRAND = 'seq-brand';
const winnerLead = await Lead.create({ brand: SEQ_BRAND, source: 'mock', business_name: 'Winner Co', pipeline_stage: 'won' });
const loserLead = await Lead.create({ brand: SEQ_BRAND, source: 'mock', business_name: 'Loser Co', pipeline_stage: 'cold' });
await OutreachSequence.create({
  brand: SEQ_BRAND, lead_id: winnerLead._id, strategy_name: 'winner_seq', total_steps: 3,
  started_at: now, status: 'completed', replied: true, converted_won: true,
});
await OutreachSequence.create({
  brand: SEQ_BRAND, lead_id: loserLead._id, strategy_name: 'loser_seq', total_steps: 3,
  started_at: now, status: 'parked', replied: false,
});

{
  const resp = await get('/sequences', { brand: SEQ_BRAND, days: '60' });
  ok('sequences 200', resp.code, 200);
  ok('sequences: top strategy is the winning one', resp.body.top.strategy, 'winner_seq');
  ok('sequences: bottom strategy is the losing one', resp.body.bottom.strategy, 'loser_seq');

  const direct = await rankSequenceStrategies({ since: new Date(Date.now() - 60 * 864e5), brand: SEQ_BRAND });
  const directTop = direct[0];
  ok('sequences: top composite_score reconciles with a direct rankSequenceStrategies() call', resp.body.top.composite_score, directTop.composite_score);
}

// ============================================================
// Section 8 — /channels (delivered/read counts + delivery rate)
// ============================================================
console.log('\n=== Section 8 — /channels ===');

const CHAN_BRAND = 'chan-brand';
const CHAN_OTHER_BRAND = 'chan-brand-other';
await Message.create({ brand: CHAN_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'a', sent_at: now, delivered_at: now });
await Message.create({ brand: CHAN_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'b', sent_at: now, delivered_at: now, read_at: now });
await Message.create({ brand: CHAN_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'email', direction: 'outbound', body: 'c', sent_at: now });
// Other-brand noise — must never leak into CHAN_BRAND's counts (aggregation brand-scope).
await Message.create({ brand: CHAN_OTHER_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'z', sent_at: now, delivered_at: now, read_at: now });

{
  const resp = await get('/channels', { brand: CHAN_BRAND, days: '7' });
  ok('channels 200', resp.code, 200);
  ok('channels: whatsapp first with count 2, delivered 2, read 1, rate 100%', resp.body.channels[0], {
    channel: 'whatsapp', count: 2, delivered: 2, read: 1, delivery_rate_pct: 100,
  });
  ok('channels: email second with count 1, zero delivered/read', resp.body.channels[1], {
    channel: 'email', count: 1, delivered: 0, read: 0, delivery_rate_pct: 0,
  });
}
{
  const resp = await get('/channels', { brand: CHAN_OTHER_BRAND, days: '7' });
  ok('channels brand isolation: other brand whatsapp count=1 (not leaked from CHAN_BRAND)', resp.body.channels[0], {
    channel: 'whatsapp', count: 1, delivered: 1, read: 1, delivery_rate_pct: 100,
  });
}

// ============================================================
// Section 9 — /whatsapp
// ============================================================
console.log('\n=== Section 9 — /whatsapp ===');

const WA_BRAND = 'wa-brand';
const WA_OTHER_BRAND = 'wa-brand-other';
const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);

// --- sends / delivered / read / replies (windowed, default days=7) ---
const waMsg1 = await Message.create({
  brand: WA_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'hi', sent_at: now,
  delivered_at: now, outreach_metadata: { wa_delivery: { cost_inr: 12, cost_source: 'authoritative' } },
});
await Message.create({
  brand: WA_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'hi2', sent_at: now, read_at: now,
});
await Message.create({
  brand: WA_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'old', sent_at: tenDaysAgo,
});
const waInboundLead = oid();
await Message.create({
  brand: WA_BRAND, conversation_id: oid(), lead_id: waInboundLead, account_id: oid(),
  channel: 'whatsapp', direction: 'inbound', body: 'reply', createdAt: now,
});
// Other-brand noise — must never leak into WA_BRAND's numbers.
await Message.create({
  brand: WA_OTHER_BRAND, conversation_id: oid(), lead_id: oid(), account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'other', sent_at: now,
  outreach_metadata: { wa_delivery: { cost_inr: 999, cost_source: 'authoritative' } },
});

// --- opt-in rate ---
await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'Opted In Co', channels: { whatsapp: { number: '+910000011111', opted_in: true } } });
await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'Not Opted In Co', channels: { whatsapp: { number: '+910000011112', opted_in: false } } });
await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'No WA Number Co' });

// --- template health (global, not brand-scoped — mirrors /platform) ---
await PlatformState.create({ entity_type: 'template', entity_key: 'greeting/en', name: 'greeting', language: 'en', status: 'APPROVED', state_updated_at: now, source: 'reconcile' });
await PlatformState.create({ entity_type: 'template', entity_key: 'pricing/en', name: 'pricing', language: 'en', status: 'APPROVED', state_updated_at: now, source: 'reconcile' });
await PlatformState.create({ entity_type: 'template', entity_key: 'followup/en', name: 'followup', language: 'en', status: 'REJECTED', reason: 'bad copy', state_updated_at: now, source: 'reconcile' });

// --- demos booked from WhatsApp (channel-attributed) ---
const demoWaLead = await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'Demo via WA', pipeline_stage: 'demo_booked' });
await OutreachSequence.create({
  brand: WA_BRAND, lead_id: demoWaLead._id, strategy_name: 'wa_demo_seq', total_steps: 2, started_at: now, status: 'active',
  touches: [{ step: 1, channel: 'whatsapp', sent_at: now }],
});
const demoEmailLead = await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'Demo via Email', pipeline_stage: 'demo_booked' });
await OutreachSequence.create({
  brand: WA_BRAND, lead_id: demoEmailLead._id, strategy_name: 'email_demo_seq', total_steps: 2, started_at: now, status: 'active',
  touches: [{ step: 1, channel: 'email', sent_at: now }],
});
const coldWaLead = await Lead.create({ brand: WA_BRAND, source: 'mock', business_name: 'Cold via WA', pipeline_stage: 'cold' });
await OutreachSequence.create({
  brand: WA_BRAND, lead_id: coldWaLead._id, strategy_name: 'wa_cold_seq', total_steps: 2, started_at: now, status: 'active',
  touches: [{ step: 1, channel: 'whatsapp', sent_at: now }],
});

// --- WA spend reconciliation ---
await AiCallLog.create({ brand: WA_BRAND, task: 'planner', provider: 'anthropic', model: 'claude-x', mode: 'mock', cost_inr: 20, createdAt: now });

{
  // Auth gate on this specific route, mirroring Section 1.
  const noToken = await callRouter('GET', '/whatsapp', {});
  ok('whatsapp no token -> 401', noToken.code, 401);
  const wrongToken = await callRouter('GET', '/whatsapp', { token: 'nope' });
  ok('whatsapp wrong token -> 401', wrongToken.code, 401);
}

{
  const resp = await get('/whatsapp', { brand: WA_BRAND });
  ok('whatsapp 200', resp.code, 200);
  ok('whatsapp: sends=2 (10-day-old message excluded by default 7d window)', resp.body.sends, 2);
  ok('whatsapp: delivered=1', resp.body.delivered, 1);
  ok('whatsapp: read=1', resp.body.read, 1);
  ok('whatsapp: replies=1', resp.body.replies, 1);
  ok('whatsapp: window_open_conversations=1 (one distinct lead inbound in last 24h)', resp.body.window_open_conversations, 1);

  ok('whatsapp: opt_in.validated=2 (2 leads with a WA number on file)', resp.body.opt_in.validated, 2);
  ok('whatsapp: opt_in.opted_in=1', resp.body.opt_in.opted_in, 1);
  okApprox('whatsapp: opt_in.rate_pct=50', resp.body.opt_in.rate_pct, 50);

  ok('whatsapp: template_health.total=3', resp.body.template_health.total, 3);
  ok('whatsapp: template_health.approved=2', resp.body.template_health.approved, 2);
  ok('whatsapp: template_health.needs_attention=1', resp.body.template_health.needs_attention, 1);

  ok('whatsapp: demos_booked=1 (only the WA-touched demo_booked lead counts)', resp.body.demos_booked, 1);

  // getWhatsAppPanel's spend.total_inr is getSpend(brand).total_inr internally,
  // which itself wraps todaySpend(brand) — the SAME fn /cost and /spend use.
  const directSpend = await todaySpend(WA_BRAND);
  ok('whatsapp: spend.total_inr reconciles EXACTLY with a direct todaySpend() call (the same fn /cost + /spend use)', resp.body.spend.total_inr, directSpend.total);
  ok('whatsapp: spend.total_inr excludes other-brand ₹999', resp.body.spend.total_inr, 20);
  ok('whatsapp: spend.wa_inr sums Message.outreach_metadata.wa_delivery.cost_inr for whatsapp sends today (real WA send fee, not AI cost)', resp.body.spend.wa_inr, 12);
  okApprox('whatsapp: spend.pct_of_total_spend = 12/20*100', resp.body.spend.pct_of_total_spend, 60);
}

{
  // Brand isolation across the whole panel, not just spend.
  const resp = await get('/whatsapp', { brand: WA_OTHER_BRAND });
  ok('whatsapp brand isolation: other brand sends=1 (only its own message)', resp.body.sends, 1);
  ok('whatsapp brand isolation: other brand opt_in.validated=0 (no leads seeded for it)', resp.body.opt_in.validated, 0);
  ok('whatsapp brand isolation: other brand demos_booked=0', resp.body.demos_booked, 0);
  ok('whatsapp brand isolation: other brand spend.total_inr=0 (no AiCallLog seeded for it)', resp.body.spend.total_inr, 0);
  ok('whatsapp brand isolation: other brand spend.wa_inr=999 (its own outreach_metadata.wa_delivery.cost_inr, not WA_BRAND\'s ₹12)', resp.body.spend.wa_inr, 999);
}

// ============================================================
// Section 10 — /activity
// ============================================================
console.log('\n=== Section 10 — /activity ===');

const ACT_BRAND = 'activity-brand';
const actLead = await Lead.create({ brand: ACT_BRAND, source: 'mock', business_name: 'Activity Co' });
const t1 = new Date(now.getTime() - 2000);
const t2 = new Date(now.getTime() - 1000);
const t3 = now;
await Message.create({ brand: ACT_BRAND, conversation_id: oid(), lead_id: actLead._id, account_id: oid(), channel: 'whatsapp', direction: 'outbound', body: 'first', sent_at: t1, createdAt: t1 });
await Message.create({ brand: ACT_BRAND, conversation_id: oid(), lead_id: actLead._id, account_id: oid(), channel: 'email', direction: 'inbound', body: 'second', createdAt: t2 });
await Message.create({ brand: ACT_BRAND, conversation_id: oid(), lead_id: actLead._id, account_id: oid(), channel: 'instagram', direction: 'outbound', body: 'third', sent_at: t3, createdAt: t3 });

{
  const resp = await get('/activity', { brand: ACT_BRAND, limit: '10' });
  ok('activity 200', resp.code, 200);
  ok('activity: 3 items', resp.body.activity.length, 3);
  ok('activity: sorted newest-first', resp.body.activity.map((a) => a.channel), ['instagram', 'email', 'whatsapp']);
  ok('activity: joined to Lead.business_name', resp.body.activity[0].business_name, 'Activity Co');
}

// ============================================================
// Section 11 — /calls
// ============================================================
console.log('\n=== Section 11 — /calls ===');

const CALLS_A_BRAND = 'dash-calls-brand-a';
const CALLS_B_BRAND = 'dash-calls-brand-b';
const callsNow = new Date();
const callsTenDaysAgo = new Date(callsNow.getTime() - 10 * 24 * 60 * 60 * 1000);

const callsLead = await Lead.create({ brand: CALLS_A_BRAND, source: 'mock', business_name: 'Voice Lead Co' });
const dashCallA = await CallLog.create({
  brand: CALLS_A_BRAND, lead_id: callsLead._id, account_id: oid(), direction: 'outbound', to: '+910000022201',
  status: 'completed', call_outcome: { outcome: 'demo_booked' }, duration_sec: 150, started_at: callsNow,
  transcript: 'Namaste, this is Acme calling about your bakery.',
});
await CallLog.create({
  brand: CALLS_A_BRAND, lead_id: callsLead._id, account_id: oid(), direction: 'outbound', to: '+910000022202',
  status: 'answered', call_outcome: { outcome: 'not_now', low_confidence: true }, duration_sec: 50, started_at: callsNow,
});
await CallLog.create({
  brand: CALLS_A_BRAND, lead_id: callsLead._id, account_id: oid(), direction: 'outbound', to: '+910000022203',
  status: 'no_answer', started_at: callsNow,
});
// Outside the default 7-day window.
await CallLog.create({
  brand: CALLS_A_BRAND, lead_id: callsLead._id, account_id: oid(), direction: 'outbound', to: '+910000022204',
  status: 'completed', call_outcome: { outcome: 'demo_booked' }, duration_sec: 999, started_at: callsTenDaysAgo,
});
// Other-brand noise — must never leak into CALLS_A_BRAND's numbers.
await CallLog.create({
  brand: CALLS_B_BRAND, lead_id: oid(), account_id: oid(), direction: 'outbound', to: '+910000022299',
  status: 'completed', call_outcome: { outcome: 'do_not_call' }, duration_sec: 777, started_at: callsNow,
});

{
  const resp = await get('/calls', { brand: CALLS_A_BRAND, days: '7' });
  ok('calls 200', resp.code, 200);
  ok('calls: calls_placed=3 (10-day-old call excluded by default 7d window)', resp.body.calls_placed, 3);

  const direct = await getCallsSummaryForBrand(CALLS_A_BRAND, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  ok('calls: calls_placed reconciles EXACTLY with a direct getCallsSummaryForBrand() call (the same fn /calls today uses)', resp.body.calls_placed, direct.calls_placed);
  ok('calls: connect_rate reconciles', resp.body.connect_rate, direct.connect_rate);
  ok('calls: booking_rate reconciles', resp.body.booking_rate, direct.booking_rate);
  ok('calls: avg_duration_sec reconciles', resp.body.avg_duration_sec, direct.avg_duration_sec);
  ok('calls: dnc_hits reconciles', resp.body.dnc_hits, direct.dnc_hits);
  ok('calls: escalations reconciles', resp.body.escalations, direct.escalations);
  ok('calls: escalations=1 (one low_confidence call)', resp.body.escalations, 1);
  ok('calls: dnc_hits=0 (no do_not_call outcome for this brand)', resp.body.dnc_hits, 0);

  ok('calls: recent_transcripts includes the seeded calls', resp.body.recent_transcripts.length, 3);
  const withTranscript = resp.body.recent_transcripts.find((t) => t.call_id === String(dashCallA._id));
  ok('calls: recent_transcripts joined to Lead.business_name', withTranscript.business_name, 'Voice Lead Co');
  ok('calls: recent_transcripts carries the outcome', withTranscript.outcome, 'demo_booked');
  okTrue('calls: recent_transcripts carries a transcript excerpt', withTranscript.transcript_excerpt.includes('Namaste'));
}

{
  const resp = await get('/calls', { brand: CALLS_B_BRAND, days: '7' });
  ok('calls brand isolation: other brand calls_placed=1 (only its own call)', resp.body.calls_placed, 1);
  ok('calls brand isolation: other brand dnc_hits=1 (its own do_not_call, not brand A\'s escalation)', resp.body.dnc_hits, 1);
}

// ============================================================
// Section 12 — /close
// ============================================================
console.log('\n=== Section 12 — /close ===');

const CLOSE_A_BRAND = 'close-brand-a';
const CLOSE_B_BRAND = 'close-brand-b';
const closeNow = new Date();
const closeFiveDaysAgo = new Date(closeNow.getTime() - 5 * 24 * 60 * 60 * 1000);
const closeHundredDaysAgo = new Date(closeNow.getTime() - 100 * 24 * 60 * 60 * 1000);

const leadA = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'Won Starter Co', pipeline_stage: 'won',
  revenue_inr: 5000, won_at: closeNow, meeting: { start_at: closeFiveDaysAgo },
});
const leadB = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'Lost Starter Co', pipeline_stage: 'lost',
});
const leadC = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'Pending Growth Co', pipeline_stage: 'demo_booked',
});
const leadD = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'Won Growth Co', pipeline_stage: 'won',
  revenue_inr: 8000, won_at: closeNow,
});
const leadE = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'No-show Co', pipeline_stage: 'no_show',
});
const leadOld = await Lead.create({
  brand: CLOSE_A_BRAND, source: 'mock', business_name: 'Old Scale Co', pipeline_stage: 'won',
});

const msgA = await Message.create({
  brand: CLOSE_A_BRAND, conversation_id: oid(), lead_id: leadA._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal A', approval: { mode: 'review', status: 'sent' },
});
const msgB = await Message.create({
  brand: CLOSE_A_BRAND, conversation_id: oid(), lead_id: leadB._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal B', approval: { mode: 'review', status: 'sent' },
});
const msgC = await Message.create({
  brand: CLOSE_A_BRAND, conversation_id: oid(), lead_id: leadC._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal C', approval: { mode: 'review', status: 'pending' },
});
const msgD = await Message.create({
  brand: CLOSE_A_BRAND, conversation_id: oid(), lead_id: leadD._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal D', approval: { mode: 'review', status: 'sent' },
});
const msgOld = await Message.create({
  brand: CLOSE_A_BRAND, conversation_id: oid(), lead_id: leadOld._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal old', approval: { mode: 'review', status: 'sent' },
});

await Proposal.create({
  brand: CLOSE_A_BRAND, lead_id: leadA._id, tier: 'starter',
  line_items: [{ description: 'Base plan', amount_inr: 1999 }],
  total_price_inr: 1999, terms: 'monthly', validity_days: 14, message_id: msgA._id,
});
await Proposal.create({
  brand: CLOSE_A_BRAND, lead_id: leadB._id, tier: 'starter',
  line_items: [{ description: 'Base plan', amount_inr: 1999 }],
  total_price_inr: 1999, terms: 'monthly', validity_days: 14, message_id: msgB._id,
});
await Proposal.create({
  brand: CLOSE_A_BRAND, lead_id: leadC._id, tier: 'growth',
  line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
  total_price_inr: 3999, terms: 'monthly', validity_days: 14, message_id: msgC._id,
});
await Proposal.create({
  brand: CLOSE_A_BRAND, lead_id: leadD._id, tier: 'growth',
  line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
  total_price_inr: 3999, terms: 'monthly', validity_days: 14, message_id: msgD._id,
});
// Outside the requested 60-day window — must be excluded from every window-scoped figure.
await Proposal.create({
  brand: CLOSE_A_BRAND, lead_id: leadOld._id, tier: 'scale',
  line_items: [{ description: 'Scale plan', amount_inr: 7999 }],
  total_price_inr: 7999, terms: 'monthly', validity_days: 14, message_id: msgOld._id,
  createdAt: closeHundredDaysAgo,
});

await OutreachSequence.create({
  brand: CLOSE_A_BRAND, lead_id: leadA._id, strategy_name: 'seq_win_select', total_steps: 3,
  started_at: closeNow, status: 'completed',
});
await OutreachSequence.create({
  brand: CLOSE_A_BRAND, lead_id: leadB._id, strategy_name: 'seq_lose_select', total_steps: 3,
  started_at: closeNow, status: 'parked',
});
await OutreachSequence.create({
  brand: CLOSE_A_BRAND, lead_id: leadD._id, strategy_name: 'seq_win_premier', total_steps: 3,
  started_at: closeNow, status: 'completed',
});
// Outside the window — must be excluded.
await OutreachSequence.create({
  brand: CLOSE_A_BRAND, lead_id: leadOld._id, strategy_name: 'old_seq', total_steps: 3,
  started_at: closeHundredDaysAgo, status: 'completed',
});

// --- other-brand noise — must never leak into CLOSE_A_BRAND's numbers ---
const closeOtherLead = await Lead.create({
  brand: CLOSE_B_BRAND, source: 'mock', business_name: 'Other Brand Won Co', pipeline_stage: 'won',
  revenue_inr: 77777, won_at: closeNow,
});
const closeOtherMsg = await Message.create({
  brand: CLOSE_B_BRAND, conversation_id: oid(), lead_id: closeOtherLead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'other proposal', approval: { mode: 'review', status: 'sent' },
});
await Proposal.create({
  brand: CLOSE_B_BRAND, lead_id: closeOtherLead._id, tier: 'starter',
  line_items: [{ description: 'Base plan', amount_inr: 1999 }],
  total_price_inr: 1999, terms: 'monthly', validity_days: 14, message_id: closeOtherMsg._id,
});
await OutreachSequence.create({
  brand: CLOSE_B_BRAND, lead_id: closeOtherLead._id, strategy_name: 'other_seq', total_steps: 3,
  started_at: closeNow, status: 'completed',
});

{
  const resp = await get('/close', { brand: CLOSE_A_BRAND, days: '60' });
  ok('close 200', resp.code, 200);

  ok('close: proposals_sent=3 (pending proposal C + out-of-window proposal excluded)', resp.body.proposals_sent, 3);
  okApprox('close: close_rate = 2/3 (leadA + leadD won, of 3 distinct leads with a sent proposal)', resp.body.close_rate, 2 / 3);
  ok('close: revenue_won_inr=13000 (leadA 5000 + leadD 8000; leadOld has no won_at)', resp.body.revenue_won_inr, 13000);
  okApprox('close: no_show_rate = 1/5 (leadE among won+demo_booked+no_show leads)', resp.body.no_show_rate, 1 / 5);
  okApprox('close: avg_demo_to_won_days ≈ 5 (only leadA has a stored meeting.start_at)', resp.body.avg_demo_to_won_days, 5, 0.001);

  const tierByTier = Object.fromEntries(resp.body.win_loss_by_tier.map((t) => [t.tier, t]));
  ok('close: win_loss_by_tier starter = 1 won / 1 lost', tierByTier.starter, { tier: 'starter', won: 1, lost: 1 });
  ok('close: win_loss_by_tier growth = 1 won / 0 lost (leadC pending -> neither)', tierByTier.growth, { tier: 'growth', won: 1, lost: 0 });
  ok('close: win_loss_by_tier excludes scale (out-of-window proposal)', tierByTier.scale, undefined);

  const seqByName = Object.fromEntries(resp.body.win_loss_by_sequence.map((s) => [s.strategy, s]));
  ok('close: win_loss_by_sequence seq_win_select = 1 won / 0 lost', seqByName.seq_win_select, { strategy: 'seq_win_select', won: 1, lost: 0 });
  ok('close: win_loss_by_sequence seq_lose_select = 0 won / 1 lost', seqByName.seq_lose_select, { strategy: 'seq_lose_select', won: 0, lost: 1 });
  ok('close: win_loss_by_sequence seq_win_premier = 1 won / 0 lost', seqByName.seq_win_premier, { strategy: 'seq_win_premier', won: 1, lost: 0 });
  ok('close: win_loss_by_sequence excludes old_seq (out-of-window sequence)', seqByName.old_seq, undefined);
}

{
  const resp = await get('/close', { brand: CLOSE_B_BRAND, days: '60' });
  ok('close brand isolation: other brand proposals_sent=1 (only its own)', resp.body.proposals_sent, 1);
  ok('close brand isolation: other brand revenue_won_inr=77777 (not leaked into brand A)', resp.body.revenue_won_inr, 77777);
  ok('close brand isolation: other brand close_rate=1 (its own lead won)', resp.body.close_rate, 1);
}

// ============================================================
// Section 13 — /retention (part 1: lifecycle / health / milestones)
// ============================================================
console.log('\n=== Section 13 — /retention ===');

const RETENTION_A_BRAND = 'retention-brand-a';
const RETENTION_B_BRAND = 'retention-brand-b';
const retentionNow = new Date();
const retention20DaysAgo = new Date(retentionNow.getTime() - 20 * 24 * 60 * 60 * 1000);
const retention5DaysAgo = new Date(retentionNow.getTime() - 5 * 24 * 60 * 60 * 1000);

{
  const resp = await callRouter('GET', '/retention', {});
  ok('retention: no token -> 401', resp.code, 401);
}
{
  const resp = await callRouter('GET', '/retention', { token: 'totally-wrong' });
  ok('retention: wrong token -> 401', resp.code, 401);
}

await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Kickoff Co', pipeline_stage: 'onboarding_kickoff' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'In Progress Co', pipeline_stage: 'onboarding_in_progress' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Activated Co', pipeline_stage: 'activated' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Healthy Co', pipeline_stage: 'healthy' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Expansion Co', pipeline_stage: 'expansion_ready' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'At Risk Co', pipeline_stage: 'at_risk' });
await Lead.create({ brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Churned Co', pipeline_stage: 'churned' });

// Fresh-won lead: day_0_welcome only fires 2h after won_at, so nothing is due
// yet -- must be counted in lifecycle_stages but excluded from the milestone
// average entirely (0 expected, not 0%).
await Lead.create({
  brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Just Won Co', pipeline_stage: 'onboarding_kickoff',
  won_at: retentionNow,
});

// 20 days post-won -- day_0_welcome/kickoff_call/data_migration_setup/
// first_training/day_14_check are all due (5 expected, per config/onboarding/
// workflow.yaml's default_milestones day offsets); 3 of the 5 were sent.
await Lead.create({
  brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Milestone Lead A', pipeline_stage: 'onboarding_in_progress',
  won_at: retention20DaysAgo,
  onboarding: { milestones_sent: [
    { id: 'day_0_welcome', sent_at: retention20DaysAgo },
    { id: 'kickoff_call', sent_at: retention20DaysAgo },
    { id: 'data_migration_setup', sent_at: retention20DaysAgo },
  ] },
});

// 5 days post-won -- day_0_welcome/kickoff_call/data_migration_setup are due
// (3 expected); only day_0_welcome was sent.
await Lead.create({
  brand: RETENTION_A_BRAND, source: 'mock', business_name: 'Milestone Lead B', pipeline_stage: 'healthy',
  won_at: retention5DaysAgo,
  onboarding: { milestones_sent: [{ id: 'day_0_welcome', sent_at: retention5DaysAgo }] },
});

// --- other-brand noise — must never leak into RETENTION_A_BRAND's numbers ---
await Lead.create({
  brand: RETENTION_B_BRAND, source: 'mock', business_name: 'Other Brand Healthy Co', pipeline_stage: 'healthy',
  won_at: retention20DaysAgo,
  onboarding: { milestones_sent: [] },
});

{
  const resp = await get('/retention', { brand: RETENTION_A_BRAND, days: '60' });
  ok('retention 200', resp.code, 200);

  const byStage = Object.fromEntries(resp.body.lifecycle_stages.map((r) => [r.stage, r.count]));
  ok('retention: 7 lifecycle stages present', resp.body.lifecycle_stages.length, 7);
  ok('retention: onboarding_kickoff=2 (base + fresh-won)', byStage.onboarding_kickoff, 2);
  ok('retention: onboarding_in_progress=2 (base + Milestone Lead A)', byStage.onboarding_in_progress, 2);
  ok('retention: activated=1', byStage.activated, 1);
  ok('retention: healthy=2 (base + Milestone Lead B)', byStage.healthy, 2);
  ok('retention: expansion_ready=1', byStage.expansion_ready, 1);
  ok('retention: at_risk=1', byStage.at_risk, 1);
  ok('retention: churned=1', byStage.churned, 1);

  ok(
    'retention: health_distribution reuses the SAME lifecycle counts (healthy=2, at_risk=1, churned=1)',
    resp.body.health_distribution,
    { healthy: 2, at_risk: 1, churned: 1 },
  );

  okApprox(
    'retention: milestone_completion_rate = avg(3/5, 1/3) — fresh-won lead excluded (0 milestones expected yet)',
    resp.body.milestone_completion_rate,
    (3 / 5 + 1 / 3) / 2,
    0.001,
  );
}

{
  const resp = await get('/retention', { brand: RETENTION_B_BRAND, days: '60' });
  const byStage = Object.fromEntries(resp.body.lifecycle_stages.map((r) => [r.stage, r.count]));
  ok('retention brand isolation: other brand healthy=1 (only its own)', byStage.healthy, 1);
  ok('retention brand isolation: other brand onboarding_kickoff=0 (not leaked from brand A)', byStage.onboarding_kickoff, 0);
  ok(
    'retention brand isolation: other brand milestone_completion_rate=0 (5 expected, 0 sent)',
    resp.body.milestone_completion_rate,
    0,
  );
}

// ============================================================
// Section 13b — /retention (part 2: at-risk/churn trend, expansion
// pipeline, won/lost-reason breakdown)
// ============================================================
console.log('\n=== Section 13b — /retention ===');

// --- at_risk_churn_trend ---
const TREND_BRAND = 'trend-brand-a';
const TREND_OTHER_BRAND = 'trend-brand-b';
const trendNow = new Date();
const daysAgoMs = (n) => new Date(trendNow.getTime() - n * 24 * 60 * 60 * 1000);

// days=10 window: current = [now-10d, now), prior = [now-20d, now-10d).
// at_risk: 2 in current window, 1 in prior window, 1 outside both.
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'AtRisk Current 1', pipeline_stage: 'at_risk', at_risk_since: daysAgoMs(3) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'AtRisk Current 2', pipeline_stage: 'at_risk', at_risk_since: daysAgoMs(8) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'AtRisk Prior', pipeline_stage: 'at_risk', at_risk_since: daysAgoMs(15) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'AtRisk Outside', pipeline_stage: 'churned', at_risk_since: daysAgoMs(25) });
// churned: 2 in current window, 1 in prior window, 1 outside both.
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'Churned Current 1', pipeline_stage: 'churned', churned_at: daysAgoMs(1) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'Churned Current 2', pipeline_stage: 'churned', churned_at: daysAgoMs(9) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'Churned Prior', pipeline_stage: 'churned', churned_at: daysAgoMs(12) });
await Lead.create({ brand: TREND_BRAND, source: 'mock', business_name: 'Churned Outside', pipeline_stage: 'churned', churned_at: daysAgoMs(30) });
// Other-brand noise — must never leak into TREND_BRAND's trend counts.
await Lead.create({ brand: TREND_OTHER_BRAND, source: 'mock', business_name: 'Other Brand At Risk', pipeline_stage: 'at_risk', at_risk_since: daysAgoMs(2) });
await Lead.create({ brand: TREND_OTHER_BRAND, source: 'mock', business_name: 'Other Brand Churned', pipeline_stage: 'churned', churned_at: daysAgoMs(2) });

{
  const resp = await get('/retention', { brand: TREND_BRAND, days: '10' });
  ok('retention: at_risk_churn_trend.at_risk.current=2', resp.body.at_risk_churn_trend.at_risk.current, 2);
  ok('retention: at_risk_churn_trend.at_risk.prior=1', resp.body.at_risk_churn_trend.at_risk.prior, 1);
  ok('retention: at_risk_churn_trend.at_risk.delta=1 (hand-computed 2-1)', resp.body.at_risk_churn_trend.at_risk.delta, 1);
  ok('retention: at_risk_churn_trend.churned.current=2', resp.body.at_risk_churn_trend.churned.current, 2);
  ok('retention: at_risk_churn_trend.churned.prior=1', resp.body.at_risk_churn_trend.churned.prior, 1);
  ok('retention: at_risk_churn_trend.churned.delta=1 (hand-computed 2-1)', resp.body.at_risk_churn_trend.churned.delta, 1);
}
{
  const resp = await get('/retention', { brand: TREND_OTHER_BRAND, days: '10' });
  ok('retention brand isolation: other brand at_risk.current=1 (only its own)', resp.body.at_risk_churn_trend.at_risk.current, 1);
  ok('retention brand isolation: other brand churned.current=1 (only its own)', resp.body.at_risk_churn_trend.churned.current, 1);
}

// --- expansion_pipeline ---
const EXPANSION_BRAND = 'expansion-pipeline-brand-a';
const EXPANSION_OTHER_BRAND = 'expansion-pipeline-brand-b';
const expNow = new Date();
const expDaysAgo = (n) => new Date(expNow.getTime() - n * 24 * 60 * 60 * 1000);

const nudgedOnlyLead = await Lead.create({
  brand: EXPANSION_BRAND, source: 'mock', business_name: 'Nudged Only Co', pipeline_stage: 'expansion_ready',
  expansion: { nudge_sent_at: expDaysAgo(5) },
});
const convertedLead = await Lead.create({
  brand: EXPANSION_BRAND, source: 'mock', business_name: 'Converted Co', pipeline_stage: 'expansion_ready',
  expansion: { nudge_sent_at: expDaysAgo(10) },
});
const notNudgedLead = await Lead.create({
  brand: EXPANSION_BRAND, source: 'mock', business_name: 'Not Nudged Co', pipeline_stage: 'expansion_ready',
});
const proposalPredatesNudgeLead = await Lead.create({
  brand: EXPANSION_BRAND, source: 'mock', business_name: 'Proposal Predates Nudge Co', pipeline_stage: 'expansion_ready',
  expansion: { nudge_sent_at: expNow },
});

const msgConverted = await Message.create({
  brand: EXPANSION_BRAND, conversation_id: oid(), lead_id: convertedLead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'proposal', approval: { mode: 'review', status: 'sent' },
});
// Created AFTER convertedLead's nudge_sent_at (10 days ago) -> counts as converted.
await Proposal.create({
  brand: EXPANSION_BRAND, lead_id: convertedLead._id, tier: 'growth',
  line_items: [{ description: 'Growth plan', amount_inr: 3999 }],
  total_price_inr: 3999, terms: 'monthly', validity_days: 14, message_id: msgConverted._id, createdAt: expNow,
});
const msgPredatesNudge = await Message.create({
  brand: EXPANSION_BRAND, conversation_id: oid(), lead_id: proposalPredatesNudgeLead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'old proposal', approval: { mode: 'review', status: 'sent' },
});
// Created BEFORE proposalPredatesNudgeLead's nudge_sent_at (just now) -> must NOT count as converted.
await Proposal.create({
  brand: EXPANSION_BRAND, lead_id: proposalPredatesNudgeLead._id, tier: 'starter',
  line_items: [{ description: 'Base plan', amount_inr: 1999 }],
  total_price_inr: 1999, terms: 'monthly', validity_days: 14, message_id: msgPredatesNudge._id, createdAt: expDaysAgo(20),
});

// Other-brand noise — must never leak into EXPANSION_BRAND's counts.
const otherExpLead = await Lead.create({
  brand: EXPANSION_OTHER_BRAND, source: 'mock', business_name: 'Other Brand Nudged Co', pipeline_stage: 'expansion_ready',
  expansion: { nudge_sent_at: expDaysAgo(10) },
});
const otherExpMsg = await Message.create({
  brand: EXPANSION_OTHER_BRAND, conversation_id: oid(), lead_id: otherExpLead._id, account_id: oid(),
  channel: 'whatsapp', direction: 'outbound', body: 'other proposal', approval: { mode: 'review', status: 'sent' },
});
await Proposal.create({
  brand: EXPANSION_OTHER_BRAND, lead_id: otherExpLead._id, tier: 'starter',
  line_items: [{ description: 'Base plan', amount_inr: 1999 }],
  total_price_inr: 1999, terms: 'monthly', validity_days: 14, message_id: otherExpMsg._id, createdAt: expNow,
});

{
  const resp = await get('/retention', { brand: EXPANSION_BRAND, days: '60' });
  ok('retention: expansion_pipeline.expansion_ready=4 (all 4 seeded leads)', resp.body.expansion_pipeline.expansion_ready, 4);
  ok('retention: expansion_pipeline.nudges_sent=3 (nudgedOnly + converted + proposalPredatesNudge)', resp.body.expansion_pipeline.nudges_sent, 3);
  ok(
    'retention: expansion_pipeline.converted_to_proposal=1 (only convertedLead; proposalPredatesNudge\'s proposal predates its own nudge)',
    resp.body.expansion_pipeline.converted_to_proposal,
    1,
  );
}
{
  const resp = await get('/retention', { brand: EXPANSION_OTHER_BRAND, days: '60' });
  ok('retention brand isolation: other brand expansion_ready=1 (only its own)', resp.body.expansion_pipeline.expansion_ready, 1);
  ok('retention brand isolation: other brand nudges_sent=1', resp.body.expansion_pipeline.nudges_sent, 1);
  ok('retention brand isolation: other brand converted_to_proposal=1', resp.body.expansion_pipeline.converted_to_proposal, 1);
}

// --- won_lost_reasons (reconciles EXACTLY against a direct mineOutcomes() call) ---
const WONLOST_BRAND = 'wonlost-brand-a';
const WONLOST_OTHER_BRAND = 'wonlost-brand-b';

async function seedClosedConversation(brand, verdict, extra, generatedAt) {
  const lead = await Lead.create({ brand, source: 'mock', business_name: `${brand}-${verdict}-${new mongoose.Types.ObjectId().toString().slice(-6)}`, pipeline_stage: verdict });
  const conv = await Conversation.create({
    brand, lead_id: lead._id, channel: 'whatsapp', started_at: generatedAt, last_activity_at: generatedAt,
    total_turns: 2, total_outbound: 1, total_inbound: 1,
  });
  await ConversationScore.create({
    brand, lead_id: lead._id, conversation_id: conv._id, quality_score: verdict === 'won' ? 85 : 15,
    post_mortem: { generated_at: generatedAt, verdict, key_turning_points: [], ...extra },
  });
}

const wlDaysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
await seedClosedConversation(WONLOST_BRAND, 'won', { winning_signals_if_won: ['Fast reply times'] }, wlDaysAgo(2));
await seedClosedConversation(WONLOST_BRAND, 'won', { winning_signals_if_won: ['Fast reply times'] }, wlDaysAgo(3));
await seedClosedConversation(WONLOST_BRAND, 'lost', { hypothesis_if_lost: 'Price too high' }, wlDaysAgo(4));
// Other-brand noise, distinct theme — must never leak into WONLOST_BRAND's ranking.
await seedClosedConversation(WONLOST_OTHER_BRAND, 'won', { winning_signals_if_won: ['Other brand signal'] }, wlDaysAgo(1));

// $addToSet's array order isn't guaranteed stable across separate aggregate
// calls (two mineOutcomes() invocations over the same data can return the
// same conversation_ids in a different order) — sort before comparing so the
// reconciliation checks theme/count content, not incidental Mongo ordering.
function normalizeThemes(themes) {
  return themes.map((t) => ({ ...t, conversation_ids: [...t.conversation_ids].sort() }));
}

{
  const resp = await get('/retention', { brand: WONLOST_BRAND, days: '60' });
  const direct = await mineOutcomes({ brand: WONLOST_BRAND, windowDays: 60 });
  ok('retention: won_lost_reasons.won_count reconciles EXACTLY with a direct mineOutcomes() call', resp.body.won_lost_reasons.won_count, direct.won_count);
  ok('retention: won_lost_reasons.lost_count reconciles EXACTLY', resp.body.won_lost_reasons.lost_count, direct.lost_count);
  ok('retention: won_lost_reasons.top_winning_themes reconciles EXACTLY', normalizeThemes(resp.body.won_lost_reasons.top_winning_themes), normalizeThemes(direct.winning_themes.slice(0, 5)));
  ok('retention: won_lost_reasons.top_losing_themes reconciles EXACTLY', normalizeThemes(resp.body.won_lost_reasons.top_losing_themes), normalizeThemes(direct.losing_themes.slice(0, 5)));
  ok('retention: won_lost_reasons.won_count=2 (the 2 seeded won conversations)', resp.body.won_lost_reasons.won_count, 2);
  ok('retention: won_lost_reasons.lost_count=1 (the 1 seeded lost conversation)', resp.body.won_lost_reasons.lost_count, 1);
  ok(
    'retention: won_lost_reasons top winning theme is "fast reply times" x2',
    { theme: resp.body.won_lost_reasons.top_winning_themes[0].theme, count: resp.body.won_lost_reasons.top_winning_themes[0].count },
    { theme: 'fast reply times', count: 2 },
  );
}
{
  const resp = await get('/retention', { brand: WONLOST_OTHER_BRAND, days: '60' });
  ok('retention brand isolation: other brand won_count=1 (only its own)', resp.body.won_lost_reasons.won_count, 1);
  ok(
    'retention brand isolation: other brand top winning theme is its own distinct signal',
    resp.body.won_lost_reasons.top_winning_themes[0]?.theme,
    'other brand signal',
  );
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
