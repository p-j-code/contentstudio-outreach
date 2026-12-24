/**
 * tests/unit/founder-state-calendar-and-deferred-alerts.test.mjs 
 *
 * founder-state.ts's calendar integration was a literal unimplemented TODO —
 * in_meeting/deep_work were dead states, never returned. This proves:
 *
 *   T1 — no Google Calendar creds + no configured deep_work window: calendar-
 *        derived states are simply unreachable (graceful no-op, no throw).
 *   T2 — a mocked busy calendar event covering "now" -> in_meeting.
 *   T3 — no busy event, but "now" falls inside a configured
 *        founder_state.deep_work_windows block -> deep_work, with expires_at
 *        set to the window's end.
 *   T4 — a non-critical operator alert (notifyOperatorRespectingFounderState)
 *        fired during a deep_work window is queued, not sent immediately, and
 *        is delivered once the deferred job is flushed (window has ended).
 *   T5 — a DIRECT sendToOperatorCritical call during the SAME deep_work
 *        window bypasses deferral entirely and sends immediately.
 *   T6 — outside a deep_work window, notifyOperatorRespectingFounderState
 *        delivers immediately (no deferral) — baseline/no-op check.
 *
 * Deterministic: an injectable clock on FounderStateMachine.compute(now) plus
 * test seams (__setReadBusyEventsForTest, __setAgentOverrideForTest,
 * __setCriticalSendFnForTest) — no real Google OAuth, Redis, or Telegram,
 * and no dependency on the real wall-clock's day/time.
 *
 * Run: tsc && node tests/unit/founder-state-calendar-and-deferred-alerts.test.mjs
 */

import '../helpers/env-preamble.mjs';

// Fail-closed floor exercised in T1 — ensure OAuth is absent regardless of
// the operator's real .env, BEFORE any dist module evaluates env() (mirrors
// tests/unit/calendar-slots.test.mjs).
delete process.env.GOOGLE_CALENDAR_CLIENT_ID;
delete process.env.GOOGLE_CALENDAR_CLIENT_SECRET;
delete process.env.GOOGLE_CALENDAR_REFRESH_TOKEN;

import assert from 'node:assert/strict';

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { founderState, __setReadBusyEventsForTest } = await import('../../dist/state/founder-state.js');
const {
  sendToOperatorCritical,
  notifyOperatorRespectingFounderState,
  __setCriticalSendFnForTest,
} = await import('../../dist/telegram/bot.js');
const { flushDeferredOperatorAlert } = await import('../../dist/jobs/workers/maintenance.js');

const BRAND = defaultBrand();

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    fail++;
  }
}

// Fixed clock: Mon 2026-07-13 10:00 IST (04:30 UTC) — same fixture as
// tests/unit/calendar-slots.test.mjs, chosen simply for a known IST weekday/time.
const MON_10AM_IST = new Date('2026-07-13T04:30:00Z');

// Spy on sendToOperatorCritical's underlying send — never touches real
// Telegram, records every call for assertion (mirrors tests/unit/warm-transfer-alert.test.mjs).
const critical = { calls: [] };
__setCriticalSendFnForTest(async (brand, message, opts) => {
  critical.calls.push({ brand, message, opts });
  return true;
});

console.log('\n=== T1: no creds + no deep_work window -> calendar states unreachable ===');

await test('compute() falls through to a non-calendar state, never throws', async () => {
  __setReadBusyEventsForTest(null); // real (unconfigured) adapter -> readBusyEvents() -> []
  config().__setAgentOverrideForTest({ founder_state: { deep_work_windows: { 'mon-fri': [] } } });

  const state = await founderState().compute(MON_10AM_IST);
  assert.notEqual(state.value, 'in_meeting', 'no busy event configured -> never in_meeting');
  assert.notEqual(state.value, 'deep_work', 'no deep_work window configured -> never deep_work');
  assert.notEqual(state.source, 'calendar', 'calendar signal must be a no-op, not just a different value');
});

console.log('\n=== T2: mocked busy calendar event covering "now" -> in_meeting ===');

await test('a busy event spanning "now" resolves to in_meeting', async () => {
  __setReadBusyEventsForTest(async () => [
    {
      id: 'evt1',
      title: 'Client demo',
      start: new Date(MON_10AM_IST.getTime() - 15 * 60_000),
      end: new Date(MON_10AM_IST.getTime() + 15 * 60_000),
      all_day: false,
      busy: true,
      tags: [],
    },
  ]);

  const state = await founderState().compute(MON_10AM_IST);
  assert.equal(state.value, 'in_meeting');
  assert.equal(state.source, 'calendar');
});

