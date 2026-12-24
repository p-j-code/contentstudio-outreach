/**
 * Who should take the next step, given where the lead is.
 *
 * This is a SUGGESTION, never an enforcement. The operator picks the owner on
 * every task; this only decides which option the dropdown opens on and what the
 * console explains underneath it. A wrong guess costs one click — so the
 * mapping below is allowed to be opinionated rather than timid.
 *
 * THE OPINION: the agent is good at volume and consistency (prospecting,
 * following up, staying polite on the fifth touch). A human is better wherever
 * money, commitment or a damaged relationship is on the table — the stages where
 * one clumsy message costs a deal that took six weeks to build. So the split
 * falls on that line, not on "how hard is the message to write".
 *
 * Pure and synchronous: no config read, no I/O, no throw path. Callers on the
 * reply hot path can use it freely.
 */

import type { LeadTaskOwner } from '../db/models/lead-task.js';

export interface OwnerSuggestion {
  owner: LeadTaskOwner;
  /** One line the console shows under the dropdown, in the operator's language. */
  reason: string;
  /** False when the stage is unknown/absent — the UI should not claim a rationale. */
  confident: boolean;
}

/**
 * Stages where a human should be driving.
 *
 * `negotiating` / `verbal_yes` — price and terms; the agent is explicitly
 * price-guarded and cannot concede, so a human has to be in the loop anyway.
 * `demo_booked` / `demo_done` — a meeting is a person-to-person commitment.
 * `no_show` — someone stood you up; the recovery message is a judgement call.
 * `at_risk` — the relationship is already strained, which is the worst possible
 * moment for an automated nudge.
 * `lost` / `churned` — a win-back is a favour you ask, not a sequence you run.
 */
const OPERATOR_STAGES = new Set([
  'demo_booked',
  'demo_done',
  'no_show',
  'negotiating',
  'verbal_yes',
  'at_risk',
  'lost',
  'churned',
]);

/**
 * Stages where the agent should carry on. Prospecting and post-sale routine are
 * exactly what it exists for, and a human doing them by hand is the waste this
 * whole system was built to remove.
 */
const AGENT_STAGES = new Set([
  'cold',
  'touched',
  'engaged',
  'won',
  'onboarding_kickoff',
  'onboarding_in_progress',
  'activated',
  'healthy',
  'expansion_ready',
]);

/** Stages where nobody should be chasing — suggesting either owner is wrong. */
const DORMANT_STAGES = new Set(['parked', 'do_not_contact']);

const REASONS: Record<string, string> = {
  demo_booked: 'a booked meeting is a person-to-person commitment',
  demo_done: 'the follow-up after a demo is where the deal is won or lost',
  no_show: 'they stood you up — the recovery message is a judgement call',
  negotiating: 'price and terms; the agent is price-guarded and cannot concede anyway',
  verbal_yes: "they've committed verbally — don't let a sequence carry this",
  at_risk: 'the relationship is already strained; an automated nudge is the last thing it needs',
  lost: 'a win-back is a favour you ask, not a sequence you run',
  churned: 'a win-back is a favour you ask, not a sequence you run',
  cold: 'cold prospecting is exactly what the agent is for',
  touched: 'the agent is mid-sequence — let it finish',
  engaged: "they're replying; the agent handles the back-and-forth well",
  won: 'onboarding milestones are automated',
  onboarding_kickoff: 'onboarding milestones are automated',
  onboarding_in_progress: 'onboarding milestones are automated',
  activated: 'routine post-sale contact',
  healthy: 'routine post-sale contact',
  expansion_ready: 'the upgrade nudge is already drafted for you',
  parked: 'this lead is parked — set a date only if you mean to restart it',
  do_not_contact: 'this lead is suppressed; nobody should be contacting them',
};

/**
 * Suggest an owner for the next step on a lead at `stage`.
 *
 * An unknown or absent stage returns the agent with `confident: false` — the
 * safe default is "carry on as before", and the UI suppresses the rationale
 * rather than inventing one.
 */
export function suggestOwnerForStage(stage: string | null | undefined): OwnerSuggestion {
  if (!stage) return { owner: 'agent', reason: '', confident: false };

  if (DORMANT_STAGES.has(stage)) {
    return { owner: 'operator', reason: REASONS[stage] ?? '', confident: true };
  }
  if (OPERATOR_STAGES.has(stage)) {
    return { owner: 'operator', reason: REASONS[stage] ?? 'this stage needs a human', confident: true };
  }
  if (AGENT_STAGES.has(stage)) {
    return { owner: 'agent', reason: REASONS[stage] ?? 'The agent handles this stage', confident: true };
  }
  return { owner: 'agent', reason: '', confident: false };
}

/** Every stage this policy has an opinion about — used by the drift test. */
export function stagesWithOpinion(): string[] {
  return [...OPERATOR_STAGES, ...AGENT_STAGES, ...DORMANT_STAGES].sort();
}
