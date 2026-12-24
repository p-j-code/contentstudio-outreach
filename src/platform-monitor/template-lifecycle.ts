/**
 * Template lifecycle — close the loop on rejected/paused WhatsApp templates:
 * improve the content, version it, and resubmit for Meta approval.
 *
 * Meta's rules shape this:
 *  - A rejected template can be fixed and resubmitted; the rejection reason
 *    tells you what to change.
 *  - APPROVED templates can't be reworded in place — you submit a NEW version.
 *  - Repeated/blind resubmissions of identical content get your review access
 *    restricted, and duplicate content is itself a rejection reason. So we
 *    ALWAYS version the name, ALWAYS require the body to differ, cap attempts,
 *    and recommend an appeal (a human action in WhatsApp Manager — there is no
 *    appeal API) when the reason looks like a mistaken reject rather than a
 *    structural fix.
 *
 * Control is config-driven (`platform_monitor.template_resubmit_mode`):
 *   off | operator_confirm (default) | auto_draft_approve | auto.
 *
 * The pure helpers (versioning, diff guard, appeal classifier, proposal
 * assembly, request-body builder) are exported for unit tests; AI + HTTP are
 * behind injectable seams.
 */

import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { aiClient, type AiCallOptions, type AiCallResult, type AiTool } from '../conversation/ai-client.js';
import { sendPlatformAlert } from './alerts.js';
import { platformMonitorConfig, wabaId } from './config.js';
import { reconcileSingleTemplate } from './reconcile.js';
import {
  clearSubmitInFlight,
  clearTemplateProposal,
  getTemplateState,
  markSuperseded,
  recordResubmit,
  setSubmitInFlight,
  setTemplateProposal,
  upsertTemplate,
} from './store.js';

const log = createLogger('platform-monitor:template-lifecycle');

const GRAPH_BASE = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';

// ============================================================
// Types
// ============================================================
export interface TemplateComponent {
  type: string; // BODY | HEADER | FOOTER | BUTTONS
  format?: string;
  text?: string;
  buttons?: unknown[];
  example?: unknown;
  [k: string]: unknown;
}

/** Structured output we ask the model for. */
export interface AiTemplateFix {
  body_text: string;
  category?: string;
  example_values?: string[];
  footer_text?: string;
  rationale: string;
  change_summary: string;
}

export interface AppealVerdict {
  recommendation: 'resubmit' | 'appeal' | 'review';
  why: string;
}

export interface TemplateProposal {
  original_name: string;
  base_name: string;
  new_name: string;
  language: string;
  category: string;
  components: TemplateComponent[];
  example_values: string[];
  rationale: string;
  change_summary: string;
  appeal: AppealVerdict;
}

/** Shape written to PlatformState.pending_proposal by runProposeAndMaybeSubmit.
 * Note: TemplateProposal calls the appeal field 'appeal'; in the stash it is
 * stored as 'appeal_recommendation'. Always read it via this type, never via
 * a TemplateProposal cast. */
export interface PendingProposalStash {
  new_name: string;
  language: string;
  category: string;
  components: TemplateComponent[];
  example_values: string[];
  rationale: string;
  change_summary: string;
  appeal_recommendation: AppealVerdict;
  created_at: Date;
}

// ============================================================
// Pure helpers (unit-tested)
// ============================================================

/** Strip a trailing `_vN` version suffix. */
export function baseName(name: string): string {
  return name.replace(/_v\d+$/i, '');
}

/** Next version name: `foo` → `foo_v2`, `foo_v2` → `foo_v3`. */
export function nextVersionName(name: string): string {
  const m = name.match(/^(.*)_v(\d+)$/i);
  if (m) return `${m[1]}_v${Number(m[2]) + 1}`;
  return `${name}_v2`;
}

function asComponents(raw: unknown): TemplateComponent[] {
  return Array.isArray(raw) ? (raw as TemplateComponent[]) : [];
}

/** Pull the BODY text out of a components array. */
export function extractBodyText(components: unknown): string {
  const body = asComponents(components).find((c) => (c.type ?? '').toUpperCase() === 'BODY');
  return (body?.text ?? '').trim();
}

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * True when the new body meaningfully differs from the old — the guard against
 * submitting a duplicate (an automatic rejection + an account-trust hit).
 */
