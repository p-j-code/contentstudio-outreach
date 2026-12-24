/**
 * Proposal / quote generator — grounded, structured, price-guarded.
 *
 * Recommends a pricing tier from deal_weight + ICP score + conversation
 * signals (never hardcoded), generates a Zod-validated proposal via
 * aiClient().call({task:'proposal_generation'}), and runs the existing
 * price-guard against every price figure in the generated body. A
 * schema-invalid AI response never reaches price-guard or a draft — it's
 * rejected inside generateProposal(), before either runs.
 *
 * Mirrors planner.ts's one-call structured-output pattern (PLANNER_TOOL →
 * validatePlannerOutput) — see proposal-schema.ts for the parallel to
 * planner-schema.ts.
 *
 * Routing to approval is intentionally NOT threaded through orchestrator.ts's
 * private createDraftAndRoute/sendApprovalCard (those are inbound-reply-turn
 * machinery: opt-out interception, dynamic
 * resolveApprovalMode() reads off approval_matrix.yaml). A proposal is a
 * money-touching, operator-initiated action with NO auto-send path by design
 * (NFR: "never send a payment link or a discount without operator approval")
 * — createProposalDraft() below hardcodes `approval.mode: 'review'`, exactly
 * mirroring createVoiceNoteTouchAndRoute's "no auto-send bypass" discipline
 * in orchestrator.ts, so a future config/approval_matrix.yaml edit to
 * `proposal_share` can never flip this path to auto.
 */

import { Types } from 'mongoose';
import { aiClient, type AiTool } from '../conversation/ai-client.js';
import { createLogger } from '../utils/logger.js';
import { runPriceGuard } from '../conversation/price-guard.js';
import { defaultBrand } from '../config/brand.js';
import {
  ProposalOutputSchema,
  validateProposalOutput,
  ProposalValidationError,
  PROPOSAL_TIERS,
  type ProposalOutput,
  type ProposalTier,
} from '../conversation/proposal-schema.js';
import { Proposal } from '../db/models/proposal.js';
import { Message } from '../db/models/message.js';
import type { ChannelKind } from '../engagement/types.js';

const log = createLogger('proposal-generator');

// ============================================================
// Tier recommendation — pure, deterministic, never hardcoded to one tier.
// ============================================================

export interface ProposalLeadSignals {
  estimated_store_count?: number;
  detected_pains?: string[];
  detected_signals_positive?: string[];
}

export interface ProposalLeadLike {
  _id: Types.ObjectId;
  business_name: string;
  brand?: string;
  deal_weight: number;
  icp_score: number;
  pipeline_stage: string;
  signals?: ProposalLeadSignals;
}

/**
 * Recommends a tier from a weighted composite of deal_weight (0-100, recency-
 * weighted conversation trust signal) and icp_score (0-100, fit signal),
 * with a store-count bump for larger multi-store bakeries. Ordering follows
 * PROPOSAL_TIERS (starter < growth < scale) so the composite score maps
 * monotonically onto tier index — never a fixed single-tier default.
 */
export function recommendProposalTier(
  lead: Pick<ProposalLeadLike, 'deal_weight' | 'icp_score' | 'signals'>,
): ProposalTier {
  const dealWeight = Number.isFinite(lead.deal_weight) ? lead.deal_weight : 0;
  const icpScore = Number.isFinite(lead.icp_score) ? lead.icp_score : 0;
  const composite = dealWeight * 0.6 + icpScore * 0.4;

  let idx = composite >= 70 ? 2 : composite >= 40 ? 1 : 0;

  // Multi-store bakeries need more capacity than the composite alone
  // implies — bump one tier (capped at the top tier).
  const storeCount = lead.signals?.estimated_store_count ?? 0;
  if (storeCount >= 5) {
    idx = Math.min(idx + 1, PROPOSAL_TIERS.length - 1);
  }

  return PROPOSAL_TIERS[idx]!;
}

// ============================================================
// AI tool definition + system/user prompt
// ============================================================

