/**
 * Smoke test: bandit idempotent conversation crediting
 *
 * Section 1 — First call credits arms
 * Section 2 — Second call is a no-op for already-credited arms
 * Section 3 — New arm on second call is credited; original arms unchanged
 * Section 4 — Non-KB labels (cache:, AI:) are skipped
 * Section 5 — No ConversationScore returns arms_updated: 0
 *
 * Run: node tests/unit/bandit-idempotent-credit.test.mjs
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;

function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function okGt(label, value, threshold) {
  if (value > threshold) {
    console.log(`  ✓ ${label} (${value} > ${threshold})`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected > ${threshold}, got ${value}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import(
  '../integration/_setup.mjs'
);

await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { BanditCredit } = await import('../../dist/db/models/bandit-credit.js');
const { recordOutcomesForConversation } = await import('../../dist/learning/bandit.js');

// Minimal helper to create Message docs without needing full Account/Lead/Conversation
async function createMessage(overrides) {
  return Message.create({
    conversation_id: overrides.conversation_id,
    lead_id: overrides.lead_id ?? new Types.ObjectId(),
    account_id: overrides.account_id ?? new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Test message body',
    variant_label: overrides.variant_label,
    approval: { status: 'sent' },
  });
}

// ============================================================
// Section 1 — First call credits arms
// ============================================================
console.log('\nSection 1 — First call credits arms');

const convId1 = new Types.ObjectId();
const leadId1 = new Types.ObjectId();

await ConversationScore.create({
  conversation_id: convId1,
  lead_id: leadId1,
  quality_score: 72,
});

await createMessage({ conversation_id: convId1, variant_label: 'KB:pricing_question/A' });
await createMessage({ conversation_id: convId1, variant_label: 'KB-semantic:demo_request/B' });

const result1 = await recordOutcomesForConversation(convId1.toString());
ok('arms_updated reflects 2 unique arms seen', result1.arms_updated, 2);

const armA = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: 'A' }).lean();
const armB = await VariantStats.findOne({ intent_key: 'demo_request', variant_letter: 'B' }).lean();

ok('arm A exists after first call', armA !== null, true);
ok('arm B exists after first call', armB !== null, true);

// Cold-start prior is Beta(2,2); after one credit with quality_score=72, alpha should be > 2
okGt('arm A alpha incremented past cold-start prior', armA.alpha, 2);
okGt('arm B alpha incremented past cold-start prior', armB.alpha, 2);
ok('arm A total_scored is 1', armA.total_scored, 1);
ok('arm B total_scored is 1', armB.total_scored, 1);

const creditCount1 = await BanditCredit.countDocuments({ conversation_id: convId1 });
ok('two BanditCredit docs created', creditCount1, 2);

// ============================================================
// Section 2 — Second call is a no-op for already-credited arms
// ============================================================
console.log('\nSection 2 — Second call is a no-op for already-credited arms');

const alphaA_after1 = armA.alpha;
const betaA_after1 = armA.beta;
const totalScoredA_after1 = armA.total_scored;
const alphaB_after1 = armB.alpha;
const betaB_after1 = armB.beta;
const totalScoredB_after1 = armB.total_scored;

await recordOutcomesForConversation(convId1.toString());

const armA2 = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: 'A' }).lean();
const armB2 = await VariantStats.findOne({ intent_key: 'demo_request', variant_letter: 'B' }).lean();

ok('arm A alpha unchanged after second call', armA2.alpha, alphaA_after1);
ok('arm A beta unchanged after second call', armA2.beta, betaA_after1);
ok('arm A total_scored unchanged after second call', armA2.total_scored, totalScoredA_after1);
ok('arm B alpha unchanged after second call', armB2.alpha, alphaB_after1);
ok('arm B beta unchanged after second call', armB2.beta, betaB_after1);
ok('arm B total_scored unchanged after second call', armB2.total_scored, totalScoredB_after1);

const creditCount2 = await BanditCredit.countDocuments({ conversation_id: convId1 });
ok('still exactly two BanditCredit docs (no duplicates)', creditCount2, 2);

// ============================================================
// Section 3 — New arm on second call is credited; original arms unchanged
// ============================================================
console.log('\nSection 3 — New arm on second call is credited; original arms unchanged');

// Add a new outbound message with a distinct third arm
await createMessage({ conversation_id: convId1, variant_label: 'KB:catalogue_query/C' });

await recordOutcomesForConversation(convId1.toString());

const armA3 = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: 'A' }).lean();
const armB3 = await VariantStats.findOne({ intent_key: 'demo_request', variant_letter: 'B' }).lean();
const armC = await VariantStats.findOne({ intent_key: 'catalogue_query', variant_letter: 'C' }).lean();

ok('arm A alpha still unchanged after third call', armA3.alpha, alphaA_after1);
ok('arm A total_scored still unchanged after third call', armA3.total_scored, totalScoredA_after1);
ok('arm B alpha still unchanged after third call', armB3.alpha, alphaB_after1);
ok('arm B total_scored still unchanged after third call', armB3.total_scored, totalScoredB_after1);

ok('arm C exists (new arm credited)', armC !== null, true);
okGt('arm C alpha incremented past cold-start prior', armC.alpha, 2);
ok('arm C total_scored is 1', armC.total_scored, 1);

const creditCount3 = await BanditCredit.countDocuments({ conversation_id: convId1 });
ok('three BanditCredit docs after third call', creditCount3, 3);

// ============================================================
// Section 4 — Non-KB labels (cache:, AI:) are skipped
// ============================================================
console.log('\nSection 4 — Non-KB labels are skipped');

const convId4 = new Types.ObjectId();
const leadId4 = new Types.ObjectId();

await ConversationScore.create({
  conversation_id: convId4,
  lead_id: leadId4,
  quality_score: 55,
});

await createMessage({ conversation_id: convId4, variant_label: 'cache:pricing_question' });
await createMessage({ conversation_id: convId4, variant_label: 'AI:demo_request' });

const result4 = await recordOutcomesForConversation(convId4.toString());
ok('arms_updated is 0 for non-KB labels', result4.arms_updated, 0);

const creditCount4 = await BanditCredit.countDocuments({ conversation_id: convId4 });
ok('no BanditCredit docs for non-KB labels', creditCount4, 0);

// VariantStats should not have been created for these non-parseable labels
const cacheArm = await VariantStats.findOne({ intent_key: 'pricing_question', variant_letter: undefined }).lean();
// The 'pricing_question/A' arm exists from section 1, but 'cache:pricing_question' is a different label format
// Ensure no new VariantStats was created with no variant_letter
const noLetterArm = await VariantStats.countDocuments({ intent_key: 'pricing_question', variant_letter: { $exists: false } });
ok('no VariantStats with missing variant_letter from non-KB label', noLetterArm, 0);

// ============================================================
// Section 5 — No ConversationScore returns arms_updated: 0
// ============================================================
console.log('\nSection 5 — No ConversationScore returns arms_updated: 0');

const convId5 = new Types.ObjectId();

// Don't create a ConversationScore — only messages
await createMessage({ conversation_id: convId5, variant_label: 'KB:test_intent/A' });

const result5 = await recordOutcomesForConversation(convId5.toString());
ok('arms_updated is 0 when no ConversationScore', result5.arms_updated, 0);

const creditCount5 = await BanditCredit.countDocuments({ conversation_id: convId5 });
ok('no BanditCredit docs when no ConversationScore', creditCount5, 0);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
