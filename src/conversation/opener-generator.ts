/**
 * Opener generator — first-message creation path.
 *
 * NOT the planner. Openers are different:
 *   - Zero conversation context
 *   - Must invent the hook from enrichment
 *   - No question, no link in turn 1
 *   - Template-family + variant selection via opener-specific bandit
 *
 * Flow:
 *   1. Pick template_family eligible for this lead
 *   2. Bandit picks variant within family
 *   3. Render template with enrichment placeholders (no AI — pure interpolation)
 *   4. Haiku self-criticism pass (cheap quality gate)
 *   5. If criticism flags → retry different variant OR escalate
 *   6. Queue approval card to Telegram
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { aiClient } from './ai-client.js';
import { OpenerVariant } from '../db/models/opener-variant.js';
import { sampleBeta } from '../learning/bandit.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('opener-gen');

const __dirname = dirname(fileURLToPath(import.meta.url));
const OPENERS_DIR = join(__dirname, '..', '..', 'config', 'kb', 'openers');

export interface OpenerTemplateFamily {
  template_family: string;
  description: string;
  /** Sequence-step angle this family serves (soft_intro, case_study, …).
   *  generateOpener selects the family by matching this to ctx.enrichment.angle. */
  angle: string;
  applicable_when: {
    channel: 'whatsapp' | 'instagram' | 'email';
    tier?: 'A' | 'B' | 'C';
    persona?: string;
    required_enrichment: string[];
  };
  variants: OpenerVariantSpec[];
}

export interface OpenerVariantSpec {
  variant_letter: string;
  persona: 'brand_team' | 'founder_personal' | 'product_specialist';
  copy_template: string;
  language: 'en' | 'hi' | 'hinglish';
  required_placeholders: string[];
}

export interface OpenerContext {
  lead_id: string;
  /** Tenant/brand of the lead. Threaded into the self-criticism
   *  aiClient().call() so its AiCallLog row is brand-attributable. Set by the
   *  touch-runner from lead.brand; optional/defaulted (absent → defaultBrand()). */
  brand?: string;
  business_name: string;
  owner_name?: string;
  tier: 'A' | 'B' | 'C';
  channel: 'whatsapp' | 'instagram' | 'email';
  detected_pains: string[];
  enrichment: Record<string, string>; // {specific_detail_from_post, recent_collection_name, etc}
}

export interface OpenerOutput {
  template_family: string;
  variant_letter: string;
  persona: string;
  language: string;
  rendered_body: string;
  criticism_passed: boolean;
  criticism_notes?: string;
  retry_count: number;
}

const familiesCache: OpenerTemplateFamily[] = [];

export function loadOpenerFamilies(): void {
  familiesCache.length = 0;
  try {
    for (const file of readdirSync(OPENERS_DIR)) {
      if (!file.endsWith('.yaml')) continue;
      const raw = readFileSync(join(OPENERS_DIR, file), 'utf-8');
      const family = parseYaml(raw) as OpenerTemplateFamily;
      familiesCache.push(family);
    }
    log.info({ count: familiesCache.length }, 'Opener template families loaded');
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Opener families directory not found or empty');
  }
}

/**
 * Generate a single opener for this lead.
 * Returns null if no eligible families or all variants fail criticism.
 */
