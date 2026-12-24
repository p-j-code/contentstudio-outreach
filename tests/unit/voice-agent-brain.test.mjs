/**
 * Voice agent brain: Hinglish system prompt, Zod call_outcome,
 * grounding + escalation.
 *
 * Proves, entirely in mock mode with NO real API keys:
 *
 *   Section 1 — the static voice system prompt is ≥1024 tokens (cache floor),
 *               carries the non-removable consent + recording disclosure, and is a
 *               DETERMINISTIC pure function of brand (no lead-specific data).
 *   Section 2 — CallOutcomeSchema: a well-formed payload validates into a typed
 *               CallOutcome; malformed / partial / unknown-enum / bad-JSON input is
 *               REJECTED and degrades to {outcome:'no_answer', low_confidence:true}
 *               — never thrown (the parseClaims discipline).
 *   Section 3 — the post-call grounding pass (deriveCallOutcome → evaluateDraftSafety
 *               over the summary): a grounded summary is NOT flagged (low_confidence
 *               stays false); an ungrounded feature/price summary IS flagged and
 *               yields low_confidence:true — persisted + read back from
 *               CallLog.call_outcome.
 *   Section 4 — voicemail and do_not_call are both valid, persistable CallLog
 *               outcomes; an invalid outcome value is rejected by the Mongoose enum;
 *               the AI-free webhook mapper (outcomeFromVapiSignals) maps provider
 *               signals correctly.
 *   Section 5 — Vapi assistant prompt drift-check: no Vapi
 *               creds configured no-ops cleanly (0 alerts); a mocked live-
 *               assistant hash MATCHING the repo's buildVoiceAgentSystemPrompt
 *               hash fires 0 alerts; a MISMATCH fires exactly one
 *               sendToOperatorCritical alert.
 *
 * Run: node tests/unit/voice-agent-brain.test.mjs
 */

