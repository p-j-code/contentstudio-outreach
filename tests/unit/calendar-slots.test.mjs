/**
 * Google Calendar slot algorithm.
 *
 * Deterministic unit test: injected fixed clock + mock busy calendar, run against
 * the REAL config/calendar.yaml. No OAuth key, no network, no Mongo.
 *
 * Fixed clock: 2026-07-13 10:00 IST — a MONDAY (chosen so the coming weekend
 * lands 4 business days out: phone_call's 3-day notice reaches it, online's
 * 5-day notice does not — proving per-type notice).
 *
 * Run: node tests/unit/calendar-slots.test.mjs
 */

import '../helpers/env-preamble.mjs';

// Fail-closed floor is tested below — ensure OAuth is absent regardless of the
// operator's real .env, BEFORE any dist module evaluates env().
//
// Blank them ('') rather than `delete` them. The first dist import below pulls in
// src/utils/env.ts, whose `import 'dotenv/config'` loads the operator's real .env
// — and dotenv only skips keys ALREADY PRESENT in process.env. A `delete` left
// the slot open for dotenv to refill with the real client secret + refresh token,
// so isConfigured() returned true and the fail-closed assert failed on any
// machine with Google Calendar actually configured. '' is present-but-falsy, so
// dotenv leaves it alone and isConfigured()'s Boolean(a && b && c) still reads
// it as absent.
process.env.GOOGLE_CALENDAR_CLIENT_ID = '';
process.env.GOOGLE_CALENDAR_CLIENT_SECRET = '';
process.env.GOOGLE_CALENDAR_REFRESH_TOKEN = '';

import assert from 'node:assert/strict';

const { config } = await import('../../dist/config/loader.js');
const {
  computeAvailableSlots,
  GoogleCalendarAdapter,
  _businessDaysBetween,
  _toIstParts,
  _istWallToUtc,
} = await import('../../dist/calendar/google-calendar.js');

const cfg = config().calendar.calendar;

