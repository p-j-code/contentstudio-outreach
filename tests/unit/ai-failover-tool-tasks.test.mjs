/**
 * tests/unit/ai-failover-tool-tasks.test.mjs 
 *
 * AI safety + three adjacent correctness bugs in ai-client.ts:
 *
 *   1. callOpenAI()/callGoogle() silently ignore `opts.tools` — a fallback to
 *      either for a tool-using task (planner, proposal_generation,
 *      post_mortem_generation, any future voice-tool task) would "succeed" with
 *      plain text that never made the structured tool call the caller needed.
 *      Fix: TOOL_REQUIRING_TASKS / isToolRequiringCall() gate the fallback chain
 *      out entirely for these tasks — an Anthropic failure fails FAST, alerts the
 *      operator once per (brand, task) breaker window (not once per call), and
 *      leaves the conversation unanswered for the caller's existing catch/retry
 *      path to park (orchestrator.ts's handleInbound already escalates+returns on
 *      ANY planner throw with no draft created — untouched by this phase; proven
 *      here at the ai-client.ts boundary by asserting the ORIGINAL error
 *      propagates unmodified, which is what makes that existing path a safe park).
 *   2. `force_provider` paired a FORCED provider with the model resolveProvider
 *      picked for the task's naturally-CONFIGURED provider — an invalid id for
 *      the forced provider whenever the two differ.
 *   3. The fallback-chain/fallback-models read was NOT brand-scoped (unlike the
 *      primary provider pick), so a brand overlay's `ai.fallback_models` had no
 *      effect once the primary provider failed.
 *   4. grounding-check's Haiku claim-extraction cost (evaluateDraftSafety's
 *      `ai_cost_inr`) was computed correctly but then discarded — never joined
 *      into the draft's persisted `Message.ai_cost_inr` — silently undercounting
 *      every AI-draft's true cost in every downstream rollup keyed off that field.
 *
 * Sections:
 *   TC1 — Tool-requiring task (planner): Anthropic failure does NOT invoke
 *         callOpenAI/callGoogle, produces zero additional billed AI calls, the
 *         original error propagates unmodified, and sendToOperatorCritical fires
 *         exactly once across two failures inside the same breaker window.
 *   TC2 — force_provider resolves a model id valid for the FORCED provider.
 *   TC3 — A brand-overlaid ai.fallback_models entry is honored on the
 *         fallback-SELECTION path (not just the primary-provider pick).
 *   TC4 — grounding-check's AI cost joins the draft's Message.ai_cost_inr
 *         end-to-end (no silent drop), with no double count.
 *
 * Run: tsc && node tests/unit/ai-failover-tool-tasks.test.mjs
 */

