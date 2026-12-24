/**
 * Voice-note generator — content-generation half of WhatsApp voice notes.
 *
 * Given a lead + outreach angle, produces:
 *   1. A short Hinglish script — reuses generateOpener() (opener-generator.ts)'s
 *      angle-keyed whatsapp-channel template rendering when one exists for the
 *      angle (source 'kb' — pre-vetted human copy, same as a text touch). When
 *      no whatsapp template exists for the angle (e.g. case_study/book_demo,
 *      which today only ship email variants), falls back to a direct AI call
 *      using the 'opener_generation' task — already declared in ai-client.ts's
 *      AiTaskKind union, but with no call site before this module. No new
 *      duplicate template/prompt system either way.
 *   2. A grounding-check pass (grounding-check.ts's evaluateDraftSafety) — the
 *      SAME anti-hallucination gate every AI text draft goes through. A
 *      flagged script blocks synthesis and alerts the operator via
 *      buildHallucinationAlert + sendToOperator, exactly like a flagged text
 *      draft (reused, not reimplemented).
 *   3. Synthesized audio via a minimal, single-real-provider TTS abstraction:
 *      a deterministic mock branch (AI_PROVIDER_MODE=mock — the repo-wide dev
 *      mode, no credential needed) and one real branch (ElevenLabs, raw
 *      fetch — no SDK, mirrors the WhatsApp adapter's own convention) gated
 *      behind TTS_API_KEY. Absence of the key in live mode makes voice-note
 *      synthesis unavailable with a clear skip reason — never a throw, never
 *      a mock stand-in for a real send, never blocking any other capability
 *      (mirrors the ChannelHold pattern: a not-yet-live capability parks, it
 *      doesn't fail). The Alex intro clip (config-referenced, not hardcoded)
 *      is prepended to every synthesized script.
 *
 * This module produces audio bytes only — the orchestrator wires them into an
 * actual WhatsApp send (approval card, executeDispatch → guardSend → adapter).
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aiClient } from './ai-client.js';
import { generateOpener } from './opener-generator.js';
import { evaluateDraftSafety, buildHallucinationAlert, type DraftSafetyResult } from './grounding-check.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { env } from '../utils/env.js';
import { sendToOperator } from '../telegram/bot.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('voice-note-generator');

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/conversation/../.. → workspace root (mirrors opener-generator.ts's OPENERS_DIR resolution).
const WORKSPACE_ROOT = join(__dirname, '..', '..');

/**
 * Lead-like input. Voice-note generation only reads a handful of fields and
 * never mutates/saves the document, so callers pass a plain object (cast at
 * the boundary with `lead as unknown as VoiceNoteLeadLike`) rather than a live
 * HydratedDocument<LeadDoc> — same convention used for scoring
 * helpers that don't need Mongoose machinery.
 */
export interface VoiceNoteLeadLike {
  _id: unknown;
  brand?: string;
  business_name?: string;
  owner_name?: string;
  tier?: 'A' | 'B' | 'C' | 'rejected';
  signals?: { detected_pains?: string[] };
  enrichment_data?: { web_research?: Record<string, unknown> };
}

export interface VoiceNoteScriptResult {
  script: string;
  /** 'kb' = rendered from an existing angle-matched whatsapp opener template
   *  (pre-vetted human copy); 'ai' = no whatsapp template exists for this
   *  angle, generated fresh via the 'opener_generation' AI task. Mirrors
   *  grounding-check's DraftSafetyInput.source semantics exactly. */
  source: 'kb' | 'ai';
  /** Carries the existing opener bandit-arm convention (`opener:<family>/<letter>`)
   *  for the KB path so a future caller can credit the SAME arm a text
   *  touch would; `AI:voice_note/<angle>` for the AI-fallback path. */
  variant_label: string;
}

const VOICE_NOTE_AI_SYSTEM = `You write short WhatsApp voice-note scripts for Acme, in a founder's warm, conversational Hinglish voice.
Anti-patterns (never do these): fake urgency, "Dear Sir/Madam", links, more than one CTA, inventing facts about the lead's business.
Write 2-3 short sentences (at most ~45 words total) meant to be read aloud as a personal voice note. End on a soft, low-pressure question.`;

/**
 * (lead, angle) -> script text. Tries the existing angle-keyed whatsapp opener
 * template path first (generateOpener, channel:'whatsapp') — no new template
 * system. Falls back to a direct AI call for angles with no whatsapp template.
 */