export function mustDiffer(oldComponents: unknown, newBodyText: string): boolean {
  return normalizeText(extractBodyText(oldComponents)) !== normalizeText(newBodyText);
}

/**
 * Heuristic: should we resubmit a fix, or appeal (when the reject looks wrong),
 * or just review manually? Structural/policy cues → resubmit; vague/empty or
 * "duplicate"/"error" cues → appeal/review.
 */
export function classifyResubmitVsAppeal(reason: string | null | undefined): AppealVerdict {
  const r = (reason ?? '').toLowerCase();
  if (!r) return { recommendation: 'review', why: 'No rejection reason recorded — check WhatsApp Manager before acting.' };
  const structural = ['format', 'variable', 'placeholder', 'curly', 'brace', 'newline', 'url', 'link', 'sample', 'category', 'tag_content', 'parameter'];
  if (structural.some((k) => r.includes(k))) {
    return { recommendation: 'resubmit', why: 'Reason points to a structural/format/category fix — edit and resubmit.' };
  }
  if (r.includes('duplicate')) {
    return { recommendation: 'review', why: 'Duplicate content — change wording substantially or reuse the existing approved template.' };
  }
  if (r.includes('incorrect') || r.includes('error') || r.includes('mistake')) {
    return { recommendation: 'appeal', why: 'Reject looks mistaken — appeal in WhatsApp Manager rather than resubmitting.' };
  }
  // Generic policy rejections: a content rewrite is the usual fix, but flag for a look.
  return { recommendation: 'resubmit', why: 'Likely a content/policy wording issue — rewrite to be clear and non-promotional, then resubmit.' };
}

/**
 * Assemble a concrete proposal from the current template doc + the model's fix.
 * Pure: versioning, component assembly, and the must-differ guard. Throws if the
 * model returned an unchanged body (we never submit duplicates).
 */
export function assembleProposal(
  current: { name: string; language?: string | null; category?: string | null; reason?: string | null; components?: unknown },
  ai: AiTemplateFix,
): TemplateProposal {
  const newBody = (ai.body_text ?? '').trim();
  if (!newBody) throw new Error('AI returned an empty body');
  if (!mustDiffer(current.components, newBody)) {
    throw new Error('Proposed body is identical to the current one — refusing to resubmit a duplicate');
  }

  const language = current.language ?? 'en';
  const category = (ai.category ?? current.category ?? 'UTILITY').toUpperCase();
  const example = (ai.example_values ?? []).filter((v) => typeof v === 'string' && v.length > 0);

  // Start from the existing components, swap BODY, and (if provided) FOOTER.
  const kept = asComponents(current.components).filter((c) => {
    const t = (c.type ?? '').toUpperCase();
    if (t === 'BODY') return false;
    if (t === 'FOOTER' && ai.footer_text) return false;
    return true;
  });
  const bodyComponent: TemplateComponent = { type: 'BODY', text: newBody };
  if (example.length > 0) bodyComponent.example = { body_text: [example] };
  const components: TemplateComponent[] = [bodyComponent, ...kept];
  if (ai.footer_text) components.push({ type: 'FOOTER', text: ai.footer_text });

  return {
    original_name: current.name,
    base_name: baseName(current.name),
    new_name: nextVersionName(current.name),
    language,
    category,
    components,
    example_values: example,
    rationale: ai.rationale ?? '',
    change_summary: ai.change_summary ?? '',
    appeal: classifyResubmitVsAppeal(current.reason),
  };
}

/** Build the WhatsApp Business Management API create-template request body. */
export function buildCreateTemplatePayload(p: TemplateProposal): Record<string, unknown> {
  return {
    name: p.new_name,
    language: p.language,
    category: p.category,
    allow_category_change: true, // let Meta reclassify rather than hard-reject on category
    components: p.components,
  };
}

// ============================================================
// AI + HTTP seams
// ============================================================
type AiCallFn = (opts: AiCallOptions) => Promise<AiCallResult>;
let aiCall: AiCallFn = (opts) => aiClient().call(opts);
export function __setLifecycleAiCall(fn: AiCallFn): void {
  aiCall = fn;
}

