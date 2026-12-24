/**
 * Integration: KB auto-promotion from approved traces.
 *
 * Seeds >= promote_to_kb_after_uses identical approved_verbatim planner traces
 * for `pricing_question`, runs the job, and asserts a config/kb/learned/
 * pricing_question.yaml variant is written with the EXACT approved text. Re-run
 * must not duplicate. A subsequent matching inbound resolves via KB (so it would
 * serve at ₹0, not the planner). Cleans up the learned file it creates.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: KB auto-promotion ===\n');
await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { runKbPromotion } = await import('../../dist/conversation/kb-promotion.js');
const { loadKb, matchInbound } = await import('../../dist/conversation/kb-matcher.js');
const { config } = await import('../../dist/config/loader.js');
const { parse: parseYaml } = await import('yaml');
const { readFileSync } = await import('node:fs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const learnedFile = join(__dirname, '..', '..', 'config', 'kb', 'learned', 'pricing_question.yaml');

const N = config().agent.kb.promote_to_kb_after_uses; // 5
const APPROVED_TEXT = 'Plans ₹1,999/mo se start hote hain. Aapki bakery ke size ke hisaab se confirm karenge.';

const lead = await Lead.create({ source: 'mock', business_name: 'Promo Co', pipeline_stage: 'engaged', deal_weight: 20, tier: 'B' });
const accountId = new mongoose.Types.ObjectId();

try {
  for (let i = 0; i < N; i++) {
    const msg = await Message.create({
      conversation_id: new mongoose.Types.ObjectId(),
      lead_id: lead._id,
      account_id: accountId,
      channel: 'whatsapp',
      direction: 'outbound',
      body: APPROVED_TEXT,
      variant_label: 'AI:pricing_question',
      approval: { status: 'sent', mode: 'review' },
    });
    await ConversationTrace.create({
      lead_id: lead._id,
      message_id: msg._id,
      task: 'planner',
      channel: 'whatsapp',
      system_prompt: 'sys',
      user_prompt: `inbound ${i}`,
      model_response: APPROVED_TEXT,
      final_sent: APPROVED_TEXT, // identical → one cluster
      operator_decision: 'approved_verbatim',
      edit_kind: 'verbatim',
    });
  }

  const res = await runKbPromotion();
  assert.ok(res.promoted.some((p) => p.intent === 'pricing_question'), `expected pricing_question promoted: ${JSON.stringify(res)}`);
  assert.ok(existsSync(learnedFile), 'learned/pricing_question.yaml should exist');

  const learned = parseYaml(readFileSync(learnedFile, 'utf-8'));
  assert.equal(learned.intent_key, 'pricing_question');
  assert.equal(learned.variants.length, 1, 'exactly one learned variant');
  assert.equal(learned.variants[0].copy_template, APPROVED_TEXT, 'promoted copy must be the EXACT approved text (no paraphrase)');
  assert.ok(learned.variants[0].signature, 'variant carries a signature for idempotency');
  const promotedLetter = learned.variants[0].variant_letter;
  console.log(`  ✓ promoted exact reply as variant ${promotedLetter} after ${N} uses`);

  // Idempotency: re-run must not add a second variant.
  const res2 = await runKbPromotion();
  const learned2 = parseYaml(readFileSync(learnedFile, 'utf-8'));
  assert.equal(learned2.variants.length, 1, `re-run duplicated the variant: ${learned2.variants.length}`);
  assert.ok(!res2.promoted.some((p) => p.intent === 'pricing_question'), 're-run must not re-promote');
  console.log('  ✓ re-run is idempotent (signature-keyed, no duplicate)');

  // A matching inbound now resolves via KB (would serve at ₹0, not the planner).
  loadKb();
  const m = await matchInbound('how much does it cost', 'whatsapp');
  assert.ok(m && m.intent.intent_key === 'pricing_question', 'inbound should resolve to pricing_question via KB');
  console.log('  ✓ matching inbound resolves via KB (served at ₹0, bypassing the planner)');

  console.log('\n✅ promotion writes exact learned variant, idempotent, served from KB.');
} finally {
  // keep the repo clean — remove the learned file this test created
  if (existsSync(learnedFile)) rmSync(learnedFile);
}
