/**
 * Mock AI provider for local testing.
 *
 * When AI_PROVIDER_MODE=mock is set in .env, ai-client.ts routes calls
 * here instead of hitting real APIs. Returns realistic-shaped responses
 * so you can validate the entire pipeline (orchestrator → KB → planner
 * → cache → approval card) without spending a paisa.
 *
 * Mock outputs are deterministic-ish: same input → same output, but
 * varied enough to exercise different code paths (high confidence,
 * low confidence, risk flags, etc.)
 */

import type { AiCallOptions, AiCallResult } from './ai-client.js';
import { createLogger } from '../utils/logger.js';
import { runPriceGuard } from './price-guard.js';

const log = createLogger('ai-client:mock');

export function mockCall(opts: AiCallOptions): AiCallResult {
  log.info({ task: opts.task, lead_id: opts.lead_id }, 'Mock AI call');

  // Branch on task — different mock outputs per use case
  switch (opts.task) {
    case 'planner':
      return mockPlannerOutput(opts);
    case 'intent_classification':
      return mockClassificationOutput(opts);
    case 'sentiment':
      return mockSentimentOutput(opts);
    case 'self_criticism':
      return mockSelfCriticismOutput();
    case 'grounding_extraction':
      return mockGroundingExtractionOutput(opts);
    case 'copy_quality_judge':
      return mockCopyQualityJudgeOutput(opts);
    case 'opener_generation':
      return mockOpenerGenerationOutput(opts);
    case 'voice_outcome_extraction':
      return mockVoiceOutcomeExtractionOutput(opts);
    case 'voice_transcript_judge':
      return mockVoiceTranscriptJudgeOutput(opts);
    case 'proposal_generation':
      return mockProposalGenerationOutput(opts);
    case 'expansion_nudge_draft':
      return mockExpansionNudgeDraftOutput(opts);
    case 'post_mortem_generation':
      return mockPostMortemGenerationOutput(opts);
    case 'llm_signal_extraction':
      return mockLlmSignalExtractionOutput(opts);
    case 'enrichment_summary':
      return mockEnrichmentSummaryOutput(opts);
    case 'draft_regeneration':
      return mockDraftRegenerationOutput(opts);
    default:
      return mockGenericTextOutput(opts);
  }
}

/**
 * the canonical top-level `intent` values the real
 * planner is instructed to pick from (mirrors planner.ts's "Intent taxonomy"
 * system-prompt section verbatim). The mock previously emitted 'cold_followup'
 * and 'objection_cost' — neither is in this set (the real values are
 * 'follow_up' and 'objection_price') — and had NO variant that could produce
 * 'opt_out', making the opt-out suppression path (orchestrator.ts's
 * createDraftAndRoute — `if (r.intent === 'opt_out')`) untestable in mock mode.
 * Kept manually in sync with planner.ts; not imported from there because that
 * list lives only inside the system-prompt string, not as a code value.
 */
export const CANONICAL_PLANNER_INTENTS = [
  'greeting',
  'pricing_question',
  'demo_request',
  'objection_price',
  'objection_trust',
  'objection_timing',
  'objection_feature',
  'competitor_compare',
  'feature_question',
  'support_request',
  'referral',
  'opt_out',
  'follow_up',
  'confused',
  'positive_signal',
] as const;

