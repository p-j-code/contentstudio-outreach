/**
 * Smoke test — KB promotion correctness (round-17, fix-16)
 *
 * Tests:
 *   T1 — nextVariantLetter collision fix (all A-Z + Z27 taken → returns Z1)
 *   T2 — sequential overflow without collision (5 calls, each unique)
 *   T3 — WhatsApp-only cluster → channel_constraints: ['whatsapp']
 *   T4 — mixed-channel cluster → channel_constraints: ['email', 'whatsapp'] (sorted)
 *   T5 — idempotency: re-run with same traces does not re-promote
 *   T6 — nextVariantLetter with gap in Z-series (Z2 free → returns Z2)
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local DISABLE_QUEUE=1 node tests/unit/kb-promotion-fixes.test.mjs
 */

import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// Env stubs must be set before any module that calls env() on load.
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';

// --- helpers ----------------------------------------------------------------

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r
        .then(() => { console.log(`  ✓ ${name}`); passed++; })
        .catch((err) => { console.error(`  ✗ ${name}: ${err.message}`); failed++; });
    }
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

// --- import the module under test -------------------------------------------
// Dynamic import so we can call _setLearnedDirForTest after setting up temp dir.
const { nextVariantLetter, _setLearnedDirForTest, runKbPromotion, normalizeReply, replySignature } =
  await import('../../dist/conversation/kb-promotion.js');

// ===========================================================================
// Group 1 — Pure-function tests (no DB, no filesystem write)
// ===========================================================================
console.log('\nGroup 1 — nextVariantLetter pure-function tests');

await test('T1: all A-Z + Z27 taken → returns Z1 (not Z27)', () => {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const taken = new Set([...letters, 'Z27']);
  const result = nextVariantLetter(taken);
  strictEqual(result, 'Z1', `Expected Z1, got ${result}`);
  ok(!taken.has(result), `Result ${result} should not be in taken`);
});

await test('T2: sequential overflow — 5 calls all produce unique labels', () => {
  const taken = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''));
  const produced = [];
  for (let i = 0; i < 5; i++) {
    const label = nextVariantLetter(taken);
    ok(!taken.has(label), `Label ${label} already in taken after ${i} iterations`);
    taken.add(label);
    produced.push(label);
  }
  const unique = new Set(produced);
  strictEqual(unique.size, 5, `Expected 5 unique labels, got ${unique.size}: ${produced}`);
  strictEqual(taken.size, 31, `Expected taken.size 31, got ${taken.size}`);
});

await test('T6: gap in Z-series — Z1 and Z3 taken, Z2 free → returns Z2', () => {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const taken = new Set([...letters, 'Z1', 'Z3']);
  const result = nextVariantLetter(taken);
  strictEqual(result, 'Z2', `Expected Z2, got ${result}`);
});

// ===========================================================================
// Group 2 — Filesystem / DB integration tests
// ===========================================================================
console.log('\nGroup 2 — channel_constraints integration tests (requires Mongo)');

