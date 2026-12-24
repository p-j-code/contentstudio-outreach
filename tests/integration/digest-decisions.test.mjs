/**
 * Integration: decision queue + weekly digest.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: digest + decisions ===\n');
await startTestMongo();
await clearTestDb();

const { PendingDecision, appendPendingDecision } = await import('../../dist/db/models/pending-decision.js');
const { Message } = await import('../../dist/db/models/message.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { renderWeeklyDigest } = await import('../../dist/telegram/digest.js');

// ---- decision queue ----
await appendPendingDecision({ kind: 'kb_promotion', summary: 'Promoted pricing_question/D — keep?', dedupe_key: 'k1' });
await appendPendingDecision({ kind: 'variant_retire', summary: 'Retired greeting/B — confirm?', dedupe_key: 'k2' });
// dedupe: same open key must NOT create a second row
await appendPendingDecision({ kind: 'kb_promotion', summary: 'dup', dedupe_key: 'k1' });

let open = await PendingDecision.find({ status: 'open' }).sort({ createdAt: 1 }).lean();
assert.equal(open.length, 2, `expected 2 open decisions (dedupe held), got ${open.length}`);
console.log('  ✓ append + dedupe_key: 2 open items, duplicate suppressed');

// approve #1, dismiss #2 (positions as /decisions list would show)
await PendingDecision.updateOne({ _id: open[0]._id }, { $set: { status: 'approved', decided_at: new Date() } });
await PendingDecision.updateOne({ _id: open[1]._id }, { $set: { status: 'dismissed', decided_at: new Date() } });
assert.equal(await PendingDecision.countDocuments({ status: 'open' }), 0, 'both resolved → 0 open');
assert.equal(await PendingDecision.countDocuments({ status: 'approved' }), 1);
assert.equal(await PendingDecision.countDocuments({ status: 'dismissed' }), 1);
console.log('  ✓ approve / dismiss mutate status');

// ---- seeded digest renders ----
const now = new Date();
const accountId = new mongoose.Types.ObjectId();
const leadId = new mongoose.Types.ObjectId();
const convId = new mongoose.Types.ObjectId();
await Message.create({ conversation_id: convId, lead_id: leadId, account_id: accountId, channel: 'email', direction: 'outbound', body: 'x', source: 'kb', sent_at: now, variant_label: 'KB:pricing_question/A' });
await Message.create({ conversation_id: convId, lead_id: leadId, account_id: accountId, channel: 'email', direction: 'outbound', body: 'y', source: 'ai', sent_at: now, variant_label: 'AI:objection_price' });
await Message.create({ conversation_id: convId, lead_id: leadId, account_id: accountId, channel: 'email', direction: 'inbound', body: 'reply', createdAt: now });
await AiCallLog.create({ task: 'planner', provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', mode: 'live', cost_inr: 1.25, createdAt: now });

// ---- outcome-mining section: seed won/lost post-mortems ----
const pmLead1 = await Lead.create({ brand: 'acme', source: 'mock', business_name: 'won-co', pipeline_stage: 'won', tier: 'B', deal_weight: 0 });
const pmConv1 = await Conversation.create({ brand: 'acme', lead_id: pmLead1._id, channel: 'whatsapp', started_at: now, last_activity_at: now, total_turns: 2, total_outbound: 1, total_inbound: 1 });
await ConversationScore.create({ brand: 'acme', lead_id: pmLead1._id, conversation_id: pmConv1._id, quality_score: 85, post_mortem: { generated_at: now, verdict: 'won', winning_signals_if_won: ['Fast reply times'], key_turning_points: [] } });
const pmLead2 = await Lead.create({ brand: 'acme', source: 'mock', business_name: 'lost-co', pipeline_stage: 'lost', tier: 'B', deal_weight: 0 });
const pmConv2 = await Conversation.create({ brand: 'acme', lead_id: pmLead2._id, channel: 'whatsapp', started_at: now, last_activity_at: now, total_turns: 2, total_outbound: 1, total_inbound: 1 });
await ConversationScore.create({ brand: 'acme', lead_id: pmLead2._id, conversation_id: pmConv2._id, quality_score: 15, post_mortem: { generated_at: now, verdict: 'lost', hypothesis_if_lost: 'Cost sensitivity.', key_turning_points: [] } });

const aiCallCountBefore = await AiCallLog.countDocuments({});

const digest = await renderWeeklyDigest(now);
assert.match(digest, /Weekly digest/);
assert.match(digest, /Sends:/);
assert.match(digest, /KB hit-rate:/);
assert.match(digest, /AI spend:/);
assert.match(digest, /Open decisions:/);
assert.ok(!/undefined/.test(digest), 'digest should not contain undefined');
console.log('  ✓ digest renders all sections from seeded data, no throw');

// ---- new "Top signals" section renders the mined post-mortem themes ----
assert.match(digest, /Top signals \(1W\/1L\):/, 'digest must show the outcome-mining won/lost counts');
assert.match(digest, /winning: "fast reply times" \(1x\)/, 'digest must surface the top winning theme');
assert.match(digest, /losing: "cost sensitivity\." \(1x\)/, 'digest must surface the top losing theme');
console.log('  ✓ digest surfaces top recurring winning/losing post-mortem themes');

const aiCallCountAfter = await AiCallLog.countDocuments({});
assert.equal(aiCallCountAfter, aiCallCountBefore, 'rendering the digest (incl. the new outcome-mining section) must make zero AI calls');
console.log('  ✓ digest render made zero AI calls (Mongo-only, matching every other section)');

console.log('\n✅ decisions queue + weekly digest verified.');
