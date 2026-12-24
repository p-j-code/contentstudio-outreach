/**
 * notify/sendToOperator honesty sweep + oversized-message
 * pagination.
 *
 * Coverage:
 *   Section 1 — static regression guard: every bare notify()/sendToOperator()
 *     call site the sweep found (fire-and-forget with a swallowing .catch(), or
 *     awaited with the boolean thrown away) now checks-and-logs on false. Locks
 *     in the specific fixes so a future edit can't silently reintroduce the gap.
 *   Section 2 — replyChunked() unit tests: short text passes through as one
 *     message; text over 4096 chars splits into N messages each <= 4096 chars,
 *     tagged "(part X/Y)", with every original line still present somewhere in
 *     the output; a single line longer than the chunk size hard-splits instead
 *     of throwing.
 *   Section 3 — integration: /audit against a lead engineered to blow past
 *     4096 chars (40 turning points) delivers as 2+ sequential ctx.reply()
 *     calls instead of the Telegram API silently 400ing a single oversized
 *     send — the operator sees every turning point across the parts.
 *
 * Run: npx tsc && node tests/unit/notify-honesty-and-pagination.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';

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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

// ============================================================
// Section 1 — static regression guard on the honesty-sweep fixes
// ============================================================
console.log('\n=== Section 1 — notify/sendToOperator honesty sweep (static) ===');

await test('orchestrator.ts: deal_weight_recalc alert checks-and-logs on false', () => {
  const src = readFileSync('src/conversation/orchestrator.ts', 'utf8');
  assert.ok(
    src.includes("if (!sent) log.warn({ lead_id: String(lead._id) }, 'deal_weight_recalc alert not delivered"),
    'deal_weight_recalc alert must check the resolved boolean, not just .catch() the rejection',
  );
});

await test('orchestrator.ts: hallucination alert checks-and-logs on false', () => {
  const src = readFileSync('src/conversation/orchestrator.ts', 'utf8');
  assert.ok(
    src.includes("if (!sent) log.warn({ lead: String(r.lead._id) }, 'Hallucination alert not delivered"),
    'hallucination alert must check the resolved boolean',
  );
});

await test('orchestrator.ts: soft-match proposal checks-and-logs on false', () => {
  const src = readFileSync('src/conversation/orchestrator.ts', 'utf8');
  assert.ok(
    src.includes('const softMatchSent = await sendToOperator(') && src.includes('if (!softMatchSent)'),
    'soft-match proposal alert must check its return value',
  );
});

await test('voice-note-generator.ts: hallucination alert checks-and-logs on false', () => {
  const src = readFileSync('src/conversation/voice-note-generator.ts', 'utf8');
  assert.ok(
    src.includes("if (!sent) log.warn({ lead_id: ctx.lead_id }, 'Voice-note hallucination alert not delivered"),
    'voice-note hallucination alert must check the resolved boolean',
  );
});

await test('approval-autoflip.ts: auto-flip alert checks-and-logs on false', () => {
  const src = readFileSync('src/conversation/approval-autoflip.ts', 'utf8');
  assert.ok(
    src.includes('const sent = await sendToOperator(') &&
      src.includes("Approval auto-flip alert not delivered — stage flipped to auto without operator notification"),
    'approval auto-flip alert must check its return value (behavior changed with no visible alert otherwise)',
  );
});

await test('touch-runner.ts: outreach approval notification checks-and-logs on false', () => {
  const src = readFileSync('src/outreach/touch-runner.ts', 'utf8');
  assert.ok(
    src.includes('const sent = await notify(chat, lines.join') &&
      src.includes('Outreach approval notification not delivered'),
    'notifyForApproval must check its return value — it is the only signal a draft is pending review',
  );
});

await test('discovery.ts: discovery summary checks-and-logs on false', () => {
  const src = readFileSync('src/jobs/workers/discovery.ts', 'utf8');
  assert.ok(
    src.includes('const sent = await notify(chat, lines.join') &&
      src.includes('Discovery summary not delivered'),
    'notifyDiscoverySummary must check its return value',
  );
});

await test('docs-sync.ts: success alert checks on false; consecutive-failure alert goes through sendToOperatorCritical', () => {
  const src = readFileSync('src/jobs/workers/docs-sync.ts', 'utf8');
  assert.ok(src.includes('Docs-sync success notification not delivered'), 'success alert must be checked');
  // Consecutive-failure alert upgraded to sendToOperatorCritical
  // — that seam already retries-with-backoff and logs its own loud
  // '[ALERT DELIVERY FAILED]' marker on exhaustion (bot.ts), so a manual
  // check-and-log here would be redundant, not more honest.
  assert.ok(
    src.includes('sendToOperatorCritical(') && src.includes('product-docs sync failing'),
    'consecutive-failure alert must go through sendToOperatorCritical',
  );
});

await test('backup.ts: both success notifications check on false', () => {
  const src = readFileSync('src/jobs/workers/backup.ts', 'utf8');
  assert.ok(
    src.includes('Nightly backup success notification not delivered'),
    'nightly-backup success alert must be checked',
  );
  assert.ok(
    src.includes('Weekly restore drill success notification not delivered'),
    'restore-drill success alert must be checked',
  );
});

// ============================================================
// Section 2 — replyChunked() unit tests
// ============================================================
console.log('\n=== Section 2 — replyChunked() pagination ===');

const { replyChunked, _chunkByLinesForTest } = await import('../../dist/telegram/paginate.js');

function fakeCtx() {
  const ctx = { replies: [] };
  ctx.reply = async (msg, opts) => {
    ctx.replies.push({ msg, opts });
    return { message_id: ctx.replies.length };
  };
  return ctx;
}

await test('short text sends exactly one message, unmodified', async () => {
  const ctx = fakeCtx();
  const text = 'hello operator';
  await replyChunked(ctx, text, { parse_mode: 'Markdown' });
  assert.equal(ctx.replies.length, 1);
  assert.equal(ctx.replies[0].msg, text);
  assert.deepEqual(ctx.replies[0].opts, { parse_mode: 'Markdown' });
});

await test('text over 4096 chars splits into multiple messages, each <= 4096 chars', async () => {
  const ctx = fakeCtx();
  const lines = [];
  for (let i = 0; i < 200; i++) lines.push(`line ${i}: ${'x'.repeat(40)}`);
  const text = lines.join('\n');
  assert.ok(text.length > 4096, 'test text must actually exceed the Telegram limit');

  await replyChunked(ctx, text, { parse_mode: 'Markdown' });
  assert.ok(ctx.replies.length >= 2, `expected 2+ messages, got ${ctx.replies.length}`);
  for (const r of ctx.replies) {
    assert.ok(r.msg.length <= 4096, `chunk exceeds Telegram's limit: ${r.msg.length} chars`);
    assert.deepEqual(r.opts, { parse_mode: 'Markdown' });
  }
  // Every original line must survive somewhere across the parts.
  const combined = ctx.replies.map((r) => r.msg).join('\n');
  for (const line of lines) {
    assert.ok(combined.includes(line), `dropped line: ${line}`);
  }
  // Part markers present since there's more than one message.
  assert.ok(ctx.replies[0].msg.includes(`(part 1/${ctx.replies.length})`));
  assert.ok(ctx.replies[ctx.replies.length - 1].msg.includes(`(part ${ctx.replies.length}/${ctx.replies.length})`));
});

await test('a single line longer than the chunk size hard-splits instead of throwing', () => {
  const hugeLine = 'y'.repeat(9000);
  const chunks = _chunkByLinesForTest(hugeLine, 3800);
  assert.ok(chunks.length >= 3, `expected the 9000-char line to hard-split into 3+ pieces, got ${chunks.length}`);
  for (const c of chunks) assert.ok(c.length <= 3800);
  assert.equal(chunks.join(''), hugeLine, 'hard-split must not drop or reorder any characters');
});

// ============================================================
// Section 3 — integration: /audit delivers as multiple messages when huge
// ============================================================
console.log('\n=== Section 3 — /audit oversized-response pagination ===');

const { Lead } = await import('../../dist/db/models/lead.js');
const { registerAuditCommand } = await import('../../dist/telegram/commands/audit.js');

function oid() {
  return new mongoose.Types.ObjectId();
}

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
registerAuditCommand(tg);
const auditHandler = tg._handlers.audit;

const BRAND = 'audit-pagination-brand';
// 40 mechanical turning points (audit.ts renders every one, no slice/limit) —
// enough on its own to blow well past Telegram's 4096-char single-message cap.
const turningPoints = Array.from({ length: 40 }, (_, i) => ({
  turn: i + 1,
  event: `Turn ${i + 1}: asked about pricing then went quiet for a while before replying again`,
  delta: i % 2 === 0 ? 22 : -22,
  at: new Date(),
}));

const bigLead = await Lead.create({
  brand: BRAND,
  source: 'gmaps',
  business_name: 'Oversized Audit Bakers',
  first_discovered_via: 'gmaps',
  deal_weight: 55,
  turning_points: turningPoints,
});

await test('/audit on an oversized lead sends 2+ sequential messages, none over 4096 chars', async () => {
  const ctx = { message: { text: `/audit ${String(bigLead._id)}` }, replies: [] };
  ctx.reply = async (msg, opts) => {
    ctx.replies.push({ msg, opts });
    return { message_id: ctx.replies.length };
  };

  await auditHandler(ctx);

  assert.ok(ctx.replies.length >= 2, `expected 2+ messages for the oversized audit, got ${ctx.replies.length}`);
  for (const r of ctx.replies) {
    assert.ok(r.msg.length <= 4096, `audit chunk exceeds Telegram's limit: ${r.msg.length} chars`);
    assert.deepEqual(r.opts, { parse_mode: 'Markdown' });
  }

  const combined = ctx.replies.map((r) => r.msg).join('\n');
  assert.ok(combined.includes('Oversized Audit Bakers'));
  // Every turning point must show up somewhere across the parts — nothing silently dropped.
  for (const tp of turningPoints) {
    assert.ok(combined.includes(`Turn ${tp.turn}:`), `missing turning point ${tp.turn} from paginated output`);
  }
});

// ============================================================
console.log(`\nPassed: ${pass}  Failed: ${fail}`);
await stopTestMongo();
if (fail > 0) process.exit(1);
process.exit(0);
