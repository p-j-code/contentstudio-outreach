/**
 * stuck-approved draft sweep.
 *
 * A Message draft that gets reverted to approval.status='approved' after a
 * blocked/guarded dispatch attempt (revertSendClaim in orchestrator.ts) never
 * automatically retries — unlike dispatch_failed, which alerts on BullMQ's
 * final attempt. `stuckApprovedSweep()` (src/jobs/workers/maintenance.ts)
 * finds drafts stuck 'approved' beyond a configured threshold, re-enqueues
 * dispatch via dispatchApprovedDraft(), alerts every re-enqueue, and stops
 * (with one more alert) once a per-draft cap is hit so a permanently-blocked
 * draft can't loop the sweep forever.
 *
 * Run: tsc && node tests/unit/stuck-approved-sweep.test.mjs
 */

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';
import assert from 'node:assert/strict';

await startTestMongo();

const { stuckApprovedSweep } = await import('../../dist/jobs/workers/maintenance.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Lead } = await import('../../dist/db/models/lead.js');

const BRAND = 'acme';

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

async function makeFixtures() {
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Test Bakes Sweep',
  });
  const account = await Account.create({
    brand: BRAND,
    account_key: `wa_test_${Math.random().toString(36).slice(2, 8)}`,
    channel: 'whatsapp',
    persona: 'sales',
    identifier: '910000000001',
    display_name: 'Test WA Account',
  });
  const conversation = await Conversation.create({
    brand: BRAND,
    lead_id: lead._id,
    channel: 'whatsapp',
    sticky_account_id: account._id,
  });
  return { lead, account, conversation };
}

async function makeApprovedDraft({ lead, account, conversation }, overrides = {}) {
  const draft = await Message.create({
    brand: BRAND,
    conversation_id: conversation._id,
    lead_id: lead._id,
    account_id: account._id,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi, following up on your enquiry.',
    approval: { status: 'approved', mode: 'review' },
    ...overrides,
  });
  return draft;
}

async function backdate(draftId, minutesAgo) {
  await Message.updateOne(
    { _id: draftId },
    { $set: { updatedAt: new Date(Date.now() - minutesAgo * 60 * 1000) } },
    { timestamps: false },
  );
}

try {
  console.log('\n=== Case 1: stuck draft gets re-enqueued + alerted ===');
  await test('a draft approved >30m ago is re-enqueued exactly once and alerted', async () => {
    await clearTestDb();
    const fixtures = await makeFixtures();
    const draft = await makeApprovedDraft(fixtures);
    await backdate(draft._id, 40);

    const alerts = [];
    __setCriticalSendFnForTest(async (brand, message) => {
      alerts.push({ brand, message });
      return true;
    });

    const res = await stuckApprovedSweep(200);
    assert.equal(res.reenqueued, 1, 'exactly one draft was re-enqueued');
    assert.equal(res.capped, 0);

    const fresh = await Message.findById(draft._id).lean();
    assert.equal(fresh.approval.status, 'queued', 'dispatchApprovedDraft flips status to queued');
    assert.equal(
      fresh.outreach_metadata?.stuck_approved_sweep?.reenqueued_count,
      1,
      'reenqueue counter persisted',
    );

    const mine = alerts.filter((a) => a.message.includes(String(draft._id)));
    assert.equal(mine.length, 1, 'exactly one alert fired mentioning this draft');

    __setCriticalSendFnForTest(null);
  });

  console.log('\n=== Case 2: draft inside the threshold is untouched ===');
  await test('a freshly-approved draft (not yet stuck) is left alone, no alert', async () => {
    await clearTestDb();
    const fixtures = await makeFixtures();
    const draft = await makeApprovedDraft(fixtures); // fresh updatedAt, not backdated

    const alerts = [];
    __setCriticalSendFnForTest(async (brand, message) => {
      alerts.push({ brand, message });
      return true;
    });

    const res = await stuckApprovedSweep(200);
    assert.equal(res.reenqueued, 0);
    assert.equal(res.capped, 0);

    const fresh = await Message.findById(draft._id).lean();
    assert.equal(fresh.approval.status, 'approved', 'untouched — still within threshold');

    const mine = alerts.filter((a) => a.message.includes(String(draft._id)));
    assert.equal(mine.length, 0, 'no alert for a draft inside the threshold');

    __setCriticalSendFnForTest(null);
  });

  console.log('\n=== Case 3: re-enqueue cap ===');
  await test('a draft at the re-enqueue cap is skipped, alerted once, never re-dispatched; second sweep does not re-alert', async () => {
    await clearTestDb();
    const fixtures = await makeFixtures();
    const draft = await makeApprovedDraft(fixtures, {
      outreach_metadata: { stuck_approved_sweep: { reenqueued_count: 3 } },
    });
    await backdate(draft._id, 40);

    const alerts = [];
    __setCriticalSendFnForTest(async (brand, message) => {
      alerts.push({ brand, message });
      return true;
    });

    const res1 = await stuckApprovedSweep(200);
    assert.equal(res1.capped, 1, 'draft at cap is counted as capped');
    assert.equal(res1.reenqueued, 0, 'never re-dispatched past the cap');

    const afterFirst = await Message.findById(draft._id).lean();
    assert.equal(afterFirst.approval.status, 'approved', 'status unchanged — never re-dispatched');

    const cappedAlertsFirst = alerts.filter(
      (a) => a.message.includes(String(draft._id)) && /cap|exhaust/i.test(a.message),
    );
    assert.equal(cappedAlertsFirst.length, 1, 'exactly one cap-exhausted alert fires');

    const alertCountBeforeSecondSweep = alerts.length;
    const res2 = await stuckApprovedSweep(200);
    assert.equal(res2.capped, 1, 'still reported as capped on the next sweep tick');
    assert.equal(alerts.length, alertCountBeforeSecondSweep, 'capped_alerted flag suppresses the repeat alert');

    __setCriticalSendFnForTest(null);
  });
} finally {
  __setCriticalSendFnForTest(null);
  await stopTestMongo();
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
process.exit(0);