let pass = 0;
let fail = 0;
function ok(label, cond) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}`);
    fail++;
  }
}

// Injected clock: Mon 2026-07-13 10:00 IST (04:30 UTC).
const NOW = new Date('2026-07-13T04:30:00Z');
const MIN = 60_000;

// --- sanity: the fixture clock really is a Monday morning in IST ---
{
  const p = _toIstParts(NOW);
  ok('fixture NOW is IST Mon 2026-07-13 10:00', p.y === 2026 && p.mo === 6 && p.d === 13 && p.weekday === 1 && p.h === 10 && p.mi === 0);
}

const istDayKey = (dt) => {
  const p = _toIstParts(dt);
  return `${p.y}-${p.mo}-${p.d}`;
};
const istWeekdayBucket = (dt) => {
  const wd = _toIstParts(dt).weekday;
  return wd === 6 ? 'sat' : wd === 0 ? 'sun' : 'mon-fri';
};
const istMinOfDay = (dt) => {
  const p = _toIstParts(dt);
  return p.h * 60 + p.mi;
};
const parseWin = (w) => {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(w);
  return [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
};

// General validator: a slot must live inside an allowed+eligible window for its
// day, have the type's duration, and satisfy the type's business-day notice.
function slotIsValid(slot, meetingType, dealWeight) {
  const mt = cfg.meeting_types[meetingType];
  const durOk = (slot.end.getTime() - slot.start.getTime()) / MIN === mt.duration_min;
  const notice = mt.min_advance_notice_business_days ?? cfg.min_advance_notice_business_days;
  const noticeOk = _businessDaysBetween(NOW, slot.start) >= notice;
  const future = slot.start.getTime() > NOW.getTime();
  const bucket = istWeekdayBucket(slot.start);
  const windows = cfg.bookable_hours[bucket] ?? [];
  const startMin = istMinOfDay(slot.start);
  const endMin = istMinOfDay(slot.end);
  const windowOk = windows.some((w) => {
    if (w.priority !== slot.priority) return false;
    if (w.meeting_types_allowed && !w.meeting_types_allowed.includes(meetingType)) return false;
    if (w.min_deal_weight != null && dealWeight < w.min_deal_weight) return false;
    const [ws, we] = parseWin(w.window);
    return startMin >= ws && endMin <= we;
  });
  return durOk && noticeOk && future && windowOk;
}

// ============================================================
// T1 — online_meeting, deal-weight 60 (< weekday guard 70): weekend-only
// ============================================================
console.log('\nT1 — online_meeting @ dealWeight 60 (below weekday guard)');
const online60 = computeAvailableSlots(cfg, {
  meetingType: 'online_meeting',
  dealWeight: 60,
  now: NOW,
  busy: [],
  limit: 500,
});
ok('returns slots', online60.length > 0);
ok('every slot is valid (window/duration/notice/future)', online60.every((s) => slotIsValid(s, 'online_meeting', 60)));
ok('no urgent_only (weekday) slots — deal-weight 60 < 70', online60.every((s) => s.priority === 'primary'));
ok('every slot on a weekend (sat/sun)', online60.every((s) => ['sat', 'sun'].includes(istWeekdayBucket(s.start))));
ok('every slot duration = 30 min', online60.every((s) => (s.end - s.start) / MIN === 30));
ok('every slot honors 5-business-day floor', online60.every((s) => _businessDaysBetween(NOW, s.start) >= 5));
// Earliest online-60 slot is Sat 2026-07-25 (9 bd) — NOT the closer Jul 18/19 (4 bd).
ok('no slot on the too-soon Jul 18/19 weekend (4 bd < 5)', online60.every((s) => {
  const p = _toIstParts(s.start);
  return !(p.y === 2026 && p.mo === 6 && (p.d === 18 || p.d === 19));
}));

// ============================================================
// T2 — deal-weight gating opens weekday urgent windows; the flag closes them
// ============================================================
console.log('\nT2 — weekday (urgent_only) windows gated by deal-weight + flag');
const online75 = computeAvailableSlots(cfg, {
  meetingType: 'online_meeting',
  dealWeight: 75,
  now: NOW,
  busy: [],
  limit: 500,
});
ok('deal-weight 75 opens at least one urgent_only slot', online75.some((s) => s.priority === 'urgent_only'));
ok('every urgent_only slot is on a weekday', online75.filter((s) => s.priority === 'urgent_only').every((s) => istWeekdayBucket(s.start) === 'mon-fri'));
ok('every urgent_only slot inside lunch(13:00-14:00) or evening(17:30-20:00)', online75
  .filter((s) => s.priority === 'urgent_only')
  .every((s) => {
    const sm = istMinOfDay(s.start);
    const em = istMinOfDay(s.end);
    return (sm >= 13 * 60 && em <= 14 * 60) || (sm >= 17 * 60 + 30 && em <= 20 * 60);
  }));
ok('every slot valid @ dw75', online75.every((s) => slotIsValid(s, 'online_meeting', 75)));

const online75WeekendOnly = computeAvailableSlots(cfg, {
  meetingType: 'online_meeting',
  dealWeight: 75,
  now: NOW,
  busy: [],
  includeUrgentWindows: false,
  limit: 500,
});
ok('includeUrgentWindows:false → weekend-only even at high deal-weight', online75WeekendOnly.length > 0 && online75WeekendOnly.every((s) => s.priority === 'primary'));

// ============================================================
// T3 — per-day + per-week caps
// ============================================================
console.log('\nT3 — per-day (weekend 4, weekday 2) + per-week (8) caps');
{
  const byDay = new Map();
  for (const s of online60) byDay.set(istDayKey(s.start), (byDay.get(istDayKey(s.start)) ?? 0) + 1);
  ok('no weekend day exceeds 4 slots', [...byDay.values()].every((n) => n <= 4));
  ok('at least one weekend day hits the cap of 4 (cap binds)', [...byDay.values()].some((n) => n === 4));

  const byWeek75 = new Map();
  const byWeekdayDate75 = new Map();
  const lunchPerWeek = new Map();
  const eveningPerWeek = new Map();
  for (const s of online75) {
    const p = _toIstParts(s.start);
    const idx = Date.UTC(p.y, p.mo, p.d);
    const wd = new Date(idx).getUTCDay();
    const isoDow = wd === 0 ? 7 : wd;
    const wk = String(idx - (isoDow - 1) * 86_400_000);
    byWeek75.set(wk, (byWeek75.get(wk) ?? 0) + 1);
    if (istWeekdayBucket(s.start) === 'mon-fri') {
      byWeekdayDate75.set(istDayKey(s.start), (byWeekdayDate75.get(istDayKey(s.start)) ?? 0) + 1);
      const sm = istMinOfDay(s.start);
      if (sm >= 13 * 60 && sm < 14 * 60) lunchPerWeek.set(wk, (lunchPerWeek.get(wk) ?? 0) + 1);
      else eveningPerWeek.set(wk, (eveningPerWeek.get(wk) ?? 0) + 1);
    }
  }
  ok('no ISO week exceeds 8 slots', [...byWeek75.values()].every((n) => n <= 8));
  ok('at least one week hits the cap of 8 (cap binds)', [...byWeek75.values()].some((n) => n === 8));
  ok('no weekday date exceeds 2 slots (mon-fri per-day cap)', [...byWeekdayDate75.values()].every((n) => n <= 2));
  ok('lunch window ≤ 2 slots/week (per-window cap)', [...lunchPerWeek.values()].every((n) => n <= 2));
  ok('evening window ≤ 3 slots/week (per-window cap)', [...eveningPerWeek.values()].every((n) => n <= 3));
}

// ============================================================
// T4 — per-meeting-type advance notice (phone 3d relaxes below online 5d)
// ============================================================
console.log('\nT4 — per-type notice: phone_call (3 bd) reaches a weekend online (5 bd) cannot');
{
  // Direct helper checks — Mon 2026-07-13 baseline.
  ok('businessDaysBetween(Mon Jul13, Sat Jul18) = 4', _businessDaysBetween(NOW, _istWallToUtc(2026, 6, 18, 10, 0)) === 4);
  ok('businessDaysBetween(Mon Jul13, Mon Jul20) = 5', _businessDaysBetween(NOW, _istWallToUtc(2026, 6, 20, 10, 0)) === 5);
  ok('businessDaysBetween(Mon Jul13, Sat Jul25) = 9', _businessDaysBetween(NOW, _istWallToUtc(2026, 6, 25, 10, 0)) === 9);

  const phone60 = computeAvailableSlots(cfg, {
    meetingType: 'phone_call',
    dealWeight: 60,
    now: NOW,
    busy: [],
    limit: 500,
  });
  ok('phone slots all duration 15 min', phone60.every((s) => (s.end - s.start) / MIN === 15));
  ok('phone slots honor the 3-business-day type notice', phone60.every((s) => _businessDaysBetween(NOW, s.start) >= 3));
  const phoneHasJul18or19 = phone60.some((s) => {
    const p = _toIstParts(s.start);
    return p.y === 2026 && p.mo === 6 && (p.d === 18 || p.d === 19);
  });
  ok('phone_call (3 bd) DOES offer the Jul 18/19 weekend', phoneHasJul18or19);
  ok('online_meeting (5 bd) does NOT offer the Jul 18/19 weekend', online60.every((s) => {
    const p = _toIstParts(s.start);
    return !(p.y === 2026 && p.mo === 6 && (p.d === 18 || p.d === 19));
  }));
}

// ============================================================
// T5 — chai_camera: deal-weight 80 + geo gate
// ============================================================
console.log('\nT5 — chai_camera deal-weight (80) + geo gating');
{
  const okGeo = computeAvailableSlots(cfg, { meetingType: 'chai_camera', dealWeight: 85, geo: 'Pune-Kothrud', now: NOW, busy: [], limit: 50 });
  ok('dw85 + Pune geo → slots offered', okGeo.length > 0);
  ok('chai slots duration 60 min', okGeo.every((s) => (s.end - s.start) / MIN === 60));
  ok('chai slots weekend-only (chai not allowed in weekday windows)', okGeo.every((s) => ['sat', 'sun'].includes(istWeekdayBucket(s.start))));
  ok('chai slots honor 7-business-day notice', okGeo.every((s) => _businessDaysBetween(NOW, s.start) >= 7));

  const badGeo = computeAvailableSlots(cfg, { meetingType: 'chai_camera', dealWeight: 85, geo: 'Delhi', now: NOW, busy: [], limit: 50 });
  ok('dw85 + non-Pune geo → no slots (geo gate)', badGeo.length === 0);

  const noGeo = computeAvailableSlots(cfg, { meetingType: 'chai_camera', dealWeight: 85, now: NOW, busy: [], limit: 50 });
  ok('dw85 + missing geo → no slots (geo gate)', noGeo.length === 0);

  const lowWeight = computeAvailableSlots(cfg, { meetingType: 'chai_camera', dealWeight: 70, geo: 'Pune-Kothrud', now: NOW, busy: [], limit: 50 });
  ok('dw70 (< 80) → no slots (deal-weight gate)', lowWeight.length === 0);
}

// ============================================================
// T6 — buffers (10 before / 15 after) + focus-tag blocking
// ============================================================
console.log('\nT6 — buffers + #focus blocking on Sat 2026-07-25');
{
  const firstSat = (slots) =>
    slots
      .filter((s) => {
        const p = _toIstParts(s.start);
        return p.y === 2026 && p.mo === 6 && p.d === 25;
      })
      .sort((a, b) => a.start - b.start)[0];

  const baseline = firstSat(online60);
  ok('baseline: first Sat Jul25 slot starts 10:00 IST', baseline && istMinOfDay(baseline.start) === 10 * 60);

  // Busy meeting 10:00-11:00 → buffers push the first slot to 11:15.
  const busyEvent = [{
    id: 'b1', title: 'Existing', all_day: false, busy: true, tags: [],
    start: _istWallToUtc(2026, 6, 25, 10, 0), end: _istWallToUtc(2026, 6, 25, 11, 0),
  }];
  const withBusy = computeAvailableSlots(cfg, { meetingType: 'online_meeting', dealWeight: 60, now: NOW, busy: busyEvent, limit: 500 });
  const firstBusySat = firstSat(withBusy);
  ok('busy 10:00-11:00 + buffers → first Sat slot at 11:15 IST', firstBusySat && istMinOfDay(firstBusySat.start) === 11 * 60 + 15);
  ok('no slot overlaps the busy block ± buffers', withBusy.every((s) => {
    const rs = s.start.getTime() - 10 * MIN;
    const re = s.end.getTime() + 15 * MIN;
    return !(busyEvent[0].start.getTime() < re && busyEvent[0].end.getTime() > rs);
  }));

  // Focus block 10:00-13:00 (busy:false but #focus) → blocked when config says so.
  const focusEvent = [{
    id: 'f1', title: 'Deep work #focus', all_day: false, busy: false, tags: ['focus'],
    start: _istWallToUtc(2026, 6, 25, 10, 0), end: _istWallToUtc(2026, 6, 25, 13, 0),
  }];
  const withFocus = computeAvailableSlots(cfg, { meetingType: 'online_meeting', dealWeight: 60, now: NOW, busy: focusEvent, limit: 500 });
  const firstFocusSat = firstSat(withFocus);
  ok('config block_focus_tagged_events = true', cfg.block_focus_tagged_events === true);
  ok('#focus 10:00-13:00 blocks → first Sat slot at 13:15 IST', firstFocusSat && istMinOfDay(firstFocusSat.start) === 13 * 60 + 15);

  // A transparent, non-focus event must NOT block.
  const freeEvent = [{
    id: 'x1', title: 'Tentative', all_day: false, busy: false, tags: [],
    start: _istWallToUtc(2026, 6, 25, 10, 0), end: _istWallToUtc(2026, 6, 25, 13, 0),
  }];
  const withFree = computeAvailableSlots(cfg, { meetingType: 'online_meeting', dealWeight: 60, now: NOW, busy: freeEvent, limit: 500 });
  const firstFreeSat = firstSat(withFree);
  ok('non-busy, non-focus event does NOT block (first Sat still 10:00)', firstFreeSat && istMinOfDay(firstFreeSat.start) === 10 * 60);
}

// ============================================================
// T7 — fail-closed OAuth (no key) + injected-busy bypass
// ============================================================
console.log('\nT7 — OAuth fail-closed + injected-busy bypass');
{
  const adapter = new GoogleCalendarAdapter(cfg);
  ok('isConfigured() = false without OAuth env', adapter.isConfigured() === false);

  const busy = await adapter.readBusyEvents(NOW, new Date(NOW.getTime() + 30 * 86_400_000));
  ok('readBusyEvents → [] when unconfigured', Array.isArray(busy) && busy.length === 0);

  const failClosed = await adapter.findAvailableSlots({ meetingType: 'online_meeting', dealWeight: 60, now: NOW });
  ok('findAvailableSlots → [] when unconfigured + no injected busy (fail-closed)', failClosed.length === 0);

  const injected = await adapter.findAvailableSlots({ meetingType: 'online_meeting', dealWeight: 60, now: NOW, busy: [], limit: 10 });
  ok('findAvailableSlots computes normally when busy is injected', injected.length > 0);

  let threw = false;
  try {
    await adapter.createMeeting({ title: 't', description: 'd', start: NOW, end: new Date(NOW.getTime() + 30 * MIN), attendees: [], add_google_meet_link: true });
  } catch {
    threw = true;
  }
  ok('createMeeting throws when unconfigured (fail-closed)', threw);
}

// ============================================================
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
try {
  assert.equal(fail, 0);
  console.log('\n✅ Google Calendar slot algorithm — all constraints honored deterministically.');
} catch {
  process.exit(1);
}
