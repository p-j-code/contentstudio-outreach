/**
 * Bandit truth: an operator reject must decrement the
 * rejected draft's variant arm instead of leaving it unchanged. Closes the
 * `// TODO: decrement variant score for bandit` gap in approval-handler.ts's
 * `reject` case — a reject is the bandit's only source of explicit negative
 * signal outside a low conversation quality_score, and before this fix it
 * taught the bandit nothing.
 *
 * Section A — bandit.recordVariantRejection() unit-level: beta increments
 *   (alpha does NOT), per the existing Beta convention (recordOutcome's
 *   quality_score=0 update: alpha += 0, beta += 1).
 * Section B — recordVariantRejection seeds a fresh arm at the Beta(2,2) prior
 *   before penalizing (mirrors recordOutcomesForConversation's
 *   getOrCreateArm-before-credit pattern), not a bare $inc against nothing.
 * Section C — non-KB variant_label (cache:/AI:) and no-label are safe no-ops
 *   (nothing to penalize — those sources have no Beta arm).
 * Section D — end-to-end: the approval-handler `reject` action, invoked via
 *   the actual Telegraf action callback registered by registerApprovalHandlers,
 *   decrements the arm tied to the rejected draft's variant_label.
 *
 * Run: npx tsc && npm run build && node tests/unit/bandit-rejection-learning.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
 */

