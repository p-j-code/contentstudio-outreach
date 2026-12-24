/**
 * Close motion — proposals, payment links, and outbound voice calls.
 *
 * This is the highest-consequence group in the console. Each operation creates
 * something that reaches a real customer or a real payment processor:
 *   - `createProposal` spends an AI call and drafts a priced offer;
 *   - `createPaymentLink` creates a LIVE Razorpay link that can take money;
 *   - `placeCall` dials a real phone number.
 *
 * None of them auto-send. Proposal and payment-link both produce a
 * review-gated outbound Message that lands in the same approval queue as
 * everything else, so the operator still reads the text before it goes. The
 * voice call is the one true immediate action — it dials — and it is gated by
 * the full pre-dial compliance gauntlet inside `placeCallForLead` (DND, call
 * window, per-lead attempt cap), which this module does not bypass.
 *
 * The HTTP layer requires an explicit `confirm: true` on all three, so a
 * mis-click cannot spend money or ring a prospect's phone.
 */

import { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Proposal } from '../db/models/proposal.js';
import { Conversation } from '../db/models/conversation.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import {
  createProposalDraft,
  generateProposal,
  recommendProposalTier,
  type ProposalLeadLike,
} from '../close/proposal-generator.js';
import { createPaymentLinkDraft } from '../close/payment-link.js';
import { PROPOSAL_TIERS, type ProposalTier } from '../conversation/proposal-schema.js';
import { placeCallForLead } from '../outreach/voice-runner.js';
import { selectAccount } from '../engagement/account-selector.js';
import { ensurePrimaryContactId } from '../conversation/contact-resolver.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:close');

/** Build the projection the proposal generator expects from a Lead document. */
function toProposalLead(lead: Record<string, unknown>): ProposalLeadLike {
  const signals = (lead['signals'] ?? {}) as {
    estimated_store_count?: number;
    detected_pains?: string[];
    detected_signals_positive?: string[];
  };
  return {
    _id: lead['_id'],
    business_name: String(lead['business_name'] ?? ''),
    brand: (lead['brand'] as string | undefined) ?? defaultBrand(),
    deal_weight: (lead['deal_weight'] as number | undefined) ?? 0,
    icp_score: (lead['icp_score'] as number | undefined) ?? 0,
    pipeline_stage: (lead['pipeline_stage'] as string | undefined) ?? 'cold',
    signals: {
      ...(signals.estimated_store_count !== undefined && {
        estimated_store_count: signals.estimated_store_count,
      }),
      ...(signals.detected_pains && { detected_pains: signals.detected_pains }),
      ...(signals.detected_signals_positive && {
        detected_signals_positive: signals.detected_signals_positive,
      }),
    },
  } as ProposalLeadLike;
}

/**
 * Resolve the conversation + account a close artifact should be attached to,
 * creating the conversation if this is the first touch on that channel.
 */
async function resolveDeliveryContext(
  brand: string,
  leadId: Types.ObjectId,
  lead: Record<string, unknown>,
  channel: string,
): Promise<{ conversationId: Types.ObjectId; accountId: Types.ObjectId } | { error: string }> {
  const selection = await selectAccount({ lead_id: leadId, channel, honor_sticky: true, brand });
  if (!selection) return { error: `no usable ${channel} account is available` };

  const contactId = await ensurePrimaryContactId(lead as never);
  const conv = await Conversation.findOneAndUpdate(
    withBrand(brand, { contact_id: contactId, channel }),
    {
      $setOnInsert: {
        lead_id: leadId,
        contact_id: contactId,
        channel,
        brand,
        started_at: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  return {
    conversationId: conv._id as Types.ObjectId,
    accountId: selection.account._id as Types.ObjectId,
  };
}

/** Preview which tier the recommender would pick, without spending anything. */
export async function previewProposalTier(
  brand: string,
  leadId: string,
): Promise<OpsResult<{ tier: string; tiers: readonly string[]; business_name: string }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) })).lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  return opsOk({
    tier: recommendProposalTier(toProposalLead(lead as Record<string, unknown>)),
    tiers: PROPOSAL_TIERS,
    business_name: (lead as { business_name?: string }).business_name ?? '',
  });
}

/**
 * Generate a priced proposal and stage it for approval.
 *
 * SPENDS an AI call. Produces a Proposal in `draft` and a review-gated outbound
 * Message; nothing is sent until the operator approves that message in the
 * queue. `tier` overrides the deal_weight/ICP recommendation.
 */
