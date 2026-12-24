/**
 * Booking flow: agentic tools + meeting_booking_attempt + approval
 * slot picker -> demo_booked.
 *
 * Drives the booking module's own functions directly (getSlotsForLead,
 * isSlotWithinPolicy, confirmBookingForDraft, buildApprovalCard, draftSlotKeyboard)
 * rather than through the full inbound -> mock-planner pipeline: the mock
 * planner's demo_request variant is picked by `userPrompt.length % 4`, an
 * indirect trigger unrelated to booking logic that would make this test
 * brittle against unrelated prompt-copy edits. Testing the real booking
 * functions directly is deterministic and a more precise regression test for
 * this phase's code.
 *
 * Fixed clock: Mon 2026-07-13 10:00 IST (same fixture as tests/unit/calendar-slots.test.mjs)
 * so slot output is deterministic against the real config/calendar.yaml.
 *
 * Run: node tests/unit/booking-flow.test.mjs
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

const NOW = new Date('2026-07-13T04:30:00Z'); // Mon 2026-07-13 10:00 IST

// ══════════════════════════════════════════════════════════════
// Section 1 — meeting_booking_attempt is no longer a defined-but-unhandled
// stage: intentToApprovalStage routes an established-lead demo_request there,
// and the approval matrix keeps it in review mode (drives a Telegram card).
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 1: meeting_booking_attempt routing ===');

const { intentToApprovalStage } = await import('../../dist/conversation/orchestrator.js');
const { config } = await import('../../dist/config/loader.js');

await test('demo_request on an engaged lead routes to meeting_booking_attempt', () => {
  const stage = intentToApprovalStage('demo_request', 'engaged', 'ai', 'acme');
  assert.equal(stage, 'meeting_booking_attempt');
});

await test('demo_request on a cold lead routes to demo_link_share (unchanged)', () => {
  const stage = intentToApprovalStage('demo_request', 'cold', 'ai', 'acme');
  assert.equal(stage, 'demo_link_share');
});

await test('meeting_booking_attempt approval mode is review (drives a card, not auto-dispatch)', () => {
  const matrix = config().approvalMatrix.approval_matrix;
  assert.equal(matrix.meeting_booking_attempt.mode, 'review');
});

// ══════════════════════════════════════════════════════════════
// Section 2 — getSlotsForLead: real 3-5 slots sourced from findAvailableSlots
// (the pure computeAvailableSlots algorithm, run against an empty busy
// calendar since no GOOGLE_CALENDAR_* OAuth is configured in test/local).
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 2: getSlotsForLead — real slots ===');

const {
  getSlotsForLead,
  isSlotWithinPolicy,
  meetingTypeForLead,
  leadGeoKey,
  formatSlotLabel,
  GET_SLOTS_TOOL,
  CREATE_MEETING_TOOL,
  DEFAULT_SLOT_COUNT,
} = await import('../../dist/conversation/booking-flow.js');

function fakeLead(overrides = {}) {
  return {
    _id: { toString: () => '6648d200000000000000bb01' },
    business_name: 'Test Bakes',
    deal_weight: 75,
    geo: {},
    channels: {},
    ...overrides,
  };
}

let highWeightSlots;
await test('high deal-weight (75) lead gets 3-5 slots, all sourced via computeAvailableSlots', async () => {
  const lead = fakeLead({ deal_weight: 75 });
  highWeightSlots = await getSlotsForLead(lead, { now: NOW });
  assert.ok(highWeightSlots.length >= 3 && highWeightSlots.length <= 5, `expected 3-5 slots, got ${highWeightSlots.length}`);
  for (const s of highWeightSlots) {
    assert.equal(s.meeting_type, 'online_meeting');
    assert.ok(new Date(s.start).getTime() > NOW.getTime(), 'slot start is in the future');
    assert.ok(new Date(s.end).getTime() > new Date(s.start).getTime(), 'slot end is after start');
  }
});

await test('high deal-weight (75) lead is offered at least one weekday (urgent_only) slot', () => {
  assert.ok(highWeightSlots.some((s) => s.priority === 'urgent_only'), 'expected a weekday urgent_only slot for dealWeight=75');
});

let lowWeightSlots;
await test('low deal-weight (40, < 70 weekday guard) lead gets slots too', async () => {
  const lead = fakeLead({ deal_weight: 40 });
  lowWeightSlots = await getSlotsForLead(lead, { now: NOW, limit: DEFAULT_SLOT_COUNT });
  assert.ok(lowWeightSlots.length > 0, 'expected at least one weekend slot');
});

await test('DEAL-WEIGHT GATING: low deal-weight (40) lead is offered ZERO weekday slots', () => {
  assert.ok(
    lowWeightSlots.every((s) => s.priority === 'primary'),
    'a <70 lead must never be offered a weekday (urgent_only) slot',
  );
});

await test('formatSlotLabel renders a human IST label', () => {
  const label = formatSlotLabel(highWeightSlots[0]);
  assert.match(label, /IST/);
  assert.match(label, /min$/);
});

await test('meetingTypeForLead resolves the calendar.yaml default_for_new_demo_requests type', () => {
  assert.equal(meetingTypeForLead(), 'online_meeting');
});

await test('leadGeoKey builds "City-Area" from lead.geo, undefined when no city', () => {
  assert.equal(leadGeoKey(fakeLead({ geo: { city: 'Pune', area: 'Kothrud' } })), 'Pune-Kothrud');
  assert.equal(leadGeoKey(fakeLead({ geo: {} })), undefined);
});

await test('GET_SLOTS_TOOL / CREATE_MEETING_TOOL are AiTool-shaped (documented, not wired into the planner)', () => {
  assert.equal(GET_SLOTS_TOOL.name, 'get_slots');
  assert.equal(CREATE_MEETING_TOOL.name, 'create_meeting');
  assert.ok(GET_SLOTS_TOOL.input_schema && CREATE_MEETING_TOOL.input_schema);
});

// ══════════════════════════════════════════════════════════════
// Section 3 — DEAL-WEIGHT GATING enforced end-to-end via the defensive
// re-check (isSlotWithinPolicy), not just at render/offer time.
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 3: isSlotWithinPolicy — defense-in-depth re-check ===');

const weekdaySlot = highWeightSlots.find((s) => s.priority === 'urgent_only');

await test('a weekday slot IS within policy for a 75-deal-weight lead', () => {
  assert.equal(isSlotWithinPolicy(weekdaySlot, 75, undefined, NOW), true);
});

await test('the SAME weekday slot is NOT within policy for a 40-deal-weight lead (gating holds at tap time too)', () => {
  assert.equal(isSlotWithinPolicy(weekdaySlot, 40, undefined, NOW), false);
});

await test('a weekend (primary) slot is within policy regardless of deal-weight', () => {
  const weekendSlot = lowWeightSlots[0];
  assert.equal(isSlotWithinPolicy(weekendSlot, 5, undefined, NOW), true);
});

// ══════════════════════════════════════════════════════════════
// Section 4 — approval-card renders real slot buttons
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 4: approval-card slot picker ===');

const { buildApprovalCard } = await import('../../dist/telegram/cards/approval-card.js');

await test('buildApprovalCard renders one button per slot with book:slot: callback_data', () => {
  const card = buildApprovalCard({
    brand: 'acme',
    draft_id: '6648d200000000000000cc01',
    stage: 'meeting_booking_attempt',
    lead_summary: 'Test Bakes (engaged)',
    deal_weight: 75,
    channel_label: 'whatsapp',
    variant_label: 'AI:demo_request',
    body: "Let's book a demo",
    slot_buttons: highWeightSlots.slice(0, 3).map((s, i) => ({
      text: formatSlotLabel(s),
      callback_data: `book:slot:6648d200000000000000cc01:${i}`,
    })),
  });
  assert.match(card.text, /Tap a slot/);
  const rows = card.keyboard.inline_keyboard;
  const slotButtons = rows.flat().filter((b) => b.callback_data.startsWith('book:slot:'));
  assert.equal(slotButtons.length, 3);
  assert.equal(slotButtons[0].callback_data, 'book:slot:6648d200000000000000cc01:0');
  // Standard Send/Edit/Reject row must still be present alongside the slot rows.
  assert.ok(rows.flat().some((b) => b.callback_data.startsWith('approve:send:')));
});

await test('buildApprovalCard with no slot_buttons renders the plain card (unchanged behavior)', () => {
  const card = buildApprovalCard({
    brand: 'acme',
    draft_id: '6648d200000000000000cc02',
    stage: 'reply_engagement',
    lead_summary: 'Test Bakes (touched)',
    deal_weight: 40,
    channel_label: 'whatsapp',
    variant_label: 'KB:greeting/A',
    body: 'Hi!',
  });
  assert.doesNotMatch(card.text, /Tap a slot/);
  assert.ok(!card.keyboard.inline_keyboard.flat().some((b) => b.callback_data.startsWith('book:slot:')));
});

// ══════════════════════════════════════════════════════════════
// Section 5 — /draft <id> slot keyboard (draftSlotKeyboard)
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 5: /draft <id> slot keyboard ===');

const { draftSlotKeyboard } = await import('../../dist/telegram/commands/draft.js');

await test('draftSlotKeyboard renders buttons for a pending draft with booking_slots', () => {
  const kb = draftSlotKeyboard({
    _id: '6648d200000000000000dd01',
    approval: { status: 'pending' },
    outreach_metadata: { booking_slots: highWeightSlots.slice(0, 2) },
  });
  assert.ok(kb, 'expected a keyboard');
  assert.equal(kb.inline_keyboard.flat().length, 2);
  assert.equal(kb.inline_keyboard[0][0].callback_data, 'book:slot:6648d200000000000000dd01:0');
});

await test('draftSlotKeyboard returns undefined once the draft is no longer pending/queued', () => {
  const kb = draftSlotKeyboard({
    _id: '6648d200000000000000dd02',
    approval: { status: 'sent' },
    outreach_metadata: { booking_slots: highWeightSlots.slice(0, 2) },
  });
  assert.equal(kb, undefined);
});

await test('draftSlotKeyboard returns undefined when there are no booking_slots', () => {
  const kb = draftSlotKeyboard({
    _id: '6648d200000000000000dd03',
    approval: { status: 'pending' },
    outreach_metadata: {},
  });
  assert.equal(kb, undefined);
});

// ══════════════════════════════════════════════════════════════
// Section 6 — END TO END (Mongo): demo_request draft -> tap -> calendar event
// + confirmation dispatched + pipeline_stage -> demo_booked.
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section 6: end-to-end tap-to-book (Mongo) ===');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Account } = await import('../../dist/db/models/account.js');
const { executeDispatch } = await import('../../dist/conversation/orchestrator.js');
const { confirmBookingForDraft } = await import('../../dist/telegram/handlers/booking-handler.js');

const account = await Account.create({
  account_key: 'wa-booking-test',
  status: 'active',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: '+910000000000',
  display_name: 'Acme Team (test)',
  daily_cap: 100,
  working_hours: { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' },
});

async function makeEngagedLead(dealWeight) {
  return Lead.create({
    source: 'mock',
    business_name: `Booking Test Shop ${Date.now()}-${Math.random()}`,
    pipeline_stage: 'engaged',
    deal_weight: dealWeight,
    channels: { whatsapp: { number: '+910000010038', opted_in: true } },
    engagement: { review_status: 'approved' },
  });
}

async function makeDraftWithSlots(lead, slots) {
  const conv = await Conversation.create({ lead_id: lead._id, channel: 'whatsapp', started_at: new Date() });
  const draft = await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: account._id,
    channel: 'whatsapp',
    direction: 'outbound',
    body: "Let's find you a slot for a quick demo!",
    source: 'ai',
    variant_label: 'AI:demo_request',
    approval: { mode: 'review', status: 'pending' },
    outreach_metadata: { booking_slots: slots },
  });
  return { conv, draft };
}

let bookedDraftId;
let confirmationId;
await test('tapping a slot books the calendar event and returns event_id + meet_link', async () => {
  const lead = await makeEngagedLead(75);
  const slots = await getSlotsForLead(lead, { now: NOW, limit: 3 });
  assert.ok(slots.length >= 1, 'precondition: lead has at least one offered slot');
  const { draft } = await makeDraftWithSlots(lead, slots);
  bookedDraftId = String(draft._id);

  const result = await confirmBookingForDraft(bookedDraftId, 0, { now: NOW });
  assert.equal(result.ok, true, `expected ok:true, got ${JSON.stringify(result)}`);
  assert.ok(result.event_id, 'expected an event_id');
  assert.ok(result.meet_link, 'expected a meet_link (mock booking — calendar unconfigured in test)');
  confirmationId = result.confirmation_draft_id;
});

await test('pipeline_stage advances to demo_booked after booking', async () => {
  const draft = await Message.findById(bookedDraftId).lean();
  const reloadedLead = await Lead.findById(draft.lead_id).lean();
  assert.equal(reloadedLead.pipeline_stage, 'demo_booked');
});

await test('the confirmation Message persists variant_label and went through dispatchApprovedDraft (queued)', async () => {
  const confirmation = await Message.findById(confirmationId).lean();
  assert.ok(confirmation, 'confirmation message should exist');
  assert.equal(confirmation.variant_label, 'booking:meeting_confirmation');
  assert.equal(confirmation.direction, 'outbound');
  assert.equal(confirmation.source, 'manual');
  // dispatchApprovedDraft sets status -> 'queued' before enqueueing (DISABLE_QUEUE=1 no-ops the actual queue).
  assert.equal(confirmation.approval.status, 'queued');
});

await test('the confirmation flows through executeDispatch -> guardSend (never a direct adapter call)', async () => {
  // DISABLE_QUEUE=1 means no worker actually processed the enqueued job — drive
  // executeDispatch directly here, exactly mirroring what the outbound-send
  // worker would do, to prove the guard is reached (mirrors tests/unit/email-unsub.test.mjs).
  const result = await executeDispatch(confirmationId);
  // DRY_RUN=true in the test env — guardSend's FIRST check is dry_run, so
  // reaching it (rather than not_found/lead_not_found/no_recipient) proves
  // recipient resolution + guardSend were both exercised, not bypassed.
  assert.equal(result.reason, 'dry_run', `expected dry_run (guard reached), got ${JSON.stringify(result)}`);
});

await test('the ORIGINAL draft is retired (no longer pending) after booking — no double-book via retry', async () => {
  const draft = await Message.findById(bookedDraftId).lean();
  assert.notEqual(draft.approval.status, 'pending');
  assert.notEqual(draft.approval.status, 'queued');
});

await test('re-tapping the same (already-actioned) draft is refused — idempotent, no double-booking', async () => {
  const result = await confirmBookingForDraft(bookedDraftId, 0, { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'already_actioned');
});

await test('tapping an out-of-range slot index is refused (slot_not_found), draft stays actionable', async () => {
  const lead = await makeEngagedLead(75);
  const slots = await getSlotsForLead(lead, { now: NOW, limit: 3 });
  const { draft } = await makeDraftWithSlots(lead, slots);
  const result = await confirmBookingForDraft(String(draft._id), 99, { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'slot_not_found');
  const reloaded = await Message.findById(draft._id).lean();
  assert.equal(reloaded.approval.status, 'pending', 'claim must be reverted on failure');
});

await test('DEAL-WEIGHT GATING end-to-end: a weekday slot tapped by a <70 lead is refused at booking time', async () => {
  // Build a low-deal-weight lead but hand it a weekday slot it should never have
  // been offered (simulating deal_weight dropping between draft-creation and tap,
  // or a tampered/stale slot index) — the defensive re-check must still catch it.
  const lead = await makeEngagedLead(40);
  const { draft } = await makeDraftWithSlots(lead, [weekdaySlot]);
  const result = await confirmBookingForDraft(String(draft._id), 0, { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'slot_no_longer_valid');

  // No calendar event should have been created, no stage advance.
  const reloadedLead = await Lead.findById(lead._id).lean();
  assert.equal(reloadedLead.pipeline_stage, 'engaged', 'stage must NOT advance when gating refuses the booking');
});

await test('unknown draft id is refused with not_found', async () => {
  const result = await confirmBookingForDraft('6648d200000000000000ee99', 0, { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_found');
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
  console.log('\n✅ booking flow: all assertions passed.');
}
