/**
 * Integration: approval auto-flip end-to-end.
 *
 * Seeds >= consecutive_approvals verbatim traces (each linked to a Message
 * labelled AI:pricing_question → stage `pricing_question`, which defaults to
 * review), runs the job, and asserts the stage flips to `auto`. Then verifies
 * /approval-style revert restores the matrix default, and that re-running the
 * job is idempotent (no error, no duplicate override).
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: approval auto-flip ===\n');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { ApprovalOverride } = await import('../../dist/db/models/approval-override.js');
const { runApprovalAutoflip } = await import('../../dist/conversation/approval-autoflip.js');
const { refreshOverrideCache, getOverrideMode, clearOverride } = await import(
  '../../dist/conversation/approval-overrides.js'
);
const { config } = await import('../../dist/config/loader.js');
// Keep the kill-switch check in memory so this file does not need Redis.
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest({ get: async () => null, set: async () => 'OK', del: async () => 0 });
const { defaultBrand } = await import('../../dist/config/brand.js');

const promo = config().approvalMatrix.learning_promotions.auto_flip_to_auto_after;
assert.equal(promo.enabled, false, 'auto-flip ships disabled');
assert.equal((await runApprovalAutoflip()).skipped, 'disabled');
promo.enabled = true;
const N = promo.consecutive_approvals; // 30 by default
const BRAND = defaultBrand();

const lead = await Lead.create({
  brand: BRAND,
  source: 'mock',
  business_name: 'Flip Co',
  pipeline_stage: 'engaged',
  deal_weight: 20, // below high_value threshold so it doesn't force review
  tier: 'B',
});
const accountId = new mongoose.Types.ObjectId();
const now = Date.now();

// Seed N verbatim (message, trace) pairs for stage `pricing_question`.
for (let i = 0; i < N; i++) {
  const msg = await Message.create({
    brand: BRAND,
    conversation_id: new mongoose.Types.ObjectId(),
    lead_id: lead._id,
    account_id: accountId,
    channel: 'email',
    direction: 'outbound',
    body: `reply ${i}`,
    variant_label: 'AI:pricing_question',
    approval: { status: 'sent', mode: 'review' },
  });
  await ConversationTrace.create({
    brand: BRAND,
    lead_id: lead._id,
    message_id: msg._id,
    task: 'planner',
    channel: 'email',
    system_prompt: 'sys',
    user_prompt: 'usr',
    model_response: 'resp',
    final_sent: `reply ${i}`,
    operator_decision: 'approved_verbatim',
    edit_kind: 'verbatim',
    outcome: { stage_at_capture: 'engaged' },
    createdAt: new Date(now - i * 1000),
  });
}

const res = await runApprovalAutoflip();
assert.ok(res.flipped.includes(`${BRAND}:pricing_question`), `expected ${BRAND}:pricing_question flipped, got ${JSON.stringify(res)}`);
await refreshOverrideCache();
assert.equal(getOverrideMode(BRAND, 'pricing_question'), 'auto', 'override should be auto after flip');
const count1 = await ApprovalOverride.countDocuments({ brand: BRAND, stage: 'pricing_question' });
assert.equal(count1, 1, 'exactly one override row');
console.log('  ✓ stage flipped review → auto after N consecutive verbatim approvals');

// Idempotency: re-run should not flip again (already overridden) nor duplicate.
const res2 = await runApprovalAutoflip();
assert.ok(!res2.flipped.includes(`${BRAND}:pricing_question`), 're-run must not re-flip an already-overridden stage');
const count2 = await ApprovalOverride.countDocuments({ brand: BRAND, stage: 'pricing_question' });
assert.equal(count2, 1, 're-run must not duplicate the override');
console.log('  ✓ re-run is idempotent (no re-flip, no duplicate)');

// Revert restores matrix default.
const existed = await clearOverride(BRAND, 'pricing_question');
assert.ok(existed, 'revert should report an existing override');
await refreshOverrideCache();
assert.equal(getOverrideMode(BRAND, 'pricing_question'), undefined, 'override cleared → matrix default');
console.log('  ✓ /approval revert restores the matrix default');

console.log('\n✅ auto-flip + revert + idempotency verified.');
