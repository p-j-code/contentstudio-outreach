import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
// reply-channel correctness + KB-objection auto-routing. Pure test
// (config() only, no Mongo, no dispatch). Exercises the exported routing helpers.
import assert from 'node:assert/strict';
import {
  intentToApprovalStage,
  resolveApprovalMode,
  detectChannelFromLead,
  resolveReplyChannel,
} from '../../dist/conversation/orchestrator.js';
import { config } from '../../dist/config/loader.js';

// A multi-channel lead: has BOTH whatsapp and email. detectChannelFromLead's
// priority (wa > ig > email) would pick whatsapp — the old bug for an email inbound.
const multiLead = {
  deal_weight: 10,
  pipeline_stage: 'engaged',
  business_name: 'Multi Co',
  channels: { whatsapp: { number: '+910000010149' }, email: { address: 'lead@example.com' } },
};

// ---- (a) reply-channel correctness ----
assert.equal(detectChannelFromLead(multiLead), 'whatsapp', 'priority should default to whatsapp');
assert.equal(
  resolveReplyChannel({ channel: 'email', lead: multiLead }),
  'email',
  'inbound channel must win — an email inbound should be answered on email',
);
assert.equal(
  resolveReplyChannel({ lead: multiLead }),
  'whatsapp',
  'with no inbound channel, falls back to detectChannelFromLead',
);
console.log('  ✓ reply channel follows the inbound channel (email), not lead priority (whatsapp)');

// ---- (b) KB-objection auto-routing ----
assert.equal(
  intentToApprovalStage('objection_price', 'engaged', 'kb'),
  'objection_known_in_kb',
  'KB-sourced objection should route to objection_known_in_kb',
);
assert.equal(
  intentToApprovalStage('objection_trust', 'engaged', 'kb'),
  'objection_known_in_kb',
  'any KB-sourced objection_* should route to objection_known_in_kb',
);
assert.equal(
  intentToApprovalStage('objection_price', 'engaged', 'ai'),
  'objection_unknown',
  'AI-sourced objection should still route to objection_unknown',
);
// Non-objection intents unaffected
assert.equal(intentToApprovalStage('greeting', 'cold', 'kb'), 'reply_engagement');
console.log('  ✓ KB objection → objection_known_in_kb; AI objection → objection_unknown');

// ---- (c) stage → mode (the shipped matrix sends both to review) ----
const rKb = { lead: multiLead, source: 'kb', channel: 'email', intent: 'objection_price' };
const rAi = { lead: multiLead, source: 'ai', channel: 'email', intent: 'objection_price' };
assert.equal(resolveApprovalMode('objection_known_in_kb', rKb), 'review', 'KB objection stage should default to review');
// A brand can opt a stage in to auto; only the KB-sourced one changes.
config().__setBrandOverlayForTest('auto-kb-test', {
  approval_matrix: { approval_matrix: { objection_known_in_kb: { mode: 'auto' } } },
});
assert.equal(resolveApprovalMode('objection_known_in_kb', rKb, 'auto-kb-test'), 'auto', 'an opted-in KB objection stage should be auto');
assert.equal(resolveApprovalMode('objection_unknown', rAi, 'auto-kb-test'), 'review', 'unknown objections stay in review');
assert.equal(resolveApprovalMode('objection_unknown', rAi), 'review', 'unknown objection stage should be review');
console.log('  ✓ both default to review; only an opted-in KB stage goes auto');

console.log('\n✅ inbound-channel reply + KB-objection auto-routing verified.');