let tlFetch: typeof fetch = fetch;
export function __setLifecycleFetch(f: typeof fetch): void {
  tlFetch = f;
}

interface LiveWriteOverrides {
  setSubmitInFlight: typeof setSubmitInFlight;
  clearSubmitInFlight: typeof clearSubmitInFlight;
  recordResubmit: typeof recordResubmit;
  markSuperseded: typeof markSuperseded;
  clearTemplateProposal: typeof clearTemplateProposal;
  upsertTemplate: typeof upsertTemplate;
}
let _liveWrite: LiveWriteOverrides | null = null;
export function __setLifecycleLiveWrite(impl: LiveWriteOverrides | null): void {
  _liveWrite = impl;
}
function resolveStore(): LiveWriteOverrides {
  return _liveWrite ?? { setSubmitInFlight, clearSubmitInFlight, recordResubmit, markSuperseded, clearTemplateProposal, upsertTemplate };
}

function apiVersion(): string {
  return config().agent.outreach?.whatsapp?.api_version ?? DEFAULT_API_VERSION;
}

function liveWriteAllowed(): boolean {
  const cfg = platformMonitorConfig();
  if (!cfg.enabled) return false;
  if (cfg.shadowInNonprod && env().AGENT_ENV !== 'prod') return false;
  if (!env().WHATSAPP_ACCESS_TOKEN) return false;
  return true;
}

const FIX_TOOL: AiTool = {
  name: 'improved_template',
  description:
    'Return an improved, policy-compliant WhatsApp message template body that fixes the rejection.',
  input_schema: {
    type: 'object',
    properties: {
      body_text: {
        type: 'string',
        description:
          'The improved BODY text. Use sequential {{1}}, {{2}} variables only. No emojis/markup/newlines in headers, no shortened or non-business URLs, no more than two consecutive newlines, clear and non-promotional unless category is MARKETING with opt-in.',
      },
      category: { type: 'string', enum: ['UTILITY', 'MARKETING', 'AUTHENTICATION'], description: 'Best-fit category for the content.' },
      example_values: { type: 'array', items: { type: 'string' }, description: 'One realistic sample value per {{n}} variable, in order.' },
      footer_text: { type: 'string', description: 'Optional short footer.' },
      rationale: { type: 'string', description: 'Why this version should pass review.' },
      change_summary: { type: 'string', description: 'One line: what changed vs the rejected version.' },
    },
    required: ['body_text', 'rationale', 'change_summary'],
  },
};

// ============================================================
// Orchestration (IO)
// ============================================================
export interface ProposeResult {
  ok: boolean;
  proposal?: TemplateProposal;
  blocked?: boolean;
  error?: string;
}