export async function createProposal(
  brand: string,
  leadId: string,
  actor: OpsActor,
  opts: { tier?: string; channel?: string } = {},
): Promise<
  OpsResult<{ proposal_id: string; message_id: string; tier: string; price_mismatches: string[] }>
> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  let forceTier: ProposalTier | undefined;
  if (opts.tier) {
    const t = opts.tier.toLowerCase();
    if (!(PROPOSAL_TIERS as readonly string[]).includes(t)) {
      return opsFail('invalid', `tier must be one of ${PROPOSAL_TIERS.join(', ')}`);
    }
    forceTier = t as ProposalTier;
  }

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) })).lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const leadRecord = lead as Record<string, unknown>;
  if (leadRecord['pipeline_stage'] === 'do_not_contact') {
    return opsFail('suppressed', 'lead is marked do_not_contact');
  }

  const channel = opts.channel ?? 'email';
  const ctx = await resolveDeliveryContext(brand, lead._id as Types.ObjectId, leadRecord, channel);
  if ('error' in ctx) return opsFail('conflict', ctx.error);

  const leadLike = toProposalLead(leadRecord);
  const generated = await generateProposal(leadLike, { brand, ...(forceTier && { forceTier }) });
  if (!generated.ok) {
    return opsFail('internal', `proposal generation failed: ${generated.reason ?? 'unknown'}`);
  }

  const created = await createProposalDraft({
    lead: leadLike,
    conversation_id: ctx.conversationId,
    account_id: ctx.accountId,
    channel,
    generated,
    brand,
  });

  log.info(
    { lead_id: leadId, proposal_id: created.proposal_id, actor: actor.label, tier: generated.proposal.tier },
    'Proposal drafted from ops console',
  );

  return opsOk({
    proposal_id: created.proposal_id,
    message_id: created.message_id,
    tier: generated.proposal.tier,
    price_mismatches: generated.price_mismatches ?? [],
  });
}

export interface ProposalRow {
  id: string;
  lead_id: string;
  business_name: string | null;
  tier: string | null;
  total_price_inr: number | null;
  status: string;
  payment_link_url: string | null;
  created_at: string | null;
}