export async function generateOpener(ctx: OpenerContext): Promise<OpenerOutput | null> {
  if (familiesCache.length === 0) loadOpenerFamilies();

  // touch-runner passes business_name / owner_name as top-level OpenerContext
  // fields, NOT inside ctx.enrichment. Merge them in so both the
  // required_placeholders gate and renderTemplate can reference them. (business_name
  // is always set by the caller — defaults to 'there' — so the business_name-only
  // fallback variant always renders.)
  const enrichment: Record<string, string> = {
    ...ctx.enrichment,
    business_name: ctx.business_name,
    ...(ctx.owner_name ? { owner_name: ctx.owner_name } : {}),
  };

  // 1. Filter families by applicability (channel / tier / required_enrichment)
  const eligible = familiesCache.filter((f) => isApplicable(f, ctx, enrichment));
  if (eligible.length === 0) {
    log.warn({ lead_id: ctx.lead_id }, 'No eligible opener template families');
    return null;
  }

  // 2. Pick family by the step's angle (angle-keyed lookup). Channel is already
  //    filtered above, so at most one family per angle survives.
  const angle = ctx.enrichment.angle;
  const family = eligible.find((f) => f.angle === angle);
  if (!family) {
    log.warn({ lead_id: ctx.lead_id, angle, channel: ctx.channel }, 'No opener family for angle');
    return null;
  }

  // 3. Renderable variants = those whose required placeholders are all present.
  const renderable = family.variants.filter((v) => v.required_placeholders.every((p) => enrichment[p]));
  if (renderable.length === 0) {
    log.warn({ lead_id: ctx.lead_id, family: family.template_family }, 'No renderable variant (missing enrichment)');
    return null;
  }

  // 4. Build the bandit pool: pair each renderable variant with its OpenerVariant
  //    arm; honor status (skip retired). If the arm store is unavailable (e.g. no
  //    DB in a unit test), fall back to sequential rich->fallback order.
  const pool: Array<{ variant: OpenerVariantSpec; arm: OpenerArm | null }> = [];
  for (const v of renderable) {
    const arm = await getOrCreateOpenerArm(family.template_family, v, ctx.channel);
    if (arm?.status === 'retired') continue;
    pool.push({ variant: v, arm });
  }
  // Never leave nothing selectable — if all were retired, keep the renderable set.
  let candidates = pool.length > 0 ? pool : renderable.map((v) => ({ variant: v, arm: null }));

  // 5-7. Bandit-sample a variant; render; self-criticize; on failure resample
  //      (without replacement), up to maxRetries.
  const maxRetries = 3;
  let attempt = 0;
  while (candidates.length > 0 && attempt < maxRetries) {
    const pick = sampleOpenerCandidate(candidates);
    candidates = candidates.filter((c) => c !== pick);

    const rendered = renderTemplate(pick.variant.copy_template, enrichment);
    const criticism = await selfCriticize(rendered, ctx);

    if (criticism.passed) {
      if (pick.arm) void recordOpenerArmUse(family.template_family, pick.variant.variant_letter, ctx.channel).catch(() => undefined);
      return {
        template_family: family.template_family,
        variant_letter: pick.variant.variant_letter,
        persona: pick.variant.persona,
        language: pick.variant.language,
        rendered_body: rendered,
        criticism_passed: true,
        retry_count: attempt,
      };
    }
    log.info({ variant: pick.variant.variant_letter, criticism: criticism.notes }, 'Variant failed self-criticism, trying next');
    attempt++;
  }

  log.warn({ lead_id: ctx.lead_id, family: family.template_family }, 'All variants failed self-criticism');
  return null;
}

interface OpenerArm {
  status?: string;
  replies_7d?: number;
  sent_count?: number;
}

/** Get-or-create the OpenerVariant arm for (templateFamily, variant, channel).
 *  Returns null if the arm store is unavailable (no DB) so the caller falls back
 *  to sequential selection. Takes primitives (not a full family object) so the
 *  cold-WhatsApp template sampler can reuse it with a synthetic family key. */