export async function proposeImprovedTemplate(name: string, language: string): Promise<ProposeResult> {
  let current = await getTemplateState(name, language);
  if (!current) return { ok: false, error: 'template_not_found' };

  // Need the body to improve + diff against — fetch it if we only have status.
  if (!current.components) {
    await reconcileSingleTemplate(name, language).catch(() => false);
    current = (await getTemplateState(name, language)) ?? current;
  }

  const max = platformMonitorConfig().templateResubmitMaxAttempts;
  if ((current.resubmit_attempts ?? 0) >= max) {
    return { ok: false, blocked: true, error: `max_attempts_reached (${max})` };
  }

  const system =
    'You fix rejected WhatsApp Business message templates so they pass Meta review. ' +
    'You MUST call the improved_template tool. Keep the original intent; make the wording clear, ' +
    'specific, and compliant with WhatsApp Business + Commerce policy. Fix the stated rejection reason.';
  const user = [
    `Template name: ${name} (language ${language})`,
    `Category: ${current.category ?? 'unknown'}`,
    `Rejection/pause reason: ${current.reason ?? '(none recorded)'}`,
    `Current body:\n"""\n${extractBodyText(current.components) || '(unknown — not captured)'}\n"""`,
    'Rewrite the BODY to fix the reason. Keep variables sequential and provide example_values.',
  ].join('\n\n');

  let res: AiCallResult;
  try {
    // Platform-health task — no lead/brand in scope; pass defaultBrand() explicitly.
    res = await aiCall({ task: 'proposal_generation', brand: defaultBrand(), system, user, tools: [FIX_TOOL], max_tokens: 900, temperature: 0.3 });
  } catch (err) {
    log.error({ name, err: (err as Error).message }, 'AI fix call failed');
    return { ok: false, error: 'ai_call_failed' };
  }

  const toolUse = res.tool_uses?.find((t) => t.name === FIX_TOOL.name);
  if (!toolUse) return { ok: false, error: 'ai_no_tool_use' };

  try {
    const proposal = assembleProposal(
      {
        name: current.name ?? name,
        language: current.language ?? language,
        category: current.category,
        reason: current.reason,
        components: current.components,
      },
      toolUse.input as unknown as AiTemplateFix,
    );
    return { ok: true, proposal };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export interface SubmitResult {
  ok: boolean;
  id?: string;
  status?: string;
  error?: string;
  skipped?: string;
}

async function runBookkeeping(
  proposal: TemplateProposal,
  status: string,
  opts: { recovery?: boolean } = {},
): Promise<void> {
  const s = resolveStore();
  await s.recordResubmit(proposal.original_name, proposal.language);
  await s.markSuperseded(proposal.original_name, proposal.language, proposal.new_name);
  await s.clearTemplateProposal(proposal.original_name, proposal.language);
  await s.upsertTemplate(
    { name: proposal.new_name, language: proposal.language, category: proposal.category, status, components: proposal.components },
    new Date(),
    'reconcile',
  );
  await s.clearSubmitInFlight(proposal.original_name, proposal.language);
  if (!opts.recovery) {
    await sendPlatformAlert(
      'info',
      `Submitted \`${proposal.new_name}\` for approval (replaces \`${proposal.original_name}\`). Tracking status.`,
    );
  }
}

export async function submitTemplate(proposal: TemplateProposal): Promise<SubmitResult> {
  if (!liveWriteAllowed()) {
    log.info({ name: proposal.new_name }, 'submitTemplate skipped (disabled or non-prod shadow)');
    return { ok: false, skipped: 'shadow_or_disabled' };
  }
  const wid = wabaId();
  if (!wid) return { ok: false, error: 'no_waba_id' };

  const s = resolveStore();
  const doc = await getTemplateState(proposal.original_name, proposal.language);
  const inFlight = doc?.submit_in_flight as { new_name: string; ts: Date; posted?: boolean } | undefined;

  let markerAlreadySet = false;

  if (inFlight) {
    if (inFlight.new_name === proposal.new_name) {
      if (inFlight.posted === true) {
        // POST reached Meta (2xx confirmed) but bookkeeping was interrupted.
        // Run bookkeeping only — no re-POST.
        log.warn(
          { original: proposal.original_name, new_name: proposal.new_name },
          'submit_in_flight.posted=true — running bookkeeping recovery (skip POST)',
        );
        await runBookkeeping(proposal, 'PENDING', { recovery: true });
        return { ok: true, status: 'PENDING' };
      }
      // Marker exists but posted is not true — crash before or during the POST
      // (we may not have received Meta's 2xx). Re-POST below; handle
      // "already exists" in case Meta did receive it.
      log.warn(
        { original: proposal.original_name, new_name: proposal.new_name },
        'submit_in_flight.posted not true — re-POSTing (crash before or during POST)',
      );
      markerAlreadySet = true; // skip re-setSubmitInFlight below
    } else {
      // Stale marker from a superseded run — clear and proceed normally.
      log.warn({ inFlight }, 'Clearing stale submit_in_flight marker');
      await s.clearSubmitInFlight(proposal.original_name, proposal.language);
    }
  }

  if (!markerAlreadySet) {
    await s.setSubmitInFlight(proposal.original_name, proposal.language, {
      new_name: proposal.new_name,
      ts: new Date(),
      posted: false,
    });
  }

  const url = `${GRAPH_BASE}/${apiVersion()}/${wid}/message_templates`;
  let json: Record<string, unknown> = {};
  try {
    const res = await tlFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${env().WHATSAPP_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(buildCreateTemplatePayload(proposal)),
    });
    json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg = (json as { error?: { message?: string } })?.error?.message ?? `HTTP ${res.status}`;
      // If this was a re-POST recovery and Meta says the name already exists, the
      // original POST DID reach Meta (crash was in window C). Reconcile to bookkeeping.
      const alreadyExists = /already|duplicate/i.test(errMsg);
      if (markerAlreadySet && alreadyExists) {
        log.warn(
          { name: proposal.new_name, msg: errMsg },
          'Re-POST got "already exists" from Meta — POST was received on prior attempt; running bookkeeping recovery',
        );
        await s.setSubmitInFlight(proposal.original_name, proposal.language, {
          new_name: proposal.new_name,
          ts: inFlight?.ts ?? new Date(),
          posted: true,
        });
        await runBookkeeping(proposal, 'PENDING', { recovery: true });
        return { ok: true, status: 'PENDING' };
      }
      log.warn({ name: proposal.new_name, msg: errMsg }, 'Template submit failed');
      await s.clearSubmitInFlight(proposal.original_name, proposal.language);
      return { ok: false, error: errMsg };
    }
  } catch (err) {
    await s.clearSubmitInFlight(proposal.original_name, proposal.language);
    return { ok: false, error: (err as Error).message };
  }

  const id = typeof json.id === 'string' ? json.id : undefined;
  const status = typeof json.status === 'string' ? json.status.toUpperCase() : 'PENDING';

  // Mark posted:true before bookkeeping. On a crash between this write and
  // runBookkeeping, the next recovery sees posted:true and runs bookkeeping only.
  await s.setSubmitInFlight(proposal.original_name, proposal.language, {
    new_name: proposal.new_name,
    ts: inFlight?.ts ?? new Date(),
    posted: true,
  });

  await runBookkeeping(proposal, status);
  return { ok: true, id, status };
}

