/**
 * closes two independently-verified "dormant function, zero cron
 * callers" gaps that share the same shape and both touch
 * src/jobs/scheduler.ts:
 *
 *   Half A (expansion-ready wiring):
 *     Section 1 — orchestrator.ts's applyLeadStateUpdate (exercised via the
 *       _applyLeadStateUpdateForTest test-only export) merges the planner's
 *       detected_signals_positive/_negative onto lead.signals, idempotently,
 *       and it actually PERSISTS (unlike detected_pains, which was never
 *       declared on the Lead.signals schema and is silently stripped by
 *       Mongoose's strict-mode subdocument casting — a pre-existing,
 *       out-of-scope gap this phase does not fix).
 *     Section 2 — expansion-nudge.ts's new runExpansionDetectionForLead /
 *       runExpansionDetectionForBrand / runDailyExpansionSweep compose BOTH
 *       expansion-ready triggers (the persisted business_growth_mentioned
 *       signal, and the asks_about_new_module KB-intent check against the
 *       lead's most recent inbound message) for every healthy lead.
 *     Section 3 — the analytics.ts 'lifecycle_detection_sweep' worker case
 *       (the SAME cron that already runs runDailyLifecycleSweep daily at
 *       07:15 IST) now ALSO runs runDailyExpansionSweep in the same tick — no
 *       new cron registered for this half.
 *
 *   Half B (warming-account graduation cron):
 *     Section 4 — account-selector.ts's graduateOverdueWarmingAccounts()
 *       (previously boot-only, src/index.ts) graduates a warming_up account
 *       that has aged past the 28-day curve.
 *     Section 5 — a grep-based check proves scheduler.ts registers a new
 *       'account_warming_graduation' cron and maintenance.ts's worker wires
 *       it to graduateOverdueWarmingAccounts() (BullMQ/Redis aren't available
 *       in this test env — DISABLE_QUEUE=1 — so the cron body itself, already
 *       proven in Section 4, plus this textual wiring check together cover
 *       the "graduates via this cron path" acceptance criterion).
 *
 * Run: npx tsc && node tests/unit/onboarding-expansion-sweep.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { _applyLeadStateUpdateForTest } = await import('../../dist/conversation/orchestrator.js');
const {
  runExpansionDetectionForLead,
  runExpansionDetectionForBrand,
  runDailyExpansionSweep,
  NEW_MODULE_INTEREST_KB_INTENT_KEY,
} = await import('../../dist/onboarding/expansion-nudge.js');
const { runDailyLifecycleSweep } = await import('../../dist/onboarding/health-detector.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { __setRegistryForTest } = await import('../../dist/config/registry.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');

const BRAND = defaultBrand();
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-20T10:00:00.000Z');

await startTestMongo();
await clearTestDb();

const waAccount = await Account.create({
  account_key: `wa-expansion-sweep-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000099',
  display_name: 'WA Expansion-Sweep Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

/** Creates a valid inbound Message for `lead` — mirrors resolveConversationId's
 *  real Conversation-doc + account_id shape (Message.conversation_id/account_id
 *  are required ObjectId refs, not free-form strings). */
