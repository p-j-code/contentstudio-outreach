/**
 * Lead administration — create, soft-delete, persona notes, the tier-A/B review
 * queue, enrichment, and contacts. This is the write half of what Telegram's
 * /lead, /contact and /enrich expose.
 *
 * Two deliberate improvements over the Telegram implementations, both of which
 * fix latent bugs rather than change behaviour:
 *
 *  1. REVIEW APPROVE/REJECT USES A CAS. The Telegram handler reads
 *     `engagement.review_status`, checks it is 'pending_review', then saves the
 *     document — a read-then-write that two operators (or an operator and the
 *     auto-flip sweep) can interleave, double-admitting a lead to outreach.
 *     Here it is a single conditional `findOneAndUpdate`, so the loser of the
 *     race is told the lead was already actioned.
 *
 *  2. 'clear' IS NOT A MAGIC WORD. In Telegram, `/lead note <id> clear` wipes
 *     the note, which makes it impossible to write a persona note whose text is
 *     literally "clear". The console has a separate explicit clear operation, so
 *     any text can be saved verbatim.
 *
 * Telegram keeps its own handlers untouched; these are peers over the same
 * models and the same exported services.
 */

import { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Contact } from '../db/models/contact.js';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { addManualLead, softDeleteLead, type ManualLeadInput } from '../lead-management/manual-add.js';
import { enqueueEnrichment } from '../jobs/queue.js';
import { relinkBusiness } from '../conversation/soft-match.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:leads-admin');

const MAX_NOTE_LENGTH = 4000;

export const EDITABLE_PIPELINE_STAGES = [
  'cold', 'touched', 'engaged', 'demo_booked', 'demo_done', 'negotiating',
  'verbal_yes', 'won', 'onboarding_kickoff', 'onboarding_in_progress',
  'activated', 'healthy', 'expansion_ready', 'at_risk', 'churned', 'lost',
  'parked', 'do_not_contact', 'no_show',
] as const;

export interface LeadProfilePatch {
  business_name?: string;
  owner_name?: string;
  city?: string;
  area?: string;
  state?: string;
  email?: string;
  whatsapp?: string;
  instagram?: string;
  website?: string;
}

/** Edit operator-owned CRM fields without touching scores, consent, or lifecycle state. */
export async function updateLeadProfile(
  brand: string,
  leadId: string,
  patch: LeadProfilePatch,
  actor: OpsActor,
  expectedUpdatedAt?: Date,
): Promise<OpsResult<{ lead_id: string; updated_at: string }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const allowed = Object.keys(patch) as Array<keyof LeadProfilePatch>;
  if (allowed.length === 0) return opsFail('invalid', 'at least one editable field is required');
  if (patch.business_name !== undefined && !patch.business_name.trim()) {
    return opsFail('invalid', 'business_name cannot be empty');
  }

  const paths: Record<keyof LeadProfilePatch, string> = {
    business_name: 'business_name', owner_name: 'owner_name', city: 'geo.city', area: 'geo.area', state: 'geo.state',
    email: 'channels.email.address', whatsapp: 'channels.whatsapp.number',
    instagram: 'channels.instagram.handle', website: 'channels.website',
  };
  const set: Record<string, string> = {};
  const unset: Record<string, 1> = {};
  for (const key of allowed) {
    const value = patch[key];
    if (typeof value !== 'string') return opsFail('invalid', `${key} must be a string`);
    const trimmed = value.trim();
    if (trimmed.length > 500) return opsFail('invalid', `${key} is too long`);
    if (trimmed) set[paths[key]] = trimmed;
    else unset[paths[key]] = 1;
  }

  const filter: Record<string, unknown> = { _id: new Types.ObjectId(leadId), deleted_at: null };
  if (expectedUpdatedAt) filter['updatedAt'] = expectedUpdatedAt;
  const updated = await Lead.findOneAndUpdate(
    withBrand(brand, filter),
    { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) {
    const exists = await Lead.exists(withBrand(brand, { _id: new Types.ObjectId(leadId), deleted_at: null }));
    return exists ? opsFail('conflict', 'lead changed since it was loaded — refresh and try again') : opsFail('not_found', 'lead not found');
  }

  log.info({ lead_id: leadId, fields: allowed, actor: actor.label, brand }, 'Lead profile updated from ops console');
  return opsOk({ lead_id: leadId, updated_at: updated.updatedAt.toISOString() });
}