export interface RunResult {
  ok: boolean;
  action: 'off' | 'proposed' | 'submitted' | 'blocked' | 'error';
  proposal?: TemplateProposal;
  submit?: SubmitResult;
  error?: string;
}

/**
 * Mode-driven entry point. `operator_confirm`/`auto_draft_approve` store the
 * proposal + alert (operator submits via `/platform submit`); `auto` submits
 * immediately; `off` no-ops.
 */
export async function runProposeAndMaybeSubmit(
  name: string,
  language: string,
  preComputed?: TemplateProposal,
): Promise<RunResult> {
  const mode = platformMonitorConfig().templateResubmitMode;
  if (mode === 'off') return { ok: true, action: 'off' };

  let proposal: TemplateProposal;
  if (preComputed) {
    proposal = preComputed;
  } else {
    const proposed = await proposeImprovedTemplate(name, language);
    if (!proposed.ok || !proposed.proposal) {
      if (proposed.blocked) {
        const v = classifyResubmitVsAppeal((await getTemplateState(name, language))?.reason);
        await sendPlatformAlert(
          'warn',
          `Template \`${name}\` hit the resubmit-attempt cap. Recommended: *${v.recommendation}* — ${v.why}`,
        );
        return { ok: false, action: 'blocked', error: proposed.error };
      }
      return { ok: false, action: 'error', error: proposed.error };
    }
    proposal = proposed.proposal;
  }

  if (mode === 'auto') {
    const submit = await submitTemplate(proposal);
    return { ok: submit.ok, action: 'submitted', proposal, submit };
  }

  // operator_confirm / auto_draft_approve: stash + alert for review.
  const stash: PendingProposalStash = {
    new_name: proposal.new_name,
    language: proposal.language,
    category: proposal.category,
    components: proposal.components,
    example_values: proposal.example_values,
    rationale: proposal.rationale,
    change_summary: proposal.change_summary,
    appeal_recommendation: proposal.appeal,
    created_at: new Date(),
  };
  await setTemplateProposal(name, language, stash as unknown as Record<string, unknown>);
  await sendPlatformAlert(
    'warn',
    [
      `Template \`${name}\` needs a fix. Drafted \`${proposal.new_name}\`.`,
      `Change: ${proposal.change_summary || '(see body)'}`,
      `Recommendation: *${proposal.appeal.recommendation}* — ${proposal.appeal.why}`,
      `Review + submit: \`/platform submit ${name}\``,
    ].join('\n'),
  );
  return { ok: true, action: 'proposed', proposal };
}
