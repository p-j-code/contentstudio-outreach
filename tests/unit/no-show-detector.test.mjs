/**
 * No-show detection + automatic re-book flow.
 *
 * Proves, entirely in mock mode with NO real Google Calendar/network calls:
 *
 *   Section 1 — detectNoShows() flags a demo_booked lead whose stored meeting
 *               time (+ grace) has passed and no inbound reply followed it:
 *               pipeline_stage flips demo_booked -> no_show, and a review-gated
 *               re-book Message is created with real booking_slots attached.
 *   Section 2 — idempotency: running detectNoShows() again produces NO second
 *               re-book draft and does not re-flag the same lead (the
 *               pipeline_stage transition itself — no_show is no longer
 *               demo_booked — is what makes the second run's query skip it).
 *   Section 3 — a lead that DID reply after its meeting start (the positive
 *               attend signal) is never flagged: pipeline_stage stays
 *               demo_booked, no re-book draft is created.
 *   Section 4 — a demo_booked lead whose meeting is still in the future is
 *               left completely alone.
 *   Section 5 — the re-book draft is NEVER auto-sent (approval.mode:'review',
 *               status:'pending') and the operator can book it exactly like a
 *               first-time booking — advanceLeadToDemoBooked's existing CAS
 *               re-advances no_show -> demo_booked.
 *
 * Run: node tests/unit/no-show-detector.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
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
const { Account } = await import('../../dist/db/models/account.js');
const {
  detectNoShows,
  runNoShowSweep,
  NO_SHOW_REBOOK_VARIANT_LABEL,
} = await import('../../dist/close/no-show-detector.js');
const { confirmBookingForDraft } = await import('../../dist/telegram/handlers/booking-handler.js');

const BRAND = defaultBrand();
// Fixed clock: Mon 2026-07-13 16:00 IST — comfortably inside every
// mon-fri/weekend calendar.yaml window so getSlotsForLead() always returns
// real slots (mirrors tests/unit/booking-flow.test.mjs's fixture clock convention).
const NOW = new Date('2026-07-13T10:30:00Z'); // Mon 2026-07-13 16:00 IST

await Account.create({
  account_key: `wa-noshow-${Date.now()}`,
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000098',
  display_name: 'WA No-Show Test Account',
  roles: [],
  daily_cap: 100,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
  brand: BRAND,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

let leadCounter = 0;
async function makeDemoBookedLead(meetingOverrides = {}) {
  leadCounter++;
  const meetingStart = new Date(NOW.getTime() - 3 * 3600_000); // 3h before NOW
  const meetingEnd = new Date(meetingStart.getTime() + 30 * 60_000);
  return Lead.create({
    source: 'mock',
    brand: BRAND,
    business_name: `No-Show Shop ${leadCounter}`,
    pipeline_stage: 'demo_booked',
    deal_weight: 60,
    channels: { whatsapp: { number: `+91000000${String(1000 + leadCounter)}`, opted_in: true } },
    meeting: {
      start_at: meetingStart,
      end_at: meetingEnd,
      meeting_type: 'online_meeting',
      ...meetingOverrides,
    },
  });
}

// ══════════════════════════════════════════════════════════════
// Section 1 — a genuine no-show gets flagged + re-book-offered
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: genuine no-show — flagged + re-book offered ===');

const noShowLead = await makeDemoBookedLead();

let firstSummary;
await test('detectNoShows() flags the lead (meeting passed, no attend signal)', async () => {
  firstSummary = await detectNoShows({ now: NOW, brand: BRAND });
  assert.equal(firstSummary.checked, 1);
  assert.equal(firstSummary.flagged, 1);
  assert.equal(firstSummary.rebooked, 1);
});

await test('pipeline_stage flips demo_booked -> no_show', async () => {
  const reloaded = await Lead.findById(noShowLead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'no_show');
  assert.ok(reloaded.meeting.no_show_flagged_at, 'expected an audit stamp');
});

let rebookDraftId;
await test('a review-gated re-book Message was created with real booking_slots attached', async () => {
  const draft = await Message.findOne({ lead_id: noShowLead._id, variant_label: NO_SHOW_REBOOK_VARIANT_LABEL }).lean();
  assert.ok(draft, 'expected a re-book draft');
  rebookDraftId = String(draft._id);
  assert.equal(draft.approval.mode, 'review');
  assert.equal(draft.approval.status, 'pending');
  assert.equal(draft.direction, 'outbound');
  const slots = draft.outreach_metadata?.booking_slots;
  assert.ok(Array.isArray(slots) && slots.length > 0, 'expected real bookable slots attached');
});

// ══════════════════════════════════════════════════════════════
// Section 2 — idempotent: a second run never re-flags / re-offers
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: idempotency — second run is a no-op for this lead ===');

await test('running detectNoShows() again does not touch the now-no_show lead', async () => {
  const secondSummary = await detectNoShows({ now: NOW, brand: BRAND });
  // The lead is no longer pipeline_stage:'demo_booked', so it's outside this
  // run's query entirely — checked must not include it a second time.
  assert.equal(secondSummary.checked, 0);
  assert.equal(secondSummary.flagged, 0);
});

await test('exactly ONE re-book draft exists for this lead — no duplicate', async () => {
  const count = await Message.countDocuments({ lead_id: noShowLead._id, variant_label: NO_SHOW_REBOOK_VARIANT_LABEL });
  assert.equal(count, 1);
});

// ══════════════════════════════════════════════════════════════
// Section 3 — an attended lead is NEVER flagged
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: attended lead — never flagged ===');

const attendedLead = await makeDemoBookedLead();
const attendedMeeting = (await Lead.findById(attendedLead._id).lean()).meeting;

// Positive attend signal: an inbound reply timestamped AFTER the meeting start.
await Message.create({
  brand: BRAND,
  conversation_id: (await (await import('../../dist/db/models/conversation.js')).Conversation.create({
    lead_id: attendedLead._id,
    channel: 'whatsapp',
    started_at: attendedMeeting.start_at,
  }))._id,
  lead_id: attendedLead._id,
  account_id: (await Account.findOne({ channel: 'whatsapp', brand: BRAND }))._id,
  channel: 'whatsapp',
  direction: 'inbound',
  body: 'Sorry, was on the demo — thanks for the walkthrough!',
  createdAt: new Date(attendedMeeting.start_at.getTime() + 10 * 60_000), // 10min after start
});

await test('detectNoShows() does not flag the attended lead', async () => {
  const summary = await detectNoShows({ now: NOW, brand: BRAND });
  assert.equal(summary.checked, 1, 'attended lead is still demo_booked so it is examined');
  assert.equal(summary.flagged, 0, 'must not be flagged — it has a positive attend signal');
});

await test('the attended lead advances to demo_done with no re-book draft', async () => {
  const reloaded = await Lead.findById(attendedLead._id).lean();
  // Was 'demo_booked' until commit f0110e8, which gave `demo_done` its only
  // writer in src/: detectNoShows() now advances an attended lead
  // demo_booked -> demo_done (src/close/no-show-detector.ts). Before that the
  // lead sat at demo_booked forever and the funnel's demo_done bucket could
  // never fill. The point of THIS section is unchanged and still asserted below:
  // an attended lead is never flagged no_show and never gets a re-book draft.
  // Full coverage of the advance itself lives in tests/unit/demo-done-advance.test.mjs.
  assert.equal(reloaded.pipeline_stage, 'demo_done');
  const draft = await Message.findOne({ lead_id: attendedLead._id, variant_label: NO_SHOW_REBOOK_VARIANT_LABEL });
  assert.equal(draft, null);
});

// ══════════════════════════════════════════════════════════════
// Section 4 — a future meeting is left alone
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: future meeting — untouched ===');

leadCounter++;
const futureLead = await Lead.create({
  source: 'mock',
  brand: BRAND,
  business_name: `No-Show Shop ${leadCounter} (future)`,
  pipeline_stage: 'demo_booked',
  deal_weight: 60,
  channels: { whatsapp: { number: '+910000011629', opted_in: true } },
  meeting: {
    start_at: new Date(NOW.getTime() + 3 * 3600_000),
    end_at: new Date(NOW.getTime() + 3 * 3600_000 + 30 * 60_000),
    meeting_type: 'online_meeting',
  },
});

await test('detectNoShows() does not examine a lead whose meeting has not passed yet', async () => {
  const summary = await detectNoShows({ now: NOW, brand: BRAND });
  const flaggedIds = summary.results.map((r) => r.lead_id);
  assert.ok(!flaggedIds.includes(String(futureLead._id)));
  const reloaded = await Lead.findById(futureLead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'demo_booked');
});

// ══════════════════════════════════════════════════════════════
// Section 5 — the re-book draft books exactly like a first-time booking
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: tapping the re-book draft re-advances no_show -> demo_booked ===');

await test('confirmBookingForDraft on the re-book draft re-books and advances no_show -> demo_booked', async () => {
  const result = await confirmBookingForDraft(rebookDraftId, 0, { now: NOW });
  assert.equal(result.ok, true, `expected ok:true, got ${JSON.stringify(result)}`);
  const reloaded = await Lead.findById(noShowLead._id).lean();
  assert.equal(reloaded.pipeline_stage, 'demo_booked');
  // A fresh booking overwrites the whole meeting sub-object — no stale
  // no_show_flagged_at should survive onto the new meeting.
  assert.ok(!reloaded.meeting.no_show_flagged_at, 'no_show_flagged_at must be cleared by the fresh booking');
});

// ══════════════════════════════════════════════════════════════
// Section 6 — runNoShowSweep() loops brands and returns aggregate counts
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 6: runNoShowSweep — per-brand cron body ===');

await test('runNoShowSweep() runs without throwing and reports a per_brand breakdown', async () => {
  const summary = await runNoShowSweep({ now: NOW });
  assert.ok(Array.isArray(summary.per_brand));
  assert.ok(summary.per_brand.some((b) => b.brand === BRAND));
});

await stopTestMongo();

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log('\n✅ no-show detector: all assertions passed.');
}