// Spin up in-memory Mongo.
let mongod;
let tempDir;
try {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await mongoose.connect(uri);

  // Redirect learned writes to a temp directory so we don't pollute real config.
  tempDir = join(tmpdir(), `kb-promotion-test-${Date.now()}`);
  mkdirSync(tempDir, { recursive: true });
  _setLearnedDirForTest(tempDir);

  // Pull in DB models AFTER mongoose is connected.
  const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
  const { Message } = await import('../../dist/db/models/message.js');

  // Helper: create a Message + ConversationTrace pair.
  async function seedTrace({ channel, finalSent, variantLabel, intent }) {
    const msg = await Message.create({
      lead_id: new mongoose.Types.ObjectId(),
      account_id: new mongoose.Types.ObjectId(),
      conversation_id: new mongoose.Types.ObjectId(),
      direction: 'outbound',
      channel,
      body: finalSent,
      variant_label: variantLabel ?? `AI:${intent}`,
      status: 'sent',
    });
    const trace = await ConversationTrace.create({
      lead_id: new mongoose.Types.ObjectId(),
      message_id: msg._id,
      task: 'planner',
      operator_decision: 'approved_verbatim',
      final_sent: finalSent,
      channel,
      system_prompt: 'sys',
      user_prompt: 'usr',
      model_response: finalSent,
      input_snapshot: {},
    });
    return { msg, trace };
  }

  async function cleanDb() {
    await ConversationTrace.deleteMany({});
    await Message.deleteMany({});
  }

  // ---------------------------------------------------------------------------
  // T3 — WhatsApp-only cluster → channel_constraints: ['whatsapp']
  // ---------------------------------------------------------------------------
  await test('T3: WhatsApp-only cluster → channel_constraints: [whatsapp]', async () => {
    await cleanDb();
    const INTENT = 'price_inquiry';
    const REPLY = 'Haan ji, price 45000 hai ekdum best quality mein!';
    for (let i = 0; i < 6; i++) {
      await seedTrace({ channel: 'whatsapp', finalSent: REPLY, intent: INTENT });
    }
    const result = await runKbPromotion();
    ok(result.promoted.length >= 1, `Expected at least 1 promotion, got ${result.promoted.length}`);
    const yamlPath = join(tempDir, `${INTENT}.yaml`);
    ok(existsSync(yamlPath), `Expected YAML at ${yamlPath}`);
    const parsed = parseYaml(readFileSync(yamlPath, 'utf-8'));
    const variant = parsed.variants.find((v) => v.promoted_uses >= 5);
    ok(variant, 'Expected to find a promoted variant');
    deepStrictEqual(variant.channel_constraints, ['whatsapp'], `Expected ['whatsapp'], got ${JSON.stringify(variant.channel_constraints)}`);
    strictEqual(variant.language, 'hinglish', `Expected language=hinglish, got ${variant.language}`);
  });

  // ---------------------------------------------------------------------------
  // T4 — Mixed-channel cluster → sorted ['email', 'whatsapp']
  // ---------------------------------------------------------------------------
  await test('T4: mixed email+whatsapp cluster → channel_constraints: [email, whatsapp]', async () => {
    await cleanDb();
    // Clean the temp dir so T3's file doesn't bleed.
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });

    const INTENT = 'delivery_query';
    const REPLY = 'Delivery 5-7 working days mein hogi, tracking ID send karenge.';
    for (let i = 0; i < 3; i++) {
      await seedTrace({ channel: 'whatsapp', finalSent: REPLY, intent: INTENT });
    }
    for (let i = 0; i < 3; i++) {
      await seedTrace({ channel: 'email', finalSent: REPLY, intent: INTENT });
    }
    const result = await runKbPromotion();
    ok(result.promoted.length >= 1, `Expected at least 1 promotion, got ${result.promoted.length}`);
    const yamlPath = join(tempDir, `${INTENT}.yaml`);
    ok(existsSync(yamlPath), `Expected YAML at ${yamlPath}`);
    const parsed = parseYaml(readFileSync(yamlPath, 'utf-8'));
    const variant = parsed.variants.find((v) => v.promoted_uses >= 5);
    ok(variant, 'Expected to find a promoted variant');
    deepStrictEqual(variant.channel_constraints, ['email', 'whatsapp'], `Expected sorted ['email','whatsapp'], got ${JSON.stringify(variant.channel_constraints)}`);
  });

  // ---------------------------------------------------------------------------
  // T5 — Idempotency: re-run does not re-promote
  // ---------------------------------------------------------------------------
  await test('T5: re-run with same traces does not re-promote', async () => {
    // Reuse whatever is left from T4 in DB + temp dir.
    const result2 = await runKbPromotion();
    const newPromotions = result2.promoted;
    strictEqual(newPromotions.length, 0, `Expected 0 re-promotions, got ${newPromotions.length}`);
  });

} catch (err) {
  console.error('\nGroup 2 setup failed:', err.message);
  failed += 4; // T3, T4, T5, plus T6 already ran in group 1
} finally {
  // Reset test seam.
  _setLearnedDirForTest(null);
  // Clean temp dir.
  if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  if (mongod) await mongod.stop();
}

// ===========================================================================
// Summary
// ===========================================================================
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
