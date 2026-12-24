/**
 * Inbox + lead browsing for the ops console — the triage surfaces.
 *
 * `listInbox` is the queue an operator works down: every outbound draft awaiting
 * a decision, newest first, joined to enough lead context to decide without
 * opening the thread. It is served by the existing
 * `{brand, 'approval.status', createdAt:-1}` index on Message.
 *
 * All reads are brand-scoped. The two aggregations here carry a hand-written
 * `$match: { brand }` because query middleware does not run on aggregation
 * pipelines — the caveat called out.
 */

import { Types } from 'mongoose';
import { Message } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { Conversation } from '../db/models/conversation.js';
import { withBrand } from '../db/brand-scope.js';
import { readEnvelope } from './email-envelope.js';
import { opsFail, opsOk, type OpsResult } from './types.js';

/** Statuses that represent "an operator still owes this draft a decision". */
export const AWAITING_DECISION = ['pending', 'edited', 'dispatch_failed'] as const;

export interface InboxItem {
  draft_id: string;
  lead_id: string;
  conversation_id: string;
  business_name: string;
  pipeline_stage: string | null;
  deal_weight: number | null;
  tier: string | null;
  channel: string;
  subject: string | null;
  preview: string;
  body: string;
  variant_label: string | null;
  source: string | null;
  approval_status: string;
  approval_mode: string | null;
  hallucination_flags: number;
  ops_composed: boolean;
  created_at: string;
  updated_at: string;
  age_minutes: number;
}

export interface InboxCounts {
  awaiting: number;
  queued: number;
  dispatch_failed: number;
  sent_today: number;
}

/**
 * The approval queue. `status` defaults to everything awaiting a decision;
 * pass an explicit status to inspect one bucket (e.g. dispatch_failed).
 */