/** Create a lead by hand. */
export async function createLead(
  brand: string,
  input: ManualLeadInput,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; outcome: string; existing_lead_id: string | null }>> {
  if (!input.business_name?.trim()) return opsFail('invalid', 'business_name is required');

  const result = await addManualLead(input, brand);

  if (result.outcome === 'invalid') {
    return opsFail('invalid', result.error ?? 'lead was rejected as invalid');
  }
  if (result.outcome === 'duplicate') {
    // Not an error: the operator's intent (this business should exist) is
    // already satisfied. Return the existing id so the UI can navigate to it.
    return opsOk({
      lead_id: result.existing_lead_id ?? '',
      outcome: 'duplicate',
      existing_lead_id: result.existing_lead_id ?? null,
    });
  }

  log.info({ lead_id: result.lead_id, actor: actor.label, brand }, 'Lead created from ops console');
  return opsOk({ lead_id: result.lead_id ?? '', outcome: 'created', existing_lead_id: null });
}

/**
 * Soft-delete. There is no restore path in the product, so the caller is
 * expected to confirm; the message count is returned so the UI can say what is
 * being walked away from.
 */
export async function removeLead(
  brand: string,
  leadId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; message_count: number; already_deleted: boolean }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const existing = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) }));
  if (!existing) return opsFail('not_found', 'lead not found');

  const messageCount = await Message.countDocuments(withBrand(brand, { lead_id: existing._id }));

  if ((existing as { deleted_at?: Date }).deleted_at) {
    return opsOk({ lead_id: leadId, message_count: messageCount, already_deleted: true });
  }

  const deleted = await softDeleteLead(leadId, actor.label, brand);
  if (!deleted) return opsFail('not_found', 'lead not found');

  log.info({ lead_id: leadId, actor: actor.label }, 'Lead soft-deleted from ops console');
  return opsOk({ lead_id: leadId, message_count: messageCount, already_deleted: false });
}

/**
 * Set the persona note. This text is read by the reply planner and lands in the
 * model prompt, so it directly shapes customer-facing copy — the UI should say
 * so rather than presenting it as an inert CRM field.
 */
export async function setPersonaNote(
  brand: string,
  leadId: string,
  note: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; persona_notes: string | null }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const trimmed = note.trim();
  if (!trimmed) return opsFail('invalid', 'note cannot be empty — use the clear action instead');
  if (trimmed.length > MAX_NOTE_LENGTH) {
    return opsFail('invalid', `note exceeds ${MAX_NOTE_LENGTH} characters`);
  }

  const updated = await Lead.findOneAndUpdate(
    withBrand(brand, { _id: new Types.ObjectId(leadId) }),
    { $set: { persona_notes: trimmed } },
    { returnDocument: 'after' },
  );
  if (!updated) return opsFail('not_found', 'lead not found');

  log.info({ lead_id: leadId, actor: actor.label }, 'Persona note set from ops console');
  return opsOk({ lead_id: leadId, persona_notes: (updated as { persona_notes?: string }).persona_notes ?? null });
}

export async function clearPersonaNote(
  brand: string,
  leadId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; persona_notes: null }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const updated = await Lead.findOneAndUpdate(
    withBrand(brand, { _id: new Types.ObjectId(leadId) }),
    { $unset: { persona_notes: 1 } },
    { returnDocument: 'after' },
  );
  if (!updated) return opsFail('not_found', 'lead not found');

  log.info({ lead_id: leadId, actor: actor.label }, 'Persona note cleared from ops console');
  return opsOk({ lead_id: leadId, persona_notes: null });
}

export interface ReviewQueueItem {
  lead_id: string;
  business_name: string;
  owner_name: string | null;
  city: string | null;
  tier: string | null;
  icp_score: number | null;
  pipeline_stage: string | null;
  email: string | null;
  instagram: string | null;
  created_at: string | null;
}

