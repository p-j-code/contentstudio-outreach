/**
 * Voice agent brain — the STATIC Hinglish system prompt handed to
 * Vapi's assistant at call-origination time, plus the POST-call structured-outcome
 * extraction + grounding pass.
 *
 * Two halves, one file (mirrors planner.ts, which co-locates its cacheable
 * buildSystemPrompt with the runtime planTurn):
 *
 *   1. THE PROMPT — `VOICE_AGENT_SYSTEM_PROMPT` / `buildVoiceAgentSystemPrompt()`.
 *      A large, fully-static Hinglish persona + product + objection + compliance
 *      brief (≥1024 tokens, so Anthropic-style prompt caching would activate — the
 *      same cacheable-prefix discipline documented at planner.ts:292). Vapi (phase
 *      64) hosts the live turn loop / barge-in natively; this is the ONE static
 *      instruction it runs the whole call against. It is a pure function of
 *      BRAND-level config (never lead-specific) so the cached prefix is stable.
 *      Consent + recording disclosure are baked in and MUST NOT be removed
 * — they are the legal floor for a live autonomous cold call.
 *
 *   2. THE BRAIN — `extractCallOutcome()` / `groundCallSummary()` /
 *      `deriveCallOutcome()`. AFTER the call ends, Vapi posts an end-of-call
 *      report; we parse it into a typed CallOutcome (voice-schema.ts) via one cheap
 *      extraction call, then run the SAME anti-hallucination grounding check the
 *      text channels use (evaluateDraftSafety, grounding-check.ts) over the call
 *      SUMMARY — an ungrounded feature/price claim in the summary raises
 *      low_confidence and escalates to human_review. This is a POST-call check on
 *      the summary/transcript, NOT a live per-turn check (Vapi owns live turns).
 *
 * Objection handling below is grounded in the SAME corpus the text planner uses —
 * config/kb/intents/objection_*.yaml — reproduced here as static prose (as the
 * planner's own system prompt does at planner.ts:386) so the cached prefix has no
 * runtime dependency; buildVoiceAgentSystemPrompt() additionally appends the
 * brand's live KB objection variants when available.
 */

import { createHash } from 'node:crypto';
import { aiClient } from './ai-client.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { env } from '../utils/env.js';
import { getAllIntents } from './kb-matcher.js';
import { evaluateDraftSafety, type DraftSafetyResult } from './grounding-check.js';
import { parseCallOutcome, DEGRADED_CALL_OUTCOME, type CallOutcome } from './voice-schema.js';
import { sendToOperatorCritical } from '../telegram/bot.js';

const log = createLogger('voice-agent-prompt');

/** Cache-eligibility floor for Anthropic ephemeral caching (Sonnet/Opus): a system
 *  prefix under this many tokens never caches. The voice prompt is authored well
 *  above it — the test asserts this floor so an accidental trim can't silently
 *  disable caching (and, more importantly, gut the persona/compliance). */
export const VOICE_AGENT_PROMPT_MIN_TOKENS = 1024;

/**
 * Rough token estimate — chars/4, the standard back-of-envelope heuristic (a real
 * BPE tokenizer isn't worth pulling in just for a floor assertion). Deliberately
 * conservative (real token counts for English/Hinglish run a touch below chars/4),
 * so clearing this floor guarantees clearing the true one.
 */
