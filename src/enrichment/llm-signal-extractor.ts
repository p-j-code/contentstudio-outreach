/**
 * LLM-based signal extractor (`llm_signal_extractor`).
 *
 * Runs AFTER the raw-text-filling providers (lead_profile_from_web,
 * lead_profile_from_website) — it contributes no new
 * fetch of its own, only a cheap Gemini Flash pass over whatever website
 * text those providers already gathered — and BEFORE channel_validator/
 * icp_scorer. Derives `signals.{celebration_focus, custom_cake_specialist,
 * bread_focus_vs_cake, target_demographic}`.
 *
 * INPUT: concatenates `enrichment_data.web_research.business_summary` (the
 * AI-written 1-2 sentence summary from website research),
 * the text snippet an earlier provider already persisted. `website_profile` stores
 * only structured fields (no raw text blob), so its `business_name`/
 * `owner_name` are folded in as labeled context lines, not primary text.
 *
 * MODE SPLIT: the AI call always goes through aiClient(), which already
 * short-circuits to the deterministic mock provider under
 * AI_PROVIDER_MODE=mock — no separate credential gate needed here (unlike
 * the Places-key-gated enricher, this provider has no external
 * credential of its own to check).
 *
 * COST: ~₹0.02-0.05/lead (Gemini Flash, same tier as `enrichment_summary`).
 */

import type {
  EnrichmentProvider,
  EnrichmentResult,
  LeadEnrichment,
  LeadHydrated,
} from './types.js';
import { aiClient } from '../conversation/ai-client.js';
import { defaultBrand } from '../config/brand.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { withinLeadBudget } from './budget.js';

const log = createLogger('enrichment:llm-signal-extractor');

const STALENESS_DAYS = 30;
/** Conservative per-call cost estimate for the Gemini Flash llm_signal_extraction call. */
const AI_CALL_ESTIMATE_INR = 0.1;

type BreadFocus = 'bread_focus' | 'cake_focus' | 'mixed';
const VALID_BREAD_FOCUS = new Set<string>(['bread_focus', 'cake_focus', 'mixed']);

interface SignalExtraction {
  celebration_focus: boolean;
  custom_cake_specialist: boolean;
  bread_focus_vs_cake: BreadFocus | null;
  target_demographic: string | null;
}

export const llmSignalExtractorProvider: EnrichmentProvider = {
  name: 'llm_signal_extractor',

  applicable(lead: LeadHydrated): boolean {
    if (config().agent.enrichment?.llm_signal_extraction?.enabled === false) return false;
    if (gatherResearchText(lead).trim().length === 0) return false;

    const prev = (lead.enrichment_data as { llm_signal_extraction?: { researched_at?: string } } | undefined)
      ?.llm_signal_extraction?.researched_at;
    if (prev) {
      const ageDays = (Date.now() - new Date(prev).getTime()) / (24 * 60 * 60 * 1000);
      if (ageDays < (config().agent.enrichment?.llm_signal_extraction?.staleness_days ?? STALENESS_DAYS)) {
        return false;
      }
    }
    return true;
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const text = gatherResearchText(lead);
    if (!text.trim()) return { provider: this.name, ok: false, error: 'no_research_text' };

    const budget = await withinLeadBudget(String(lead._id), AI_CALL_ESTIMATE_INR);
    if (!budget.ok) {
      return { provider: this.name, ok: false, error: `lead_budget_exceeded:${budget.spent}/${budget.cap}` };
    }

    let extraction: SignalExtraction | null;
    let cost_inr = 0;
    try {
      const result = await aiClient().call({
        task: 'llm_signal_extraction',
        brand: lead.brand ?? defaultBrand(),
        system: EXTRACTION_SYSTEM,
        user: text,
        max_tokens: 200,
        temperature: 0,
        lead_id: String(lead._id),
      });
      cost_inr = result.cost_inr ?? 0;
      extraction = parseExtraction(result.text ?? '');
    } catch (err) {
      log.warn({ lead_id: String(lead._id), err: (err as Error).message }, 'LLM signal extraction failed');
      return { provider: this.name, ok: false, error: `ai_call_failed: ${(err as Error).message}` };
    }

    if (!extraction) {
      return { provider: this.name, ok: false, error: 'extraction_parse_failed' };
    }

    const updates: LeadEnrichment = {
      signals: {
        ...(extraction.celebration_focus && { celebration_focus: true }),
        ...(extraction.custom_cake_specialist && { custom_cake_specialist: true }),
        ...(extraction.bread_focus_vs_cake && { bread_focus_vs_cake: extraction.bread_focus_vs_cake }),
        ...(extraction.target_demographic && { target_demographic: extraction.target_demographic }),
      },
      enrichment_data: {
        llm_signal_extraction: {
          ...extraction,
          researched_at: new Date().toISOString(),
          cost_inr,
        },
      },
    };

    log.info(
      {
        lead_id: String(lead._id),
        custom_cake_specialist: extraction.custom_cake_specialist,
        bread_focus_vs_cake: extraction.bread_focus_vs_cake,
        target_demographic: extraction.target_demographic,
        cost_inr,
      },
      'LLM signal extraction complete',
    );

    return { provider: this.name, ok: true, updates };
  },
};

