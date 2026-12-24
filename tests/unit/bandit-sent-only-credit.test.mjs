/**
 * Bandit truth: recordOutcomesForConversation must only
 * credit variant arms for outbound messages that actually SENT
 * (approval.status === 'sent'). Before this fix it walked EVERY outbound
 * message with a variant_label regardless of approval.status, so a
 * never-sent draft (queued/capped/shadowed/rejected/dispatch_failed) still
 * moved the arm's Beta posterior with zero real delivered signal.
 *
 * Section A — a conversation with ONE 'sent' message and ONE never-sent
 *   ('pending') message on a DIFFERENT arm: only the sent arm's alpha/beta
 *   move off the Beta(2,2) prior; the never-sent arm's arm row is never
 *   even created.
 * Section B — a conversation whose ONLY outbound is never-sent: zero arms
 *   updated, arms_updated===0, no VariantStats row created.
 * Section C — every non-'sent' approval.status (queued/approved/rejected/
 *   dispatch_failed) is excluded, one at a time.
 *
 * Run: npx tsc && npm run build && node tests/unit/bandit-sent-only-credit.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
 */

import '../helpers/env-preamble.mjs';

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
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { recordOutcomesForConversation } = await import('../../dist/learning/bandit.js');

async function createMessage({ conversation_id, variant_label, approval_status }) {
  return Message.create({
    conversation_id,
    lead_id: new Types.ObjectId(),
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Test message body',
    variant_label,
    approval: { status: approval_status },
  });
}

// ══════════════════════════════════════════════════════════════
// Section A — mixed conversation: only the SENT arm gets credited
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: mixed sent + never-sent → only sent arm credited ===\n');

const convA = new Types.ObjectId();
const leadA = new Types.ObjectId();
await ConversationScore.create({ conversation_id: convA, lead_id: leadA, quality_score: 70 });

await createMessage({ conversation_id: convA, variant_label: 'KB:sent_intent/A', approval_status: 'sent' });
await createMessage({ conversation_id: convA, variant_label: 'KB:never_sent_intent/B', approval_status: 'pending' });

const resultA = await recordOutcomesForConversation(convA.toString());
ok('arms_updated counts only the sent arm', resultA.arms_updated, 1);

const sentArm = await VariantStats.findOne({ intent_key: 'sent_intent', variant_letter: 'A' }).lean();
ok('sent-arm VariantStats row was created', sentArm !== null, true);
// Beta(2,2) prior, quality_score=70 → p=0.7, alpha=2.7, beta=2.3
okApprox('sent arm alpha moved off the 2.0 prior (2.7)', sentArm.alpha, 2.7);
okApprox('sent arm beta moved off the 2.0 prior (2.3)', sentArm.beta, 2.3);

const neverSentArm = await VariantStats.findOne({ intent_key: 'never_sent_intent', variant_letter: 'B' }).lean();
ok('never-sent arm row was NEVER created (no credit, no seed)', neverSentArm, null);

// ══════════════════════════════════════════════════════════════
// Section B — conversation whose ONLY outbound never sent → zero arms
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: conversation with only a never-sent draft → 0 arms updated ===\n');

const convB = new Types.ObjectId();
const leadB = new Types.ObjectId();
await ConversationScore.create({ conversation_id: convB, lead_id: leadB, quality_score: 90 });
await createMessage({ conversation_id: convB, variant_label: 'KB:only_queued_intent/A', approval_status: 'queued' });

const resultB = await recordOutcomesForConversation(convB.toString());
ok('arms_updated is 0 when the only outbound never sent', resultB.arms_updated, 0);

const queuedArm = await VariantStats.findOne({ intent_key: 'only_queued_intent', variant_letter: 'A' }).lean();
ok('queued-only arm was never created', queuedArm, null);

// ══════════════════════════════════════════════════════════════
// Section C — every non-'sent' approval.status is excluded
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: each non-sent approval.status is individually excluded ===\n');

for (const status of ['approved', 'rejected', 'dispatch_failed', 'sending', 'edited']) {
  const convC = new Types.ObjectId();
  const leadC = new Types.ObjectId();
  await ConversationScore.create({ conversation_id: convC, lead_id: leadC, quality_score: 55 });
  const intentKey = `status_${status}_intent`;
  await createMessage({ conversation_id: convC, variant_label: `KB:${intentKey}/A`, approval_status: status });

  const resultC = await recordOutcomesForConversation(convC.toString());
  ok(`approval.status='${status}' → arms_updated is 0`, resultC.arms_updated, 0);

  const arm = await VariantStats.findOne({ intent_key: intentKey, variant_letter: 'A' }).lean();
  ok(`approval.status='${status}' → no VariantStats row created`, arm, null);
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ recordOutcomesForConversation credits ONLY approval.status===\'sent\' ' +
      'outbounds — never-sent drafts with a variant_label no longer pollute Beta posteriors.',
  );
}