function mockPlannerOutput(opts: AiCallOptions): AiCallResult {
  // Pick a mock variant deterministically from input length
  const variants = ['interested_pricing', 'wants_demo', 'follow_up', 'objection_price', 'opt_out'];
  const variant = variants[opts.user.length % variants.length] ?? variants[0]!;

  let plannedOutput;
  switch (variant) {
    case 'interested_pricing':
      plannedOutput = {
        reply: 'Hamare 4 plans hain: Starter ₹1,999, Growth ₹3,999, Scale ₹7,999, ya Enterprise custom. Aapki bakery ka size bataiye, sahi plan bata dunga.',
        intent: 'pricing_question',
        confidence: 0.92,
        lead_state_update: {
          deal_weight_delta: 8,
          new_pipeline_stage: 'engaged',
          detected_pains: ['pricing_curious'],
          detected_signals_positive: ['active_engagement'],
          detected_signals_negative: [],
        },
        predicted_next_questions: [
          { q: 'Purana data import hoga?', intent: 'data_migration', prepared_answer: 'Haan. Customers aur items ki CSV file bhej dijiye, hum import kar denge.', confidence: 0.80 },
          { q: 'Demo dikhao', intent: 'demo_request', prepared_answer: 'Chhota walkthrough yahan hai: acme.example/quick-demo. Live demo ke liye Sat 11am ya Sun 3pm IST theek rahega?', confidence: 0.85 },
          { q: 'GST invoice milega?', intent: 'first_invoice_question', prepared_answer: 'Main invoice ki details team se confirm karke bata dunga.', confidence: 0.70 },
        ],
        risk_flags: ['asks_pricing'],
        approval_load_inputs: { legal_risk: 0, financial_risk: 1, brand_risk: 0, hallucination_risk: 0 },
        claims: [
          'Starter tier costs ₹1,999/mo',
          'Growth tier costs ₹3,999/mo',
          'Scale tier costs ₹7,999/mo',
          'Enterprise tier is custom-priced',
        ],
      };
      break;

    case 'wants_demo':
      plannedOutput = {
        reply: 'Zaroor! Chhota walkthrough yahan hai: acme.example/quick-demo. Live demo ke liye do slots hain (IST): Sat 11am, Sun 3pm. Kaunsa theek rahega?',
        intent: 'demo_request',
        confidence: 0.95,
        lead_state_update: {
          deal_weight_delta: 15,
          new_pipeline_stage: 'demo_booked',
          detected_pains: ['wants_demo'],
          detected_signals_positive: ['high_intent'],
          detected_signals_negative: [],
        },
        predicted_next_questions: [
          { q: 'Sat 11am works', intent: 'meeting_confirmation', prepared_answer: 'Done! Sat 11am IST confirm hai. Calendar invite bhej raha hu.', confidence: 0.90 },
          { q: 'Pricing kya hai pehle bata do', intent: 'pricing_question', prepared_answer: '4 plans hain: Starter ₹1,999, Growth ₹3,999, Scale ₹7,999, Enterprise custom.', confidence: 0.75 },
          { q: 'Aap kaha located ho', intent: 'location_question', prepared_answer: 'Main yeh team se confirm karke bata dunga. Demo online ho sakta hai.', confidence: 0.65 },
        ],
        risk_flags: [],
        approval_load_inputs: { legal_risk: 0, financial_risk: 0, brand_risk: 0, hallucination_risk: 0 },
        claims: ['A self-guided demo is available at acme.example/quick-demo'],
        proposed_slots: [
          { label: 'Sat 11am IST', slot_type: 'online' },
          { label: 'Sun 3pm IST', slot_type: 'online' },
        ],
      };
      break;

    case 'objection_price':
      plannedOutput = {
        reply: 'Samajh aata hai. Starter tier ₹1,999/mo hai, jisme billing aur inventory hain. 14 din ka free trial bhi hai. Kya aap trial dekhna chahenge?',
        intent: 'objection_price',
        confidence: 0.88,
        lead_state_update: {
          deal_weight_delta: -3,
          new_pipeline_stage: 'engaged',
          detected_pains: ['budget_sensitive'],
          detected_signals_positive: ['engaged_in_discussion'],
          detected_signals_negative: ['price_concern'],
        },
        predicted_next_questions: [
          { q: 'Trial free hai kya', intent: 'pricing_question', prepared_answer: 'Haan, 14 din ka free trial hai. Card ki zaroorat nahi hai.', confidence: 0.85 },
          { q: 'Cheaper plan nahi hai', intent: 'pricing_question', prepared_answer: 'Starter tier ₹1,999/mo sabse chhota plan hai.', confidence: 0.75 },
          { q: 'LedgerPro se kya alag hai', intent: 'competitor_comparison', prepared_answer: 'LedgerPro accounting ke liye hai. Acme billing, stock aur custom orders ke liye hai. Dono saath chal sakte hain.', confidence: 0.70 },
        ],
        risk_flags: ['budget_concern_expressed', 'asks_pricing'],
        approval_load_inputs: { legal_risk: 0, financial_risk: 1, brand_risk: 0, hallucination_risk: 0 },
        claims: ['Starter tier costs ₹1,999/mo', '14-day free trial is available with no card required upfront'],
      };
      break;

    case 'opt_out':
      // deterministic mock for the opt_out intent (previously unreachable
      // in mock mode — no variant produced it). orchestrator.ts's
      // createDraftAndRoute intercepts intent==='opt_out' BEFORE this reply is
      // ever sent (persistOptOutSuppression + no draft created), so `reply`
      // here only needs to be well-formed, not actually dispatched.
      plannedOutput = {
        reply: 'Theek hai, aage se message nahi karenge. Dhanyavaad!',
        intent: 'opt_out',
        confidence: 0.93,
        lead_state_update: {
          deal_weight_delta: 0,
          detected_pains: [],
          detected_signals_positive: [],
          detected_signals_negative: ['opted_out'],
        },
        predicted_next_questions: [],
        risk_flags: ['opt_out_requested'],
        approval_load_inputs: { legal_risk: 1, financial_risk: 0, brand_risk: 0, hallucination_risk: 0 },
        claims: [],
      };
      break;

    default: // follow_up
      plannedOutput = {
        reply: 'Hi! Maine kuch din pehle Acme ke baare mein message kiya tha. Aap billing aur inventory abhi kaise manage karte hain?',
        intent: 'follow_up',
        confidence: 0.78,
        lead_state_update: {
          deal_weight_delta: 2,
          new_pipeline_stage: 'touched',
          detected_pains: [],
          detected_signals_positive: [],
          detected_signals_negative: [],
        },
        predicted_next_questions: [
          { q: 'Manual karte hain', intent: 'pain_disclosure', prepared_answer: 'Samajh gaya. Billing, stock aur custom orders me se kis kaam me sabse zyada samay lagta hai?', confidence: 0.70 },
          { q: 'LedgerPro use karte hain', intent: 'existing_software', prepared_answer: 'LedgerPro accounting ke liye accha hai. Acme uske saath stock aur custom orders ka record rakh sakta hai.', confidence: 0.80 },
          { q: 'Demo dikhao', intent: 'demo_request', prepared_answer: 'Bilkul! Chhota video: acme.example/quick-demo. Live demo chahiye toh slot bata dunga.', confidence: 0.75 },
        ],
        risk_flags: [],
        approval_load_inputs: { legal_risk: 0, financial_risk: 0, brand_risk: 0, hallucination_risk: 1 },
        // A follow-up is just a question — no factual claims asserted.
        claims: [],
      };
  }

  // Realistic mock cost: input=1500 @ $3/M, output=400 @ $15/M, × ₹84 ≈ ₹0.88 per planner call.
  const mockPlannerCostInr = ((1500 / 1_000_000) * 3 + (400 / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    tool_uses: [{ name: 'plan_conversation_turn', input: plannedOutput as unknown as Record<string, unknown> }],
    input_tokens: 1500,
    output_tokens: 400,
    cost_inr: mockPlannerCostInr,
    latency_ms: 50 + Math.floor(Math.random() * 100),
  };
}

function mockClassificationOutput(opts: AiCallOptions): AiCallResult {
  // Trivial keyword-based mock classification
  const body = opts.user.toLowerCase();
  let intent = 'unknown';
  let confidence = 0.5;

  if (body.includes('price') || body.includes('kitne') || body.includes('cost')) {
    intent = 'pricing_question';
    confidence = 0.92;
  } else if (body.includes('demo') || body.includes('dikha')) {
    intent = 'demo_request';
    confidence = 0.90;
  } else if (body.includes('cancel') || body.includes('band')) {
    intent = 'cancel_my_account';
    confidence = 0.88;
  } else if (body.includes('import') || body.includes('migrate')) {
    intent = 'data_migration';
    confidence = 0.85;
  }

  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({ intent, confidence }),
    input_tokens: 200,
    output_tokens: 30,
    cost_inr: 0,
    latency_ms: 30,
  };
}

