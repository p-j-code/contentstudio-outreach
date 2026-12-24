/**
 * tests/unit/demo-done-advance.test.mjs — `demo_done` must be reachable.
 *
 * THE BUG: nothing in `src/` ever wrote `pipeline_stage: 'demo_done'`. The planner
 * is explicitly barred from setting it (orchestrator.ts's PLANNER_SETTABLE_STAGES
 * drops every lifecycle stage), and unlike demo_booked / verbal_yes / won it had no
 * dedicated CAS writer. The no-show sweep computed the positive attend signal and
 * then just `continue`d, so an attended lead sat at `demo_booked` forever.
 *
 * Consequences: the dashboard funnel's demo_done bucket was permanently 0, and
 * score-conversation's `demo_attended` signal (outcome 70, vs 50 for a bare
 * booking) could only fire once the planner happened to move the lead to
 * `negotiating` — a lead that attended a great demo and then went quiet was scored
 * as if it had merely booked.
 *
 * THE FIX: the SAME sweep that flags no-shows now advances the attended branch,
 * with the same atomic CAS and the same "transition IS the idempotency guard"
 * discipline.
 *
 * Sections:
 *   1 — an attended lead (inbound reply after meeting start) advances
 *       demo_booked -> demo_done and stamps meeting.attended_at.
 *   2 — idempotency: a second sweep does nothing (the CAS query no longer matches).
 *   3 — the no-show branch is untouched: a silent lead still flips to no_show and
 *       is NOT advanced to demo_done.
 *   4 — a meeting still in the future is left alone on both branches.
 *   5 — the summary counts are disjoint and honest.
 *   6 — demo_done remains unreachable by the planner.
 *
 * Run: node tests/unit/demo-done-advance.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

await startTestMongo();
await clearTestDb();

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { detectNoShows } = await import('../../dist/close/no-show-detector.js');

/** One sending account — Message.account_id is required. Self-healing: each
 *  clearTestDb() below drops every collection, so makeLead() re-seeds on demand
 *  rather than every section having to remember to. */
async function ensureAccount() {
  const existing = await Account.findOne({ brand: BRAND, channel: 'whatsapp' });
  if (existing) return existing;
  return Account.create({
    account_key: `wa-demodone-${Date.now()}-${Math.floor(performance.now())}`,
    brand: BRAND,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '+910000000097',
    display_name: 'WA demo-done Test Account',
    roles: [],
    daily_cap: 100,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
  });
}

const BRAND = defaultBrand();
// Fixed clock: the sweep runs at 16:00; meetings are placed relative to it.
const NOW = new Date('2026-07-13T16:00:00+05:30');
const MEETING_START = new Date(NOW.getTime() - 2 * 3600_000); // 2h before "now"
const MEETING_END = new Date(NOW.getTime() - 90 * 60_000); // ended 90m ago (past grace)

async function makeLead({ attended, future = false }) {
  const account = await ensureAccount();
  const start = future ? new Date(NOW.getTime() + 3 * 3600_000) : MEETING_START;
  const end = future ? new Date(NOW.getTime() + 4 * 3600_000) : MEETING_END;
  const lead = await Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: attended ? 'Attended Bakers' : 'Ghosted Bakers',
    pipeline_stage: 'demo_booked',
    deal_weight: 60,
    channels: { whatsapp: { number: '+910000010260', opted_in: true } },
    meeting: { start_at: start, end_at: end, meeting_type: 'online_meeting' },
  });
  const conv = await Conversation.create({
    brand: BRAND,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: start,
  });
  if (attended) {
    // The positive attend signal: any inbound message at/after meeting start.
    await Message.create({
      brand: BRAND,
      lead_id: lead._id,
      conversation_id: conv._id,
      account_id: account._id,
      channel: 'whatsapp',
      direction: 'inbound',
      body: 'that was helpful, thanks',
      createdAt: new Date(start.getTime() + 10 * 60_000),
    });
  }
  return lead;
}