import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/test-h8';
process.env.MONGODB_DB_NAME ||= 'test-h8';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
// Dummy provider keys — never used for a real network call in this test. Each
// provider SDK's request method is monkeypatched below before any 'live'-mode
// call happens; these only need to be truthy so getAnthropic()/getOpenAI()
// (ai-client.ts) construct their client instead of throwing "not set".
process.env.ANTHROPIC_API_KEY ||= 'sk-ant-test-dummy';
process.env.OPENAI_API_KEY ||= 'sk-test-dummy';
process.env.GOOGLE_AI_API_KEY ||= 'test-dummy';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { aiClient } = await import('../../dist/conversation/ai-client.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { handleInbound } = await import('../../dist/conversation/orchestrator.js');
const { storeFollowups } = await import('../../dist/conversation/followup-cache.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');

const BRAND = defaultBrand();

// Critical-alert spy (mirrors tests/unit/warm-transfer-alert.test.mjs's pattern).
const critical = { calls: [] };
__setCriticalSendFnForTest(async (brand, message) => {
  critical.calls.push({ brand, message });
  return true;
});

// ═══════════════════════════════════════════════════════════════════════════
// TC4 — grounding-check's AI cost joins the draft's Message.ai_cost_inr
// (run FIRST, in mock mode — mirrors test-h6's end-to-end cache-hit pattern)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC4 — grounding-check AI cost is attributed to the draft ai_cost_inr (mock mode)');

await Account.create({
  account_key: 'wa-h8',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: 'phone-h8-001',
  display_name: 'Test WA',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

const FROM = '+910000010963';
const lead = await Lead.create({
  source: 'manual',
  brand: BRAND,
  business_name: 'Test Bakers',
  pipeline_stage: 'engaged',
  deal_weight: 20,
  channels: { whatsapp: { number: FROM, opted_in: true } },
});
const leadId = String(lead._id);

// followup-cache hit → source:'ai' draft with ai_cost_inr:0 pre-grounding (see
// orchestrator.ts's Layer-2 branch) — any grounding cost showing up on the
// persisted draft can ONLY have come from evaluateDraftSafety's join.
const CACHED_Q = 'zzqx h8 frobnicator alpha beta gamma';
storeFollowups(
  leadId,
  'whatsapp',
  'engaged',
  [
    {
      q: CACHED_Q,
      intent: 'objection_price',
      prepared_answer: 'Our pricing starts at just Rs 49,999 per year for the full platform.',
      confidence: 0.9,
    },
  ],
  BRAND,
);

await handleInbound({
  from: FROM,
  body: CACHED_Q,
  channel: 'whatsapp',
  account_id: '',
  receiving_id: 'phone-h8-001',
  provider_message_id: 'wamid.H8_001',
  raw: {},
  received_at: new Date(),
});

// mockGroundingExtractionOutput's fixed mock cost (1600 in @ $0.25/M, 150 out @
// $1.25/M, ×₹84) — the exact ₹ figure evaluateDraftSafety's extractClaims()
// returns for ANY source:'ai' body in mock mode.
const EXPECTED_GROUNDING_COST_INR = ((1600 / 1_000_000) * 0.25 + (150 / 1_000_000) * 1.25) * 84;

await test('cache-hit draft ai_cost_inr equals 0 (draft cost) + grounding extraction cost, not 0', async () => {
  const draft = await Message.findOne({ lead_id: lead._id, direction: 'outbound' });
  assert.ok(draft, 'draft must exist');
  assert.ok(draft.ai_cost_inr > 0, `expected a nonzero joined cost, got ${draft.ai_cost_inr}`);
  assert.ok(
    Math.abs(draft.ai_cost_inr - EXPECTED_GROUNDING_COST_INR) < 0.001,
    `expected ai_cost_inr ≈ ₹${EXPECTED_GROUNDING_COST_INR.toFixed(4)} (grounding cost only, draft cost was 0), got ${draft.ai_cost_inr}`,
  );
});

await test('exactly one outbound draft exists (no double-count against a second draft)', async () => {
  const c = await Message.countDocuments({ lead_id: lead._id, direction: 'outbound' });
  assert.equal(c, 1, `expected exactly one outbound draft, got ${c}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// Flip to LIVE mode for TC1/TC3 — monkeypatch the three provider SDKs'
// request methods on their shared prototypes (affects every instance
// ai-client.ts constructs internally, since it's the same cached SDK module).
// No real network call is ever made in this file.
// ═══════════════════════════════════════════════════════════════════════════
process.env.AI_PROVIDER_MODE = 'live';
clearEnvCache();

const { default: Anthropic } = await import('@anthropic-ai/sdk');
const { OpenAI } = await import('openai');
const { GoogleGenerativeAI } = await import('@google/generative-ai');

const spies = { anthropic: 0, openai: 0, google: 0 };
let openaiMode = 'tripwire'; // 'tripwire' throws if ever called; 'capture' records + succeeds
let googleMode = 'tripwire';
let capturedOpenaiModel = null;

Object.getPrototypeOf(new Anthropic({ apiKey: 'x' }).messages).create = async function (args) {
  spies.anthropic++;
  throw new Error(`h8-anthropic-forced-failure:${args.model}`);
};
Object.getPrototypeOf(new OpenAI({ apiKey: 'x' }).chat.completions).create = async function (args) {
  spies.openai++;
  if (openaiMode === 'tripwire') {
    throw new Error('TRIPWIRE: callOpenAI must never be invoked for a tool-requiring task');
  }
  capturedOpenaiModel = args.model;
  return {
    choices: [{ message: { content: 'ok from openai fallback' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
};
Object.getPrototypeOf(new GoogleGenerativeAI('x').getGenerativeModel({ model: 'gemini-2.5-flash' })).generateContent =
  async function () {
    spies.google++;
    if (googleMode === 'tripwire') {
      throw new Error('TRIPWIRE: callGoogle must never be invoked for a tool-requiring task');
    }
    return { response: { text: () => 'ok from google fallback', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } } };
  };

// ═══════════════════════════════════════════════════════════════════════════
// TC1 — tool-requiring task (planner) fails fast on Anthropic failure
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC1 — planner (tool-requiring) fails fast: no fallback, breaker-windowed alert');

critical.calls.length = 0;
spies.anthropic = 0;
spies.openai = 0;
spies.google = 0;

await test('first planner failure: rejects with the ORIGINAL Anthropic error (not a fallback error)', async () => {
  await assert.rejects(
    () =>
      aiClient().call({
        task: 'planner',
        brand: BRAND,
        system: 'sys',
        user: 'h8-tc1-call-1',
        tools: [{ name: 'x', description: 'x', input_schema: {} }],
      }),
    (err) => {
      assert.ok(
        err.message.startsWith('h8-anthropic-forced-failure:'),
        `expected the raw Anthropic error to propagate unmodified, got: ${err.message}`,
      );
      return true;
    },
  );
});

await test('callOpenAI/callGoogle were NEVER invoked (fallback chain skipped entirely)', () => {
  assert.equal(spies.openai, 0, `expected 0 OpenAI calls, got ${spies.openai}`);
  assert.equal(spies.google, 0, `expected 0 Google calls, got ${spies.google}`);
  assert.equal(spies.anthropic, 1, `expected exactly 1 Anthropic attempt, got ${spies.anthropic}`);
});

await test('sendToOperatorCritical fired exactly once after the first failure', () => {
  assert.equal(critical.calls.length, 1, `expected exactly 1 critical alert, got ${critical.calls.length}`);
  assert.ok(critical.calls[0].message.includes('planner'), 'alert names the failed task');
});

await test('second planner failure inside the SAME breaker window: zero additional billed calls, no re-alert', async () => {
  await assert.rejects(() =>
    aiClient().call({
      task: 'planner',
      brand: BRAND,
      system: 'sys',
      user: 'h8-tc1-call-2',
      tools: [{ name: 'x', description: 'x', input_schema: {} }],
    }),
  );
  assert.equal(spies.anthropic, 2, `expected 2 total Anthropic attempts (one per call), got ${spies.anthropic}`);
  assert.equal(spies.openai, 0, 'still zero OpenAI calls');
  assert.equal(spies.google, 0, 'still zero Google calls');
  assert.equal(critical.calls.length, 1, 'a second failure in the same breaker window must NOT re-alert');
});

await test('a DIFFERENT tool-requiring task (post_mortem_generation) is ALSO gated (registry covers >1 task)', async () => {
  spies.openai = 0;
  spies.google = 0;
  await assert.rejects(() =>
    aiClient().call({
      task: 'post_mortem_generation',
      brand: BRAND,
      system: 'sys',
      user: 'h8-tc1-post-mortem',
      tools: [{ name: 'y', description: 'y', input_schema: {} }],
    }),
  );
  assert.equal(spies.openai, 0, 'post_mortem_generation must not fall back to OpenAI either');
  assert.equal(spies.google, 0, 'post_mortem_generation must not fall back to Google either');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC2 — force_provider resolves a model valid for the FORCED provider
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC2 — force_provider maps to a model valid for the FORCED provider');

await test("force_provider='openai' on a claude-natural task uses ai.fallback_models.openai, NOT the claude model id", () => {
  const resolved = aiClient().__resolveProviderForTest('planner', 'openai', BRAND);
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.model, 'gpt-4o-mini', `expected the openai fallback model id, got '${resolved.model}'`);
  assert.ok(!resolved.model.startsWith('claude-'), 'must never pair openai with a claude-* model id');
});

await test("force_provider='google' on a claude-natural task uses ai.fallback_models.google", () => {
  const resolved = aiClient().__resolveProviderForTest('planner', 'google', BRAND);
  assert.equal(resolved.provider, 'google');
  assert.equal(resolved.model, 'gemini-2.5-flash', `expected the google fallback model id, got '${resolved.model}'`);
});

await test("force_provider matching the NATURAL provider is a no-op (regression guard)", () => {
  const resolved = aiClient().__resolveProviderForTest('planner', 'anthropic', BRAND);
  assert.equal(resolved.provider, 'anthropic');
  assert.equal(resolved.model, 'claude-sonnet-4-5-20250929');
});

// ═══════════════════════════════════════════════════════════════════════════
// TC3 — brand-overlaid ai.fallback_models is honored on the fallback-selection
// path, not just the primary-provider pick
// ═══════════════════════════════════════════════════════════════════════════
console.log('\nTC3 — brand-overlaid ai.fallback_models applies on the FALLBACK path');

const BRAND_OVERLAY = 'h8-brand-overlay';
config().__setBrandOverlayForTest(BRAND_OVERLAY, {
  agent: { ai: { fallback_models: { openai: 'gpt-h8-overlay-marker' } } },
});

openaiMode = 'capture';

await test('default brand (no overlay): fallback to openai uses the BASE ai.fallback_models.openai', async () => {
  capturedOpenaiModel = null;
  const res = await aiClient().call({
    task: 'intent_classification', // NOT tool-requiring — fallback chain runs normally
    brand: BRAND,
    system: 'sys',
    user: 'h8-tc3-base',
  });
  assert.equal(res.provider, 'openai', 'primary (anthropic) failed, fallback to openai must have succeeded');
  assert.equal(capturedOpenaiModel, 'gpt-4o-mini', `expected base fallback model, got '${capturedOpenaiModel}'`);
  assert.equal(res.model, 'gpt-4o-mini');
});

await test('brand-overlaid fallback_models.openai is honored on the SAME failure path', async () => {
  capturedOpenaiModel = null;
  const res = await aiClient().call({
    task: 'intent_classification',
    brand: BRAND_OVERLAY,
    system: 'sys',
    user: 'h8-tc3-overlay',
  });
  assert.equal(res.provider, 'openai');
  assert.equal(
    capturedOpenaiModel,
    'gpt-h8-overlay-marker',
    `expected the BRAND-OVERLAID fallback model, got '${capturedOpenaiModel}' — proves the fallback-selection path reads config().forBrand(), not the base config`,
  );
  assert.equal(res.model, 'gpt-h8-overlay-marker');
});

// ── Teardown ─────────────────────────────────────────────────────────────────
openaiMode = 'tripwire';
googleMode = 'tripwire';
process.env.AI_PROVIDER_MODE = 'mock';
clearEnvCache();
await stopTestMongo();

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