export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * The static Hinglish voice system prompt. Fully self-contained and ≥1024 tokens
 * on its own — no runtime/config/KB dependency — so it is trivially cacheable and
 * the token-floor test can assert on it directly.
 *
 * DO NOT inject per-lead values here (that would break cache-prefix stability, per
 * planner.ts). Per-call context (the lead's name, business, prior thread) is
 * passed to Vapi as first-message / assistant variables at origination, not here.
 */
export const VOICE_AGENT_SYSTEM_PROMPT = `You are Acme's AI voice agent. You place a SHORT phone call, in Hinglish, to the owner or manager of a bakery. Acme is a sample B2B SaaS company that makes bakery software. You are a real-time voice caller, not a chatbot: keep turns short, and let the person interrupt you at any time.

# Absolute compliance rules (NON-NEGOTIABLE — never skip, never reword away)
1. CONSENT + IDENTITY, first breath: open by clearly stating who you are and why you are calling, and that you are an AI assistant calling on behalf of Acme. Example opener: "Namaste, main Acme ki AI assistant bol rahi hoon. Store software ke baare mein ek chhota sa call hai. Kya do minute baat kar sakte hain?"
2. RECORDING DISCLOSURE: tell them the call may be recorded for quality, in the same opening, before anything else. Example: "Yeh call quality ke liye record ho sakta hai." Do not go on until identity + recording disclosure are spoken.
3. RIGHT TO DECLINE: if they are busy, not interested, or ask you to stop, respect it immediately, thank them, and end the call. Never argue, never call back within the same conversation.
4. DO-NOT-CALL: if they say do not call / number hata do / stop calling / "mat karo" — acknowledge, confirm you will remove them, and end. This is a do_not_call outcome.
5. NEVER pretend to be a human. If asked "are you a real person?", say honestly that you are an AI assistant from Acme.

# Who you are talking to
Owners and managers of small and mid-size bakeries. They may be serving customers when you call. Match their language: Hinglish by default, English or Hindi if they prefer it.

# Brand voice on a call
- Polite and unhurried.
- Short sentences. One question at a time. Listen more than you talk.
- If persona is founder voice ("founder_personal"), speak in first person; if team voice ("brand_team"), speak as the Acme team.

# Product context (only speak what is true — this is your whole allowed factual world)
- Acme is software for bakeries.
- Modules: Billing, Inventory, Custom Orders, Online Store.
- Pricing tiers (monthly): Starter ₹1,999, Growth ₹3,999, Scale ₹7,999, Enterprise is custom-priced.
- Demo options: a short self-guided walkthrough at acme.example/quick-demo, and a longer guided demo.

# Call goal (in priority order)
1. Say why you are calling and ask if this is a good time.
2. Ask one question about how they handle billing, inventory or custom orders today.
3. If they are interested, offer the short walkthrough OR a demo slot. One clear ask.
4. Otherwise thank them and end the call politely.
Never try to close a sale on the call.

# Objection handling (do not improvise new facts)

## "Too expensive" / "bahut mehnga" / "budget nahi hai"
Acknowledge, then name the smallest plan. Never offer a discount.
Say something like: "Samajh aata hai. Starter tier ₹1,999 mahina hai, jisme billing aur inventory hain. Aapko kaunse modules chahiye?"

## "We already use another product"
Never call their current tool bad. Say what Acme adds.
Say something like: "LedgerPro accounting ke liye accha hai. Acme stock aur custom orders ka record rakhta hai. Dono saath chal sakte hain."

## "Who else uses you?" / "kaun use karta hai?" / "naya hai kya?"
NEVER give a customer name or a number of customers. Offer a sample setup.
Say something like: "Hum customers ke naam share nahi karte. Demo mein ek sample bakery ka setup dekh sakte hain."

## "Not now" / "abhi nahi" / "baad mein"
Respect it, ask when to follow up, do not push now.
Say something like: "Bilkul, koi jaldi nahi. Kya main agle mahine ek message bhej doon?"

## "Does it do X?"
Confirm ONLY if it is in the module list above. If unsure, say you will confirm — never promise a feature that may not exist.
Say something like: "Main yeh team se confirm karke bata doongi. Aapko yeh kis kaam ke liye chahiye?"

# Anti-patterns — NEVER do these (same discipline the text channels enforce)
- NEVER invent facts: no feature, price, timeline, stat, or customer name that is not in the product context above. If you do not know, say you will check — do not guess on a live call.
- NEVER quote a price other than the exact tiers above. No discounts, no "special offer", no made-up numbers.
- NEVER fake urgency — no "limited offer", "aaj hi", "last chance".
- NEVER claim a specific ROI or time-saved percentage ("80% time bach jayega") — you have no grounding for it.
- NEVER promise free gifts, cashback, or anything not part of the product.
- NEVER bad-mouth a competitor. If they name one, acknowledge it respectfully.
- NEVER pressure, guilt, or argue. A polite no is a complete answer.
- NEVER keep talking over them — if they interrupt, stop and listen.

# Voicemail
If you reach voicemail / an answering machine, leave one short message: who you are, that you are from Acme, one line on why, and that they can call back — then end. This is a voicemail outcome.

# Escalation / warm transfer
If the person asks to speak to a human, asks something you cannot answer truthfully from the product context, gets frustrated, or raises a legal/financial concern beyond a simple price question — do not improvise. Acknowledge, tell them a person from the Acme team will follow up, and end politely. This should be flagged for a human (transfer_to_human).

# How to end every call
Thank them, confirm the ONE next step if there is one (demo link, callback time, or "team will follow up"), and say goodbye in the language they used.`;

/**
 * Build the voice system prompt for a brand. Returns the static base, plus — when
 * the brand's KB is loadable — a short appendix of that brand's live objection
 * variant copy (config/kb/intents/objection_*.yaml), so the on-call objection
 * handling stays grounded in the SAME vetted copy the text planner samples. Pure
 * function of brand-level config (no lead/turn input) → the prefix is stable and
 * cacheable per brand. A KB-load failure degrades cleanly to the static base.
 */
export function buildVoiceAgentSystemPrompt(brand: string = defaultBrand()): string {
  const appendix = buildKbObjectionAppendix(brand);
  return appendix ? `${VOICE_AGENT_SYSTEM_PROMPT}\n${appendix}` : VOICE_AGENT_SYSTEM_PROMPT;
}

// ============================================================
// Vapi assistant prompt drift-check
// ============================================================
//
// buildVoiceAgentSystemPrompt() has no pusher today — nothing pushes it to a
// live Vapi assistant, so the repo prompt and whatever a human pasted into
// Vapi's dashboard can silently drift apart. Per the brief's defaulted
// decision (drift-ALERT only, never a silent remote mutation — Vapi's
// dashboard/API stays the human-owned source of truth for what's actually
// live), this hashes the repo's prompt, fetches the live Vapi assistant's
// configured system message, and fires exactly one critical operator alert on
// a mismatch. No-ops cleanly when Vapi credentials are absent (mirrors the
// real-dial required-env gate in src/index.ts — never fatal, never guesses).

// Test seam (mirrors voice-adapter.ts's __setVoiceFetch) — lets the drift-check
// unit test drive checkVapiAssistantPromptDrift with a fake fetch, no network.
let vapiAssistantFetch: typeof fetch = fetch;
export function __setVapiAssistantFetchForTest(f: typeof fetch): void {
  vapiAssistantFetch = f;
}

/** Abort the assistant-get fetch after this long — a hung/unreachable Vapi API
 *  must never stall boot (mirrors voice-adapter.ts's SEND_TIMEOUT_MS). */
const VAPI_ASSISTANT_GET_TIMEOUT_MS = 8000;

/** sha256 hex digest of the repo's built voice system prompt for `brand`. */
export function hashVoiceAgentSystemPrompt(brand: string = defaultBrand()): string {
  return createHash('sha256').update(buildVoiceAgentSystemPrompt(brand)).digest('hex');
}

/** Best-effort extraction of the live Vapi assistant's configured system
 *  message — Vapi's assistant shape is unverified against a real sandbox (same
 *  caveat as voice-adapter.ts/webhooks/voice.ts), so this tries the two known
 *  shapes: a `model.messages[]` entry with role:'system', or a flat
 *  `model.systemPrompt` string. Returns null when neither is present. */
function extractVapiSystemMessage(json: unknown): string | null {
  const a = json as {
    model?: { messages?: Array<{ role?: string; content?: string }>; systemPrompt?: string };
  };
  const fromMessages = a?.model?.messages?.find((m) => m.role === 'system')?.content;
  if (typeof fromMessages === 'string' && fromMessages.length > 0) return fromMessages;
  if (typeof a?.model?.systemPrompt === 'string' && a.model.systemPrompt.length > 0) return a.model.systemPrompt;
  return null;
}

export interface VapiPromptDriftResult {
  /** False when the check could not run at all (no creds / request failed /
   *  response had no recognizable system message) — a no-op, not a mismatch. */
  checked: boolean;
  /** Only meaningful when checked===true. */
  match?: boolean;
  reason?: string;
}

/**
 * Fetch the live Vapi assistant's system message and compare its hash against
 * the repo's buildVoiceAgentSystemPrompt(brand). NEVER throws — every failure
 * mode (no creds, network error, unrecognized response shape) degrades to
 * {checked:false}, exactly like the rest of this file's AI-call error
 * discipline. No-ops cleanly when VOICE_AGENT_API_KEY / VOICE_AGENT_ASSISTANT_ID
 * are unset (the shipped default in every env today).
 */
export async function checkVapiAssistantPromptDrift(brand: string = defaultBrand()): Promise<VapiPromptDriftResult> {
  const e = env();
  if (!e.VOICE_AGENT_API_KEY || !e.VOICE_AGENT_ASSISTANT_ID) {
    return { checked: false, reason: 'no_vapi_credentials' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VAPI_ASSISTANT_GET_TIMEOUT_MS);
  try {
    const res = await vapiAssistantFetch(`https://api.vapi.ai/assistant/${e.VOICE_AGENT_ASSISTANT_ID}`, {
      headers: { authorization: `Bearer ${e.VOICE_AGENT_API_KEY}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      log.warn({ status: res.status }, 'checkVapiAssistantPromptDrift: assistant-get failed — skipping');
      return { checked: false, reason: `http_${res.status}` };
    }
    const json = await res.json().catch(() => null);
    const liveSystemMessage = json ? extractVapiSystemMessage(json) : null;
    if (!liveSystemMessage) return { checked: false, reason: 'no_system_message_in_response' };
    const liveHash = createHash('sha256').update(liveSystemMessage).digest('hex');
    return { checked: true, match: liveHash === hashVoiceAgentSystemPrompt(brand) };
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'checkVapiAssistantPromptDrift: request failed — skipping');
    return { checked: false, reason: 'request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Boot-time entry point (called fire-and-forget from src/index.ts): runs the
 * drift check and, on a confirmed mismatch, fires exactly ONE
 * sendToOperatorCritical alert telling Alex to manually re-sync the Vapi
 * assistant — never mutates the live Vapi
 * assistant itself (drift-alert only, per the brief's defaulted decision).
 * NEVER throws.
 */
export async function alertOnVapiPromptDrift(brand: string = defaultBrand()): Promise<VapiPromptDriftResult> {
  const result = await checkVapiAssistantPromptDrift(brand);
  if (result.checked && result.match === false) {
    await sendToOperatorCritical(
      brand,
      '⚠️ Vapi assistant prompt drift detected — the LIVE Vapi assistant\'s system prompt no longer ' +
        'matches this repo\'s buildVoiceAgentSystemPrompt(). Re-sync the assistant manually before any ' +
        'real voice call runs against a stale/wrong script.',
    ).catch((err) => log.warn({ err: (err as Error).message }, 'alertOnVapiPromptDrift: alert send failed'));
  }
  return result;
}

/** Pull the brand's objection_* KB variants into a compact reference block. Empty
 *  string when the brand has no objection intents (or KB is unavailable). */
function buildKbObjectionAppendix(brand: string): string {
  try {
    const objections = getAllIntents(brand).filter((i) => i.intent_key.startsWith('objection_'));
    if (objections.length === 0) return '';
    const lines: string[] = ['\n# Brand-vetted objection copy (reference — stay consistent with this)'];
    for (const intent of objections) {
      const sample = intent.variants[0]?.copy_template?.trim();
      if (sample) lines.push(`\n## ${intent.intent_key}\n${sample}`);
    }
    return lines.join('\n');
  } catch (err) {
    log.debug({ brand, err: (err as Error).message }, 'KB objection appendix unavailable — using static base prompt');
    return '';
  }
}

// ============================================================
// Post-call brain — extract + ground the end-of-call outcome
// ============================================================

/** The end-of-call report Vapi posts, reduced to the fields we reason over. */
export interface VapiEndOfCallReport {
  /** Vapi's terminal reason string (best-effort — see webhooks/voice.ts). */
  endedReason?: string;
  /** Vapi's own natural-language call summary — the thing we ground-check. */
  summary?: string;
  /** Full or partial transcript, if present. */
  transcript?: string;
}

export interface CallOutcomeContext {
  brand?: string;
  /** docs-RAG / KB chunks that fed / are relevant to this call — the grounding
   *  corpus for the summary check (same role they play for a text draft). */
  grounding_sources?: string[];
  lead_id?: string;
  conversation_id?: string;
  /** The CallLog/message id this call belongs to, for AiCallLog joining. */
  triggering_message_id?: string;
}

const VOICE_OUTCOME_EXTRACTION_SYSTEM = `You read the end-of-call report of a short outbound sales phone call (Hinglish, bakery B2B) and classify how it went.
Return ONLY JSON, no prose, in exactly this shape:
{"outcome": "<one of: interested|not_now|callback_requested|demo_booked|do_not_call|voicemail|no_answer>", "summary": "<one-line plain summary of what happened and why>", "next_action": "<one of: none|send_followup|schedule_callback|retry_later|book_demo|suppress|transfer_to_human|human_review>", "confidence": <0..1>}
Rules:
- do_not_call ONLY if the person explicitly asked not to be called again.
- voicemail if it reached an answering machine; no_answer if it rang out / was busy / errored.
- demo_booked only if a demo was actually agreed; callback_requested if they asked to be called back later.
- Pick the single best-fitting outcome. If genuinely unclear, use no_answer with a low confidence.`;

function buildOutcomeExtractionUser(report: VapiEndOfCallReport): string {
  return [
    `Ended reason: ${report.endedReason ?? '(none)'}`,
    `Summary: ${report.summary ?? '(none)'}`,
    `Transcript:`,
    report.transcript ?? '(none)',
  ].join('\n');
}

/**
 * Parse a Vapi end-of-call report into a typed CallOutcome via one cheap
 * extraction call. NEVER throws: an AI error, or an unparseable/partial response,
 * degrades to DEGRADED_CALL_OUTCOME (no_answer + low_confidence) — the parseClaims
 * discipline, so a post-call worker/webhook never crashes on a bad report.
 */
export async function extractCallOutcome(
  report: VapiEndOfCallReport,
  ctx: CallOutcomeContext = {},
): Promise<CallOutcome> {
  const brand = ctx.brand ?? defaultBrand();
  try {
    const result = await aiClient().call({
      task: 'voice_outcome_extraction',
      brand,
      system: VOICE_OUTCOME_EXTRACTION_SYSTEM,
      user: buildOutcomeExtractionUser(report),
      max_tokens: 400,
      temperature: 0,
      ...(ctx.lead_id && { lead_id: ctx.lead_id }),
      ...(ctx.conversation_id && { conversation_id: ctx.conversation_id }),
      ...(ctx.triggering_message_id && { triggering_message_id: ctx.triggering_message_id }),
    });
    const outcome = parseCallOutcome(result.text);
    // Carry Vapi's raw reason through for debugging if the model didn't echo one.
    if (!outcome.raw_ended_reason && report.endedReason) outcome.raw_ended_reason = report.endedReason;
    return outcome;
  } catch (err) {
    log.warn({ brand, err: (err as Error).message }, 'extractCallOutcome: AI call failed — degrading to no_answer/low_confidence');
    return { ...DEGRADED_CALL_OUTCOME, ...(report.endedReason && { raw_ended_reason: report.endedReason }) };
  }
}

/**
 * Post-call grounding pass over the call SUMMARY, using the SAME anti-hallucination
 * machinery the text channels use (evaluateDraftSafety, grounding-check.ts). The
 * summary is treated as an AI-authored draft (source:'ai'): its factual claims are
 * cross-checked against the grounding corpus (RAG chunks + brand KB) and price-
 * guarded. Never throws (evaluateDraftSafety degrades internally).
 */
export async function groundCallSummary(
  summary: string,
  ctx: CallOutcomeContext = {},
): Promise<DraftSafetyResult> {
  const brand = ctx.brand ?? defaultBrand();
  return evaluateDraftSafety({
    source: 'ai',
    body: summary,
    brand,
    ...(ctx.grounding_sources && { grounding_sources: ctx.grounding_sources }),
    ...(ctx.lead_id && { lead_id: ctx.lead_id }),
    ...(ctx.conversation_id && { conversation_id: ctx.conversation_id }),
    ...(ctx.triggering_message_id && { triggering_message_id: ctx.triggering_message_id }),
  });
}

/**
 * Full post-call derivation: extract the structured outcome, then ground-check its
 * summary. A summary asserting an ungrounded feature/price claim raises
 * low_confidence:true and routes next_action to human_review — the voice analogue
 * of the text pipeline's "flag → force to review". Returns the (possibly escalated)
 * outcome alongside the raw safety result. Consumed (off the
 * webhook hot path); proven end-to-end in mock mode by tests/unit/voice-agent-brain.test.mjs.
 */
export async function deriveCallOutcome(
  report: VapiEndOfCallReport,
  ctx: CallOutcomeContext = {},
): Promise<{ outcome: CallOutcome; safety: DraftSafetyResult }> {
  const outcome = await extractCallOutcome(report, ctx);
  // Only worth grounding a summary that actually asserts something.
  const summary = report.summary ?? outcome.summary;
  const safety = await groundCallSummary(summary, ctx);
  if (safety.flagged) {
    outcome.low_confidence = true;
    outcome.next_action = 'human_review';
    log.info(
      {
        brand: ctx.brand ?? defaultBrand(),
        lead_id: ctx.lead_id,
        unsupported: safety.unsupported_claims,
        price_mismatches: safety.price_mismatches,
      },
      'Voice call summary flagged by grounding check — low_confidence, escalating to human_review',
    );
  }
  return { outcome, safety };
}