export async function listInbox(
  brand: string,
  opts: { channel?: string; status?: string; limit?: number; skip?: number } = {},
): Promise<OpsResult<{ items: InboxItem[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const skip = Math.max(0, opts.skip ?? 0);

  const filter: Record<string, unknown> = { direction: 'outbound' };
  if (opts.status) {
    filter['approval.status'] = opts.status;
  } else {
    filter['approval.status'] = { $in: [...AWAITING_DECISION] };
  }
  if (opts.channel) filter['channel'] = opts.channel;

  const scoped = withBrand(brand, filter);
  const [rows, total] = await Promise.all([
    Message.find(scoped).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Message.countDocuments(scoped),
  ]);

  if (rows.length === 0) return opsOk({ items: [], total });

  // One batched lead read rather than a query per row.
  const leadIds = [...new Set(rows.map((r) => String((r as { lead_id: Types.ObjectId }).lead_id)))].map(
    (id) => new Types.ObjectId(id),
  );
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
    .select('business_name pipeline_stage deal_weight tier')
    .lean();
  const leadById = new Map(leads.map((l) => [String(l._id), l]));

  const now = Date.now();
  const items: InboxItem[] = rows.map((row) => {
    const meta = (row as { outreach_metadata?: Record<string, unknown> }).outreach_metadata;
    const envelope = readEnvelope(meta);
    const lead = leadById.get(String((row as { lead_id: Types.ObjectId }).lead_id));
    const createdAt = (row as { createdAt?: Date }).createdAt ?? new Date();
    const body = (row as { body: string }).body;

    return {
      draft_id: String(row._id),
      lead_id: String((row as { lead_id: Types.ObjectId }).lead_id),
      conversation_id: String((row as { conversation_id: Types.ObjectId }).conversation_id),
      business_name: lead?.business_name ?? '(unknown business)',
      pipeline_stage: (lead as { pipeline_stage?: string } | undefined)?.pipeline_stage ?? null,
      deal_weight: (lead as { deal_weight?: number } | undefined)?.deal_weight ?? null,
      tier: (lead as { tier?: string } | undefined)?.tier ?? null,
      channel: (row as { channel: string }).channel,
      subject: envelope?.subject ?? null,
      preview: body.slice(0, 240),
      body,
      variant_label: (row as { variant_label?: string }).variant_label ?? null,
      source: (row as { source?: string }).source ?? null,
      approval_status: (row as { approval?: { status?: string } }).approval?.status ?? 'pending',
      approval_mode: (row as { approval?: { mode?: string } }).approval?.mode ?? null,
      hallucination_flags: (row as { hallucination_flags?: number }).hallucination_flags ?? 0,
      ops_composed: meta?.['ops_composed'] === true,
      created_at: createdAt.toISOString(),
      updated_at: ((row as { updatedAt?: Date }).updatedAt ?? createdAt).toISOString(),
      age_minutes: Math.max(0, Math.round((now - createdAt.getTime()) / 60000)),
    };
  });

  return opsOk({ items, total });
}

/** Headline counts for the console's status strip. */
export async function getInboxCounts(brand: string, channel?: string): Promise<OpsResult<InboxCounts>> {
  const base: Record<string, unknown> = { direction: 'outbound' };
  if (channel) base['channel'] = channel;

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [awaiting, queued, dispatchFailed, sentToday] = await Promise.all([
    Message.countDocuments(withBrand(brand, { ...base, 'approval.status': { $in: [...AWAITING_DECISION] } })),
    Message.countDocuments(withBrand(brand, { ...base, 'approval.status': { $in: ['queued', 'sending'] } })),
    Message.countDocuments(withBrand(brand, { ...base, 'approval.status': 'dispatch_failed' })),
    Message.countDocuments(withBrand(brand, { ...base, 'approval.status': 'sent', sent_at: { $gte: startOfDay } })),
  ]);

  return opsOk({ awaiting, queued, dispatch_failed: dispatchFailed, sent_today: sentToday });
}

export interface LeadListItem {
  id: string;
  business_name: string;
  owner_name: string | null;
  city: string | null;
  email: string | null;
  pipeline_stage: string | null;
  tier: string | null;
  deal_weight: number | null;
  icp_score: number | null;
  unsubscribed: boolean;
  last_activity_at: string | null;
  pending_drafts: number;
}

/**
 * Lead search for the console's left rail. `q` matches business or owner name
 * case-insensitively; the regex is escaped so an operator pasting a name with
 * regex metacharacters gets a literal search rather than an error or a scan.
 */
export async function listLeads(
  brand: string,
  opts: { q?: string; stage?: string; limit?: number; skip?: number } = {},
): Promise<OpsResult<{ leads: LeadListItem[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const skip = Math.max(0, opts.skip ?? 0);

  const filter: Record<string, unknown> = {};
  if (opts.stage) filter['pipeline_stage'] = opts.stage;
  if (opts.q?.trim()) {
    const escaped = opts.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter['$or'] = [
      { business_name: { $regex: escaped, $options: 'i' } },
      { owner_name: { $regex: escaped, $options: 'i' } },
      { 'channels.email.address': { $regex: escaped, $options: 'i' } },
    ];
  }

  const scoped = withBrand(brand, filter);
  const [rows, total] = await Promise.all([
    Lead.find(scoped)
      .select('business_name owner_name geo channels pipeline_stage tier deal_weight icp_score')
      .sort({ deal_weight: -1, updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Lead.countDocuments(scoped),
  ]);

  if (rows.length === 0) return opsOk({ leads: [], total });

  const ids = rows.map((r) => r._id as Types.ObjectId);

  // Pending-draft counts and last activity, batched. Aggregations need an
  // explicit brand match — middleware does not cover them.
  const [pending, activity] = await Promise.all([
    Message.aggregate<{ _id: Types.ObjectId; count: number }>([
      {
        $match: {
          brand,
          lead_id: { $in: ids },
          direction: 'outbound',
          'approval.status': { $in: [...AWAITING_DECISION] },
        },
      },
      { $group: { _id: '$lead_id', count: { $sum: 1 } } },
    ]),
    Conversation.aggregate<{ _id: Types.ObjectId; last: Date }>([
      { $match: { brand, lead_id: { $in: ids } } },
      { $group: { _id: '$lead_id', last: { $max: '$last_activity_at' } } },
    ]),
  ]);
  const pendingByLead = new Map(pending.map((p) => [String(p._id), p.count]));
  const activityByLead = new Map(activity.map((a) => [String(a._id), a.last]));

  return opsOk({
    leads: rows.map((l) => {
      const id = String(l._id);
      const last = activityByLead.get(id);
      return {
        id,
        business_name: l.business_name,
        owner_name: (l as { owner_name?: string }).owner_name ?? null,
        city: (l as { geo?: { city?: string } }).geo?.city ?? null,
        email: (l as { channels?: { email?: { address?: string } } }).channels?.email?.address ?? null,
        pipeline_stage: (l as { pipeline_stage?: string }).pipeline_stage ?? null,
        tier: (l as { tier?: string }).tier ?? null,
        deal_weight: (l as { deal_weight?: number }).deal_weight ?? null,
        icp_score: (l as { icp_score?: number }).icp_score ?? null,
        unsubscribed:
          (l as { channels?: { email?: { unsubscribed?: boolean } } }).channels?.email?.unsubscribed === true,
        last_activity_at: last instanceof Date ? last.toISOString() : null,
        pending_drafts: pendingByLead.get(id) ?? 0,
      };
    }),
    total,
  });
}

/** Full lead record for the detail pane. */
export async function getLead(brand: string, leadId: string): Promise<OpsResult<{ lead: Record<string, unknown> }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = await Lead.findOne(withBrand(brand, { _id: new Types.ObjectId(leadId) })).lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const l = lead as Record<string, unknown>;
  const channels = (l['channels'] ?? {}) as {
    email?: { address?: string; verified?: boolean; unsubscribed?: boolean };
    whatsapp?: { number?: string };
    instagram?: { handle?: string };
    website?: string;
  };

  // A curated projection rather than the raw document: the Lead schema is large
  // and carries internal scoring/lease fields that would only be noise here.
  return opsOk({
    lead: {
      id: String(l['_id']),
      business_name: l['business_name'],
      owner_name: l['owner_name'] ?? null,
      city: (l['geo'] as { city?: string } | undefined)?.city ?? null,
      area: (l['geo'] as { area?: string } | undefined)?.area ?? null,
      state: (l['geo'] as { state?: string } | undefined)?.state ?? null,
      pipeline_stage: l['pipeline_stage'] ?? null,
      tier: l['tier'] ?? null,
      deal_weight: l['deal_weight'] ?? null,
      icp_score: l['icp_score'] ?? null,
      subscription_tier: l['subscription_tier'] ?? null,
      revenue_inr: l['revenue_inr'] ?? null,
      // Surfaced because the console lets an operator EDIT it, and it feeds the
      // planner prompt — see leads-admin.setPersonaNote.
      persona_notes: l['persona_notes'] ?? null,
      review_status: (l['engagement'] as { review_status?: string } | undefined)?.review_status ?? null,
      deleted_at: l['deleted_at'] instanceof Date ? (l['deleted_at'] as Date).toISOString() : null,
      email: channels.email?.address ?? null,
      email_verified: channels.email?.verified === true,
      email_unsubscribed: channels.email?.unsubscribed === true,
      whatsapp: channels.whatsapp?.number ?? null,
      instagram: channels.instagram?.handle ?? null,
      website: typeof channels.website === 'string' ? channels.website : null,
      created_at: l['createdAt'] instanceof Date ? (l['createdAt'] as Date).toISOString() : null,
      updated_at: l['updatedAt'] instanceof Date ? (l['updatedAt'] as Date).toISOString() : null,
    },
  });
}