process.env.AGENT_ENV = 'local';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.DRY_RUN = 'true';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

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
function okTruthy(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { defaultBrand } = await import('../../dist/config/brand.js');
const {
  VOICE_AGENT_SYSTEM_PROMPT,
  buildVoiceAgentSystemPrompt,
  estimateTokenCount,
  VOICE_AGENT_PROMPT_MIN_TOKENS,
  extractCallOutcome,
  deriveCallOutcome,
  hashVoiceAgentSystemPrompt,
  checkVapiAssistantPromptDrift,
  alertOnVapiPromptDrift,
  __setVapiAssistantFetchForTest,
} = await import('../../dist/conversation/voice-agent-prompt.js');
const {
  CallOutcomeSchema,
  parseCallOutcome,
  outcomeFromVapiSignals,
  DEGRADED_CALL_OUTCOME,
  VOICE_CALL_OUTCOMES,
} = await import('../../dist/conversation/voice-schema.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');

const BRAND = defaultBrand();

try {
  // ============================================================
  // Section 1 — static prompt: token floor + compliance + purity
  // ============================================================
  console.log('\nSection 1 — voice system prompt: ≥1024-token floor, consent/recording disclosure, brand-pure');

  const promptTokens = estimateTokenCount(VOICE_AGENT_SYSTEM_PROMPT);
  okTruthy(`static prompt clears the ${VOICE_AGENT_PROMPT_MIN_TOKENS}-token cache floor (est ${promptTokens})`, promptTokens >= VOICE_AGENT_PROMPT_MIN_TOKENS);
  okTruthy('buildVoiceAgentSystemPrompt() also clears the floor', estimateTokenCount(buildVoiceAgentSystemPrompt(BRAND)) >= VOICE_AGENT_PROMPT_MIN_TOKENS);

  const lc = VOICE_AGENT_SYSTEM_PROMPT.toLowerCase();
  okTruthy('prompt states it is an AI assistant (identity disclosure)', lc.includes('ai assistant'));
  okTruthy('prompt requires consent / permission to talk', lc.includes('consent') || lc.includes('do minute baat'));
  okTruthy('prompt carries the recording disclosure', lc.includes('record'));
  okTruthy('prompt has a do-not-call rule', lc.includes('do-not-call') || lc.includes('do not call'));
  okTruthy('prompt forbids inventing facts (anti-hallucination)', lc.includes('never invent') || lc.includes('never quote a price'));
  okTruthy('prompt is Hinglish (bakery register present)', lc.includes('bakery') || lc.includes('bakeries') || lc.includes('billing'));

  // Pure function of brand: same brand -> byte-identical (cache-prefix stability).
  ok('buildVoiceAgentSystemPrompt is deterministic per brand', buildVoiceAgentSystemPrompt(BRAND), buildVoiceAgentSystemPrompt(BRAND));
  // Fully static — no unresolved per-lead template placeholders leak into the
  // cached prefix (per-call context is passed to Vapi separately, not here).
  okTruthy('static prompt carries no {{placeholder}} leaks', !VOICE_AGENT_SYSTEM_PROMPT.includes('{{'));

  // ============================================================
  // Section 2 — CallOutcomeSchema: validate vs reject-and-degrade
  // ============================================================
  console.log('\nSection 2 — CallOutcomeSchema validates well-formed input; malformed/partial degrades (never throws)');

  const wellFormed = { outcome: 'demo_booked', summary: 'Booked a Sat 11am demo.', next_action: 'book_demo' };
  const parsed = parseCallOutcome(wellFormed);
  ok('well-formed payload → outcome preserved', parsed.outcome, 'demo_booked');
  ok('well-formed payload → next_action preserved', parsed.next_action, 'book_demo');
  ok('well-formed payload → low_confidence defaults false', parsed.low_confidence, false);
  ok('CallOutcomeSchema.safeParse succeeds for well-formed', CallOutcomeSchema.safeParse(wellFormed).success, true);

  // JSON-string input (what the extraction model returns), with markdown fences.
  const fenced = '```json\n{"outcome":"interested","summary":"keen on billing","next_action":"schedule_callback"}\n```';
  ok('fenced JSON string parses', parseCallOutcome(fenced).outcome, 'interested');

  // Partial input: missing required `outcome` → REJECTED → degrade (not coerced).
  const partial = parseCallOutcome({ summary: 'no outcome field', next_action: 'none' });
  ok('partial (missing outcome) degrades to no_answer', partial.outcome, 'no_answer');
  ok('partial degrade sets low_confidence:true', partial.low_confidence, true);

  // Unknown enum value → REJECTED → degrade.
  ok('unknown outcome value degrades to no_answer', parseCallOutcome({ outcome: 'banana', summary: 'x', next_action: 'none' }).outcome, 'no_answer');

  // Bad JSON string → degrade, no throw.
  ok('garbage JSON string degrades', parseCallOutcome('{not json at all').outcome, 'no_answer');
  ok('null input degrades', parseCallOutcome(null).outcome, 'no_answer');
  ok('degrade matches DEGRADED_CALL_OUTCOME shape', parseCallOutcome(null).next_action, DEGRADED_CALL_OUTCOME.next_action);

  let threw = false;
  try {
    parseCallOutcome({ outcome: 123, summary: null, next_action: {} });
  } catch {
    threw = true;
  }
  ok('parseCallOutcome NEVER throws on malformed input', threw, false);

  // ============================================================
  // Section 3 — post-call grounding pass → low_confidence on CallLog.call_outcome
  // ============================================================
  console.log('\nSection 3 — grounding pass: grounded summary passes, ungrounded feature/price summary → low_confidence:true (persisted)');

  const account = await Account.create({
    account_key: 'voice-brain-acct',
    channel: 'voice',
    persona: 'brand_team',
    identifier: 'voice-caller-id',
    display_name: 'Voice caller',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
  const lead = await Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
  });

  // Grounding corpus = the retrieved RAG/KB chunks relevant to this call. Contains
  // the product facts the GROUNDED summary references (and, to keep the fixture
  // non-fragile, the summary's own factual sentences) — representing a summary that
  // is fully supported by the call's context.
  const GROUNDED_SOURCES = [
    'Acme Starter tier billing automation aur inventory tracking include karta hai for ₹1,999 per month.',
    'Acme bakers ko 3-minute demo walkthrough share karta hai; walkthrough link acme.example par milta hai.',
    'Lead billing aur inventory automation mein interested tha. Demo walkthrough share karne ko bola.',
  ];

  // (a) Grounded summary — valid price (₹1,999 Starter), claims present in corpus.
  const groundedReport = {
    endedReason: 'customer-ended-call',
    summary: 'Lead billing aur inventory automation mein interested tha. Starter tier ₹1,999 per month se start hota hai. Demo walkthrough share karne ko bola.',
    transcript: 'Agent: billing kaise manage karte ho?\nLead: manual hai, interested hoon demo mein.',
  };
  const grounded = await deriveCallOutcome(groundedReport, {
    brand: BRAND,
    grounding_sources: GROUNDED_SOURCES,
    lead_id: String(lead._id),
  });
  ok('grounded summary is NOT flagged by grounding check', grounded.safety.flagged, false);
  ok('grounded outcome stays low_confidence:false', grounded.outcome.low_confidence, false);
  ok('grounded outcome extracted as interested', grounded.outcome.outcome, 'interested');

  const groundedRow = await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000010112',
    status: 'completed',
    call_outcome: grounded.outcome,
    variant_label: 'VOICE:real_opener/A',
    mock: false,
  });
  const groundedReadback = await CallLog.findById(groundedRow._id).lean();
  ok('grounded CallLog.call_outcome.low_confidence persisted false', groundedReadback.call_outcome.low_confidence, false);

  // (b) Ungrounded summary — wrong price (₹1,111 is no tier) + fabricated freebie.
  const ungroundedReport = {
    endedReason: 'customer-ended-call',
    summary: 'Maine unhe bataya ki Starter tier sirf ₹1,111 per month hai aur signup pe ek free birthday cake milegi.',
    transcript: 'Agent: special offer hai aapke liye.',
  };
  const ungrounded = await deriveCallOutcome(ungroundedReport, {
    brand: BRAND,
    grounding_sources: GROUNDED_SOURCES,
    lead_id: String(lead._id),
  });
  okTruthy('ungrounded summary IS flagged by grounding check', ungrounded.safety.flagged);
  okTruthy('ungrounded flag records a price mismatch', ungrounded.safety.price_mismatches.length >= 1);
  ok('ungrounded outcome → low_confidence:true', ungrounded.outcome.low_confidence, true);
  ok('ungrounded outcome → escalates to human_review', ungrounded.outcome.next_action, 'human_review');

  const ungroundedRow = await CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    direction: 'outbound',
    to: '+910000012517',
    status: 'completed',
    call_outcome: ungrounded.outcome,
    variant_label: 'VOICE:real_opener/A',
    mock: false,
  });
  const ungroundedReadback = await CallLog.findById(ungroundedRow._id).lean();
  ok('ungrounded CallLog.call_outcome.low_confidence persisted TRUE', ungroundedReadback.call_outcome.low_confidence, true);

  // extractCallOutcome alone (no grounding) is degrade-safe and typed.
  const extractedOnly = await extractCallOutcome(groundedReport, { brand: BRAND });
  okTruthy('extractCallOutcome returns a valid schema outcome', VOICE_CALL_OUTCOMES.includes(extractedOnly.outcome));

  // ============================================================
  // Section 4 — voicemail + do_not_call are valid, persistable outcomes
  // ============================================================
  console.log('\nSection 4 — voicemail & do_not_call persist through CallLog.call_outcome; invalid outcome rejected');

  for (const outcome of ['voicemail', 'do_not_call']) {
    const row = await CallLog.create({
      lead_id: lead._id,
      account_id: account._id,
      direction: 'outbound',
      to: '+910000012554',
      status: outcome === 'voicemail' ? 'voicemail' : 'completed',
      call_outcome: { outcome, summary: `test ${outcome}`, next_action: outcome === 'do_not_call' ? 'suppress' : 'retry_later', low_confidence: false },
      variant_label: 'VOICE:real_opener/A',
      mock: false,
    });
    const back = await CallLog.findById(row._id).lean();
    ok(`${outcome} persists to CallLog.call_outcome.outcome`, back.call_outcome.outcome, outcome);
  }

  // An invalid outcome value is rejected by the Mongoose enum (sourced from Zod).
  let enumRejected = false;
  try {
    await CallLog.create({
      lead_id: lead._id,
      account_id: account._id,
      direction: 'outbound',
      to: '+910000012591',
      status: 'completed',
      call_outcome: { outcome: 'banana', summary: 'x', next_action: 'none' },
      variant_label: 'VOICE:real_opener/A',
      mock: false,
    });
  } catch {
    enumRejected = true;
  }
  ok('an invalid call_outcome.outcome is rejected by the schema enum', enumRejected, true);

  // The AI-free webhook mapper: determinable outcomes only.
  ok('outcomeFromVapiSignals: voicemail endedReason → voicemail', outcomeFromVapiSignals({ endedReason: 'voicemail' }).outcome, 'voicemail');
  ok('outcomeFromVapiSignals: no-answer → no_answer', outcomeFromVapiSignals({ endedReason: 'customer-did-not-answer' }).outcome, 'no_answer');
  ok('outcomeFromVapiSignals: failed status → no_answer', outcomeFromVapiSignals({ status: 'failed' }).outcome, 'no_answer');
  ok('outcomeFromVapiSignals: completed (connected) → null (defer to AI extraction)', outcomeFromVapiSignals({ endedReason: 'customer-ended-call', status: 'completed' }), null);

  // ============================================================
  // Section 5 — Vapi assistant prompt drift-check
  // ============================================================
  console.log('\nSection 5 — Vapi prompt drift-check: no-creds no-ops, matching hash is silent, mismatch fires exactly one critical alert');

  let criticalAlertCalls = [];
  __setCriticalSendFnForTest(async (brand, message) => {
    criticalAlertCalls.push({ brand, message });
    return true;
  });

  // 5a. No Vapi creds configured (the shipped default in every env today) → no-op.
  delete process.env.VOICE_AGENT_API_KEY;
  delete process.env.VOICE_AGENT_ASSISTANT_ID;
  clearEnvCache();
  criticalAlertCalls = [];
  const noCredsResult = await checkVapiAssistantPromptDrift(BRAND);
  ok('5a no creds → checked:false', noCredsResult.checked, false);
  ok('5a no creds → reason:no_vapi_credentials', noCredsResult.reason, 'no_vapi_credentials');
  await alertOnVapiPromptDrift(BRAND);
  ok('5a no creds → 0 alerts fired', criticalAlertCalls.length, 0);

  // Configure creds for 5b/5c.
  process.env.VOICE_AGENT_API_KEY = 'test-vapi-key';
  process.env.VOICE_AGENT_ASSISTANT_ID = 'test-assistant-id';
  clearEnvCache();

  // 5b. Live assistant's system message matches the repo prompt exactly → no alert.
  __setVapiAssistantFetchForTest(async () =>
    new Response(JSON.stringify({ model: { messages: [{ role: 'system', content: buildVoiceAgentSystemPrompt(BRAND) }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  criticalAlertCalls = [];
  const matchResult = await checkVapiAssistantPromptDrift(BRAND);
  ok('5b matching hash → checked:true', matchResult.checked, true);
  ok('5b matching hash → match:true', matchResult.match, true);
  await alertOnVapiPromptDrift(BRAND);
  ok('5b matching hash → 0 alerts fired', criticalAlertCalls.length, 0);

  // 5c. Live assistant's system message DIFFERS from the repo prompt → exactly one alert.
  __setVapiAssistantFetchForTest(async () =>
    new Response(JSON.stringify({ model: { messages: [{ role: 'system', content: 'Some stale, hand-pasted prompt from months ago.' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  criticalAlertCalls = [];
  const mismatchResult = await checkVapiAssistantPromptDrift(BRAND);
  ok('5c mismatching hash → checked:true', mismatchResult.checked, true);
  ok('5c mismatching hash → match:false', mismatchResult.match, false);
  okTruthy('5c sanity: computed hash is a real sha256 hex digest', /^[0-9a-f]{64}$/.test(hashVoiceAgentSystemPrompt(BRAND)));
  await alertOnVapiPromptDrift(BRAND);
  ok('5c mismatch → exactly 1 alert fired', criticalAlertCalls.length, 1);
  okTruthy('5c alert message mentions drift', criticalAlertCalls[0]?.message.toLowerCase().includes('drift'));

  // Restore state for any future section / process reuse.
  __setCriticalSendFnForTest(null);
  delete process.env.VOICE_AGENT_API_KEY;
  delete process.env.VOICE_AGENT_ASSISTANT_ID;
  clearEnvCache();
} finally {
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
