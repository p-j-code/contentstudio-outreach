/**
 * Integration test for /calls Telegram command
 * (src/telegram/commands/calls.ts).
 *
 * Coverage:
 *   Section 1 — summarizeCallLogs() (pure): connect-rate/booking-rate reuse
 *       computeVoiceCallMetrics() eval harness; avg_duration_sec /
 *       dnc_hits / escalations are fresh counts. Never NaN on an empty window.
 *   Section 2 — getCallsSummaryForBrand(): brand-scoped, started_at-windowed
 *       CallLog read; a 10-day-old call is excluded from the default 7-day
 *       window; brand isolation proven with a second, distinctly-named brand.
 *   Section 3 — registerCallsCommand() subcommands, driven end-to-end against a
 *       minimal fake Telegraf (no network): usage (no args), `/calls recent`,
 *       `/calls today`, `/calls <call_id>` (found + not-found + invalid id).
 *   Section 4 — reconciliation: `/calls today`'s reply numbers match a direct
 *       getCallsSummaryForBrand() call over the same IST-calendar-day window —
 *       proves the command and the dashboard panel (tests/unit/dashboard-api.test.mjs
 *       Section 11) share one counting implementation.
 *   Section 5 — static check: calls.ts imports no aiClient (zero-AI-cost read
 *       command, matching the /score / /cost / /eval convention).
 *
 * Run: npx tsc && node tests/unit/calls-command.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const {
  registerCallsCommand,
  summarizeCallLogs,
  getCallsSummaryForBrand,
} = await import('../../dist/telegram/commands/calls.js');

function oid() {
  return new mongoose.Types.ObjectId();
}

// ============================================================
// Fake Telegraf — captures command handlers, drives them with a fake ctx.
// Mirrors tests/unit/dashboard-api.test.mjs's callRouter() convention (hand-rolled
// minimal harness rather than a real network/bot dependency).
// ============================================================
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
registerCallsCommand(tg);
const handler = tg._handlers.calls;
okTrue('registerCallsCommand registered a "calls" handler', typeof handler === 'function');

async function invoke(text) {
  const ctx = { message: { text } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

// ============================================================
// Section 1 — summarizeCallLogs() (pure)
// ============================================================
console.log('\n=== Section 1 — summarizeCallLogs() ===');

{
  const empty = summarizeCallLogs([]);
  ok('empty window: calls_placed=0', empty.calls_placed, 0);
  ok('empty window: connect_rate=0 (never NaN)', empty.connect_rate, 0);
  ok('empty window: booking_rate=0 (never NaN)', empty.booking_rate, 0);
  ok('empty window: avg_duration_sec=0 (never NaN)', empty.avg_duration_sec, 0);
  ok('empty window: dnc_hits=0', empty.dnc_hits, 0);
  ok('empty window: escalations=0', empty.escalations, 0);
}

{
  const rows = [
    { status: 'completed', call_outcome: { outcome: 'demo_booked' }, duration_sec: 180 },
    { status: 'answered', call_outcome: { outcome: 'interested' }, duration_sec: 120 },
    { status: 'no_answer', call_outcome: undefined, duration_sec: null },
    { status: 'completed', call_outcome: { outcome: 'do_not_call' }, duration_sec: 30 },
    { status: 'answered', call_outcome: { outcome: 'not_now', low_confidence: true }, duration_sec: 90 },
  ];
  const summary = summarizeCallLogs(rows);
  ok('mixed rows: calls_placed=5', summary.calls_placed, 5);
  okApprox('mixed rows: connect_rate=4/5=0.8 (answered+completed connect)', summary.connect_rate, 0.8);
  okApprox('mixed rows: booking_rate=1/4=0.25 (demo_booked / connected)', summary.booking_rate, 0.25);
  okApprox('mixed rows: avg_duration_sec=(180+120+30+90)/4=105 (no_answer row excluded, no duration)', summary.avg_duration_sec, 105);
  ok('mixed rows: dnc_hits=1', summary.dnc_hits, 1);
  ok('mixed rows: escalations=1 (low_confidence)', summary.escalations, 1);
}

// ============================================================
// Section 2 — getCallsSummaryForBrand()
// ============================================================
console.log('\n=== Section 2 — getCallsSummaryForBrand() ===');

const CALLS_BRAND = 'calls-brand-a';
const CALLS_OTHER_BRAND = 'calls-brand-b';
const now = new Date();
const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);

const leadDemo = await Lead.create({ brand: CALLS_BRAND, source: 'mock', business_name: 'Demo Booked Co' });
const leadInterested = await Lead.create({ brand: CALLS_BRAND, source: 'mock', business_name: 'Interested Co' });
const leadNoAnswer = await Lead.create({ brand: CALLS_BRAND, source: 'mock', business_name: 'No Answer Co' });
const leadDnc = await Lead.create({ brand: CALLS_BRAND, source: 'mock', business_name: 'DNC Co' });
const leadEscalated = await Lead.create({ brand: CALLS_BRAND, source: 'mock', business_name: 'Escalated Co' });

const callA = await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadDemo._id, account_id: oid(), direction: 'outbound', to: '+910000011101',
  status: 'completed', call_outcome: { outcome: 'demo_booked', summary: 'Booked a demo for Friday' },
  duration_sec: 180, started_at: now, transcript: 'Hello, this is Acme calling...',
  variant_label: 'VOICE:cold_open/a', consent_given: true,
});
const callB = await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadInterested._id, account_id: oid(), direction: 'outbound', to: '+910000011102',
  status: 'answered', call_outcome: { outcome: 'interested' }, duration_sec: 120, started_at: now, consent_given: true,
});
await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadNoAnswer._id, account_id: oid(), direction: 'outbound', to: '+910000011103',
  status: 'no_answer', started_at: now,
});
await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadDnc._id, account_id: oid(), direction: 'outbound', to: '+910000011104',
  status: 'completed', call_outcome: { outcome: 'do_not_call' }, duration_sec: 30, started_at: now, consent_given: true,
});
await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadEscalated._id, account_id: oid(), direction: 'outbound', to: '+910000011105',
  status: 'answered', call_outcome: { outcome: 'not_now', low_confidence: true }, duration_sec: 90, started_at: now, consent_given: true,
});
// Outside the default 7-day window — must be excluded.
await CallLog.create({
  brand: CALLS_BRAND, lead_id: leadDemo._id, account_id: oid(), direction: 'outbound', to: '+910000011106',
  status: 'completed', call_outcome: { outcome: 'demo_booked' }, duration_sec: 200, started_at: tenDaysAgo,
});
// Other-brand noise — must never leak into CALLS_BRAND's numbers.
await CallLog.create({
  brand: CALLS_OTHER_BRAND, lead_id: oid(), account_id: oid(), direction: 'outbound', to: '+910000011199',
  status: 'completed', call_outcome: { outcome: 'demo_booked' }, duration_sec: 999, started_at: now,
});

{
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const summary = await getCallsSummaryForBrand(CALLS_BRAND, since);
  ok('7-day window: calls_placed=5 (10-day-old call excluded)', summary.calls_placed, 5);
  okApprox('7-day window: connect_rate=0.8', summary.connect_rate, 0.8);
  okApprox('7-day window: booking_rate=0.25', summary.booking_rate, 0.25);
  okApprox('7-day window: avg_duration_sec=105', summary.avg_duration_sec, 105);
  ok('7-day window: dnc_hits=1', summary.dnc_hits, 1);
  ok('7-day window: escalations=1', summary.escalations, 1);
}

{
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const summary = await getCallsSummaryForBrand(CALLS_BRAND, since);
  ok('30-day window: calls_placed=6 (10-day-old call now included)', summary.calls_placed, 6);
}

{
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const summaryOther = await getCallsSummaryForBrand(CALLS_OTHER_BRAND, since);
  ok('brand isolation: other brand calls_placed=1 (only its own call)', summaryOther.calls_placed, 1);
  okApprox('brand isolation: other brand avg_duration_sec=999 (not polluted by brand A)', summaryOther.avg_duration_sec, 999);
}

// ============================================================
// Section 3 — /calls subcommands, end-to-end via the fake Telegraf
// ============================================================
console.log('\n=== Section 3 — /calls subcommands ===');

{
  const reply = await invoke('/calls');
  okTrue('/calls (no args) → usage text', reply.msg.includes('Usage'));
  okTrue('usage mentions recent subcommand', reply.msg.includes('/calls recent'));
  okTrue('usage mentions today subcommand', reply.msg.includes('/calls today'));
}

{
  const reply = await invoke(`/calls recent 10 ${CALLS_BRAND}`);
  okTrue('/calls recent lists the seeded calls', reply.msg.includes('Recent calls'));
  okTrue('/calls recent shows a business name', reply.msg.includes('Demo Booked Co'));
  okTrue('/calls recent shows the call id lookup command', reply.msg.includes(`/calls ${String(callA._id)}`));
}

{
  const reply = await invoke(`/calls recent 2 ${CALLS_BRAND}`);
  const idLines = reply.msg.split('\n').filter((l) => /^`[0-9a-f]{8}`/.test(l));
  ok('/calls recent respects the n limit', idLines.length, 2);
}

{
  const reply = await invoke(`/calls ${String(callA._id)}`);
  okTrue('/calls <id> shows the call header', reply.msg.includes(String(callA._id).slice(-8)));
  okTrue('/calls <id> shows the outcome', reply.msg.includes('demo_booked'));
  okTrue('/calls <id> shows the outcome summary', reply.msg.includes('Booked a demo for Friday'));
  okTrue('/calls <id> shows the variant label', reply.msg.includes('VOICE:cold_open/a'));
  okTrue('/calls <id> shows the transcript', reply.msg.includes('Hello, this is Acme calling'));
}

{
  const reply = await invoke(`/calls ${String(callB._id)}`);
  okTrue('/calls <id> with no transcript says so, does not crash', reply.msg.includes('No transcript recorded'));
}

{
  const missingId = oid();
  const reply = await invoke(`/calls ${String(missingId)}`);
  okTrue('/calls <unknown id> reports not found', reply.msg.includes('not found'));
}

{
  const reply = await invoke('/calls not-an-object-id');
  okTrue('/calls <invalid id> reports invalid, falls back to usage', reply.msg.includes('Invalid call ID'));
}

// ============================================================
// Section 4 — /calls today reconciles with getCallsSummaryForBrand()
// ============================================================
console.log('\n=== Section 4 — /calls today reconciliation ===');

{
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const dateStr = nowIst.toISOString().slice(0, 10);
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const direct = await getCallsSummaryForBrand(CALLS_BRAND, start, end);
  const reply = await invoke(`/calls today ${CALLS_BRAND}`);

  okTrue('/calls today replies with the summary header', reply.msg.includes('Calls — today'));
  okTrue(
    '/calls today: calls placed reconciles with a direct getCallsSummaryForBrand() call (same function backs both surfaces)',
    reply.msg.includes(`Calls placed: \`${direct.calls_placed}\``),
  );
  okTrue(
    '/calls today: connect rate reconciles',
    reply.msg.includes(`Connect rate: \`${(direct.connect_rate * 100).toFixed(1)}%\``),
  );
  okTrue(
    '/calls today: booking rate reconciles',
    reply.msg.includes(`Booking rate: \`${(direct.booking_rate * 100).toFixed(1)}%\``),
  );
  okTrue(
    '/calls today: dnc hits reconciles',
    reply.msg.includes(`DNC hits: \`${direct.dnc_hits}\``),
  );
}

// ============================================================
// Section 5 — static check: zero-AI-cost read command
// ============================================================
console.log('\n=== Section 5 — zero-AI-cost convention ===');

{
  const src = readFileSync('./src/telegram/commands/calls.ts', 'utf8');
  okTrue('calls.ts does not import aiClient (Mongo-only read command)', !src.includes('aiClient'));
  okTrue('calls.ts does not import ai-client.js', !src.includes('ai-client.js'));
}

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
