/**
 * Integration: bandit learning loop closed by batch scoring.
 *
 * Proves that scoreActiveConversations() now feeds the variant bandit:
 *   - a KB-sourced outbound (variant_label "KB:pricing_question/A") credits its arm
 *   - the arm's total_scored moves > 0 and alpha+beta moves past the Beta(2,2) prior
 *   - non-KB sources ("AI:" / "cache:") are skipped by parseVariantLabel
 *   - no double-credit per arm per conversation
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: bandit outcomes from batch scoring ===\n');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { scoreActiveConversations } = await import('../../dist/learning/score-conversation.js');

const now = new Date();
const accountId = new mongoose.Types.ObjectId();

const lead = await Lead.create({
  source: 'mock',
  business_name: 'Test Bakes',
  pipeline_stage: 'engaged',
  deal_weight: 30,
  tier: 'B',
});

const conv = await Conversation.create({
  lead_id: lead._id,
  channel: 'email',
  started_at: new Date(now.getTime() - 3 * 86400000),
  last_activity_at: now,
  total_outbound: 3,
  total_inbound: 1,
});

async function out(variant_label, body) {
  await Message.create({
    conversation_id: conv._id,
    lead_id: lead._id,
    account_id: accountId,
    channel: 'email',
    direction: 'outbound',
    body,
    sent_at: now,
    variant_label,
    approval: { status: 'sent', mode: 'review' },
  });
}

// One KB-sourced outbound (should credit), plus AI + cache (must be skipped).
await out('KB:pricing_question/A', 'Pricing ka ek-line answer: Starter tier se start hota hai.');
await out('AI:pricing_question', 'A planner-generated reply.');
await out('cache:greeting', 'A cached followup.');
// One inbound so scoring has a reply signal.
await Message.create({
  conversation_id: conv._id,
  lead_id: lead._id,
  account_id: accountId,
  channel: 'email',
  direction: 'inbound',
  body: 'Pricing kya hai?',
  createdAt: now,
});

const res = await scoreActiveConversations(7);
assert.ok(res.scored >= 1, `expected >=1 scored, got ${res.scored}`);

const arm = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: 'A' });
assert.ok(arm, 'KB arm pricing_question/A was not created — bandit loop not closed');
assert.ok(arm.total_scored > 0, `total_scored not moved: ${arm.total_scored}`);
assert.ok(arm.alpha + arm.beta > 4, `alpha+beta did not move past prior: ${arm.alpha}+${arm.beta}`);
assert.equal(arm.total_scored, 1, `double-credit: total_scored=${arm.total_scored} for one conversation`);
console.log(`  ✓ KB arm credited: total_scored=${arm.total_scored}, alpha+beta=${(arm.alpha + arm.beta).toFixed(2)}`);

// AI / cache sources must not have produced arms — only the single KB arm exists.
const armCount = await VariantStats.countDocuments({});
assert.equal(armCount, 1, `AI/cache sources leaked into bandit arms: ${armCount} arms`);
console.log('  ✓ AI:/cache: sources skipped (only the KB arm exists)');

console.log('\n✅ batch scoring feeds the bandit; non-KB skipped; no double-credit.');