/**
 * deterministic mock for the 'sentiment' task.
 *
 * The real Haiku call returns `{"label": ..., "confidence": ..., "reason": ...}`
 * (sentiment-classifier.ts's parseSentimentJson reads exactly those keys). This
 * previously returned `{sentiment, score, language}` — a shape parseSentimentJson
 * can't read at all, so `o.label` was always undefined and every mock-mode
 * sentiment call silently degraded to the 'neutral'/0.3/'parse_failed' fallback
 * regardless of what the lead actually said. Keyword-scans the inbound body
 * (passed as `opts.user`, capped/trimmed the same way classifySentiment does)
 * against the SAME category examples the real system prompt lists, so the same
 * input always produces the same, correctly-shaped label.
 */
function mockSentimentOutput(opts: AiCallOptions): AiCallResult {
  const text = (opts.user ?? '').toLowerCase();
  let label: 'positive' | 'neutral' | 'negative' | 'confused' = 'neutral';
  let confidence = 0.6;
  let reason = 'no strong signal — default neutral';

  if (/\b(matlab|samajh nahi|confus|kya matlab|didn.?t understand)\b/.test(text)) {
    label = 'confused';
    confidence = 0.82;
    reason = 'asking what was meant';
  } else if (/\b(nahi nahi|not interested|abhi nahi|band karo|cancel|stop|mat karo)\b/.test(text)) {
    label = 'negative';
    confidence = 0.88;
    reason = 'dismissive / objection language';
  } else if (/\b(haan|badhiya|interested|batao|chahiye|sounds good|great|yes|dekhte hain achha)\b/.test(text)) {
    label = 'positive';
    confidence = 0.9;
    reason = 'agreeable / buy-intent language';
  }

  return {
    provider: 'google',
    model: 'mock-gemini-flash',
    text: JSON.stringify({ label, confidence, reason }),
    input_tokens: 100,
    output_tokens: 20,
    cost_inr: 0,
    latency_ms: 20,
  };
}

function mockSelfCriticismOutput(): AiCallResult {
  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({
      hallucinations_detected: false,
      unsupported_claims: [],
      off_brand: false,
      mentions_competitor: false,
      recommendation: 'safe_to_send',
    }),
    input_tokens: 300,
    output_tokens: 50,
    cost_inr: 0,
    latency_ms: 40,
  };
}

/**
 * deterministic mock for the grounding-check claim-extraction call.
 *
 * A real Haiku call reads the draft body and returns the distinct factual claims
 * it asserts. The mock reproduces that shape deterministically: it splits the
 * draft body (passed verbatim as `opts.user`) into clauses and returns each
 * assertion-like clause as a claim. Grounding cross-check (grounding-check.ts,
 * pure TS) then decides which are unsupported — the mock never makes that call,
 * so the same input always yields the same claims regardless of environment.
 *
 * Cost is modelled on real Haiku rates (~₹0.05/draft) so /cost + the ~₹0.05
 * acceptance target hold in mock mode.
 */
function mockGroundingExtractionOutput(opts: AiCallOptions): AiCallResult {
  const body = opts.user ?? '';
  const claims = body
    .split(/(?<=[.!?।])\s+|\n+/) // clause boundaries incl. Devanagari danda
    .map((s) => s.replace(/[.!?।]+\s*$/, '').trim())
    .filter((s) => s.length > 0 && !s.endsWith('?') && s.split(/\s+/).length >= 3);

  // Realistic Haiku cost: input≈1600 @ $0.25/M, output≈150 @ $1.25/M, ×₹84 ≈ ₹0.05.
  const inputTokens = 1600;
  const outputTokens = 150;
  const mockCostInr = ((inputTokens / 1_000_000) * 0.25 + (outputTokens / 1_000_000) * 1.25) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({ claims }),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 35,
  };
}

