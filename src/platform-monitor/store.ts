/**
 * platform_state store — the only module that writes PlatformState.
 *
 * Writers: the platform-events worker (webhook push) and the reconcile job
 * (poll). Both funnel through `lwwUpsert`, which is **last-write-wins by event
 * time**, implemented as an atomic aggregation-pipeline update so an out-of-
 * order webhook and reconcile can't clobber each other under concurrency:
 * a field is only overwritten when the incoming `state_updated_at` is >= the
 * stored one. On insert (no stored doc) the incoming write always wins.
 *
 * Readers (canSend, dashboard) use the typed getters at the bottom.
 */

import { PlatformState, type PlatformStateDoc } from '../db/models/platform-state.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('platform-monitor:store');

const EPOCH = new Date(0);

export function templateKey(name: string, language: string): string {
  return `${name}/${language}`;
}

interface Restriction {
  type: string;
  expiration?: Date | null;
}

type FieldMap = Record<string, unknown>;

/**
 * Atomic last-write-wins upsert. Only fields present in `fields` are touched;
 * each is kept at its stored value unless `stateUpdatedAt` is newer-or-equal.
 */
async function lwwUpsert(
  entityType: 'template' | 'phone_number' | 'waba',
  entityKey: string,
  fields: FieldMap,
  stateUpdatedAt: Date,
  source: 'webhook' | 'reconcile',
): Promise<void> {
  const newer = { $gte: [{ $literal: stateUpdatedAt }, { $ifNull: ['$state_updated_at', EPOCH] }] };

  const set: Record<string, unknown> = {
    entity_type: entityType,
    entity_key: entityKey,
    state_updated_at: { $cond: [newer, { $literal: stateUpdatedAt }, '$state_updated_at'] },
    source: { $cond: [newer, { $literal: source }, '$source'] },
  };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue; // never write undefined
    set[k] = { $cond: [newer, { $literal: v }, `$${k}`] };
  }

  try {
    await PlatformState.updateOne({ entity_type: entityType, entity_key: entityKey }, [{ $set: set }], {
      upsert: true,
      updatePipeline: true,
    });
  } catch (err) {
    log.error(
      { entityType, entityKey, err: (err as Error).message },
      'platform_state upsert failed',
    );
    throw err;
  }
}

// ============================================================
// Typed writers
// ============================================================
export interface TemplateUpsert {
  name: string;
  language: string;
  status?: string;
  category?: string;
  quality_rating?: string;
  reason?: string;
  components?: unknown; // BODY/HEADER/FOOTER/BUTTONS as Meta stores them
}

export async function upsertTemplate(
  t: TemplateUpsert,
  stateUpdatedAt: Date,
  source: 'webhook' | 'reconcile',
): Promise<void> {
  await lwwUpsert(
    'template',
    templateKey(t.name, t.language),
    {
      name: t.name,
      language: t.language,
      status: t.status,
      category: t.category,
      quality_rating: t.quality_rating,
      reason: t.reason,
      components: t.components,
    },
    stateUpdatedAt,
    source,
  );
}

// ---- template resubmit-lifecycle writers (direct, NOT last-write-wins) ----
// These persist OUR metadata about a template (proposals, resubmit counts),
// which Meta's state path must never overwrite, so they bypass lwwUpsert.

export async function setTemplateProposal(
  name: string,
  language: string,
  proposal: Record<string, unknown>,
): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $set: { pending_proposal: proposal } },
  );
}

export async function clearTemplateProposal(name: string, language: string): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $unset: { pending_proposal: '' } },
  );
}

export async function setSubmitInFlight(
  name: string,
  language: string,
  marker: { new_name: string; ts: Date; posted?: boolean },
): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $set: { submit_in_flight: marker } },
    { upsert: true },
  );
}

export async function clearSubmitInFlight(name: string, language: string): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $unset: { submit_in_flight: '' } },
  );
}

export async function recordResubmit(name: string, language: string): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $inc: { resubmit_attempts: 1 }, $set: { last_resubmitted_at: new Date() } },
  );
}

export async function markSuperseded(name: string, language: string, byName: string): Promise<void> {
  await PlatformState.updateOne(
    { entity_type: 'template', entity_key: templateKey(name, language) },
    { $set: { superseded_by: byName } },
  );
}


export interface PhoneNumberUpsert {
  phone_number_id: string;
  quality_rating?: string;
  messaging_limit_tier?: string;
  number_status?: string; // CONNECTED / ...
  name_status?: string;
  flagged?: boolean;
  restrictions?: Restriction[];
}

export async function upsertPhoneNumber(
  p: PhoneNumberUpsert,
  stateUpdatedAt: Date,
  source: 'webhook' | 'reconcile',
): Promise<void> {
  await lwwUpsert(
    'phone_number',
    p.phone_number_id,
    {
      phone_number_id: p.phone_number_id,
      quality_rating: p.quality_rating,
      messaging_limit_tier: p.messaging_limit_tier,
      number_status: p.number_status,
      name_status: p.name_status,
      flagged: p.flagged,
      restrictions: p.restrictions,
    },
    stateUpdatedAt,
    source,
  );
}

export interface WabaUpsert {
  waba_id: string;
  account_review_status?: string;
  restrictions?: Restriction[];
}

export async function upsertWaba(
  w: WabaUpsert,
  stateUpdatedAt: Date,
  source: 'webhook' | 'reconcile',
): Promise<void> {
  await lwwUpsert(
    'waba',
    w.waba_id,
    {
      account_review_status: w.account_review_status,
      restrictions: w.restrictions,
    },
    stateUpdatedAt,
    source,
  );
}

// ============================================================
// Readers
// ============================================================
export async function getTemplateState(
  name: string,
  language: string,
): Promise<PlatformStateDoc | null> {
  return PlatformState.findOne({ entity_type: 'template', entity_key: templateKey(name, language) }).lean();
}

export async function getPhoneNumberState(phoneNumberId: string): Promise<PlatformStateDoc | null> {
  return PlatformState.findOne({ entity_type: 'phone_number', entity_key: phoneNumberId }).lean();
}

export async function getWabaState(wabaId: string): Promise<PlatformStateDoc | null> {
  return PlatformState.findOne({ entity_type: 'waba', entity_key: wabaId }).lean();
}

export async function listState(entityType?: 'template' | 'phone_number' | 'waba'): Promise<PlatformStateDoc[]> {
  const filter = entityType ? { entity_type: entityType } : {};
  return PlatformState.find(filter).sort({ entity_type: 1, entity_key: 1 }).lean();
}
