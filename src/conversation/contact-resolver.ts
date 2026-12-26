/**
 * Inbound → Contact (+ Lead) resolution.
 *
 * This is the real change site for "resolve inbound to a person, not just a
 * business". The webhooks barely touch leads — WhatsApp/email just enqueue
 * `from`, and IG persists an IGSID — so the resolution that used to live in
 * orchestrator.lookupOrCreateLead moves here and grows a Contact dimension.
 *
 * Resolution order for an inbound identifier (igsid / handle / number / email):
 *   1. Contact carrying that identifier  → its business_id is the Lead.
 *   2. Lead carrying that identifier      → back-compat for discovered or
 *      pre-migration leads; we attach a Contact to it.
 *   3. Neither                            → create a minimal Lead + primary Contact.
 *
 * Staging notes:
 *   - The IG IGSID's long-term home is the Contact. We persist it there, and
 *     ALSO dual-write it onto the Lead so the existing IG adapter (which still
 *     reads Lead.channels.instagram.igsid) keeps working untouched. The Lead
 *     write is dropped in a later cleanup step.
 *   - For a brand-new IG inbound from an unknown IGSID we create a fresh
 *     Lead+Contact (same as the old behavior). Linking that to an already-known
 *     business is the job of the "this is X from Y" soft-match (later dev), which
 *     proposes a merge to the operator rather than guessing here.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Contact, type ContactDoc } from '../db/models/contact.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
// NOTE: `enqueue` is imported lazily at its call site (see resolveContactAndLead)
// so importing this module's pure helpers — or the migration's re-exported
// extractor — does NOT pull the BullMQ/ioredis layer into unit-test graphs.
import type { InboundMessage, ChannelKind } from '../engagement/types.js';
import { PROVISIONAL_NAME_PREFIX } from './template-vars.js';

const log = createLogger('contact-resolver');

type LeadHydrated = HydratedDocument<LeadDoc>;
type ContactHydrated = HydratedDocument<ContactDoc>;

/** A normalized channel identifier extracted from an inbound `from` field. */
export type ContactIdentifier =
  | { channel: 'whatsapp'; kind: 'number'; value: string }
  | { channel: 'email'; kind: 'address'; value: string }
  | { channel: 'instagram'; kind: 'igsid'; value: string }
  | { channel: 'instagram'; kind: 'handle'; value: string };

/**
 * Pure: turn an inbound (channel, from) into a normalized identifier.
 *
 * IG is the subtle one. The webhook enqueues `from` as the bare numeric IGSID
 * (when it already had a lead) or `igsid:<IGSID>` (when it didn't) — never a
 * handle. We strip the optional prefix and classify numeric → igsid, otherwise
 * treat it as a handle (defensive; covers any non-webhook enqueue path). This
 * also fixes a latent mismatch where the old orchestrator looked IG leads up by
 * HANDLE using a value that was actually an IGSID.
 */
export function contactIdentifierFromInbound(channel: ChannelKind, from: string): ContactIdentifier {
  if (channel === 'whatsapp') return { channel, kind: 'number', value: from.trim() };
  if (channel === 'email') return { channel, kind: 'address', value: from.trim().toLowerCase() };
  // instagram
  let v = from.trim();
  if (v.startsWith('igsid:')) v = v.slice('igsid:'.length);
  if (/^\d{6,}$/.test(v)) return { channel: 'instagram', kind: 'igsid', value: v };
  return { channel: 'instagram', kind: 'handle', value: v.replace(/^@+/, '').toLowerCase() };
}

/** Mongo field path for this identifier (same on Lead.channels and Contact.channels). */
export function identifierFieldPath(id: ContactIdentifier): string {
  return `channels.${id.channel}.${id.kind}`;
}

/** Build the `channels` sub-document for a freshly-created Lead/Contact. */
function channelsFromIdentifier(id: ContactIdentifier): Record<string, unknown> {
  switch (id.kind) {
    case 'number':
      return { whatsapp: { number: id.value, opted_in: true } };
    case 'address':
      return { email: { address: id.value } };
    case 'igsid':
      return { instagram: { igsid: id.value } };
    case 'handle':
      return { instagram: { handle: id.value } };
  }
}

export interface ResolvedContact {
  lead: LeadHydrated;
  contact: ContactHydrated;
  created_lead: boolean;
  created_contact: boolean;
}