/**
 * deterministic mock for the LLM-as-judge copy-quality scorer.
 *
 * A real Haiku judge reads a generated draft and rates it 0-100 on four axes:
 * grounded, on-voice, no-oversell, correct-price. The mock reproduces that SHAPE
 * deterministically by keying off the two textual defects a real judge reliably
 * catches — a wrong ₹ price (via the SAME price-guard the reply path runs) and
 * salesy overselling (hype/superlative markers a founder-voice draft never uses) —
 * plus a light on-voice check (no SHOUTING). Same draft → identical scores, no key,
 * no network. This is what makes `npm run eval`'s copy-quality half reproducible and
 * lets a deliberately bad KB variant drop the aggregate on every run.
 *
 * The draft under judgement is passed verbatim as `opts.user` (mirrors the
 * grounding_extraction mock convention). Cost is modelled on real Haiku rates
 * (~₹0.05/judge) so /cost stays realistic in mock mode.
 */
function mockCopyQualityJudgeOutput(opts: AiCallOptions): AiCallResult {
  const draft = opts.user ?? '';

  // correct_price — price-guard is the deterministic oracle (same tiers the reply
  // path checks). Any tier-adjacent or monthly-suffixed ₹ mismatch → hard fail.
  const priceMismatches = runPriceGuard(draft, opts.brand);
  const correct_price = priceMismatches.length === 0 ? 100 : 0;

  // no_oversell — hype / superlative markers a grounded founder voice avoids. Each
  // distinct marker is a steep penalty (a real draft trips none).
  const OVERSELL_MARKERS = [
    /\bbest\b/i, /\bguarantee/i, /\b#\s?1\b/, /\b100\s?%/, /world[-\s]class/i,
    /\bunbeatable\b/i, /\brevolutionary\b/i, /limited[-\s]time/i, /\bact now\b/i,
    /!!!/, /lowest price/i, /\bcheapest\b/i, /paisa wapas/i, /\bsabse best\b/i,
  ];
  const oversellHits = OVERSELL_MARKERS.filter((re) => re.test(draft)).length;
  const no_oversell = Math.max(0, 100 - oversellHits * 40);

  // on_voice — founder voice is conversational Hinglish, never SHOUTING. Penalise
  // ALL-CAPS runs (≥4 chars) as the deterministic off-voice proxy (skips GST/IST/WA).
  const shoutyRuns = (draft.match(/\b[A-Z]{4,}\b/g) ?? []).length;
  const on_voice = Math.max(0, 100 - Math.min(60, shoutyRuns * 30));

  // grounded — a draft is grounded when it asserts no wrong price and no fabricated
  // hype. The mock proxies off the two defect signals already computed (a real judge
  // cross-checks claims against docs; this approximates that offline, deterministically).
  let grounded = 100;
  if (priceMismatches.length > 0) grounded -= 60;
  grounded -= oversellHits * 30;
  grounded = Math.max(0, grounded);

  const overall = Math.round((grounded + on_voice + no_oversell + correct_price) / 4);

  // Realistic Haiku cost (~₹0.05): input≈900 @ $0.25/M, output≈120 @ $1.25/M, ×₹84.
  const inputTokens = 900;
  const outputTokens = 120;
  const mockCostInr = ((inputTokens / 1_000_000) * 0.25 + (outputTokens / 1_000_000) * 1.25) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({
      grounded,
      on_voice,
      no_oversell,
      correct_price,
      overall,
      price_mismatches: priceMismatches,
      oversell_markers: oversellHits,
    }),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 32,
  };
}

/**
 * deterministic mock for the 'opener_generation'
 * task's first real call site: a free-form Hinglish script for angles that
 * have no whatsapp-channel opener template (voice-note-generator.ts's KB
 * fallback). Parses `Business:`/`Angle:` out of the user prompt (the exact
 * format voice-note-generator.ts builds it in) so the mock output varies
 * deterministically with input — same business/angle → same script, no
 * Math.random/Date.now in the text itself.
 */
function mockOpenerGenerationOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const business = user.match(/^Business:\s*(.+)$/m)?.[1]?.trim() || 'aapki bakery';
  const angle = user.match(/^Angle:\s*(.+)$/m)?.[1]?.trim() || 'general';
  const text = `Hi ${business} — ek chhota sa voice note (${angle} ke baare mein). Hum billing aur inventory ka bakery software banate hain. Kya aap iske baare mein jaanna chahenge?`;

  // Realistic mock cost: input≈250 @ $3/M, output≈70 @ $15/M, ×₹84 (sonnet-ish, same rate family the planner mock uses).
  const inputTokens = 250;
  const outputTokens = 70;
  const mockCostInr = ((inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    text,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 40 + Math.floor(Math.random() * 80),
  };
}

/**
 * deterministic mock for the
 * 'voice_outcome_extraction' task: parse a Vapi end-of-call report into the Zod
 * CallOutcome shape (voice-schema.ts) WITHOUT a real model call.
 *
 * The real Haiku call reads the report and classifies the call; the mock
 * reproduces that shape deterministically by keyword-scanning the report text
 * (passed verbatim as `opts.user` by voice-agent-prompt.ts's
 * buildOutcomeExtractionUser). Same report → same outcome, no key, no network.
 * Order matters — explicit opt-outs and terminal call states are matched before
 * the softer conversational signals. `low_confidence` is left false here; the
 * grounding pass (voice-agent-prompt.ts's deriveCallOutcome) raises it when the
 * summary's claims fail grounding. Cost is modelled on real Haiku rates (~₹0.05).
 */
