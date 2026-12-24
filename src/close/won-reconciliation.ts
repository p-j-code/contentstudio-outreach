/**
 * Closed-won reconciliation — the money-touching write path a
 * verified Razorpay paid-webhook drives (src/webhooks/razorpay.ts).
 *
 * Two responsibilities, both idempotent-by-construction so a replayed webhook
 * delivery is a strict no-op the second time:
 *
 *   1. advanceLeadToWon() — the SINGLE pipeline_stage → 'won' write site. An
 *      atomic compare-and-swap (findOneAndUpdate with a `pipeline_stage != 'won'`
 *      guard in the FILTER, mirroring the advanceLeadToDemoBooked): it
 *      flips ANY non-'won' stage → 'won' and stamps revenue_inr + won_at in the
 *      SAME update, or returns null when the lead is ALREADY 'won'. Mongo
 *      serializes the CAS, so two near-simultaneous (or replayed) paid deliveries
 *      for one lead both reach here but exactly ONE wins — revenue is recorded
 *      once and the stage advances once. The loser gets null and does nothing.
 *
 *   2. reconcilePaidPayment() — the orchestration the webhook calls: resolve the
 *      Proposal (by the proposal_id we stamped into the payment link's `notes`,
 *      falling back to the payment_link id), resolve its Lead (brand-scoped),
 *      run the CAS, mark the Proposal's payment_link paid, and fire a best-effort
 *      onboarding-kickoff marker. Every branch is guarded so the webhook can
 *      always return 2xx.
 *
 * revenue_inr / won_at come STRAIGHT off the webhook payload — never guessed or
 * recomputed here (a wrong revenue figure is a reporting/compliance failure, not
 * a formatting bug), mirroring payment-link.ts's "never independently priced"
 * discipline.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Proposal, type ProposalDoc } from '../db/models/proposal.js';
import { enqueue } from '../jobs/queue.js';

const log = createLogger('won-reconciliation');

type LeadHydrated = HydratedDocument<LeadDoc>;
type ProposalHydrated = HydratedDocument<ProposalDoc>;

/** The subset of a Lead advanceLeadToWon needs — its id. */
export interface WonLeadLike {
  _id: unknown;
}

/** The subset of a Proposal advanceLeadToWon needs — for logging/context. */
export interface WonProposalLike {
  _id: unknown;
  brand?: string;
}

/** Payment facts extracted from the verified webhook payload — never invented. */
export interface WonPaymentInfo {
  /** Revenue actually paid, in INR (payload paise ÷ 100). */
  amount_inr: number;
  /** When the payment was captured (payload timestamp), fallback = webhook receipt. */
  paid_at: Date;
  /** Razorpay payment_link id (`plink_…`) — for audit logging. */
  payment_link_id?: string;
  /** Razorpay payment id (`pay_…`) — for audit logging. */
  payment_id?: string;
}

/**
 * THE single pipeline_stage → 'won' write site. Atomic CAS: flips any non-'won'
 * stage → 'won' and stamps revenue_inr + won_at in ONE update, returning the
 * updated lead — OR returns null when the lead was already 'won' (the replay /
 * double-delivery guard). Because the guard lives in the filter, Mongo serializes
 * concurrent calls and revenue is recorded at most once per lead.
 */