export async function listProposals(
  brand: string,
  opts: { limit?: number; status?: string } = {},
): Promise<OpsResult<{ proposals: ProposalRow[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const filter: Record<string, unknown> = {};
  if (opts.status) filter['status'] = opts.status;

  const scoped = withBrand(brand, filter);
  const [rows, total] = await Promise.all([
    Proposal.find(scoped).sort({ createdAt: -1 }).limit(limit).lean(),
    Proposal.countDocuments(scoped),
  ]);

  const leadIds = [...new Set(rows.map((r) => String((r as { lead_id?: Types.ObjectId }).lead_id)))]
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
  const leads = leadIds.length
    ? await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean()
    : [];
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  return opsOk({
    total,
    proposals: rows.map((p) => {
      const r = p as Record<string, unknown>;
      return {
        id: String(r['_id']),
        lead_id: String(r['lead_id']),
        business_name: nameById.get(String(r['lead_id'])) ?? null,
        tier: (r['tier'] as string | undefined) ?? null,
        total_price_inr: (r['total_price_inr'] as number | undefined) ?? null,
        status: (r['status'] as string | undefined) ?? 'draft',
        payment_link_url: (r['payment_link_url'] as string | undefined) ?? null,
        created_at: r['createdAt'] instanceof Date ? (r['createdAt'] as Date).toISOString() : null,
      };
    }),
  });
}

/**
 * Approve a proposal so a payment link can be created against it.
 *
 * CAS on `status: 'draft'` — the draft→approved flip must happen exactly once,
 * because `createPaymentLinkDraft` treats an approved proposal as licence to
 * mint a live payment link.
 */
export async function approveProposal(
  brand: string,
  proposalId: string,
  actor: OpsActor,
): Promise<OpsResult<{ proposal_id: string; status: string }>> {
  if (!Types.ObjectId.isValid(proposalId)) return opsFail('invalid', 'proposal id is not a valid ObjectId');

  const approved = await Proposal.findOneAndUpdate(
    withBrand(brand, { _id: new Types.ObjectId(proposalId), status: 'draft' }),
    { $set: { status: 'approved', approved_at: new Date(), approved_by: actor.label } },
    { returnDocument: 'after' },
  );

  if (!approved) {
    const existing = await Proposal.findOne(withBrand(brand, { _id: new Types.ObjectId(proposalId) }))
      .select('status')
      .lean();
    if (!existing) return opsFail('not_found', 'proposal not found');
    return opsFail('conflict', `proposal is already ${(existing as { status?: string }).status}`);
  }

  log.info({ proposal_id: proposalId, actor: actor.label }, 'Proposal approved from ops console');
  return opsOk({ proposal_id: proposalId, status: 'approved' });
}

/**
 * Create a REAL Razorpay payment link for an approved proposal and stage the
 * share message for approval.
 *
 * This is the operation that can take money. It requires the proposal to be
 * `approved` (enforced here AND again inside createPaymentLinkDraft), and the
 * resulting share message is review-gated — there is no auto-send path for
 * payment_link_share anywhere in the codebase.
 */
export async function createPaymentLink(
  brand: string,
  proposalId: string,
  actor: OpsActor,
  opts: { channel?: string } = {},
): Promise<OpsResult<{ message_id: string; payment_link_id: string; payment_link_url: string | null }>> {
  if (!Types.ObjectId.isValid(proposalId)) return opsFail('invalid', 'proposal id is not a valid ObjectId');

  const proposal = await Proposal.findOne(withBrand(brand, { _id: new Types.ObjectId(proposalId) }));
  if (!proposal) return opsFail('not_found', 'proposal not found');
  if (proposal.status !== 'approved') {
    return opsFail('conflict', `proposal must be approved first (currently ${proposal.status})`);
  }

  const leadId = (proposal as { lead_id: Types.ObjectId }).lead_id;
  const lead = await Lead.findOne(withBrand(brand, { _id: leadId })).lean();
  if (!lead) return opsFail('not_found', 'lead for this proposal not found');

  const channel = opts.channel ?? 'email';
  const ctx = await resolveDeliveryContext(brand, leadId, lead as Record<string, unknown>, channel);
  if ('error' in ctx) return opsFail('conflict', ctx.error);

  const result = await createPaymentLinkDraft({
    proposal: proposal as never,
    conversation_id: ctx.conversationId,
    account_id: ctx.accountId,
    channel,
    brand,
  });

  if (!result.ok) {
    return opsFail('conflict', `payment link not created: ${result.reason}`);
  }

  log.warn(
    { proposal_id: proposalId, payment_link_id: result.payment_link_id, actor: actor.label },
    'LIVE payment link created from ops console',
  );

  return opsOk({
    message_id: result.message_id,
    payment_link_id: result.payment_link_id,
    payment_link_url: (result as { payment_link_url?: string }).payment_link_url ?? null,
  });
}

/**
 * Dial a lead.
 *
 * Unlike everything else in this module, this takes effect immediately — there
 * is no approval step for a phone call. `placeCallForLead` runs the full
 * pre-dial gauntlet (DND registry, permitted call window, per-lead attempt cap,
 * account eligibility) and refuses with a specific reason if any gate fails;
 * those refusals are surfaced verbatim rather than flattened into "failed", so
 * the operator learns WHY it did not dial.
 */
export async function placeCall(
  brand: string,
  leadId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; call_id: string | null; status: string; reason: string | null }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) })).lean();
  if (!lead) return opsFail('not_found', 'lead not found');
  if ((lead as { pipeline_stage?: string }).pipeline_stage === 'do_not_contact') {
    return opsFail('suppressed', 'lead is marked do_not_contact');
  }

  const selection = await selectAccount({
    lead_id: lead._id as Types.ObjectId,
    channel: 'voice',
    honor_sticky: true,
    brand,
  });
  if (!selection) return opsFail('conflict', 'no usable voice account is available');

  const result = await placeCallForLead({
    lead_id: String(lead._id),
    account_id: String(selection.account._id),
    brand,
  });

  if (!result.ok) {
    // A compliance block is a legitimate, informative outcome — report the
    // specific gate rather than a generic failure.
    log.info({ lead_id: leadId, reason: result.reason, actor: actor.label }, 'Call refused by pre-dial gates');
    return opsOk({
      lead_id: leadId,
      call_id: null,
      status: 'refused',
      reason: result.reason ?? 'unknown',
    });
  }

  log.warn({ lead_id: leadId, actor: actor.label }, 'Outbound call placed from ops console');
  return opsOk({
    lead_id: leadId,
    call_id: (result as { call_id?: string }).call_id ?? null,
    status: 'dialing',
    reason: null,
  });
}