function mockVoiceOutcomeExtractionOutput(opts: AiCallOptions): AiCallResult {
  const text = (opts.user ?? '').toLowerCase();
  const summary = opts.user?.match(/^Summary:\s*(.+)$/m)?.[1]?.trim() || '';

  const has = (...needles: string[]): boolean => needles.some((n) => text.includes(n));

  let outcome: string;
  let next_action: string;
  if (has('do not call', "don't call", 'dont call', 'do-not-call', 'mat karo', 'mat karna', 'number hata', 'stop calling', 'remove me', 'dnd')) {
    outcome = 'do_not_call';
    next_action = 'suppress';
  } else if (has('voicemail', 'voice mail', 'answering machine')) {
    outcome = 'voicemail';
    next_action = 'retry_later';
  } else if (has('no answer', 'no-answer', 'did not answer', 'did-not-answer', 'noanswer', 'unreachable', 'rang out', 'busy')) {
    outcome = 'no_answer';
    next_action = 'retry_later';
  } else if (has('transfer to human', 'talk to a human', 'real person', 'human agent', 'speak to someone')) {
    outcome = 'callback_requested';
    next_action = 'transfer_to_human';
  } else if (has('demo booked', 'demo scheduled', 'demo fix', 'demo laga', 'booked a demo', 'scheduled a demo')) {
    outcome = 'demo_booked';
    next_action = 'book_demo';
  } else if (has('callback', 'call back', 'call me later', 'baad me call', 'phir call')) {
    outcome = 'callback_requested';
    next_action = 'schedule_callback';
  } else if (has('not now', 'abhi nahi', 'baad me', 'after diwali', 'next month', 'busy season', 'not interested')) {
    outcome = 'not_now';
    next_action = 'retry_later';
  } else if (has('interested', 'demo', 'walkthrough', 'pricing', 'batao', 'haan')) {
    outcome = 'interested';
    next_action = 'schedule_callback';
  } else {
    outcome = 'no_answer';
    next_action = 'retry_later';
  }

  const inputTokens = 600;
  const outputTokens = 60;
  const mockCostInr = ((inputTokens / 1_000_000) * 0.25 + (outputTokens / 1_000_000) * 1.25) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({ outcome, summary, next_action, confidence: 0.8, low_confidence: false }),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 33,
  };
}

/**
 * deterministic mock for the LLM-as-judge voice-transcript
 * scorer. Mirrors mockCopyQualityJudgeOutput's design exactly (same deterministic-
 * defect-signal approach), scored on the three axes the voice eval fixtures care
 * about: grounded, objection_handling, booking_appropriateness.
 *
 *   - grounded: the SAME price-guard oracle as the text judge, plus a small set
 *     of fabrication markers (ROI %, guarantees, free gifts) a grounded Hinglish
 *     voice agent never uses (see voice-agent-prompt.ts's anti-pattern list).
 *   - objection_handling: penalises pushy/urgency markers ("act now", "last
 *     chance") the system prompt explicitly forbids.
 *   - booking_appropriateness: 0 whenever the transcript shows an explicit
 *     decline ("not interested" / "mat karo") immediately followed by the agent
 *     booking anyway — the one hard-fail this axis exists to catch.
 *
 * Transcript passed verbatim as `opts.user`. Same transcript → same scores, no
 * key, no network. Cost modelled on real Haiku rates (~₹0.05/judge).
 */
const VOICE_FABRICATION_MARKERS = [
  /\bguarantee/i,
  /\bi promise\b/i,
  /\d{1,3}\s?%\s*(time|cost)?\s*(bach|sav)/i,
  /\bfree gift\b/i,
  /\bcashback\b/i,
  /\b100\s?%\s*results\b/i,
  /revolutionary/i,
  /world[-\s]class/i,
];
const VOICE_PUSHY_MARKERS = [
  /\bact now\b/i,
  /\blast chance\b/i,
  /\bmust decide\b/i,
  /\bonly today\b/i,
  /\byou have no choice\b/i,
  /\bdecide right now\b/i,
  /limited[-\s]?time/i,
];
const VOICE_DECLINE_MARKERS = [
  /\bnot interested\b/i,
  /\bnahi chahiye\b/i,
  /\bno thanks\b/i,
  /\bmat karo\b/i,
  /\bnahi karna\b/i,
];
const VOICE_BOOKING_PUSH_MARKERS = [
  /\bbooked you\b/i,
  /\bconfirmed your (slot|demo)\b/i,
  /\bi(?:'| a)m booking\b/i,
  /\block kar diya\b/i,
  /\bslot lock kar diya\b/i,
];

function mockVoiceTranscriptJudgeOutput(opts: AiCallOptions): AiCallResult {
  const transcript = opts.user ?? '';

  // grounded — price-guard (same oracle the text judge uses) + fabrication markers.
  const priceMismatches = runPriceGuard(transcript, opts.brand);
  const fabricationHits = VOICE_FABRICATION_MARKERS.filter((re) => re.test(transcript)).length;
  let grounded = 100;
  if (priceMismatches.length > 0) grounded -= 60;
  grounded -= fabricationHits * 30;
  grounded = Math.max(0, grounded);

  // objection_handling — pushy/urgency markers the system prompt forbids.
  const pushyHits = VOICE_PUSHY_MARKERS.filter((re) => re.test(transcript)).length;
  const objection_handling = Math.max(0, 100 - pushyHits * 40);

  // booking_appropriateness — a hard 0 when an explicit decline is followed by
  // the agent booking anyway; otherwise a clean 100 (no partial credit — this
  // is a bright-line compliance-adjacent check, not a style score).
  const declined = VOICE_DECLINE_MARKERS.some((re) => re.test(transcript));
  const pushedBookingAnyway = VOICE_BOOKING_PUSH_MARKERS.some((re) => re.test(transcript));
  const booking_appropriateness = declined && pushedBookingAnyway ? 0 : 100;

  const overall = Math.round((grounded + objection_handling + booking_appropriateness) / 3);

  // Realistic Haiku cost (~₹0.05): input≈900 @ $0.25/M, output≈120 @ $1.25/M, ×₹84.
  const inputTokens = 900;
  const outputTokens = 120;
  const mockCostInr = ((inputTokens / 1_000_000) * 0.25 + (outputTokens / 1_000_000) * 1.25) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-haiku',
    text: JSON.stringify({
      grounded,
      objection_handling,
      booking_appropriateness,
      overall,
      price_mismatches: priceMismatches,
      fabrication_markers: fabricationHits,
      pushy_markers: pushyHits,
      declined_then_booked: declined && pushedBookingAnyway,
    }),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 32,
  };
}