await test('a non-busy (transparent) event covering "now" does NOT trigger in_meeting', async () => {
  __setReadBusyEventsForTest(async () => [
    {
      id: 'evt2',
      title: 'Optional FYI block',
      start: new Date(MON_10AM_IST.getTime() - 15 * 60_000),
      end: new Date(MON_10AM_IST.getTime() + 15 * 60_000),
      all_day: false,
      busy: false,
      tags: [],
    },
  ]);

  const state = await founderState().compute(MON_10AM_IST);
  assert.notEqual(state.value, 'in_meeting');
});

console.log('\n=== T3: configured deep_work_windows, no busy event -> deep_work ===');

await test('"now" inside a configured window -> deep_work with expires_at = window end', async () => {
  __setReadBusyEventsForTest(async () => []);
  config().__setAgentOverrideForTest({ founder_state: { deep_work_windows: { 'mon-fri': ['09:00-12:30'] } } });

  const state = await founderState().compute(MON_10AM_IST);
  assert.equal(state.value, 'deep_work');
  assert.equal(state.source, 'calendar');
  assert.equal(state.expires_at, '2026-07-13T07:00:00.000Z', '12:30 IST same day == 07:00 UTC');
});

await test('"now" outside the configured window -> not deep_work', async () => {
  const evening = new Date('2026-07-13T13:00:00Z'); // 18:30 IST — after the 09:00-12:30 block
  const state = await founderState().compute(evening);
  assert.notEqual(state.value, 'deep_work');
});

// Calendar-window signal is done being exercised — clear it so it can never
// interact with the real wall-clock in the remaining tests (T4-T6 use
// founderState()'s LIVE clock via notifyOperatorRespectingFounderState).
config().__setAgentOverrideForTest({ founder_state: { deep_work_windows: { 'mon-fri': [] } } });
__setReadBusyEventsForTest(null);

console.log('\n=== T4: non-critical alert deferred during deep_work, delivered on flush ===');

await test('deferred (not sent) while in deep_work, delivered once flushed', async () => {
  const state = founderState();
  state.setManualOverride({
    value: 'deep_work',
    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    set_at: new Date().toISOString(),
    note: 'test focus block',
  });

  critical.calls.length = 0;
  const result = await notifyOperatorRespectingFounderState(BRAND, 'dispatch retries exhausted (test)');
  assert.equal(result.deferred, true);
  assert.equal(result.delivered, false);
  assert.equal(critical.calls.length, 0, 'must NOT send immediately while in deep_work');

  // Simulate the deferred BullMQ job firing once the window has ended.
  const flushed = await flushDeferredOperatorAlert({ brand: BRAND, message: 'dispatch retries exhausted (test)' });
  assert.equal(flushed.ok, true);
  assert.equal(critical.calls.length, 1, 'delivered exactly once, on flush');
  assert.equal(critical.calls[0].message, 'dispatch retries exhausted (test)');

  state.clearManualOverride();
});

console.log('\n=== T5: sendToOperatorCritical bypasses deferral entirely ===');

await test('a direct sendToOperatorCritical call sends immediately during the SAME deep_work window', async () => {
  const state = founderState();
  state.setManualOverride({
    value: 'deep_work',
    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    set_at: new Date().toISOString(),
  });

  critical.calls.length = 0;
  const sent = await sendToOperatorCritical(BRAND, 'genuine critical (test)');
  assert.equal(sent, true);
  assert.equal(critical.calls.length, 1, 'sendToOperatorCritical never defers, regardless of founder state');

  state.clearManualOverride();
});

console.log('\n=== T6: outside deep_work, notifyOperatorRespectingFounderState delivers immediately ===');

await test('baseline: no deferral when not in deep_work', async () => {
  founderState().clearManualOverride();
  critical.calls.length = 0;
  const result = await notifyOperatorRespectingFounderState(BRAND, 'baseline immediate (test)');
  assert.equal(result.deferred, false);
  assert.equal(result.delivered, true);
  assert.equal(critical.calls.length, 1);
});

__setCriticalSendFnForTest(null);

console.log(`\n${fail === 0 ? '✅' : '❌'} founder-state calendar + deferred alerts: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
