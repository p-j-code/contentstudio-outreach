/**
 * WhatsApp template registry — maps sequence angles ("soft_intro", "case_study",
 * etc.) to the approved Meta Business Manager templates we send for cold WA.
 *
 * Operator wires templates by approving them in WBM, then adding entries here:
 *
 *   outreach:
 *     whatsapp:
 *       templates:
 *         soft_intro:
 *           name: demo_warm_intro_v1     # exact approved name
 *           language: en
 *           body_params: [business_name, decision_maker]
 *
 * `body_params` is an ordered list of keys we pull from the lead at render time
 * (business_name, decision_maker, area, product_focus, recent_collection_name).
 * If a required key is missing on the lead, we fall back to a sane string ("",
 * "there", etc.) rather than fail — Meta rejects empty params with 132000.
 */

import { config } from '../config/loader.js';
import type { HydratedDocument } from 'mongoose';
import type { LeadDoc } from '../db/models/lead.js';

type LeadHydrated = HydratedDocument<LeadDoc>;

export interface WhatsAppTemplateSpec {
  name: string;
  language: string;
  body_params: string[];
}

/** One approved-template variant for an angle. `letter` is the bandit-arm key
 *  ('A', 'B', …). A single-object config entry normalizes to a lone 'A'. */
export interface WhatsAppTemplateVariant {
  letter: string;
  spec: WhatsAppTemplateSpec;
}

export interface RenderedTemplate {
  template_name: string;
  language: string;
  body_params: string[];     // positional values, ready for {{1}}, {{2}}, ...
  /** Human-readable preview built from the params, for the approval card / DB. */
  preview: string;
}

/** Runtime shape guard: a config value is a single flat template spec (today's
 *  shape) when it carries a string `name`; otherwise it is a letter-keyed map of
 *  variants (the P3 multi-variant shape). */
function isSingleSpec(v: unknown): v is WhatsAppTemplateSpec {
  return Boolean(v) && typeof (v as { name?: unknown }).name === 'string';
}

function rawTemplatesConfig(): Record<string, unknown> {
  return (config().agent.outreach?.whatsapp?.templates ?? {}) as Record<string, unknown>;
}

/**
 * All configured template variants for an angle, in stable letter order.
 * Backward compatible: a single-object entry returns one implicit 'A' variant;
 * a letter-keyed map returns each declared variant. Empty when the angle has no
 * template configured.
 */
export function listWhatsAppTemplateVariants(angle: string): WhatsAppTemplateVariant[] {
  const entry = rawTemplatesConfig()[angle];
  if (!entry) return [];
  if (isSingleSpec(entry)) return [{ letter: 'A', spec: entry }];
  const out: WhatsAppTemplateVariant[] = [];
  for (const letter of Object.keys(entry as Record<string, unknown>).sort()) {
    const spec = (entry as Record<string, unknown>)[letter];
    if (isSingleSpec(spec)) out.push({ letter, spec });
  }
  return out;
}

export function listWhatsAppTemplates(): Record<string, WhatsAppTemplateSpec> {
  // Representative (first) variant per angle — for callers that only need a
  // name/language to gate on (e.g. the channel-selector platform preflight).
  const out: Record<string, WhatsAppTemplateSpec> = {};
  for (const angle of Object.keys(rawTemplatesConfig())) {
    const first = listWhatsAppTemplateVariants(angle)[0];
    if (first) out[angle] = first.spec;
  }
  return out;
}

/**
 * Resolve the template spec for an angle. With `letter`, returns that specific
 * variant (null if it doesn't exist); without it, the first/representative
 * variant (backward compatible with the single-object shape).
 */
export function getWhatsAppTemplateForAngle(angle: string, letter?: string): WhatsAppTemplateSpec | null {
  const variants = listWhatsAppTemplateVariants(angle);
  if (variants.length === 0) return null;
  if (letter) return variants.find((v) => v.letter === letter)?.spec ?? null;
  return variants[0]!.spec;
}

/**
 * Build positional param values from a lead + strategy angle. Returns null if
 * no template is configured for the angle (caller should fall back / park).
 * `letter` selects a specific variant (P3 bandit pick); absent → first variant.
 */
export function renderWhatsAppTemplate(
  angle: string,
  lead: LeadHydrated,
  letter?: string,
): RenderedTemplate | null {
  const spec = getWhatsAppTemplateForAngle(angle, letter);
  if (!spec) return null;

  const wr = (lead.enrichment_data as { web_research?: Record<string, unknown> } | undefined)?.web_research;
  const ownerName = (lead as { owner_name?: string }).owner_name;
  const businessName = lead.business_name ?? 'there';
  const area = (lead.geo as { area?: string } | undefined)?.area ?? (lead.geo as { city?: string } | undefined)?.city ?? '';
  const productFocus = Array.isArray(wr?.product_focus)
    ? (wr!.product_focus as string[]).join(', ')
    : '';
  const decisionMaker =
    ownerName ?? (typeof wr?.owner_or_decision_maker === 'string' ? wr.owner_or_decision_maker as string : 'there');

  const valueOf = (key: string): string => {
    switch (key) {
      case 'business_name': return businessName;
      case 'decision_maker': return decisionMaker;
      case 'owner_name': return ownerName ?? decisionMaker;
      case 'area': return area;
      case 'city': return (lead.geo as { city?: string } | undefined)?.city ?? '';
      case 'product_focus': return productFocus || 'baked goods';
      default: {
        const wrVal = wr?.[key];
        if (typeof wrVal === 'string') return wrVal;
        if (Array.isArray(wrVal)) return (wrVal as unknown[]).join(', ');
        return '';
      }
    }
  };

  // Meta rejects empty params with 132000 — substitute a neutral placeholder so
  // sends don't fail on partially-enriched leads.
  const body_params = spec.body_params.map((k) => {
    const v = valueOf(k);
    return v && v.trim().length > 0 ? v : neutralFor(k);
  });

  const preview = buildPreview(spec, body_params);
  return {
    template_name: spec.name,
    language: spec.language,
    body_params,
    preview,
  };
}

function neutralFor(key: string): string {
  if (key === 'business_name') return 'your business';
  if (key === 'decision_maker' || key === 'owner_name') return 'there';
  if (key === 'area' || key === 'city') return 'your area';
  return '—';
}

function buildPreview(spec: WhatsAppTemplateSpec, params: string[]): string {
  // We don't have the literal template text (it lives in WBM), so the preview
  // is a structured summary the operator can sanity-check before approving.
  const paramLines = spec.body_params.map((k, i) => `  ${i + 1}. ${k} = ${params[i] ?? ''}`).join('\n');
  return `[WA template] ${spec.name} (${spec.language})\n${paramLines}`;
}
