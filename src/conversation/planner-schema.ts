/**
 * Zod schema for the planner's structured output (PlannerOutput).
 *
 * Co-located with planner.ts (not merged into it) so downstream consumers can
 * import just the schema/type without pulling in the AI-call machinery:
 *   - grounding-check reads `claims[]`
 *   - the booking flow reads `proposed_slots[]`
 * This contract ships FIRST.
 */

import { z } from 'zod';
import { createLogger } from '../utils/logger.js';

const log = createLogger('planner-schema');

export const PIPELINE_STAGES = [
  'cold',
  'touched',
  'engaged',
  'demo_booked',
  'demo_done',
  'negotiating',
  'verbal_yes',
  'won',
  // Post-won lifecycle
  'onboarding_kickoff',
  'onboarding_in_progress',
  'activated',
  'healthy',
  'expansion_ready',
  'at_risk',
  'churned',
  // Side states
  'lost',
  'parked',
] as const;

export const PipelineStageSchema = z.enum(PIPELINE_STAGES);
export type PipelineStage = z.infer<typeof PipelineStageSchema>;

export const PredictedQuestionSchema = z.object({
  q: z.string(),
  intent: z.string(),
  prepared_answer: z.string(),
  confidence: z.number(),
});
export type PredictedQuestion = z.infer<typeof PredictedQuestionSchema>;

/** A single factual claim asserted in `reply` (a specific price, feature,
 *  timeline, stat — anything checkable), extracted by the planner itself so
 *  grounding-check can verify each one against docs/KB without a second
 *  AI call. Defaults to [] — most replies (greetings, open questions) assert
 *  nothing that needs grounding. */
export const ClaimSchema = z.string();
export type Claim = z.infer<typeof ClaimSchema>;

/** A meeting time offered to the lead in `reply`. `iso_datetime` is left unset
 *  by the planner (it has no calendar access) — the calendar engine and
 *  booking flow back-fill it once a real slot is confirmed against
 *  calendar.yaml constraints. */
export const ProposedSlotSchema = z.object({
  /** Human-readable, exactly as stated to the lead, e.g. "Sat 11am IST" */
  label: z.string().min(1),
  slot_type: z.enum(['online', 'phone']),
  // The second form allows a time without seconds, such as 2026-01-05T10:00Z.
  iso_datetime: z.union([z.iso.datetime(), z.iso.datetime({ precision: -1 })]).optional(),
});
export type ProposedSlot = z.infer<typeof ProposedSlotSchema>;

export const ClaimedIdentitySchema = z.object({
  person_name: z.string().optional(),
  business_name: z.string().optional(),
});

export const LeadStateUpdateSchema = z.object({
  deal_weight_delta: z.number(),
  new_pipeline_stage: PipelineStageSchema.optional(),
  detected_pains: z.array(z.string()),
  detected_signals_positive: z.array(z.string()),
  detected_signals_negative: z.array(z.string()),
  /** discount percentage the planner believes is warranted,
   *  if any. PURELY ADVISORY: nothing in the codebase treats this as
   *  authorization to send a discount. price-guard.ts's
   *  detectDiscountLanguage() independently scans the actual `reply` text and
   *  forces human review on ANY discount language regardless of this value —
   *  see config/approval_matrix.yaml's global_overrides.max_auto_discount_pct
   *  (0). Optional/additive — absent on every turn that doesn't involve
   *  pricing negotiation. */
  proposed_discount_pct: z.number().min(0).max(100).optional(),
  /** follow-up / expected-close date the planner sets when it
   *  recommends new_pipeline_stage:'verbal_yes' (a lead's stated commitment,
   *  e.g. "will confirm by Friday" — never a verified calendar slot). ISO
   *  8601 date or datetime string. Read by
   *  src/close/negotiation-tracker.ts's advanceLeadToVerbalYes() to stamp
   *  Lead.expected_close_date. Optional/additive. */
  expected_close_date: z.string().optional(),
});

export const ApprovalLoadInputsSchema = z.object({
  legal_risk: z.number(),
  financial_risk: z.number(),
  brand_risk: z.number(),
  hallucination_risk: z.number(),
});

/** Cost metadata attached by planTurn() after the AI call returns — not part
 *  of the model's tool_use output, but part of the typed PlannerOutput the
 *  rest of the app consumes. */
export const AiCallMetadataSchema = z.object({
  cost_inr: z.number(),
  model: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
});

export const PlannerOutputSchema = z.object({
  reply: z.string(),
  intent: z.string(),
  confidence: z.number(),
  lead_state_update: LeadStateUpdateSchema,
  predicted_next_questions: z.array(PredictedQuestionSchema),
  risk_flags: z.array(z.string()),
  /** Set ONLY when the inbound explicitly states who the sender is / which
   *  business they're from. Used by the soft-match to PROPOSE linking a
   *  provisional lead — never to auto-merge. */
  claimed_identity: ClaimedIdentitySchema.optional(),
  approval_load_inputs: ApprovalLoadInputsSchema,
  /** Factual claims asserted in `reply` — read by grounding-check. */
  claims: z.array(ClaimSchema).default([]),
  /** Meeting times offered in `reply`, if any — read by the booking flow. */
  proposed_slots: z.array(ProposedSlotSchema).optional(),
  /** Set by planTurn(); absent on cache/KB paths (they never call this schema). */
  ai_call_metadata: AiCallMetadataSchema.optional(),
});

export type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

/** Thrown when the AI returns a tool_use block that fails schema validation.
 *  Caught by the orchestrator's planner try/catch → routes to escalateToManual.
 *  field: dot-joined path of the first failing issue ('(root)' if the whole
 *  payload is the wrong shape); received: the value at that path. */
export class PlannerValidationError extends Error {
  readonly field: string;
  readonly received: unknown;
  readonly zodError: z.ZodError;
  constructor(field: string, received: unknown, zodError: z.ZodError) {
    super(`PlannerOutput validation failed: field="${field}", received=${JSON.stringify(received)}`);
    this.name = 'PlannerValidationError';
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
 * Parses raw model tool_use output into a typed, validated PlannerOutput.
 *
 * On failure: logs a warn with the full zod issue list, then throws
 * PlannerValidationError. This function never crashes the process and never
 * blocks — the throw is a normal control-flow signal the caller (planner.ts's
 * planTurn, ultimately orchestrator.ts's handleInbound) catches and routes to
 * escalateToManual, so a malformed model response degrades to "operator gets
 * a Telegram alert" rather than stalling or crashing the reply pipeline.
 */
export function validatePlannerOutput(input: unknown): PlannerOutput {
  const result = PlannerOutputSchema.safeParse(input);
  if (result.success) return result.data;

  const firstIssue = result.error.issues[0];
  const field = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : '(root)';
  const received = firstIssue && firstIssue.path.length > 0 ? readPath(input, firstIssue.path) : input;

  log.warn(
    { field, issues: result.error.issues },
    'Planner output failed schema validation — throwing PlannerValidationError for caller to handle',
  );

  throw new PlannerValidationError(field, received, result.error);
}