// ============================================================
// Research-text gathering — reuses text already persisted by earlier providers
// ============================================================

function gatherResearchText(lead: LeadHydrated): string {
  const ed = (lead.enrichment_data ?? {}) as {
    web_research?: { business_summary?: string };
    website_profile?: { business_name?: string; owner_name?: string };
  };

  const segments: string[] = [];
  if (ed.web_research?.business_summary) segments.push(`Business summary: ${ed.web_research.business_summary}`);
  if (ed.website_profile?.business_name) segments.push(`Website business name: ${ed.website_profile.business_name}`);
  if (ed.website_profile?.owner_name) segments.push(`Website owner: ${ed.website_profile.owner_name}`);
  return segments.join('\n');
}

// ============================================================
// AI extraction prompt + parsing
// ============================================================

const EXTRACTION_SYSTEM = `You extract structured signals from short business-summary/bio snippets about an Indian bakery, for a B2B sales pipeline selling software to independent BAKERIES.
Read the provided text. Be conservative: if something is not clearly evident, use null / false — never guess.

Respond with ONLY a JSON object (no prose, no markdown fences) matching exactly:
{
  "celebration_focus": boolean,                              // emphasizes celebration cakes (birthday, wedding, anniversary, fondant, tiered)
  "custom_cake_specialist": boolean,                         // explicitly positions itself as a DEDICATED/exclusive custom-cake specialist (stronger than just celebration_focus — a general bakery that also makes celebration cakes is NOT a specialist)
  "bread_focus_vs_cake": "bread_focus"|"cake_focus"|"mixed"|null,  // primary product category emphasis, or null if not evident
  "target_demographic": string|null                      // short label for the customer segment implied by the text (e.g. "celebration_hosts", "daily_bread_shoppers", "gift_buyers"), or null if not evident
}`;

function parseExtraction(text: string): SignalExtraction | null {
  if (!text) return null;
  const fenced = text.replace(/```json|```/g, '');
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
    const breadFocus =
      typeof parsed.bread_focus_vs_cake === 'string' && VALID_BREAD_FOCUS.has(parsed.bread_focus_vs_cake)
        ? (parsed.bread_focus_vs_cake as BreadFocus)
        : null;
    return {
      celebration_focus: parsed.celebration_focus === true,
      custom_cake_specialist: parsed.custom_cake_specialist === true,
      bread_focus_vs_cake: breadFocus,
      target_demographic:
        typeof parsed.target_demographic === 'string' && parsed.target_demographic.trim()
          ? parsed.target_demographic.trim().slice(0, 60)
          : null,
    };
  } catch {
    return null;
  }
}