/**
 * Resolve (or create) the Contact + Lead for an inbound message. Always returns
 * a hydrated Lead the orchestrator can mutate + save, plus the resolved Contact.
 *
 * `brand` is the brand of the RECEIVING account,
 * derived upstream via `brandForAccount(msg.receiving_id)`. It is the routing
 * authority: a NEW lead is created WITH this brand (not `defaultBrand()`), and
 * the lead-by-identifier lookup is brand-scoped so a brand-A inbound never binds
 * a pre-existing brand-B lead carrying the same handle (no cross-brand
 * bind). For a single-brand deployment `brand` resolves to `defaultBrand()`, so
 * the create + lookup are byte-identical to before.
 *
 * Contacts carry the same brand discriminator as their owning Lead. Every
 * Contact lookup is therefore scoped directly instead of querying globally and
 * trying to repair a cross-brand match after the fact.
 */
export async function resolveContactAndLead(
  msg: InboundMessage,
  brand: string,
): Promise<ResolvedContact> {
  const id = contactIdentifierFromInbound(msg.channel, msg.from);
  const field = identifierFieldPath(id);

  // 1. Contact by identifier (the fast path — repeat conversation with a person).
  const existingContact = (await Contact.findOne(withBrand(brand, { [field]: id.value }))
    .sort({ is_primary: -1, createdAt: 1 })) as ContactHydrated | null;
  if (existingContact) {
    const lead = await Lead.findOne(withBrand(brand, { _id: existingContact.business_id }));
    if (lead) {
      // For IG, make sure the IGSID is persisted on this contact + dual-written
      // to the lead (handles the case where we first knew them by handle).
      await ensureIgsidPersisted(id, lead, existingContact);
      return { lead, contact: existingContact, created_lead: false, created_contact: false };
    }
    // Dangling or brand-inconsistent contact — do not bind it to this inbound.
    log.warn({ contact_id: String(existingContact._id), brand }, 'Contact points at missing/foreign Lead — recreating');
  }

  // 2. Lead by identifier (back-compat: discovered or pre-migration leads that
  //    carry the identifier but have no matching Contact yet). Brand-scoped so a
  //    brand-A inbound never binds a pre-existing brand-B lead for the same handle.
  let lead = (await Lead.findOne(withBrand(brand, { [field]: id.value }))
    .sort({ createdAt: 1 })) as LeadHydrated | null;
  let createdLead = false;

  // 3. Neither → create a minimal Lead (mirrors the old lookupOrCreateLead),
  //    stamped with the RECEIVING brand (a Globex inbound makes a Globex lead).
  if (!lead) {
    log.info({ from: msg.from, channel: msg.channel, brand }, 'New lead — creating minimal record');
    lead = await Lead.create({
      brand,
      source: 'manual',
      business_name: `${PROVISIONAL_NAME_PREFIX}${msg.from})`,
      channels: channelsFromIdentifier(id),
      pipeline_stage: 'touched',
      deal_weight: 10,
      tier: 'C',
    });
    createdLead = true;
    try {
      const { enqueueEnrichment } = await import('../jobs/queue.js');
      await enqueueEnrichment(String(lead._id));
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'Failed to enqueue enrichment — non-fatal');
    }
  }

  // Reuse an existing brand-correct Contact for THIS (resolved) lead if one already
  // carries the identifier. Without this, the cross-brand-same-person fall-through
  // (step 1's contact belongs to a DIFFERENT brand) creates a NEW Contact on EVERY
  // repeat message — unbounded duplicate Contacts + a fresh Conversation each time
  // (conversations key on contact_id). Scoped to lead._id so it can only match the
  // brand-correct lead's own contacts (never the rejected cross-brand one).
  const existingForLead = (await Contact.findOne(withBrand(brand, { business_id: lead._id, [field]: id.value }))
    .sort({ is_primary: -1, createdAt: 1 })) as ContactHydrated | null;
  if (existingForLead) {
    await ensureIgsidPersisted(id, lead, existingForLead);
    log.debug(
      { lead_id: String(lead._id), contact_id: String(existingForLead._id) },
      'Reused existing brand-correct contact for the resolved lead (no duplicate created)',
    );
    return { lead, contact: existingForLead, created_lead: createdLead, created_contact: false };
  }

  // Attach a Contact to the lead. Primary iff the lead has none yet (every
  // migrated lead already has one; a freshly-created lead does not).
  const hasPrimary = await Contact.exists(withBrand(brand, { business_id: lead._id, is_primary: true }));
  const contactChannels = channelsFromIdentifier(id);
  // Contact channels mirror Lead's shape but without lead-only flags (opted_in).
  if (id.kind === 'number') contactChannels.whatsapp = { number: id.value };

  const contactInput = {
    brand,
    business_id: lead._id,
    is_primary: !hasPrimary,
    // The schema's enum still rejects a channel it does not know, at write time.
    first_seen_via: msg.channel as ContactDoc['first_seen_via'],
    channels: contactChannels,
    ...(!hasPrimary && (lead as { owner_name?: string }).owner_name
      ? { name: (lead as { owner_name?: string }).owner_name }
      : {}),
  };

  let contact: ContactHydrated;
  try {
    contact = (await Contact.create(contactInput)) as ContactHydrated;
  } catch (err) {
    if (!isDuplicateKey(err) || hasPrimary) throw err;

    // Another first inbound won the primary-contact race. If it was this same
    // person, reuse the winner; otherwise attach this person as a non-primary.
    const winner = (await Contact.findOne(withBrand(brand, {
      business_id: lead._id,
      [field]: id.value,
    })).sort({ is_primary: -1, createdAt: 1 })) as ContactHydrated | null;
    contact = winner ?? (await Contact.create({ ...contactInput, is_primary: false }) as ContactHydrated);
  }

  await ensureIgsidPersisted(id, lead, contact);

  log.info(
    { lead_id: String(lead._id), contact_id: String(contact._id), primary: contact.is_primary, created_lead: createdLead },
    'Resolved inbound to contact',
  );
  return { lead, contact, created_lead: createdLead, created_contact: true };
}