async function getOrCreateOpenerArm(
  templateFamily: string,
  variant: { variant_letter: string; persona: string; language: string },
  channel: OpenerContext['channel'],
): Promise<OpenerArm | null> {
  try {
    const arm = await OpenerVariant.findOneAndUpdate(
      { template_family: templateFamily, variant_letter: variant.variant_letter, channel },
      {
        $setOnInsert: {
          template_family: templateFamily,
          variant_letter: variant.variant_letter,
          channel,
          persona: variant.persona,
          language: variant.language,
          status: 'exploring',
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    return (arm as OpenerArm) ?? null;
  } catch (err) {
    log.debug({ err: (err as Error).message }, 'Opener arm fetch failed — sequential fallback');
    return null;
  }
}

/** Thompson-sample over the pool using a Beta built from 7d reply stats. With no
 *  arm data (or no DB) this degrades to the first (richest) candidate.
 *  Exported so tests can prove the sampler exploits a real reply-rate skew once
 *  replies_7d is non-zero — no behavior change from exporting it. */
export function sampleOpenerCandidate(
  pool: Array<{ variant: OpenerVariantSpec; arm: OpenerArm | null }>,
): { variant: OpenerVariantSpec; arm: OpenerArm | null } {
  const haveArms = pool.some((p) => p.arm);
  if (!haveArms) return pool[0]!; // sequential rich->fallback
  let best = pool[0]!;
  let bestTheta = -1;
  for (const p of pool) {
    const replies = p.arm?.replies_7d ?? 0;
    const sent = p.arm?.sent_count ?? 0;
    const alpha = replies + 1;
    const beta = Math.max(0, sent - replies) + 1;
    const theta = sampleBeta(alpha, beta);
    if (theta > bestTheta) {
      bestTheta = theta;
      best = p;
    }
  }
  return best;
}

/** Record an opener variant use (increment sent/sample counts). Best-effort. */
async function recordOpenerArmUse(
  templateFamily: string,
  variantLetter: string,
  channel: OpenerContext['channel'],
): Promise<void> {
  await OpenerVariant.updateOne(
    { template_family: templateFamily, variant_letter: variantLetter, channel },
    { $inc: { sent_count: 1, sample_size: 1 }, $set: { last_used_at: new Date() } },
  );
}

/**
 * Namespace prefix for cold-WhatsApp Meta-template bandit arms. The arm's
 * `template_family` is `wa_template:<angle>` — deliberately NOT the bare literal
 * `wa_template` that the legacy single-template branch still emits. This
 * namespacing is the whole Q3 label-convention decision (see report):
 *   (a) the resulting label `opener:wa_template:<angle>/<letter>` stays inside
 *       parseOpenerVariantLabel's `^opener:([^/]+)\/(.+)$` regex;
 *   (b) creditOpenerReply credits it, because template_family !== 'wa_template'
 *       (its no-op carve-out keys on that EXACT string);
 *   (c) it never matches bandit.ts's KB-only parseVariantLabel, nor
 *       approval-autoflip's KB/cache/AI-only parseVariantLabelForStage —
 *       confirmed by grep, so no parser silently mis-buckets it.
 */
export const WA_TEMPLATE_ARM_PREFIX = 'wa_template:';

/** The OpenerVariant `template_family` for an angle's cold-WhatsApp template arms. */
export function waTemplateFamily(angle: string): string {
  return `${WA_TEMPLATE_ARM_PREFIX}${angle}`;
}

/** Coerce a config template language (BCP-47) into the OpenerVariant enum. */
function coerceArmLanguage(language: string): 'en' | 'hi' | 'hinglish' {
  return language === 'hi' || language === 'hinglish' ? language : 'en';
}

function waArmVariantSpec(letter: string, language: string): OpenerVariantSpec {
  return {
    variant_letter: letter,
    persona: 'brand_team',
    language: coerceArmLanguage(language),
    copy_template: '',
    required_placeholders: [],
  };
}

/**
 * Thompson-sample one cold-WhatsApp approved-template variant for an `angle`
 * that has >1 configured variant. Each variant maps to a real OpenerVariant arm
 * (template_family=`wa_template:<angle>`, channel='whatsapp'); the reply-rate
 * skew is exploited via the same sampleOpenerCandidate() the free-form opener
 * path uses. With no DB (unit env) it degrades deterministically to the first
 * variant. Returns { letter, template_family } so the caller can build the
 * creditable label `opener:wa_template:<angle>/<letter>`.
 *
 * The caller must only invoke this for the MULTI-variant case — a single-
 * template angle keeps the legacy no-arm `opener:wa_template/<angle>` label
 * (unchanged behavior; the credit no-op still applies to it).
 */
export async function sampleWhatsAppTemplateVariant(
  angle: string,
  variants: Array<{ letter: string; language: string }>,
  channel: OpenerContext['channel'] = 'whatsapp',
): Promise<{ letter: string; template_family: string } | null> {
  if (variants.length === 0) return null;
  const template_family = waTemplateFamily(angle);

  const pool: Array<{ variant: OpenerVariantSpec; arm: OpenerArm | null }> = [];
  for (const v of variants) {
    const variant = waArmVariantSpec(v.letter, v.language);
    const arm = await getOrCreateOpenerArm(template_family, variant, channel);
    if (arm?.status === 'retired') continue;
    pool.push({ variant, arm });
  }
  const candidates =
    pool.length > 0 ? pool : variants.map((v) => ({ variant: waArmVariantSpec(v.letter, v.language), arm: null }));

  const pick = sampleOpenerCandidate(candidates);
  if (pick.arm) void recordOpenerArmUse(template_family, pick.variant.variant_letter, channel).catch(() => undefined);
  return { letter: pick.variant.variant_letter, template_family };
}

/**
 * Parse an opener variant_label into its structural parts. Two shapes exist
 * (both emitted by touch-runner.ts's executeStep):
 *   "opener:<template_family>/<variant_letter>" — free-form picks; these map
 *     1:1 onto a real OpenerVariant arm (see getOrCreateOpenerArm above).
 *   "opener:wa_template/<angle>" — cold-WhatsApp Meta-template picks;
 *     template_family is literally "wa_template" and the second segment is the
 *     strategy angle, not a bandit-selected letter. There is no OpenerVariant
 *     arm for this branch (Meta templates aren't variant-selected — see the
 *     isWhatsApp && !inWindow branch in executeStep, which never calls
 *     getOrCreateOpenerArm/recordOpenerArmUse at all).
 * Returns null for non-opener labels (KB:/cache:/AI:/etc — bandit.ts's
 * parseVariantLabel owns those; deliberately NOT merged with it
 * fix notes on why opener labels stay off that regex).
 */
export function parseOpenerVariantLabel(
  label: string,
): { template_family: string; variant_letter: string } | null {
  const match = label.match(/^opener:([^/]+)\/(.+)$/);
  if (!match) return null;
  return { template_family: match[1]!, variant_letter: match[2]! };
}

/**
 * Credit a reply against the opener variant that earned it, so replies_7d
 * (read by sampleOpenerCandidate above) reflects reality instead of staying
 * permanently zero. Called by touch-runner's detectReplyOrAdvance at
 * the one moment a reply is confirmed against a still-active sequence's most
 * recently sent touch. Best-effort: no-ops for the wa_template branch (no arm
 * exists to credit) and for any label that isn't an opener label at all.
 */
export async function creditOpenerReply(
  variantLabel: string,
  channel: OpenerContext['channel'],
  brand: string = defaultBrand(),
): Promise<void> {
  const parsed = parseOpenerVariantLabel(variantLabel);
  if (!parsed || parsed.template_family === 'wa_template') return;
  await OpenerVariant.updateOne(
    withBrand(brand, { template_family: parsed.template_family, variant_letter: parsed.variant_letter, channel }),
    { $inc: { replies_7d: 1 } },
  );
}

function isApplicable(
  family: OpenerTemplateFamily,
  ctx: OpenerContext,
  enrichment: Record<string, string>,
): boolean {
  if (family.applicable_when.channel !== ctx.channel) return false;
  if (family.applicable_when.tier && family.applicable_when.tier !== ctx.tier) return false;
  const requiredFields = family.applicable_when.required_enrichment ?? [];
  for (const field of requiredFields) {
    if (!enrichment[field]) return false;
  }
  return true;
}

function renderTemplate(template: string, enrichment: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => enrichment[key] ?? `{{${key}}}`);
}

interface CriticismResult {
  passed: boolean;
  notes?: string;
  flag_type?: 'hallucination' | 'competitor' | 'pricing' | 'generic' | 'off_brand';
}

async function selfCriticize(rendered: string, ctx: OpenerContext): Promise<CriticismResult> {
  const system = `You are reviewing a sales opener message before it gets sent to a lead.
Flag ANY of the following issues:
  - hallucination: makes claims about the lead's business not in the enrichment context
  - competitor: mentions competitors by name (for example LedgerPro) negatively
  - pricing: makes specific pricing claims
  - generic: could apply to any lead (no specific detail from THIS lead)
  - off_brand: tone wrong for Acme (too pushy, too salesy, English when should be Hinglish, etc)

Respond with exactly one of:
  OK
  FLAGGED: <type>: <one-line reason>`;

  const userPrompt = `Lead context:
Business: ${ctx.business_name}
Channel: ${ctx.channel}
Detected pains: ${ctx.detected_pains.join(', ') || 'none'}
Enrichment data available: ${Object.keys(ctx.enrichment).join(', ')}

Opener to review:
"""
${rendered}
"""

Verdict:`;

  try {
    const res = await aiClient().call({
      task: 'self_criticism',
      ...(ctx.brand && { brand: ctx.brand }),
      system,
      user: userPrompt,
      lead_id: ctx.lead_id,
      max_tokens: 150,
      temperature: 0.2,
    });

    const text = (res.text ?? 'OK').trim();
    if (text.startsWith('OK')) return { passed: true };

    const flagMatch = text.match(/^FLAGGED:\s*(\w+):\s*(.+)$/);
    if (flagMatch) {
      return {
        passed: false,
        flag_type: flagMatch[1] as CriticismResult['flag_type'],
        notes: flagMatch[2],
      };
    }

    // Unexpected format — fail-safe to passed (don't block on unparseable response)
    log.warn({ text }, 'Self-criticism response unparseable; passing through');
    return { passed: true };
  } catch (err) {
    log.error({ err }, 'Self-criticism call failed; passing through');
    return { passed: true };
  }
}
