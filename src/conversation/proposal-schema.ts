/**
 * Zod schema for the proposal-generator's structured output (ProposalOutput).
 *
 * Co-located with proposal-generator.ts (not merged into it) so downstream
 * consumers — the Proposal model (src/db/models/proposal.ts) and the /propose
 * command — can import just the schema/type without pulling in the AI-call
 * machinery. Mirrors planner-schema.ts's design exactly.
 *
 * Tier enum matches config/agent.yaml > pricing_tiers keys EXACTLY (select,
 * growth, scale) — those are the only tiers with a fixed, price-guardable
 * figure. Enterprise is custom-priced (config/agent.yaml:183, price-guard.ts's
 * pricingTiersFor() intentionally omits it) and is deliberately OUT of this
 * enum: an automated structured proposal can only ever be generated for a
 * fixed-price tier — a custom Enterprise quote requires a human to negotiate it
 * directly, never the AI.
 */

import { z } from 'zod';
import { createLogger } from '../utils/logger.js';

const log = createLogger('proposal-schema');

/** Keep in sync with config/agent.yaml > pricing_tiers keys. Frozen here as the
 *  single source of truth — Proposal's Mongoose enum (src/db/models/proposal.ts)
 *  imports THIS array so the DB-layer enum can never drift from the Zod enum
 *  (same trick voice-schema.ts uses for VOICE_CALL_OUTCOMES -> CallLog). */
export const PROPOSAL_TIERS = ['starter', 'growth', 'scale'] as const;

export const ProposalTierSchema = z.enum(PROPOSAL_TIERS);
export type ProposalTier = z.infer<typeof ProposalTierSchema>;

export const ProposalLineItemSchema = z.object({
  description: z.string().min(1),
  amount_inr: z.number(),
});
export type ProposalLineItem = z.infer<typeof ProposalLineItemSchema>;

/**
 * The typed, validated structured proposal the LLM must return via tool_use.
 * All five fields are REQUIRED — a payload missing any of them is "partial"
 * and REJECTED by safeParse, never coerced (see validateProposalOutput below).
 */
export const ProposalOutputSchema = z.object({
  tier: ProposalTierSchema,
  line_items: z.array(ProposalLineItemSchema).min(1),
  total_price_inr: z.number().positive(),
  terms: z.string().min(1),
  validity_days: z.number().int().positive(),
});
export type ProposalOutput = z.infer<typeof ProposalOutputSchema>;

/** Thrown when the AI returns a tool_use block that fails schema validation.
 *  Caught by generateProposal() (proposal-generator.ts) — the caller returns
 *  a {ok:false} result WITHOUT ever calling runPriceGuard() or creating a
 *  draft. Mirrors PlannerValidationError (planner-schema.ts) exactly. */
export class ProposalValidationError extends Error {
  readonly field: string;
  readonly received: unknown;
  readonly zodError: z.ZodError;
  constructor(field: string, received: unknown, zodError: z.ZodError) {
    super(`ProposalOutput validation failed: field="${field}", received=${JSON.stringify(received)}`);
    this.name = 'ProposalValidationError';
    this.field = field;
    this.received = received;
    this.zodError = zodError;
  }
}

function readPath(obj: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

/**
 * Parses raw model tool_use output into a typed, validated ProposalOutput.
 *
 * NEVER coerces a malformed payload into a plausible-looking proposal — on
 * failure it logs a warn with the full zod issue list, then throws
 * ProposalValidationError. The caller (generateProposal) catches this and
 * returns {ok:false, reason:'schema_invalid'} — a schema-invalid AI response
 * structurally cannot reach runPriceGuard() or Message.create() because
 * validateProposalOutput is called BEFORE either of those, and a thrown error
 * short-circuits the rest of generateProposal's body.
 */
export function validateProposalOutput(input: unknown): ProposalOutput {
  const result = ProposalOutputSchema.safeParse(input);
  if (result.success) return result.data;

  const firstIssue = result.error.issues[0];
  const field = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : '(root)';
  const received = firstIssue && firstIssue.path.length > 0 ? readPath(input, firstIssue.path) : input;

  log.warn(
    { field, issues: result.error.issues },
    'Proposal output failed schema validation — throwing ProposalValidationError for caller to handle',
  );

  throw new ProposalValidationError(field, received, result.error);
}