const PROPOSAL_TOOL: AiTool = {
  name: 'generate_proposal',
  description:
    'Generate a structured pricing proposal for this lead: the recommended tier, itemized line items, total monthly price, terms, and validity window (days). Every price figure MUST exactly match the canonical tier pricing given in the prompt — never invent, round, or discount a different figure.',
  input_schema: {
    type: 'object',
    required: ['tier', 'line_items', 'total_price_inr', 'terms', 'validity_days'],
    properties: {
      tier: {
        type: 'string',
        enum: [...PROPOSAL_TIERS],
        description: 'The recommended plan tier — MUST be the tier stated in the prompt as recommended.',
      },
      line_items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['description', 'amount_inr'],
          properties: {
            description: { type: 'string' },
            amount_inr: { type: 'number' },
          },
        },
        description: 'Itemized charges. Include at least the base plan line at its canonical monthly price.',
      },
      total_price_inr: {
        type: 'number',
        description: 'Total monthly price in INR. MUST equal the configured tier price given in the prompt.',
      },
      terms: {
        type: 'string',
        description: 'Payment terms — billing cadence, payment rail (UPI/bank transfer preferred), no unapproved discount language.',
      },
      validity_days: {
        type: 'integer',
        minimum: 1,
        description: 'How many days this quote stays valid before it must be regenerated.',
      },
    },
  },
};

/**
 * Fully static system prompt (cacheable — Anthropic's ephemeral cache
 * activates at ≥1024 tokens; DO NOT inject per-lead data here, that goes in
 * buildProposalUserPrompt). Mirrors planner.ts's buildSystemPrompt discipline.
 */
function buildProposalSystemPrompt(): string {
  return `You are the AI inside Acme's outreach agent. Acme is a sample B2B SaaS company that sells bakery software. You are generating a formal PRICING PROPOSAL for a lead who has reached the demo_booked/demo_done/negotiating stage of the pipeline.

# Your role
Generate ONE complete, structured proposal via the generate_proposal tool:
1. Itemized line items that justify the recommended tier
2. A total monthly price that EXACTLY matches the tier's canonical price
3. Payment terms (billing cadence, preferred rail, no discount language)
4. A validity window in days (typically 7-14 for a warm lead, up to 30 for a slower-moving negotiation)

# The single hard rule: NEVER FABRICATE A PRICE
Every ₹ figure you produce — the total, and every line item — MUST come from
the canonical pricing table below. Do not round, discount, bundle, or invent
a "special" figure. If you believe a discount is warranted, do NOT apply it
yourself: state the standard tier price and note "discount pending operator
approval" in terms instead. A wrong price in a proposal is a compliance
failure, not a sales technique — Acme's price-guard will catch and reject
any figure that doesn't match this table, and the whole proposal gets
escalated to a human for review before anything is ever sent to the lead.

# Canonical pricing table (source of truth — copy these figures exactly)
- Starter tier: ₹1,999/month
    Billing and inventory for one bakery. Includes customer records and
    order tracking.
- Growth tier: ₹3,999/month
    Everything in Starter, plus custom orders, the online store and logins for
    several staff members.
- Scale tier: ₹7,999/month
    Everything in Growth, plus support for several branches, reports across
    branches, and priority support.
- Enterprise tier: custom-priced enterprise — NEVER generate a structured
    proposal for Enterprise. If the recommended tier passed to you is Enterprise,
    that is an error in the calling system — refuse by returning the closest
    fixed tier (Scale) and note the discrepancy in terms so a human catches it.

# Product context
- Acme: software for bakeries
- Modules: Billing, Inventory, Custom Orders, Online Store
- Payment rail priority for terms: UPI > bank transfer > cash (pickup) > card
- Acme itself does not process payment inside this proposal — a separate
  payment/signup link follows once the proposal is approved and sent (out of
  scope for this tool call)

# Tone and structure
- Formal-professional register (this is a quote, not a chat message) —
  Hinglish is fine in the line-item descriptions but terms should read like a
  standard commercial quote
- Line items should be concrete and specific to what THIS tier includes —
  never generic filler ("various features")
- terms should state: billing cadence (monthly), payment rail preference
  (UPI/bank transfer first), that this is a standard quote with no discount
  unless separately approved, and that taxes are extra where they apply
- validity_days: use 7 days for a late-stage lead (verbal_yes, negotiating)
  and 14-30 days for an earlier one (demo_booked, demo_done)

# What you will receive in the user turn
- The lead's business name, pipeline stage, deal weight, and ICP score
- The tier the calling system has ALREADY recommended (from deal_weight +
  ICP score + conversation signals) — you generate the proposal FOR that
  tier, you do not re-decide the tier yourself
- Any detected pains or positive signals from the conversation so far, to
  inform which line items to emphasize

# Output discipline
Call generate_proposal exactly once with the complete structured object.
Do not output any prose outside the tool call. Every numeric field must be a
plain number (no currency symbols, no commas) — amount_inr and
total_price_inr are raw INR amounts, e.g. 3999 not "₹3,999".`;
}