/**
 * Leads waiting to be admitted to automated outreach. Telegram caps this at 10
 * for chat navigability; a web list has no such constraint, so it paginates.
 */
export async function listReviewQueue(
  brand: string,
  opts: { limit?: number; skip?: number } = {},
): Promise<OpsResult<{ leads: ReviewQueueItem[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const filter = {
    'engagement.review_status': 'pending_review',
    tier: { $in: ['A', 'B'] },
    deleted_at: null,
  };
  const scoped = withBrand(brand, filter);

  const [rows, total] = await Promise.all([
    Lead.find(scoped)
      .select('business_name owner_name geo channels tier icp_score pipeline_stage createdAt')
      .sort({ tier: 1, createdAt: -1 })
      .skip(Math.max(0, opts.skip ?? 0))
      .limit(limit)
      .lean(),
    Lead.countDocuments(scoped),
  ]);

  return opsOk({
    total,
    leads: rows.map((l) => ({
      lead_id: String(l._id),
      business_name: l.business_name,
      owner_name: (l as { owner_name?: string }).owner_name ?? null,
      city: (l as { geo?: { city?: string } }).geo?.city ?? null,
      tier: (l as { tier?: string }).tier ?? null,
      icp_score: (l as { icp_score?: number }).icp_score ?? null,
      pipeline_stage: (l as { pipeline_stage?: string }).pipeline_stage ?? null,
      email: (l as { channels?: { email?: { address?: string } } }).channels?.email?.address ?? null,
      instagram: (l as { channels?: { instagram?: { handle?: string } } }).channels?.instagram?.handle ?? null,
      created_at: (l as { createdAt?: Date }).createdAt?.toISOString() ?? null,
    })),
  });
}

/**
 * Admit or exclude a lead from automated outreach.
 *
 * Approving is what makes the outreach gate start picking this lead up, so it
 * has a real customer-facing consequence. Rejecting is effectively terminal:
 * 'rejected' is a blocked status in the outreach gate, and a still-cold lead is
 * additionally moved to 'lost' so reports stop counting it as live pipeline —
 * matching the Telegram handler exactly.
 *
 * The status transition is a CAS on 'pending_review'. Two operators clicking at
 * once means one gets a conflict, not a double-admit.
 */
export async function decideReview(
  brand: string,
  leadId: string,
  decision: 'approve' | 'reject',
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; review_status: string; pipeline_stage: string | null }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  if (decision !== 'approve' && decision !== 'reject') {
    return opsFail('invalid', 'decision must be "approve" or "reject"');
  }

  const reviewStatus = decision === 'approve' ? 'approved' : 'rejected';

  const update: Record<string, unknown> = {
    'engagement.review_status': reviewStatus,
    'engagement.reviewed_at': new Date(),
    'engagement.reviewed_by': actor.label,
  };

  const claimed = await Lead.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(leadId),
      'engagement.review_status': 'pending_review',
    }),
    { $set: update },
    { returnDocument: 'after' },
  );

  if (!claimed) {
    const exists = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) }))
      .select('engagement.review_status')
      .lean();
    if (!exists) return opsFail('not_found', 'lead not found');
    const current =
      (exists as { engagement?: { review_status?: string } }).engagement?.review_status ?? 'unknown';
    return opsFail('conflict', `lead is already ${current} — it was actioned elsewhere`);
  }

  // A rejected lead that never got anywhere stops counting as live pipeline.
  // Second write rather than part of the CAS because it is conditional on the
  // CURRENT stage, which the CAS filter does not constrain.
  let stage = (claimed as { pipeline_stage?: string }).pipeline_stage ?? null;
  if (decision === 'reject' && (stage === 'cold' || stage === 'touched')) {
    await Lead.updateOne(withBrand(brand, { _id: claimed._id }), { $set: { pipeline_stage: 'lost' } });
    stage = 'lost';
  }

  log.info({ lead_id: leadId, decision, actor: actor.label }, 'Review decision from ops console');
  return opsOk({ lead_id: leadId, review_status: reviewStatus, pipeline_stage: stage });
}