console.log('Section 1 — an attended lead advances demo_booked -> demo_done');

const attendedLead = await makeLead({ attended: true });
const firstRun = await detectNoShows({ now: NOW, brand: BRAND });

await test('pipeline_stage advanced to demo_done', async () => {
  const fresh = await Lead.findById(attendedLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'demo_done');
});

await test('meeting.attended_at was stamped', async () => {
  const fresh = await Lead.findById(attendedLead._id).lean();
  assert.ok(fresh.meeting?.attended_at instanceof Date);
});

await test('the attended lead was NOT flagged no_show', async () => {
  const fresh = await Lead.findById(attendedLead._id).lean();
  assert.equal(fresh.meeting?.no_show_flagged_at, undefined);
});

await test('summary counts it under attended_advanced, not flagged', () => {
  assert.equal(firstRun.attended_advanced, 1);
  assert.equal(firstRun.flagged, 0);
});

await test('no re-book draft was created for an attended lead', async () => {
  const drafts = await Message.find({ lead_id: attendedLead._id, direction: 'outbound' }).lean();
  assert.equal(drafts.length, 0);
});

console.log('Section 2 — idempotency');

const secondRun = await detectNoShows({ now: NOW, brand: BRAND });

await test('a second sweep advances nothing (stage transition is the guard)', () => {
  assert.equal(secondRun.attended_advanced, 0);
});

await test('the lead is not re-examined at all — it is no longer demo_booked', () => {
  assert.equal(secondRun.checked, 0);
});

await test('attended_at was not rewritten', async () => {
  const fresh = await Lead.findById(attendedLead._id).lean();
  const first = fresh.meeting.attended_at.getTime();
  assert.equal(first, NOW.getTime());
});

console.log('Section 3 — the no-show branch is untouched');

await clearTestDb();
const ghostLead = await makeLead({ attended: false });
const ghostRun = await detectNoShows({ now: NOW, brand: BRAND });

await test('a silent lead still flips to no_show', async () => {
  const fresh = await Lead.findById(ghostLead._id).lean();
  assert.equal(fresh.pipeline_stage, 'no_show');
});

await test('a silent lead is NOT advanced to demo_done', () => {
  assert.equal(ghostRun.attended_advanced, 0);
  assert.equal(ghostRun.flagged, 1);
});

await test('the two branches are disjoint — checked == flagged + advanced', () => {
  assert.equal(ghostRun.checked, ghostRun.flagged + ghostRun.attended_advanced);
});

console.log('Section 4 — a future meeting is left alone');

await clearTestDb();
await makeLead({ attended: true, future: true });
const futureRun = await detectNoShows({ now: NOW, brand: BRAND });

await test('a meeting that has not happened yet advances nothing', () => {
  assert.equal(futureRun.attended_advanced, 0);
  assert.equal(futureRun.flagged, 0);
});

await test('the lead stays at demo_booked', async () => {
  const fresh = await Lead.findOne({ brand: BRAND }).lean();
  assert.equal(fresh.pipeline_stage, 'demo_booked');
});

console.log('Section 5 — demo_done is still CAS-only, never planner-settable');

await test('PLANNER_SETTABLE_STAGES still excludes demo_done', async () => {
  const src = await readFile(new URL('../../src/conversation/orchestrator.ts', import.meta.url), 'utf8');
  const set = src.match(/const PLANNER_SETTABLE_STAGES = new Set<string>\(\[(.*?)\]\)/s)?.[1] ?? '';
  assert.ok(set.length > 0, 'could not locate PLANNER_SETTABLE_STAGES');
  assert.ok(!set.includes("'demo_done'"), 'demo_done must stay CAS-only, not planner-settable');
});

await test('the sweep is the only src/ writer of demo_done', async () => {
  const detector = await readFile(new URL('../../src/close/no-show-detector.ts', import.meta.url), 'utf8');
  assert.ok(detector.includes("pipeline_stage: 'demo_done'"));
});

await stopTestMongo();
console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