function buildProposalUserPrompt(lead: ProposalLeadLike, tier: ProposalTier): string {
  const lines: string[] = [];
  lines.push(`Business: ${lead.business_name}`);
  lines.push(`Tier: ${tier}`);
  lines.push(`Pipeline stage: ${lead.pipeline_stage}`);
  lines.push(`Deal weight: ${lead.deal_weight}`);
  lines.push(`ICP score: ${lead.icp_score}`);
  if (lead.signals?.detected_pains?.length) {
    lines.push(`Detected pains: ${lead.signals.detected_pains.join(', ')}`);
  }
  if (lead.signals?.detected_signals_positive?.length) {
    lines.push(`Positive signals: ${lead.signals.detected_signals_positive.join(', ')}`);
  }
  lines.push('');
  lines.push(
    `Generate the structured pricing proposal for the ${tier} tier via the generate_proposal tool. Use the canonical pricing table from the system prompt — do not invent a different figure.`,
  );
  return lines.join('\n');
}

/**
 * Renders the validated proposal into human-readable text — used both as the
 * Message draft body AND as the string runPriceGuard() scans. Every price
 * figure appears tier-adjacent (`<Tier> ... ₹<amount>`) or monthly-suffixed
 * (`₹<amount>/mo`) so BOTH of price-guard's regex checks can catch a mismatch.
 */
export function renderProposalBody(proposal: ProposalOutput): string {
  const titleTier = proposal.tier.charAt(0).toUpperCase() + proposal.tier.slice(1);
  const lines: string[] = [];
  lines.push(`${titleTier} tier proposal`);
  lines.push('');
  lines.push('Line items:');
  for (const item of proposal.line_items) {
    lines.push(`  • ${item.description} — ₹${item.amount_inr}`);
  }
  lines.push('');
  lines.push(`${titleTier} plan — ₹${proposal.total_price_inr}/mo total`);
  lines.push('');
  lines.push(`Terms: ${proposal.terms}`);
  lines.push(`Valid for ${proposal.validity_days} days.`);
  return lines.join('\n');
}

// ============================================================
// generateProposal — the pure generation + price-guard step.
// No DB writes, no Telegram — testable in isolation.
// ============================================================

export interface GenerateProposalSuccess {
  ok: true;
  tier: ProposalTier;
  proposal: ProposalOutput;
  body: string;
  /** price-guard mismatches found in the rendered body — non-empty means the
   *  AI named a price that doesn't match the configured tier. Never blocks
   *  generation; the caller (createProposalDraft) forces review on any
   *  non-empty array — proposal_share has no auto-send path regardless. */
  price_mismatches: string[];
  ai_cost_inr: number;
  ai_model: string;
}

export interface GenerateProposalFailure {
  ok: false;
  reason: 'schema_invalid' | 'missing_tool_use';
  detail?: string;
  /** Always empty — a failed generation never reaches runPriceGuard(). Kept
   *  on the failure branch too so callers can destructure without a guard. */
  price_mismatches: string[];
}

export type GenerateProposalResult = GenerateProposalSuccess | GenerateProposalFailure;