export async function advanceLeadToWon(
  lead: WonLeadLike,
  proposal: WonProposalLike,
  payment: WonPaymentInfo,
): Promise<LeadHydrated | null> {
  const _id =
    lead._id instanceof Types.ObjectId ? lead._id : new Types.ObjectId(String(lead._id));
  const updated = await Lead.findOneAndUpdate(
    { _id, pipeline_stage: { $ne: 'won' } },
    {
      $set: {
        pipeline_stage: 'won',
        revenue_inr: payment.amount_inr,
        won_at: payment.paid_at,
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) {
    log.info(
      { lead_id: String(_id), proposal_id: String(proposal._id) },
      'advanceLeadToWon — lead already won; no-op (idempotent replay guard)',
    );
    return null;
  }
  log.info(
    {
      lead_id: String(_id),
      proposal_id: String(proposal._id),
      revenue_inr: payment.amount_inr,
      won_at: payment.paid_at.toISOString(),
      payment_id: payment.payment_id,
    },
    'Lead advanced to won (CAS) — revenue recorded',
  );
  return updated;
}

/**
 * Fire the best-effort onboarding-kickoff marker for a just-won lead. Wrapped so
 * it NEVER throws — a failed enqueue must not fail the webhook. Consumed by
 * the analytics worker's 'onboarding_kickoff' case (src/jobs/workers/analytics.ts),
 * which delegates to runOnboardingKickoff() in workflow-runner.ts (
 *) to advance the lead into onboarding and dispatch day_0_welcome.
 */
export async function enqueueOnboardingKickoff(
  lead: WonLeadLike,
  proposal: WonProposalLike,
  payment: WonPaymentInfo,
  brand: string,
): Promise<void> {
  try {
    await enqueue('analytics', {
      kind: 'onboarding_kickoff',
      target_id: String(lead._id),
      proposal_id: String(proposal._id),
      brand,
      revenue_inr: payment.amount_inr,
    });
    log.info(
      { lead_id: String(lead._id), proposal_id: String(proposal._id) },
      'Onboarding-kickoff marker enqueued (best-effort)',
    );
  } catch (err) {
    log.warn(
      { lead_id: String(lead._id), err: (err as Error).message },
      'Onboarding-kickoff enqueue failed — non-fatal (webhook unaffected)',
    );
  }
}

export interface ReconcilePaidInput {
  /** proposal_id stamped into the payment link's `notes` (primary lookup). */
  proposal_id?: string;
  /** Razorpay payment_link id (`plink_…`) — fallback lookup + audit. */
  payment_link_id?: string;
  /** Razorpay payment id (`pay_…`) — audit only. */
  payment_id?: string;
  /** Revenue actually paid, INR. */
  amount_inr: number;
  /** Payment capture time (payload) or webhook receipt time. */
  paid_at: Date;
}

export type ReconcilePaidStatus =
  | 'won'
  | 'duplicate'
  | 'proposal_not_found'
  | 'lead_not_found';

export interface ReconcilePaidResult {
  status: ReconcilePaidStatus;
  lead_id?: string;
  proposal_id?: string;
  revenue_inr?: number;
}

/**
 * Resolve the Proposal for a paid event: prefer the proposal_id we stamped into
 * the Razorpay payment-link `notes` (a globally-unique ObjectId we minted — so
 * findById is not a cross-brand risk, brand is DERIVED from the found doc), and
 * fall back to the payment_link id (a global Razorpay/mock identity, like the
 * channel-identifier lookups in lead.ts — intentionally brand-agnostic).
 */
async function resolveProposal(input: ReconcilePaidInput): Promise<ProposalHydrated | null> {
  if (input.proposal_id && Types.ObjectId.isValid(input.proposal_id)) {
    const byId = await Proposal.findById(input.proposal_id);
    if (byId) return byId;
    log.warn({ proposal_id: input.proposal_id }, 'Paid webhook proposal_id not found — trying payment_link id');
  }
  if (input.payment_link_id) {
    const byLink = await Proposal.findOne({ 'payment_link.id': input.payment_link_id });
    if (byLink) return byLink;
  }
  return null;
}

/**
 * Full paid-event reconciliation the webhook drives. Idempotent end-to-end: the
 * advanceLeadToWon CAS makes a replayed delivery a no-op (returns 'duplicate'),
 * and the onboarding marker + payment_link status update only run on the winning
 * transition. Never throws for a not-found proposal/lead — returns a status the
 * webhook maps to a 2xx.
 */
export async function reconcilePaidPayment(input: ReconcilePaidInput): Promise<ReconcilePaidResult> {
  const proposal = await resolveProposal(input);
  if (!proposal) {
    log.warn(
      { proposal_id: input.proposal_id, payment_link_id: input.payment_link_id },
      'Paid webhook — no matching proposal; skipping (no state change)',
    );
    return { status: 'proposal_not_found' };
  }

  const brand = proposal.brand ?? defaultBrand();
  const lead = await Lead.findOne(withBrand(brand, { _id: proposal.lead_id }));
  if (!lead) {
    log.warn(
      { proposal_id: String(proposal._id), lead_id: String(proposal.lead_id), brand },
      'Paid webhook — proposal has no resolvable lead; skipping',
    );
    return { status: 'lead_not_found', proposal_id: String(proposal._id) };
  }

  const payment: WonPaymentInfo = {
    amount_inr: input.amount_inr,
    paid_at: input.paid_at,
    ...(input.payment_link_id ? { payment_link_id: input.payment_link_id } : {}),
    ...(input.payment_id ? { payment_id: input.payment_id } : {}),
  };

  const won = await advanceLeadToWon(lead, proposal, payment);
  if (!won) {
    // Already 'won' — a replayed/duplicate delivery. Do NOT re-mark the proposal
    // or re-enqueue the onboarding marker (both would otherwise double-fire).
    return { status: 'duplicate', lead_id: String(lead._id), proposal_id: String(proposal._id) };
  }

  // Mark the proposal's payment link paid — best-effort, non-fatal (the lead is
  // already won; a failed status stamp must not fail the webhook or re-trigger it).
  await Proposal.updateOne(
    { _id: proposal._id },
    { $set: { 'payment_link.status': 'paid' } },
  ).catch((err) => {
    log.warn(
      { proposal_id: String(proposal._id), err: (err as Error).message },
      'Failed to mark proposal payment_link paid — non-fatal',
    );
  });

  await enqueueOnboardingKickoff(lead, proposal, payment, brand);

  return {
    status: 'won',
    lead_id: String(lead._id),
    proposal_id: String(proposal._id),
    revenue_inr: input.amount_inr,
  };
}