/**
 * Queue the enrichment pipeline for one lead. This SPENDS MONEY (the provider
 * chain makes paid calls), so the UI treats it as a deliberate action rather
 * than a refresh. `enqueueEnrichment` dedupes by job id, so a double click
 * cannot double-charge.
 */
export async function enrichLead(
  brand: string,
  leadId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string; job_id: string | null; added: boolean }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) })).select('_id').lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const { job_id: jobId, added } = await enqueueEnrichment(leadId);
  log.info({ lead_id: leadId, job_id: jobId, added, actor: actor.label }, 'Enrichment enqueued from ops console');

  return opsOk({ lead_id: leadId, job_id: jobId ?? null, added: added === true });
}

/**
 * Merge one lead into another — the operator confirmation behind a soft match.
 *
 * Re-parents every contact, conversation and message from source to target and
 * soft-deletes the source. IRREVERSIBLE: there is no unmerge, so the HTTP layer
 * requires an explicit confirmation.
 *
 * Cross-brand merges are refused before `relinkBusiness` is reached. Both leads
 * are read under the caller's brand, so a source in another tenant simply does
 * not resolve.
 */
export async function mergeLeads(
  brand: string,
  sourceLeadId: string,
  targetLeadId: string,
  actor: OpsActor,
): Promise<
  OpsResult<{
    source_lead_id: string;
    target_lead_id: string;
    contacts_moved: number;
    conversations_moved: number;
    messages_moved: number;
  }>
> {
  if (!Types.ObjectId.isValid(sourceLeadId) || !Types.ObjectId.isValid(targetLeadId)) {
    return opsFail('invalid', 'both lead ids must be valid ObjectIds');
  }
  if (sourceLeadId === targetLeadId) return opsFail('invalid', 'source and target are the same lead');

  const [source, target] = await Promise.all([
    Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(sourceLeadId) })).select('business_name brand').lean(),
    Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(targetLeadId) })).select('business_name brand').lean(),
  ]);
  if (!source) return opsFail('not_found', 'source lead not found in this brand');
  if (!target) return opsFail('not_found', 'target lead not found in this brand');

  const result = await relinkBusiness(
    new Types.ObjectId(sourceLeadId),
    new Types.ObjectId(targetLeadId),
    actor.label,
    brand,
  );
  if (!result.ok) return opsFail('conflict', `merge failed: ${result.reason ?? 'unknown'}`);

  log.warn(
    { source_lead_id: sourceLeadId, target_lead_id: targetLeadId, actor: actor.label, ...result },
    'Leads merged from ops console',
  );

  return opsOk({
    source_lead_id: sourceLeadId,
    target_lead_id: targetLeadId,
    contacts_moved: result.contacts_moved ?? 0,
    conversations_moved: result.conversations_moved ?? 0,
    messages_moved: result.messages_moved ?? 0,
  });
}

/** Every person known at a business, with their reachable identifiers. */
export async function listContacts(
  brand: string,
  leadId: string,
): Promise<
  OpsResult<{
    contacts: {
      id: string;
      name: string | null;
      role: string | null;
      is_primary: boolean;
      email: string | null;
      whatsapp: string | null;
      instagram: string | null;
      language_preference: string | null;
      persona_notes: string | null;
    }[];
  }>
> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const contacts = await Contact.find(withBrand(brand, { business_id: new Types.ObjectId(leadId) }))
    .limit(100)
    .lean();

  return opsOk({
    contacts: contacts.map((c) => ({
      id: String(c._id),
      name: c.name ?? null,
      role: c.role ?? null,
      is_primary: (c as { is_primary?: boolean }).is_primary === true,
      email: c.channels?.email?.address ?? null,
      whatsapp: c.channels?.whatsapp?.number ?? null,
      instagram: c.channels?.instagram?.handle ?? null,
      language_preference: (c as { language_preference?: string }).language_preference ?? null,
      persona_notes: (c as { persona_notes?: string }).persona_notes ?? null,
    })),
  });
}
