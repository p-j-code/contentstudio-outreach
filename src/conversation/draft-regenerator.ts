/**
 * Draft regeneration — backs the approval card's Redraft ("🔄 New draft") and
 * Persona ("👤 Switch persona") actions.
 *
 * Redraft is source-aware (inferred from the draft's own `variant_label`):
 *   - KB / KB-semantic, with an alternate variant for the same intent →
 *     swap to that variant's `copy_template` (free — no AI call, credits the
 *     NEW letter's bandit arm, mirrors how the orchestrator picks a variant
 *     for a fresh KB match).
 *   - Everything else (cache/AI-sourced, or a single-variant KB intent with
 *     no alternate to swap to) → one AI call instructed to produce a
 *     materially different angle on the SAME intent.
 *
 * Persona always regenerates via AI with the chosen persona's tone-overlay
 * instruction, regardless of the draft's original source — a KB-vetted
 * template can't be re-toned without a rewrite. Its output is labelled
 * `AI:<intent>` (no bandit arm), mirroring the Edit case's `manually edited`
 * convention: content the operator/an ad-hoc rewrite touched shouldn't credit
 * or blame a KB variant it no longer matches verbatim.
 */

import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { config } from '../config/loader.js';
import { getIntent } from './kb-matcher.js';
import { parseVariantLabelForStage } from './approval-autoflip.js';
import { aiClient } from './ai-client.js';
import { leadTemplateVars, renderTemplate, type NamedLead } from './template-vars.js';

const log = createLogger('draft-regenerator');

export interface TelegramPersona {
  key: string;
  label: string;
  instruction: string;
}

/** Default persona set (brief's open-question default) — used whenever a
 *  brand has no `telegram.personas` configured in agent.yaml/an overlay. */
export const DEFAULT_TELEGRAM_PERSONAS: TelegramPersona[] = [
  {
    key: 'formal',
    label: '🎩 Formal',
    instruction:
      'Rewrite this draft in a more formal, professional register — full sentences, no slang or emoji, ' +
      'respectful address (e.g. "Namaskar", "Kindly"). Keep the same facts and offer; do not add new claims or prices.',
  },
  {
    key: 'warm',
    label: '🤗 Warm',
    instruction:
      'Rewrite this draft in a warmer, more personable and friendly tone — conversational Hinglish is fine, ' +
      'a light emoji is okay. Keep the same facts and offer; do not add new claims or prices.',
  },
  {
    key: 'brief',
    label: '✂️ Brief',
    instruction:
      'Rewrite this draft to be as short and to-the-point as possible — one or two sentences, no filler. ' +
      'Keep the same core ask/offer; do not add new claims or prices.',
  },
];

/** Brand-overlay-aware persona list — falls back to
 *  DEFAULT_TELEGRAM_PERSONAS when the brand has none configured. */
export function resolveTelegramPersonas(brand: string = defaultBrand()): TelegramPersona[] {
  const configured = config().forBrand(brand).agent.telegram?.personas;
  return configured && configured.length > 0 ? configured : DEFAULT_TELEGRAM_PERSONAS;
}

/** Minimal shape draft-regenerator needs from a draft Message — decoupled
 *  from Mongoose typing so it's directly unit-testable with a plain object. */
export interface RegenerationSourceDraft {
  body: string;
  variant_label?: string | null;
  channel: string;
  brand?: string | null;
}

export interface RegeneratedDraft {
  body: string;
  variant_label: string;
  ai_cost_inr: number;
  ai_model?: string;
}

const KB_VARIANT_RE = /^(KB(?:-\w+)?):([^/]+)\/([A-Za-z0-9_]+)$/;

/** Alternate (different-letter) channel-compatible variant for the same
 *  intent, or undefined if none exists — mirrors kb-matcher.ts's pickVariant
 *  channel filter but deterministically EXCLUDES the current letter instead
 *  of bandit-sampling (which could re-pick the same one). */