export async function generateVoiceNoteScript(
  lead: VoiceNoteLeadLike,
  angle: string,
  brand?: string,
): Promise<VoiceNoteScriptResult | null> {
  const resolvedBrand = brand ?? lead.brand ?? defaultBrand();
  const leadId = String(lead._id);
  const pains = lead.signals?.detected_pains ?? [];

  const wr = lead.enrichment_data?.web_research;
  const enrichment: Record<string, string> = { angle };
  if (wr?.business_summary) enrichment.business_summary = String(wr.business_summary);
  if (Array.isArray(wr?.product_focus)) enrichment.product_focus = (wr.product_focus as string[]).join(', ');
  if (wr?.owner_or_decision_maker) enrichment.decision_maker = String(wr.owner_or_decision_maker);

  const opener = await generateOpener({
    lead_id: leadId,
    brand: resolvedBrand,
    business_name: lead.business_name ?? 'there',
    ...(lead.owner_name && { owner_name: lead.owner_name }),
    tier: lead.tier && lead.tier !== 'rejected' ? lead.tier : 'C',
    channel: 'whatsapp',
    detected_pains: pains,
    enrichment,
  });
  if (opener) {
    return {
      script: opener.rendered_body,
      source: 'kb',
      variant_label: `opener:${opener.template_family}/${opener.variant_letter}`,
    };
  }

  // No whatsapp-channel opener template for this angle — fall back to a
  // direct AI call rather than leaving the angle uncovered.
  const user = [
    `Business: ${lead.business_name ?? 'there'}`,
    `Angle: ${angle}`,
    `Detected pains: ${pains.length > 0 ? pains.join(', ') : 'none'}`,
    `Language: hinglish`,
    '',
    'Write the voice-note script now.',
  ].join('\n');

  try {
    const res = await aiClient().call({
      task: 'opener_generation',
      brand: resolvedBrand,
      system: VOICE_NOTE_AI_SYSTEM,
      user,
      lead_id: leadId,
      max_tokens: 220,
      temperature: 0.7,
    });
    const text = (res.text ?? '').trim();
    if (!text) return null;
    return { script: text, source: 'ai', variant_label: `AI:voice_note/${angle}` };
  } catch (err) {
    log.warn({ err: (err as Error).message, angle }, 'AI voice-note script fallback failed');
    return null;
  }
}

// ============================================================
// Grounding-check gate (reused, not reimplemented)
// ============================================================

export interface VoiceNoteSafetyContext {
  brand: string;
  lead_id?: string;
  business_name?: string;
}

/**
 * Runs the script through the SAME grounding-check every AI text draft goes
 * through (grounding-check.ts's evaluateDraftSafety — Haiku claim-extraction +
 * corpus cross-check for 'ai'-sourced scripts, price-guard for every script
 * regardless of source). A flagged script alerts the operator via the exact
 * same buildHallucinationAlert text used for a flagged text draft. Callers
 * (generateVoiceNote below) block synthesis on `safety.flagged`.
 */
export async function checkVoiceNoteScriptSafety(
  script: VoiceNoteScriptResult,
  ctx: VoiceNoteSafetyContext,
): Promise<DraftSafetyResult> {
  const safety = await evaluateDraftSafety({
    body: script.script,
    brand: ctx.brand,
    source: script.source,
    ...(ctx.lead_id && { lead_id: ctx.lead_id }),
  });
  if (safety.flagged) {
    sendToOperator(
      ctx.brand,
      buildHallucinationAlert(ctx.business_name ?? 'lead', script.variant_label, safety),
    )
      .then((sent) => {
        if (!sent) log.warn({ lead_id: ctx.lead_id }, 'Voice-note hallucination alert not delivered — non-fatal');
      })
      .catch((err: Error) =>
        log.warn({ err: err.message }, 'Voice-note hallucination alert failed — non-fatal'),
      );
  }
  return safety;
}

// ============================================================
// TTS provider abstraction
// ============================================================

export interface SynthesizedVoiceNote {
  bytes: Buffer;
  mime_type: string;
  provider: 'mock' | 'elevenlabs';
  intro_clip_included: boolean;
}

export type TtsSynthesisResult =
  | { ok: true; audio: SynthesizedVoiceNote }
  | { ok: false; reason: string };

/** Deterministic placeholder used whenever the real Alex intro clip isn't on
 *  disk (mock mode, or the asset hasn't been recorded/provisioned yet) — the
 *  pipeline (and tests) never depend on a real audio file existing. */
export const MOCK_INTRO_CLIP_BYTES = Buffer.from('MOCK_FOUNDER_INTRO_CLIP_V1');

function resolveConfiguredPath(p: string): string {
  return isAbsolute(p) ? p : join(WORKSPACE_ROOT, p);
}

/** Loads the Alex intro clip referenced by
 *  outreach.whatsapp.voice_note.intro_clip_path (config, not hardcoded). */
function loadIntroClipBytes(): Buffer {
  const configuredPath = config().agent.outreach?.whatsapp?.voice_note?.intro_clip_path;
  if (!configuredPath) return MOCK_INTRO_CLIP_BYTES;
  try {
    return readFileSync(resolveConfiguredPath(configuredPath));
  } catch (err) {
    log.debug(
      { err: (err as Error).message, configuredPath },
      'Intro clip asset not found — using placeholder',
    );
    return MOCK_INTRO_CLIP_BYTES;
  }
}