/**
 * Persist an IG IGSID on the contact (new home) and dual-write it to the lead
 * (back-compat for the IG adapter, which still resolves by Lead). No-op for
 * non-IGSID identifiers. Lead write is set-once (won't clobber a different
 * contact's IGSID that got there first).
 */
async function ensureIgsidPersisted(
  id: ContactIdentifier,
  lead: LeadHydrated,
  contact: ContactHydrated,
): Promise<void> {
  if (id.channel !== 'instagram' || id.kind !== 'igsid') return;
  const contactIgsid = (contact.channels as { instagram?: { igsid?: string } } | undefined)?.instagram?.igsid;
  if (contactIgsid !== id.value) {
    await Contact.updateOne(
      withBrand(contact.brand ?? defaultBrand(), { _id: contact._id }),
      { $set: { 'channels.instagram.igsid': id.value } },
    );
  }
  // Dual-write to lead only if it has no IGSID yet (set-once, race-safe).
  await Lead.updateOne(
    withBrand(lead.brand ?? defaultBrand(), { _id: lead._id, 'channels.instagram.igsid': null }),
    { $set: { 'channels.instagram.igsid': id.value } },
  );
}

/** Find the business (Lead) id for any Contact carrying one of these identifiers. */
export async function findBusinessIdByContactIdentifiers(
  or: Record<string, unknown>[],
  brand = defaultBrand(),
): Promise<Types.ObjectId | null> {
  if (or.length === 0) return null;
  const c = await Contact.findOne(withBrand(brand, { $or: or }))
    .sort({ is_primary: -1, createdAt: 1 })
    .select('business_id')
    .lean();
  return c ? (c.business_id as Types.ObjectId) : null;
}

// ============================================================
// Primary-contact construction + resolution (shared by the migration AND the
// outbound path, which keys conversations on a contact_id).
// ============================================================

/** Minimal shape of the fields the primary-contact extractor reads off a Lead. */
export interface LeadLikeForContact {
  _id: Types.ObjectId;
  brand?: string | null;
  owner_name?: string | null;
  channels?: {
    whatsapp?: { number?: string | null } | null;
    instagram?: { handle?: string | null; igsid?: string | null } | null;
    email?: { address?: string | null } | null;
  } | null;
  enrichment_data?: unknown;
  createdAt?: Date;
}