function pickAlternateKbVariant(
  intent: ReturnType<typeof getIntent>,
  channel: string,
  excludeLetter: string,
): { variant_letter: string; copy_template: string } | undefined {
  if (!intent) return undefined;
  const compatible = intent.variants.filter((v) => {
    if (!v.channel_constraints || v.channel_constraints.length === 0) return true;
    return v.channel_constraints.includes('any') || v.channel_constraints.includes(channel);
  });
  return compatible.find((v) => v.variant_letter !== excludeLetter);
}

/** Redraft: cheap KB-variant swap when one exists, else an AI "different angle" rewrite.
 *  `lead` fills the blanks in the swapped-in template. */
export async function regenerateForRedraft(
  draft: RegenerationSourceDraft,
  lead: NamedLead | null | undefined,
): Promise<RegeneratedDraft> {
  const brand = draft.brand ?? defaultBrand();
  const label = draft.variant_label ?? '';
  const kbMatch = label.match(KB_VARIANT_RE);
  if (kbMatch) {
    const tier = kbMatch[1]!;
    const intentKey = kbMatch[2]!;
    const letter = kbMatch[3]!;
    const intent = getIntent(intentKey, brand);
    const alt = pickAlternateKbVariant(intent, draft.channel, letter);
    if (alt) {
      log.info(
        { intent: intentKey, from: letter, to: alt.variant_letter, tier },
        'Redraft: swapped to an alternate KB variant (free, no AI call)',
      );
      return {
        body: renderTemplate(alt.copy_template, leadTemplateVars(lead ?? {})),
        variant_label: `${tier}:${intentKey}/${alt.variant_letter}`,
        ai_cost_inr: 0,
      };
    }
  }
  return regenerateViaAi(draft, 'redraft');
}

/** Persona: always an AI rewrite carrying the chosen persona's tone instruction. */
export async function regenerateForPersona(
  draft: RegenerationSourceDraft,
  persona: TelegramPersona,
): Promise<RegeneratedDraft> {
  return regenerateViaAi(draft, 'persona', persona);
}

const REDRAFT_INSTRUCTION =
  'Produce a materially different angle on this message — same intent, meaningfully different opening, ' +
  'structure, and wording. Keep it accurate to the same offer/facts; do not invent new claims or prices.';

const REGENERATION_SYSTEM_PROMPT =
  'You are rewriting an outbound sales message for Acme, a B2B SaaS for Indian bakeries. ' +
  'Keep the same core offer and facts — do not invent new claims, features, or prices. Hinglish-friendly, ' +
  'WhatsApp-appropriate tone, unless the instruction below asks for a different register.';

async function regenerateViaAi(
  draft: RegenerationSourceDraft,
  mode: 'redraft' | 'persona',
  persona?: TelegramPersona,
): Promise<RegeneratedDraft> {
  const brand = draft.brand ?? defaultBrand();
  const parsed = parseVariantLabelForStage(draft.variant_label ?? '');
  const intent = parsed?.intent ?? 'unknown';
  const instruction = mode === 'persona' ? persona!.instruction : REDRAFT_INSTRUCTION;

  const user = [
    'Original draft:',
    draft.body,
    '',
    `Intent: ${intent}`,
    `Mode: ${mode}`,
    ...(persona ? [`Persona key: ${persona.key}`, `Persona label: ${persona.label}`] : []),
    `Instruction: ${instruction}`,
  ].join('\n');

  const result = await aiClient().call({
    task: 'draft_regeneration',
    brand,
    system: REGENERATION_SYSTEM_PROMPT,
    user,
    max_tokens: 500,
  });

  const body = (result.text ?? draft.body).trim();
  return {
    body,
    // Any AI-touched regeneration (redraft fallback or persona) no longer
    // matches vetted KB copy verbatim — label it `AI:<intent>` (no bandit arm),
    // same reasoning as the Edit case's `manually edited` label.
    variant_label: `AI:${intent}`,
    ai_cost_inr: result.cost_inr,
    ai_model: result.model,
  };
}