import '../helpers/env-preamble.mjs';
import { readFile } from 'node:fs/promises';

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
  if (Math.abs(value - expected) <= tolerance) {
    console.log(`  ✓ ${label} (${value.toFixed(4)} ≈ ${expected.toFixed(4)})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ≈${expected.toFixed(4)}, got ${value}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { recordVariantRejection } = await import('../../dist/learning/bandit.js');

// ══════════════════════════════════════════════════════════════
// Section A — beta increments, alpha does not
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: beta increments on rejection, alpha unchanged ===\n');

const r1 = await recordVariantRejection('KB:reject_intent/A');
ok('recordVariantRejection returns the updated arm', r1 !== null, true);
// Fresh arm seeded at Beta(2,2); penalty is beta += 1 → alpha stays 2, beta becomes 3.
okApprox('alpha stays at the 2.0 prior (unchanged)', r1.alpha, 2);
okApprox('beta increments by the penalty (2 → 3)', r1.beta, 3);

const armAfterOne = await VariantStats.findOne({ intent_key: 'reject_intent', variant_letter: 'A' }).lean();
okApprox('persisted alpha matches', armAfterOne.alpha, 2);
okApprox('persisted beta matches', armAfterOne.beta, 3);

// A second rejection on the same arm compounds the penalty.
const r2 = await recordVariantRejection('KB:reject_intent/A');
okApprox('a second rejection further increments beta (3 → 4)', r2.beta, 4);
okApprox('alpha still unchanged after a second rejection', r2.alpha, 2);

// ══════════════════════════════════════════════════════════════
// Section B — seeds a fresh arm at Beta(2,2) before penalizing
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: fresh arm is seeded at Beta(2,2) prior before the penalty ===\n');

const preExisting = await VariantStats.findOne({ intent_key: 'never_selected_intent', variant_letter: 'C' }).lean();
ok('arm does not exist yet', preExisting, null);

const r3 = await recordVariantRejection('KB:never_selected_intent/C');
okApprox('never-selected arm still gets the 2.0 prior + penalty (alpha=2)', r3.alpha, 2);
okApprox('never-selected arm still gets the 2.0 prior + penalty (beta=3)', r3.beta, 3);

// ══════════════════════════════════════════════════════════════
// Section C — non-KB labels and missing labels are safe no-ops
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: non-KB / missing variant_label → safe no-op ===\n');

const rCache = await recordVariantRejection('cache:demo_request');
ok('cache: label → null (no arm to penalize)', rCache, null);

const rAi = await recordVariantRejection('AI:demo_request');
ok('AI: label → null (no arm to penalize)', rAi, null);

const rMissing = await recordVariantRejection(undefined);
ok('undefined label → null (no-op)', rMissing, null);

const rNull = await recordVariantRejection(null);
ok('null label → null (no-op)', rNull, null);

const cacheArmCount = await VariantStats.countDocuments({ intent_key: 'demo_request' });
ok('no VariantStats row was created for the non-KB labels', cacheArmCount, 0);

// ══════════════════════════════════════════════════════════════
// Section D — end-to-end via the real Telegraf reject action handler
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section D: end-to-end — approval-handler reject action decrements the arm ===\n');

const { registerApprovalHandlers } = await import('../../dist/telegram/handlers/approval-handler.js');

const conv_id = new Types.ObjectId();
const draft = await Message.create({
  conversation_id: conv_id,
  lead_id: new Types.ObjectId(),
  account_id: new Types.ObjectId(),
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Reject-me test draft',
  variant_label: 'KB:e2e_reject_intent/B',
  approval: { mode: 'review', status: 'pending' },
});

// Minimal fake Telegraf to capture the registered action handler for
// `approve:reject:<id>` without needing a real bot/polling connection.
let rejectHandler = null;
const fakeTelegraf = {
  action(pattern, handler) {
    if (pattern instanceof RegExp && pattern.test(`approve:reject:${draft._id}`)) {
      rejectHandler = handler;
    }
  },
};
registerApprovalHandlers(fakeTelegraf);
ok('reject action handler was captured', typeof rejectHandler, 'function');

const match = `approve:reject:${draft._id}`.match(/^approve:(send|edit|reject|redraft|persona|show_lead):(.+)$/);
const fakeCtx = {
  match,
  from: { id: 999, username: 'test_operator' },
  answerCbQuery: async () => {},
  editMessageReplyMarkup: async () => {},
  reply: async () => {},
};

await rejectHandler(fakeCtx);

const rejectedDraft = await Message.findById(draft._id).lean();
ok("draft approval.status flipped to 'rejected'", rejectedDraft.approval.status, 'rejected');

// The bandit credit is fired-and-forgotten (void ...catch) inside the handler
// per the "never block the reply pipeline" convention, so we have to wait for it
// to land before asserting on VariantStats.
//
// This was a fixed `setTimeout(resolve, 50)`, which is a race, not a wait: 50ms
// is not enough for the upsert to complete on a real Mongo (observed failing on
// 3/3 runs against localhost while passing against mongodb-memory-server), so
// this section failed for reasons that had nothing to do with the behaviour under
// test. Poll with a deadline instead — returns the instant the write lands, and
// only spends the full budget when something is genuinely broken.
// Poll for the SETTLED state, not merely the row's existence: recordVariantRejection
// seeds the arm at the Beta(2,2) prior and applies the beta penalty as a separate
// write, so a poll that stops at "row exists" can observe beta=2 mid-flight and
// fail the increment assertion (seen on 2/4 runs). `settled` is what makes this a
// real wait rather than a shorter race.
async function waitForArm(filter, settled, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await VariantStats.findOne(filter).lean();
    if (last && settled(last)) return last;
    if (Date.now() >= deadline) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const e2eArm = await waitForArm(
  { intent_key: 'e2e_reject_intent', variant_letter: 'B' },
  (arm) => arm.beta >= 3,
);
ok('e2e: arm was created/penalized by the reject action', e2eArm !== null, true);
okApprox('e2e: alpha unchanged at the 2.0 prior', e2eArm.alpha, 2);
okApprox('e2e: beta incremented by the rejection penalty (2 → 3)', e2eArm.beta, 3);

// ══════════════════════════════════════════════════════════════
// Section E — `/draft <id> reject` must penalize too, and only ONCE
// ══════════════════════════════════════════════════════════════
// Before this fix recordVariantRejection was called from approval-handler.ts
// ALONE, so rejecting through the command left the arm untouched — the bandit
// kept sampling a variant the operator was actively throwing away.
console.log('\n=== Section E: /draft <id> reject decrements the arm (once) ===\n');

const { registerDraftCommand } = await import('../../dist/telegram/commands/draft.js');

const cmdDraft = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: new Types.ObjectId(),
  account_id: new Types.ObjectId(),
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Reject-me-via-command test draft',
  variant_label: 'KB:cmd_reject_intent/C',
  approval: { mode: 'review', status: 'pending' },
});

let draftHandler = null;
registerDraftCommand({
  command(name, handler) {
    if (name === 'draft') draftHandler = handler;
  },
});
ok('draft command handler was captured', typeof draftHandler, 'function');

const runDraftCmd = async (text) => {
  const replies = [];
  await draftHandler({ message: { text }, reply: async (m) => { replies.push(m); } });
  return replies;
};

await runDraftCmd(`/draft ${cmdDraft._id} reject`);

const cmdRejected = await Message.findById(cmdDraft._id).lean();
ok("command: draft approval.status flipped to 'rejected'", cmdRejected.approval.status, 'rejected');

const cmdArm = await waitForArm(
  { intent_key: 'cmd_reject_intent', variant_letter: 'C' },
  (arm) => arm.beta >= 3,
);
ok('command: arm was created/penalized by /draft reject', cmdArm !== null, true);
okApprox('command: alpha unchanged at the 2.0 prior', cmdArm.alpha, 2);
okApprox('command: beta incremented by the rejection penalty (2 → 3)', cmdArm.beta, 3);

// Repeat the SAME command. Unlike the approval card (whose keyboard is cleared
// after one tap), `/draft <id> reject` is freely repeatable, and
// recordVariantRejection sits outside the BanditCredit idempotency ledger — so
// without the already-rejected guard each re-run would stack another penalty and
// bury a variant the operator only rejected once.
await runDraftCmd(`/draft ${cmdDraft._id} reject`);
await new Promise((resolve) => setTimeout(resolve, 300));
const cmdArmAfterRepeat = await VariantStats.findOne({
  intent_key: 'cmd_reject_intent',
  variant_letter: 'C',
}).lean();
okApprox('command: re-rejecting an already-rejected draft does NOT stack a second penalty',
  cmdArmAfterRepeat.beta, 3);

// ══════════════════════════════════════════════════════════════
// Section F — booking-supersede must stay NEUTRAL (no penalty)
// ══════════════════════════════════════════════════════════════
// booking-handler.ts also sets approval.status='rejected', but as bookkeeping to
// stop /draft retry re-sending a draft the operator replaced by BOOKING A DEMO.
// Penalizing there would dock a variant exactly when it converted, so the arm
// must be untouched. (The draft is never sent, so recordOutcomesForConversation's
// sent-only filter already withholds positive credit — neutral on both sides.)
console.log('\n=== Section F: a booking-supersede rejection must NOT penalize the arm ===\n');

const supersedeLabel = { intent_key: 'supersede_intent', variant_letter: 'D' };
await recordVariantRejection('KB:supersede_intent/D'); // seed the arm at 2/3
const seeded = await VariantStats.findOne(supersedeLabel).lean();
okApprox('supersede: arm seeded for the control comparison', seeded.beta, 3);

// Simulate exactly what booking-handler does to the draft: flip status, save.
const supersededDraft = await Message.create({
  conversation_id: new Types.ObjectId(),
  lead_id: new Types.ObjectId(),
  account_id: new Types.ObjectId(),
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Booking attempt draft, superseded by a real booking',
  variant_label: 'KB:supersede_intent/D',
  approval: { mode: 'review', status: 'pending' },
});
supersededDraft.approval.status = 'rejected';
supersededDraft.approval.approver_action_at = new Date();
await supersededDraft.save();
await new Promise((resolve) => setTimeout(resolve, 300));

const supersedeArm = await VariantStats.findOne(supersedeLabel).lean();
okApprox('supersede: beta UNCHANGED — a booking is not a content rejection',
  supersedeArm.beta, 3);

// Guard the invariant at the source, so re-adding the call is a test failure and
// not a silent regression in what the bandit learns.
const bookingHandlerSrc = await readFile('./src/telegram/handlers/booking-handler.ts', 'utf8');
ok('supersede: booking-handler.ts does not call recordVariantRejection',
  bookingHandlerSrc.includes('recordVariantRejection'), false);

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ an operator reject decrements the rejected draft\'s variant arm ' +
      '(beta penalty) instead of leaving the bandit blind to negative signal.',
  );
}