async function makeInboundMessage(lead, body) {
  const conv = await Conversation.create({ lead_id: lead._id, channel: 'whatsapp', started_at: NOW, brand: BRAND });
  return Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: waAccount._id,
    brand: BRAND,
    channel: 'whatsapp',
    direction: 'inbound',
    body,
    source: 'manual',
  });
}

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Expansion Sweep Bakes ${leadCounter}`,
    owner_name: 'Rakesh Doshi',
    pipeline_stage: 'healthy',
    won_at: new Date(NOW.getTime() - 120 * MS_PER_DAY),
    activated_at: new Date(NOW.getTime() - 110 * MS_PER_DAY),
    healthy_since: new Date(NOW.getTime() - 60 * MS_PER_DAY),
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

function minimalPlannerOutput(overrides = {}) {
  return {
    reply: 'ok',
    intent: 'generic',
    confidence: 0.5,
    lead_state_update: {
      deal_weight_delta: 0,
      detected_pains: [],
      detected_signals_positive: [],
      detected_signals_negative: [],
      ...overrides,
    },
    predicted_next_questions: [],
    risk_flags: [],
    approval_load_inputs: { legal_risk: 0, financial_risk: 0, brand_risk: 0, hallucination_risk: 0 },
    claims: [],
  };
}

console.log('\n=== Section 1: applyLeadStateUpdate persists detected_signals_positive/_negative ===');

await test('merges + persists detected_signals_positive/_negative onto lead.signals (idempotent set)', async () => {
  const lead = await makeLead();

  await _applyLeadStateUpdateForTest(
    lead,
    minimalPlannerOutput({ detected_signals_positive: ['high_intent'], detected_signals_negative: ['price_concern'] }),
  );

  const fresh = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh.signals.detected_signals_positive, ['high_intent']);
  assert.deepEqual(fresh.signals.detected_signals_negative, ['price_concern']);

  // Second call with an overlapping + a new value — idempotent set union, not
  // a duplicate/replace, mirrors the detected_pains merge's own discipline.
  await _applyLeadStateUpdateForTest(
    lead,
    minimalPlannerOutput({
      detected_signals_positive: ['high_intent', 'business_growth_mentioned'],
      detected_signals_negative: [],
    }),
  );
  const fresh2 = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh2.signals.detected_signals_positive, ['high_intent', 'business_growth_mentioned']);
  assert.deepEqual(fresh2.signals.detected_signals_negative, ['price_concern'], 'unrelated field untouched by a call with an empty array');
});

await test('an empty/absent detected_signals array is a no-op (does not clobber existing persisted signals)', async () => {
  const lead = await makeLead();
  await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ detected_signals_positive: ['seed_signal'] }));
  await _applyLeadStateUpdateForTest(lead, minimalPlannerOutput({ detected_signals_positive: [] }));

  const fresh = await Lead.findById(lead._id).lean();
  assert.deepEqual(fresh.signals.detected_signals_positive, ['seed_signal']);
});

console.log('\n=== Section 2: runExpansionDetectionForLead composes both triggers ===');

await test('business_growth_mentioned fires from a PERSISTED lead.signals.detected_signals_positive entry', async () => {
  const lead = await makeLead({ signals: { detected_signals_positive: ['engaged_in_discussion', 'business_growth_mentioned'] } });

  const result = await runExpansionDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'expansion_ready');
  assert.equal(result.trigger, 'business_growth_mentioned');
  assert.ok(result.nudge_message_id);

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready');
});

await test('asks_about_new_module fires from the lead\'s most recent INBOUND message when no persisted signal matches', async () => {
  const lead = await makeLead({ signals: { detected_signals_positive: ['high_intent'] } });
  await makeInboundMessage(lead, 'what modules do you have');

  const result = await runExpansionDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'expansion_ready');
  assert.equal(result.trigger, 'asks_about_new_module');

  const msg = await Message.findById(result.nudge_message_id).lean();
  assert.ok(msg, 'expected the upgrade-nudge Message to exist');
  assert.equal(msg.variant_label, `AI:${NEW_MODULE_INTEREST_KB_INTENT_KEY}`);
  assert.equal(msg.approval.mode, 'review', 'upgrade nudge must be approval-gated, never auto-sent');
  assert.equal(msg.approval.status, 'pending');
});

await test('a healthy lead with neither signal nor a matching inbound message stays healthy', async () => {
  const lead = await makeLead();
  await makeInboundMessage(lead, 'thank you so much');

  const result = await runExpansionDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none');

  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'healthy');
});

await test('a non-healthy lead never fires, even with a persisted business_growth signal', async () => {
  const lead = await makeLead({ pipeline_stage: 'at_risk', at_risk_since: NOW, signals: { detected_signals_positive: ['business_growth_mentioned'] } });
  const result = await runExpansionDetectionForLead(lead, NOW);
  assert.equal(result.transition, 'none');
});

console.log('\n=== Section 3: brand-scoped + cron-body sweeps, and the lifecycle_detection_sweep worker case ===');

await test('runExpansionDetectionForBrand only touches the requested brand\'s healthy leads', async () => {
  await clearTestDb();
  __setRegistryForTest({ brands: [{ slug: 'acme' }, { slug: 'globex' }], accounts: [] });

  const ashLead = await Lead.create({
    source: 'manual',
    brand: 'acme',
    business_name: 'Acme Growth Co',
    pipeline_stage: 'healthy',
    signals: { detected_signals_positive: ['business_growth_mentioned'] },
  });
  const globexLead = await Lead.create({
    source: 'manual',
    brand: 'globex',
    business_name: 'Globex Growth Co',
    pipeline_stage: 'healthy',
    signals: { detected_signals_positive: ['business_growth_mentioned'] },
  });

  const ashSummary = await runExpansionDetectionForBrand('acme', { now: NOW });
  assert.equal(ashSummary.checked, 1);
  assert.equal(ashSummary.expansion_ready, 1);

  const freshGlobex = await Lead.findById(globexLead._id).lean();
  assert.equal(freshGlobex.pipeline_stage, 'healthy', 'a brand-scoped sweep must never touch another brand\'s lead');

  const freshAsh = await Lead.findById(ashLead._id).lean();
  assert.equal(freshAsh.pipeline_stage, 'expansion_ready');

  __setRegistryForTest(undefined);
});

await test('runDailyExpansionSweep loops every brand with a healthy lead (lossless, data-driven union)', async () => {
  await clearTestDb();
  __setRegistryForTest(undefined); // empty registry — data-driven distinct() must still find both brands

  await Lead.create({
    source: 'manual',
    brand: 'acme',
    business_name: 'Acme Sweep Co',
    pipeline_stage: 'healthy',
    signals: { detected_signals_positive: ['business_growth_mentioned'] },
  });
  await Lead.create({
    source: 'manual',
    brand: 'globex',
    business_name: 'Globex Sweep Co',
    pipeline_stage: 'healthy',
    signals: { detected_signals_positive: ['business_growth_mentioned'] },
  });

  const summary = await runDailyExpansionSweep({ now: NOW });
  assert.equal(summary.checked, 2);
  assert.equal(summary.expansion_ready, 2);
  assert.equal(summary.per_brand.length, 2);
});

await test('the lifecycle_detection_sweep worker case runs BOTH sweeps in the same tick (no new cron for this half)', async () => {
  await clearTestDb();
  __setRegistryForTest(undefined);

  // healthy_since overridden to 1 day ago (default fixture is 60d, which
  // would itself trip health-detector.ts's unrelated 14-day at_risk
  // inactivity proxy before the expansion sweep gets a turn — not what this
  // test is exercising).
  const lead = await makeLead({
    signals: { detected_signals_positive: ['business_growth_mentioned'] },
    healthy_since: new Date(NOW.getTime() - 1 * MS_PER_DAY),
  });

  // Drives the exact same two calls the analytics.ts 'lifecycle_detection_sweep'
  // case makes, in the same order, proving both run off the ONE existing cron tick.
  const lifecycleRes = await runDailyLifecycleSweep({ now: NOW });
  const expansionRes = await runDailyExpansionSweep({ now: NOW });

  assert.equal(expansionRes.expansion_ready, 1);
  const fresh = await Lead.findById(lead._id).lean();
  assert.equal(fresh.pipeline_stage, 'expansion_ready');
  assert.ok(lifecycleRes.checked >= 0, 'lifecycle sweep still runs cleanly alongside the expansion sweep');
});

await test('analytics.ts wires runDailyExpansionSweep into the SAME lifecycle_detection_sweep case (grep-verified)', () => {
  const output = execSync(
    "grep -n -A25 \"case 'lifecycle_detection_sweep'\" src/jobs/workers/analytics.ts",
    { encoding: 'utf-8' },
  );
  assert.ok(
    output.includes('runDailyExpansionSweep'),
    'expected the lifecycle_detection_sweep case body itself to call runDailyExpansionSweep — not a separate case/cron',
  );
});

console.log('\n=== Section 4: graduateOverdueWarmingAccounts() graduates an overdue warming account ===');

const { graduateOverdueWarmingAccounts } = await import('../../dist/engagement/account-selector.js');

await test('an account warming_up for >28 days graduates to active', async () => {
  await clearTestDb();
  const overdue = await Account.create({
    account_key: 'wa-warming-overdue',
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000199',
    display_name: 'Overdue Warming Account',
    daily_cap: 20,
    status: 'warming_up',
    warming_started_at: new Date(Date.now() - 29 * MS_PER_DAY),
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });
  const notYetDue = await Account.create({
    account_key: 'wa-warming-not-due',
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000198',
    display_name: 'Not-Yet-Due Warming Account',
    daily_cap: 20,
    status: 'warming_up',
    warming_started_at: new Date(Date.now() - 5 * MS_PER_DAY),
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
    working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
  });

  const { graduated } = await graduateOverdueWarmingAccounts();
  assert.ok(graduated.includes('wa-warming-overdue'));
  assert.ok(!graduated.includes('wa-warming-not-due'));

  const freshOverdue = await Account.findById(overdue._id).lean();
  assert.equal(freshOverdue.status, 'active');
  const freshNotDue = await Account.findById(notYetDue._id).lean();
  assert.equal(freshNotDue.status, 'warming_up', 'an account inside its warmup curve must not be touched');
});

console.log('\n=== Section 5: scheduler.ts + maintenance.ts wire the daily warming-graduation cron ===');

await test('scheduler.ts registers a distinct daily account_warming_graduation cron, off-peak from the 07:00/07:15/07:20 cluster', () => {
  const output = execSync(
    "grep -n -A3 \"'account_warming_graduation'\" src/jobs/scheduler.ts",
    { encoding: 'utf-8' },
  );
  assert.ok(output.includes("kind: 'account_warming_graduation'"), 'expected a job payload with this kind');
  assert.ok(output.includes("'40 3 * * *'"), 'expected the 03:40 IST daily cron pattern (distinct from the 07:00 cluster)');
});

await test('maintenance.ts wires account_warming_graduation to graduateOverdueWarmingAccounts()', () => {
  const output = execSync(
    "grep -n \"case 'account_warming_graduation'\" -A3 src/jobs/workers/maintenance.ts",
    { encoding: 'utf-8' },
  );
  assert.ok(output.includes('graduateOverdueWarmingAccounts'), 'expected the case to delegate to graduateOverdueWarmingAccounts()');
});

await stopTestMongo();

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