/** Deterministic mock synthesis: the same script text always yields the same
 *  bytes (SHA-256 digest of the text) — no Math.random/Date.now — which is
 *  the whole point of a hermetic TTS mock usable with no API key. */
function mockSynthesizeBytes(scriptText: string): Buffer {
  const digest = createHash('sha256').update(scriptText).digest();
  return Buffer.concat([digest, digest]);
}

const ELEVENLABS_TTS_BASE_URL = 'https://api.elevenlabs.io/v1/text-to-speech';
// ElevenLabs' public sample voice — used only when no tts_voice_id is configured.
const DEFAULT_TTS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';

async function synthesizeViaElevenLabs(scriptText: string, apiKey: string): Promise<Buffer> {
  const voiceId = config().agent.outreach?.whatsapp?.voice_note?.tts_voice_id || DEFAULT_TTS_VOICE_ID;
  const res = await fetch(`${ELEVENLABS_TTS_BASE_URL}/${voiceId}`, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({ text: scriptText, model_id: 'eleven_multilingual_v2' }),
  });
  if (!res.ok) {
    throw new Error(`ElevenLabs TTS request failed: ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Synthesizes `scriptText` into audio bytes with the Alex intro clip
 * prepended. AI_PROVIDER_MODE=mock always uses the deterministic mock branch
 * (repo-wide dev-mode convention — no credential needed, byte-identical
 * output across runs). In live mode, absence of TTS_API_KEY makes synthesis
 * unavailable with a clear skip reason: never a throw, never fabricated mock
 * audio standing in for a real send, and never blocking any other capability.
 */
export async function synthesizeVoiceNote(scriptText: string): Promise<TtsSynthesisResult> {
  const introBytes = loadIntroClipBytes();

  if (env().AI_PROVIDER_MODE === 'mock') {
    return {
      ok: true,
      audio: {
        bytes: Buffer.concat([introBytes, mockSynthesizeBytes(scriptText)]),
        mime_type: 'audio/mpeg',
        provider: 'mock',
        intro_clip_included: true,
      },
    };
  }

  const apiKey = env().TTS_API_KEY;
  if (!apiKey) {
    return { ok: false, reason: 'voice_note_unavailable:no_TTS_API_KEY' };
  }

  try {
    const scriptBytes = await synthesizeViaElevenLabs(scriptText, apiKey);
    return {
      ok: true,
      audio: {
        bytes: Buffer.concat([introBytes, scriptBytes]),
        mime_type: 'audio/mpeg',
        provider: 'elevenlabs',
        intro_clip_included: true,
      },
    };
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'ElevenLabs TTS synthesis failed');
    return { ok: false, reason: 'voice_note_unavailable:tts_provider_error' };
  }
}

// ============================================================
// Top-level orchestration
// ============================================================

export type GenerateVoiceNoteResult =
  | { ok: true; script: VoiceNoteScriptResult; audio: SynthesizedVoiceNote; safety: DraftSafetyResult }
  | { ok: false; reason: string; safety?: DraftSafetyResult };

export interface GenerateVoiceNoteOptions {
  brand?: string;
  /** Test seam — bypass script generation with a fixed script (mirrors the
   *  eval harness's fixture `draft_override` convention). Production callers
   *  never set this; it exists so grounding-check gating is testable with a
   *  controlled script instead of depending on generated copy happening to
   *  contain a flaggable claim. */
  scriptOverride?: VoiceNoteScriptResult;
}

/** Full pipeline: script -> grounding-check gate -> TTS synthesis. A flagged
 *  script blocks synthesis entirely (never reaches the TTS call). */
export async function generateVoiceNote(
  lead: VoiceNoteLeadLike,
  angle: string,
  opts: GenerateVoiceNoteOptions = {},
): Promise<GenerateVoiceNoteResult> {
  const brand = opts.brand ?? lead.brand ?? defaultBrand();
  const script = opts.scriptOverride ?? (await generateVoiceNoteScript(lead, angle, brand));
  if (!script) return { ok: false, reason: 'script_generation_failed' };

  const safety = await checkVoiceNoteScriptSafety(script, {
    brand,
    lead_id: String(lead._id),
    ...(lead.business_name && { business_name: lead.business_name }),
  });
  if (safety.flagged) {
    return { ok: false, reason: 'grounding_check_flagged', safety };
  }

  const synthesis = await synthesizeVoiceNote(script.script);
  if (!synthesis.ok) return { ok: false, reason: synthesis.reason, safety };

  return { ok: true, script, audio: synthesis.audio, safety };
}
