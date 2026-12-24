/**
 * Manual lead creation utility.
 *
 * Shared by both the `/lead add` Telegram command and the bulk CSV importer.
 * Goes through the same dedup logic the discovery worker uses for IG/gmaps
 * candidates, so a manual lead can't double-add over an existing
 * auto-discovered one.
 *
 * Manual leads have source='manual'. Per engagement_review config defaults,
 * they auto-approve at creation (operator implicitly endorsed by adding them).
 */

import { Types } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import type { HydratedDocument } from 'mongoose';
import { enqueueEnrichment } from '../jobs/queue.js';
import { initialReviewStatus } from './review-gate.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('manual-add');

export interface ManualLeadInput {
  business_name: string;
  phone?: string;
  ig_handle?: string;
  website?: string;
  email?: string;
  area?: string;
  city?: string;
  owner_name?: string;
  notes?: string;
}

export interface ManualAddResult {
  outcome: 'created' | 'duplicate' | 'invalid';
  /** Set when outcome=created. */
  lead_id?: string;
  /** When outcome=duplicate, the existing lead's id. */
  existing_lead_id?: string;
  /** Validation error message when outcome=invalid. */
  error?: string;
}

export async function addManualLead(
  input: ManualLeadInput,
  brand: string = defaultBrand(),
): Promise<ManualAddResult> {
  // ---- Validate ----
  const business_name = input.business_name?.trim();
  if (!business_name) {
    return { outcome: 'invalid', error: 'business_name is required' };
  }
  const phone = input.phone ? normalizePhone(input.phone) : undefined;
  if (input.phone && !phone) {
    return { outcome: 'invalid', error: `invalid phone: ${input.phone}` };
  }
  const ig_handle = input.ig_handle ? normalizeIgHandle(input.ig_handle) : undefined;
  const website = input.website ? normalizeUrl(input.website) : undefined;
  const email = input.email ? input.email.trim().toLowerCase() : undefined;
  if (email && !/^\S+@\S+\.\S+$/.test(email)) {
    return { outcome: 'invalid', error: `invalid email: ${input.email}` };
  }

  // ---- Dedup ----
  const dedupOr: Record<string, unknown>[] = [];
  if (phone) dedupOr.push({ 'channels.whatsapp.number': phone });
  if (ig_handle) dedupOr.push({ 'channels.instagram.handle': ig_handle });
  if (email) dedupOr.push({ 'channels.email.address': email });
  if (website) dedupOr.push({ 'channels.website': website });

  if (dedupOr.length > 0) {
    const existing = await Lead.findOne(withBrand(brand, { $or: dedupOr, deleted_at: null }));
    if (existing) {
      log.debug(
        { business_name, existing_id: String(existing._id) },
        'Manual add duplicate — skipping',
      );
      return { outcome: 'duplicate', existing_lead_id: String(existing._id) };
    }
  }

  // ---- Create ----
  const created = await Lead.create({
    brand,
    source: 'manual',
    discovery_sources: ['manual'],
    first_discovered_via: 'manual',
    discovered_via_attempts: [{ source: 'manual', ts: new Date() }],
    business_name,
    owner_name: input.owner_name?.trim(),
    channels: {
      ...(phone && { whatsapp: { number: phone } }),
      ...(ig_handle && { instagram: { handle: ig_handle } }),
      ...(email && { email: { address: email } }),
      ...(website && { website }),
    },
    geo: {
      city: input.city?.trim() ?? 'Pune',
      area: input.area?.trim(),
      state: 'Maharashtra',
    },
    signals: {
      has_website: Boolean(website),
      // ig_active is presumptive when handle is provided — enrichment can
      // verify later. For manual adds we trust the operator's judgment.
      ig_active: Boolean(ig_handle),
    },
    pipeline_stage: 'cold',
    deal_weight: 15, // bump slightly for manual; operator vetted it
    tier: 'C',
    notes_manual: input.notes,
    source_metadata: { added_at: new Date().toISOString() },
    engagement: {
      review_status: initialReviewStatus('manual'),
      reviewed_at: new Date(),
      reviewed_by: 'auto:source_whitelist',
    },
  });

  // Enrichment will re-score and may flip review_status, but for source=manual
  // the review-gate keeps approved sticky.
  try {
    await enqueueEnrichment(String(created._id));
  } catch (err) {
    log.warn(
      { err: (err as Error).message, lead_id: String(created._id) },
      'Failed to enqueue enrichment for manual lead',
    );
  }

  log.info(
    {
      lead_id: String(created._id),
      business_name,
      has_phone: Boolean(phone),
      has_ig: Boolean(ig_handle),
    },
    'Manual lead created',
  );
  return { outcome: 'created', lead_id: String(created._id) };
}

/**
 * Soft-delete a lead. Sets deleted_at and deleted_by; queries elsewhere should
 * include `deleted_at: null` to exclude. We never hard-delete — the analytics
 * (ranker, ICP rubric tuning) need historical data.
 */
export async function softDeleteLead(
  lead_id: string,
  deleted_by: string,
  brand: string = defaultBrand(),
): Promise<HydratedDocument<LeadDoc> | null> {
  if (!Types.ObjectId.isValid(lead_id)) return null;
  const lead = await Lead.findOne(withBrand(brand, { _id: lead_id }));
  if (!lead) return null;
  (lead as { deleted_at?: Date }).deleted_at = new Date();
  (lead as { deleted_by?: string }).deleted_by = deleted_by;
  // Also stop any in-flight engagement (defensive — engagement queries already
  // exclude deleted, but mark pipeline_stage so existing reports reflect reality).
  if (lead.pipeline_stage === 'cold' || lead.pipeline_stage === 'touched') {
    lead.pipeline_stage = 'lost';
  }
  await lead.save();
  log.info({ lead_id, deleted_by }, 'Lead soft-deleted');
  return lead;
}

// ============================================================
// Normalizers
// ============================================================
function normalizePhone(raw: string): string | undefined {
  const cleaned = raw.replace(/[^\d+]/g, '');
  if (cleaned.startsWith('+') && cleaned.length >= 11 && cleaned.length <= 16) return cleaned;
  // Indian mobile: 10 digits starting 6-9 → prepend +91
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`;
  // Otherwise reject
  return undefined;
}

function normalizeIgHandle(raw: string): string {
  // Strip @, leading https://instagram.com/, trailing slashes, query strings
  let h = raw.trim();
  h = h.replace(/^https?:\/\/(www\.)?instagram\.com\//i, '');
  h = h.replace(/^'?@/, '');
  h = h.replace(/\/.*$/, '');
  return h.toLowerCase();
}

function normalizeUrl(raw: string): string {
  let url = raw.trim();
  if (!/^https?:\/\//.test(url)) url = 'https://' + url;
  // Strip trailing slash for dedup consistency.
  return url.replace(/\/+$/, '');
}