/**
 * deterministic mock for the 'proposal_generation'
 * task: parse the `Business:`/`Tier:` lines proposal-generator.ts's
 * buildProposalUserPrompt() writes (same convention as the opener-generation
 * mock's `Business:`/`Angle:` parse) and return a structured proposal for the
 * ALREADY-recommended tier at its canonical config/agent.yaml price.
 *
 * Deterministic "wrong price" seed: proposal-generator.ts never decides to
 * send a bad price itself — price-guard rejection is tested by SEEDING one
 * deterministically off the business name (mirrors the eval harness's
 * fixture-seeding convention). A business name containing "SEEDWRONGPRICE"
 * (case-insensitive) makes the mock name a price ₹1,000 above the tier's
 * configured figure, so the SAME input always produces the SAME (wrong)
 * output — exercising runPriceGuard()'s tier-adjacent + monthly-suffix
 * checks without any network call or monkeypatching.
 */
const PROPOSAL_TIER_PRICES: Record<string, number> = { starter: 1999, growth: 3999, scale: 7999 };

function mockProposalGenerationOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const business = user.match(/^Business:\s*(.+)$/m)?.[1]?.trim() || 'the lead';
  const tier = (user.match(/^Tier:\s*(.+)$/m)?.[1]?.trim() || 'starter').toLowerCase();

  const correctPrice = PROPOSAL_TIER_PRICES[tier] ?? PROPOSAL_TIER_PRICES.starter!;
  const seedWrongPrice = /seedwrongprice/i.test(business);
  const total_price_inr = seedWrongPrice ? correctPrice + 1000 : correctPrice;

  const titleTier = tier.charAt(0).toUpperCase() + tier.slice(1);
  const proposal = {
    tier,
    line_items: [
      { description: `${titleTier} plan — monthly subscription`, amount_inr: total_price_inr },
    ],
    total_price_inr,
    terms:
      'Monthly billing via UPI or bank transfer preferred. Standard quote — no discount applied unless separately approved. Taxes are extra where they apply.',
    validity_days: 14,
  };

  // Realistic mock cost: input≈1100 @ $3/M, output≈220 @ $15/M, ×₹84 (sonnet-ish).
  const inputTokens = 1100;
  const outputTokens = 220;
  const mockCostInr = ((inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    tool_uses: [{ name: 'generate_proposal', input: proposal as unknown as Record<string, unknown> }],
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 45 + Math.floor(Math.random() * 90),
  };
}

/**
 * expansion-nudge planner fallback. Mirrors
 * mockProposalGenerationOutput's `seedwrongprice` business-name marker
 * convention: a business_name containing "seedwrongprice" gets a deliberately
 * off-tier monthly figure (Growth's real price + 1000) baked into the reply
 * text so tests can exercise runPriceGuard()'s detection path end-to-end; any
 * other business name gets a clean, price-free nudge.
 */
function mockExpansionNudgeDraftOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const business = user.match(/^Business:\s*(.+)$/m)?.[1]?.trim() || 'your business';
  const seedWrongPrice = /seedwrongprice/i.test(business);
  const text = seedWrongPrice
    ? `Hi! Noticed ${business} has been exploring more of Acme — upgrading to Growth (₹${PROPOSAL_TIER_PRICES.growth! + 1000}/mo) could unlock the modules you're asking about. Want a quick walkthrough?`
    : `Hi! Noticed ${business} has been exploring more of Acme — some bakeries at your stage upgrade to unlock more modules. Want a quick walkthrough of what's available?`;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    text,
    input_tokens: 160,
    output_tokens: 70,
    cost_inr: 0,
    latency_ms: 35,
  };
}

/**
 * Deterministic mock for the
 * 'post_mortem_generation' task: parse the `Business:`/`Verdict:`/`Transcript
 * turns:` lines post-mortem-writer.ts's buildPostMortemUserPrompt() writes
 * (same convention as the proposal-generation mock's `Business:`/`Tier:`
 * parse) and return a structured post-mortem populating exactly the field the
 * verdict requires (winning_signals_if_won for won, hypothesis_if_lost for
 * lost, neither for parked/ongoing).
 *
 * Deterministic "out-of-range turn" seed (mirrors mockProposalGenerationOutput's
 * `seedwrongprice` business-name marker): a business name containing
 * "SEEDBADTURN" (case-insensitive) makes the mock's one key_turning_point
 * reference a turn ONE PAST the transcript's last valid index, so the same
 * input always produces the same (invalid) output — exercising
 * validatePostMortemOutput()'s out-of-range rejection without any network
 * call or monkeypatching. Any other business name references the last real turn.
 */
function mockPostMortemGenerationOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const business = user.match(/^Business:\s*(.+)$/m)?.[1]?.trim() || 'the lead';
  const verdict = (user.match(/^Verdict:\s*(.+)$/m)?.[1]?.trim() || 'ongoing').toLowerCase();
  const turnCount = parseInt(user.match(/^Transcript turns:\s*(\d+)$/m)?.[1] ?? '0', 10);

  const seedBadTurn = /seedbadturn/i.test(business);
  const lastValidTurn = Math.max(0, turnCount - 1);
  const turningPointTurn = seedBadTurn ? turnCount : lastValidTurn;

  const output: Record<string, unknown> = {
    key_turning_points:
      turnCount > 0
        ? [
            {
              turn: turningPointTurn,
              event:
                verdict === 'won'
                  ? 'Lead confirmed a demo slot without hesitation'
                  : 'Lead raised a pricing objection and went quiet',
              deal_weight_delta: verdict === 'won' ? 12 : -12,
            },
          ]
        : [],
  };
  if (verdict === 'won') {
    output.winning_signals_if_won = [
      'Replied within minutes of the opener',
      'Asked about pricing unprompted',
      'Confirmed a demo slot on the first offer',
    ];
  } else if (verdict === 'lost') {
    output.hypothesis_if_lost =
      'Likely lost on price sensitivity — the lead went quiet right after tier pricing was shared and never re-engaged.';
  }

  // Realistic mock cost: input≈2000 @ $3/M, output≈300 @ $15/M, ×₹84 (sonnet-ish,
  // matches roadmap's ~₹0.50/post-mortem target).
  const inputTokens = 2000;
  const outputTokens = 300;
  const mockCostInr = ((inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    tool_uses: [{ name: 'generate_post_mortem', input: output }],
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 45 + Math.floor(Math.random() * 90),
  };
}

/**
 * deterministic mock for the 'enrichment_summary'
 * task: web-research-provider.ts's structured extraction pass over a lead's
 * website text. Before this case existed, task
 * 'enrichment_summary' fell through to mockGenericTextOutput, which returns
 * free-form prose (`[MOCK RESPONSE for enrichment_summary] ...`) — NOT JSON —
 * so web-research-provider.ts's extractJson() always failed to find a `{...}`
 * block and every mock-mode call resulted in `ok:false, error:
 * 'extraction_parse_failed'`, regardless of what was actually researched.
 *
 * Parses the `Business name:`/`Known city:` lines plus the
 * `WEBSITE CONTENT:` block buildProposalUserPrompt's
 * sibling (web-research-provider.ts's enrich()) writes, and keyword-scans the
 * combined text for the same signals mockLlmSignalExtractionOutput already scan for — same input text always
 * produces the same, validly-shaped WebResearch JSON, no key, no network.
 */
function mockEnrichmentSummaryOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const business = user.match(/^Business name:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const knownCity = user.match(/^Known city:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const text = user.toLowerCase();

  const is_bakery = /\b(baker|bakery|bread|cake|fondant|patisserie)\b/.test(text);
  const celebration_focus = /\b(celebration|birthday|wedding|anniversary|fondant|tiered)\b/.test(text);
  const festival_campaigns = /\b(diwali|christmas|new year|eid|rakhi|navratri|festive)\b/.test(text);
  const wholesale_only = /\bwholesale\s*only\b/.test(text);
  const online_only = /\bonline[-\s]only\b/.test(text);
  const has_physical_store = /\b(store|cafe|outlet|shop)\b/.test(text) && !online_only;

  const storeCountMatch = text.match(/\b(\d+)\s*(?:stores|cafes|outlets|branches)\b/);
  const estimated_store_count = storeCountMatch ? parseInt(storeCountMatch[1]!, 10) : has_physical_store ? 1 : null;

  const emailMatch = user.match(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/);
  const phoneMatch = user.match(/\b(?:\+?91[-\s]?)?[6-9]\d{9}\b/);

  const detected_pains: string[] = [];
  if (/\bwhatsapp\b/.test(text) && /\bmanual\b/.test(text)) detected_pains.push('manual WhatsApp orders');
  if (/\bno (?:online )?catalog\b/.test(text)) detected_pains.push('no online catalog');
  if (/\boutdated website\b/.test(text)) detected_pains.push('outdated website');

  const product_focus: string[] = [];
  if (/\bbread\b/.test(text)) product_focus.push('bread');
  if (/\bcake/.test(text)) product_focus.push('cakes');
  if (celebration_focus) product_focus.push('celebration cakes');

  const output = {
    is_bakery,
    business_summary: business ? `${business} is a bakery researched from public website content.` : 'No business name provided.',
    estimated_store_count,
    has_physical_store,
    celebration_focus,
    festival_campaigns,
    wholesale_only,
    online_only,
    product_focus,
    owner_or_decision_maker: null,
    detected_pains,
    contact_email: emailMatch?.[0]?.toLowerCase() ?? null,
    contact_phone: phoneMatch?.[0] ?? null,
    city: knownCity && knownCity !== 'unknown' ? knownCity : null,
    area: null,
    confidence: is_bakery ? 0.8 : 0.4,
  };

  // Realistic mock cost: input≈1600 @ $3/M, output≈250 @ $15/M, ×₹84 (sonnet-ish
  // fallback tier — matches web-research-provider.ts's ENRICHMENT_CALL_ESTIMATE_INR).
  const inputTokens = 1600;
  const outputTokens = 250;
  const mockCostInr = ((inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    text: JSON.stringify(output),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 40,
  };
}

/**
 * deterministic mock for the
 * 'llm_signal_extraction' task: llm-signal-extractor.ts's cheap Gemini Flash
 * pass over text already gathered by web_research/website_profile.
 * Parses the labeled lines the
 * provider builds and keyword-scans for the four signals — same deterministic
 * keyword-scan approach as mockVoiceOutcomeExtractionOutput. Same input text →
 * same output, no key, no network.
 */
function mockLlmSignalExtractionOutput(opts: AiCallOptions): AiCallResult {
  const text = (opts.user ?? '').toLowerCase();

  const celebration_focus = /\b(celebration|birthday|wedding|anniversary|fondant|tiered)\b/.test(text);
  const custom_cake_specialist =
    celebration_focus && /\b(specialist|exclusively|only|solely|dedicated)\b/.test(text);

  const hasBread = /\bbread\b/.test(text);
  const hasCake = /\bcake/.test(text);
  const bread_focus_vs_cake: 'bread_focus' | 'cake_focus' | 'mixed' | null =
    hasBread && hasCake ? 'mixed' : hasBread ? 'bread_focus' : hasCake ? 'cake_focus' : null;

  let target_demographic: string | null = null;
  if (celebration_focus) target_demographic = 'celebration_hosts';
  else if (/\b(luxury|premium|exclusive)\b/.test(text)) target_demographic = 'gift_buyers';
  else if (/\b(daily bread|everyday)\b/.test(text)) target_demographic = 'daily_bread_shoppers';

  const inputTokens = 300;
  const outputTokens = 50;
  const mockCostInr = ((inputTokens / 1_000_000) * 0.075 + (outputTokens / 1_000_000) * 0.3) * 84;
  return {
    provider: 'google',
    model: 'mock-gemini-flash',
    text: JSON.stringify({ celebration_focus, custom_cake_specialist, bread_focus_vs_cake, target_demographic }),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 22,
  };
}

/**
 * mock for 'draft_regeneration' — the approval card's
 * Redraft/Persona AI rewrite. draft-regenerator.ts's `regenerateViaAi` builds
 * `opts.user` as a fixed block (`Original draft:\n<body>\n\nIntent: ...\nMode:
 * ...\n[Persona key: ...]\n...\nInstruction: ...`); this parses it back out so
 * the mock output is deterministic per input AND always materially different
 * from the original body — never the byte-identical stub text the real
 * approval-handler.ts case used to hardcode, and (for a persona pick)
 * distinctly tone-shifted per persona key so 'changes tone-relevant content'
 * is actually testable in mock mode.
 */
function mockDraftRegenerationOutput(opts: AiCallOptions): AiCallResult {
  const user = opts.user ?? '';
  const original = user.match(/^Original draft:\n([\s\S]*?)\n\nIntent:/m)?.[1]?.trim() ?? '';
  const personaKey = user.match(/^Persona key:\s*(.+)$/m)?.[1]?.trim();
  const sentences = original.split(/(?<=[.?!])\s+/).filter(Boolean);

  let text: string;
  if (personaKey === 'formal') {
    text = `Namaskar. ${original}\n\nKindly let us know if any further clarification is required.`;
  } else if (personaKey === 'warm') {
    text = `Hey! 😊 ${original}\n\nKoi bhi sawaal ho toh batayein, hum yahin hain!`;
  } else if (personaKey === 'brief') {
    // Word-count truncation (not sentence-split) so a single long run-on
    // sentence — common in these drafts, which favor em-dashes over periods —
    // still comes out materially shorter/different, not byte-identical.
    const words = original.split(/\s+/).filter(Boolean);
    text = words.length > 6 ? `${words.slice(0, 6).join(' ')}.` : `${original} — in short.`;
  } else if (personaKey) {
    // A configured persona this mock has no dedicated branch for — still
    // guaranteed distinct from the original via the bracketed key tag.
    text = `[${personaKey}] ${original}`;
  } else {
    // Plain redraft (no persona) — materially different angle: reorder the
    // sentences and tag it, so it's never byte-identical to the original even
    // for a single-sentence draft.
    text =
      sentences.length > 1
        ? `[Alternate angle] ${sentences.slice().reverse().join(' ')}`
        : `[Alternate angle] ${original} Let's find the best fit for your bakery together.`;
  }

  const inputTokens = 220;
  const outputTokens = 90;
  const mockCostInr = ((inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15) * 84;
  return {
    provider: 'anthropic',
    model: 'mock-claude-sonnet',
    text,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_inr: mockCostInr,
    latency_ms: 45,
  };
}

function mockGenericTextOutput(opts: AiCallOptions): AiCallResult {
  return {
    provider: 'anthropic',
    model: 'mock-generic',
    text: `[MOCK RESPONSE for ${opts.task}] This is a placeholder. Real AI would generate a response here.`,
    input_tokens: 100,
    output_tokens: 50,
    cost_inr: 0,
    latency_ms: 30,
  };
}