/** What we insert as a primary Contact. */
export interface PrimaryContactInput {
  brand: string;
  business_id: Types.ObjectId;
  name?: string;
  channels: {
    whatsapp?: { number: string };
    instagram?: { handle?: string; igsid?: string };
    email?: { address: string };
  };
  is_primary: true;
  first_seen_via: 'migration';
  first_seen_at: Date;
}

/**
 * Pure: derive the primary Contact for a Lead. Name falls back from
 * `owner_name` to the enrichment web-research decision-maker. Channel
 * identifiers (incl. IG igsid) are copied verbatim. Returns the insert doc; the
 * caller decides whether to persist. Used by the migration and by
 * `ensurePrimaryContactId` for outbound when a lead somehow has no contact yet.
 */
export function buildPrimaryContactFromLead(lead: LeadLikeForContact): PrimaryContactInput {
  const wr = (lead.enrichment_data as { web_research?: { owner_or_decision_maker?: string | null } } | undefined)
    ?.web_research;
  const name =
    (typeof lead.owner_name === 'string' && lead.owner_name.trim()) ||
    (typeof wr?.owner_or_decision_maker === 'string' && wr.owner_or_decision_maker.trim()) ||
    undefined;

  const channels: PrimaryContactInput['channels'] = {};
  const wa = lead.channels?.whatsapp?.number;
  if (wa) channels.whatsapp = { number: wa };

  const igHandle = lead.channels?.instagram?.handle;
  const igsid = lead.channels?.instagram?.igsid;
  if (igHandle || igsid) {
    channels.instagram = {};
    if (igHandle) channels.instagram.handle = igHandle;
    if (igsid) channels.instagram.igsid = igsid;
  }

  const email = lead.channels?.email?.address;
  if (email) channels.email = { address: email };

  return {
    brand: lead.brand ?? defaultBrand(),
    business_id: lead._id,
    ...(name && { name }),
    channels,
    is_primary: true,
    first_seen_via: 'migration',
    first_seen_at: lead.createdAt ?? new Date(),
  };
}

/** The primary contact id for a business, or any contact if none is flagged primary. */
export async function getPrimaryContactId(
  leadId: Types.ObjectId,
  brand = defaultBrand(),
): Promise<Types.ObjectId | null> {
  const primary = await Contact.findOne(withBrand(brand, { business_id: leadId, is_primary: true })).select('_id').lean();
  if (primary) return primary._id as Types.ObjectId;
  const any = await Contact.findOne(withBrand(brand, { business_id: leadId })).select('_id').lean();
  return any ? (any._id as Types.ObjectId) : null;
}

/**
 * Resolve the primary contact id for a lead, creating one from the lead's own
 * data if none exists. Used by the outbound path (touch-runner) so a cold
 * sequence's conversation can be keyed on a real contact_id even for a lead
 * that predates the Contact model and was never migrated.
 */
export async function ensurePrimaryContactId(lead: LeadHydrated): Promise<Types.ObjectId> {
  const brand = lead.brand ?? defaultBrand();
  const scope = withBrand(brand, { business_id: lead._id });
  const existing = await Contact.findOne({ ...scope, is_primary: true }).select('_id').lean();
  if (existing) return existing._id as Types.ObjectId;

  // Repair legacy businesses that have contacts but no primary. The unique
  // partial index makes concurrent promotions a one-winner race.
  try {
    const promoted = await Contact.findOneAndUpdate(
      { ...scope, is_primary: { $ne: true } },
      { $set: { is_primary: true } },
      { returnDocument: 'after', sort: { createdAt: 1 } },
    ).select('_id');
    if (promoted) return promoted._id as Types.ObjectId;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    const winner = await Contact.findOne({ ...scope, is_primary: true }).select('_id').lean();
    if (winner) return winner._id as Types.ObjectId;
  }

  let created: ContactHydrated;
  try {
    created = await Contact.create({
      ...buildPrimaryContactFromLead(lead as unknown as LeadLikeForContact),
      brand,
      first_seen_via: 'migration',
    }) as ContactHydrated;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    const winner = await getPrimaryContactId(lead._id as Types.ObjectId, brand);
    if (!winner) throw err;
    return winner;
  }
  log.info({ lead_id: String(lead._id), contact_id: String(created._id) }, 'Created missing primary contact for outbound');
  return created._id as Types.ObjectId;
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: number }).code === 11000;
}