export async function generateProposal(
  lead: ProposalLeadLike,
  opts: { brand?: string; forceTier?: ProposalTier } = {},
): Promise<GenerateProposalResult> {
  const brand = opts.brand ?? lead.brand ?? defaultBrand();
  // forceTier skips the deal_weight/icp_score recommendation
  // entirely — used by /propose <lead_id> <tier> for an operator-picked tier
  // (e.g. an accepted expansion nudge). Omitted -> byte-identical to today.
  const tier = opts.forceTier ?? recommendProposalTier(lead);

  const system = buildProposalSystemPrompt();
  const user = buildProposalUserPrompt(lead, tier);

  const result = await aiClient().call({
    task: 'proposal_generation',
    brand,
    system,
    user,
    tools: [PROPOSAL_TOOL],
    lead_id: String(lead._id),
    max_tokens: 1200,
    temperature: 0.3,
  });

  const toolUse = result.tool_uses?.find((t) => t.name === PROPOSAL_TOOL.name);
  if (!toolUse) {
    log.error({ lead_id: String(lead._id) }, 'Proposal generation did not return tool_use — no draft created');
    return { ok: false, reason: 'missing_tool_use', price_mismatches: [] };
  }

  // Schema validation happens BEFORE price-guard and BEFORE any draft is
  // created — a schema-invalid response is caught here and NEVER reaches
  // runPriceGuard() or Message.create() (criterion 3).
  let proposal: ProposalOutput;
  try {
    proposal = validateProposalOutput(toolUse.input);
  } catch (err) {
    if (err instanceof ProposalValidationError) {
      log.warn(
        { lead_id: String(lead._id), field: err.field },
        'Proposal schema validation failed — no draft created',
      );
      return { ok: false, reason: 'schema_invalid', detail: err.message, price_mismatches: [] };
    }
    throw err;
  }

  const body = renderProposalBody(proposal);
  const price_mismatches = runPriceGuard(body, brand);

  if (price_mismatches.length > 0) {
    log.warn(
      { lead_id: String(lead._id), tier: proposal.tier, mismatches: price_mismatches },
      'Price-guard flagged proposal — forcing review (never silently sent)',
    );
  }

  return {
    ok: true,
    tier,
    proposal,
    body,
    price_mismatches,
    ai_cost_inr: result.cost_inr,
    ai_model: result.model,
  };
}

// ============================================================
// createProposalDraft — persist Proposal + review-gated Message.
// ALWAYS review — no auto-send path exists for proposal_share (NFR).
// ============================================================

export interface CreateProposalDraftInput {
  lead: ProposalLeadLike;
  conversation_id: Types.ObjectId;
  account_id: Types.ObjectId;
  channel: ChannelKind;
  generated: GenerateProposalSuccess;
  brand?: string;
}

export interface CreateProposalDraftResult {
  proposal_id: string;
  message_id: string;
}

export const PROPOSAL_SHARE_STAGE = 'proposal_share';
export const PROPOSAL_SHARE_VARIANT_LABEL = 'AI:proposal_share';

export async function createProposalDraft(
  input: CreateProposalDraftInput,
): Promise<CreateProposalDraftResult> {
  const brand = input.brand ?? input.lead.brand ?? defaultBrand();
  const { proposal, body, price_mismatches } = input.generated;

  const proposalDoc = await Proposal.create({
    brand,
    lead_id: input.lead._id,
    conversation_id: input.conversation_id,
    tier: proposal.tier,
    line_items: proposal.line_items,
    total_price_inr: proposal.total_price_inr,
    terms: proposal.terms,
    validity_days: proposal.validity_days,
    status: 'draft',
    ...(price_mismatches.length > 0 && { price_mismatches }),
    ai_cost_inr: input.generated.ai_cost_inr,
    ai_model: input.generated.ai_model,
  });

  // ALWAYS review, hardcoded — mirrors createVoiceNoteTouchAndRoute's "no
  // auto-send bypass" discipline. A price-guard mismatch is additionally
  // surfaced via hallucination_flags/hallucination_check for the operator's
  // /draft inspection, but review-gating itself does NOT depend on it —
  // proposal_share is review-only by construction, not by a conditional.
  const draft = await Message.create({
    conversation_id: input.conversation_id,
    lead_id: input.lead._id,
    account_id: input.account_id,
    brand,
    channel: input.channel,
    direction: 'outbound',
    body,
    source: 'ai',
    variant_label: PROPOSAL_SHARE_VARIANT_LABEL,
    ai_cost_inr: input.generated.ai_cost_inr,
    ai_model: input.generated.ai_model,
    approval: { mode: 'review', status: 'pending', original_draft: body },
    hallucination_flags: price_mismatches.length,
    ...(price_mismatches.length > 0 && {
      hallucination_check: { checked_at: new Date(), price_mismatches },
    }),
  });

  await Proposal.updateOne({ _id: proposalDoc._id }, { $set: { message_id: draft._id } });

  log.info(
    {
      proposal_id: String(proposalDoc._id),
      message_id: String(draft._id),
      lead_id: String(input.lead._id),
      tier: proposal.tier,
      price_mismatches: price_mismatches.length,
    },
    'Proposal draft created — routed to review (proposal_share, no auto-send path)',
  );

  return { proposal_id: String(proposalDoc._id), message_id: String(draft._id) };
}
