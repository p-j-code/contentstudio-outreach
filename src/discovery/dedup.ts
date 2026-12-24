/**
 * Shared dedup-key extraction for candidates.
 *
 * Both the discovery worker (dedup against existing Leads) and the candidate
 * bank (dedup against Leads AND already-banked candidates) must use the SAME
 * notion of "is this the same business?", or a candidate could slip through one
 * gate and be banked/persisted twice. Centralizing the logic here is the only
 * way to guarantee they stay in lockstep.
 *
 * A candidate is considered a duplicate if it shares ANY unique contact
 * identifier with an existing record: whatsapp number, IG handle (sans @),
 * lowercased email, or website. This mirrors the original inline logic that
 * lived in persistCandidate().
 */

import type { CandidateLead } from './types.js';
import type { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Contact } from '../db/models/contact.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';

/**
 * Reduce a phone number to canonical +91 E.164 form for dedup comparisons.
 * Handles: +91XXXXXXXXXX, 91XXXXXXXXXX (12-digit no +), 0XXXXXXXXXX, XXXXXXXXXX (10-digit Indian mobile).
 * Non-Indian or unrecognized: return formatting-stripped original (spaces, dashes, parens).
 */
export function canonicalizePhone(raw: string): string {
  const digits = raw.replace(/[^\d]/g, ''); // strip all non-digits (including +)
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`; // 91XXXXXXXXXX → +91XXXXXXXXXX
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`; // 0XXXXXXXXXX → +91XXXXXXXXXX
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`; // XXXXXXXXXX → +91XXXXXXXXXX
  // Not a recognized Indian mobile (international, landline, etc.) — strip formatting only
  return raw.replace(/[\s\-().]/g, '');
}

/**
 * Reduce a website URL to a canonical dedup key.
 * Normalizes: scheme (strip), www prefix (strip), host case (lower),
 * trailing slash (strip). Query strings and fragments are ignored.
 *
 * Examples:
 *   https://www.ShopName.example/ → shopname.example
 *   http://shopname.example       → shopname.example
 *   shopname.example/catalog/     → shopname.example/catalog
 */
export function canonicalizeWebsite(url: string): string {
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
    const u = new URL(withScheme);
    let host = u.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    const path = u.pathname.replace(/\/+$/, ''); // strip trailing slashes; keep non-root paths
    return `${host}${path}`.toLowerCase();
  } catch {
    // Unparseable — return lowercased trimmed original as fallback dedup key
    return url.toLowerCase().trim();
  }
}

/** Normalized identifiers extracted from a candidate, for indexed lookups. */
export interface CandidateIdentifiers {
  ig_handle?: string;
  whatsapp_number?: string;
  email?: string;
  website?: string;
}

export function identifiersFor(c: CandidateLead): CandidateIdentifiers {
  const ids: CandidateIdentifiers = {};
  if (c.channels.instagram?.handle) {
    ids.ig_handle = c.channels.instagram.handle.replace(/^@/, '').toLowerCase();
  }
  if (c.channels.whatsapp?.number) {
    ids.whatsapp_number = canonicalizePhone(c.channels.whatsapp.number);
  }
  if (c.channels.email?.address) {
    ids.email = c.channels.email.address.toLowerCase();
  }
  if (c.channels.website) {
    ids.website = canonicalizeWebsite(c.channels.website);
  }
  return ids;
}

/** Build a Mongo `$or` clause to find a matching existing **Lead**. */
export function leadDedupOr(c: CandidateLead): Record<string, unknown>[] {
  const ids = identifiersFor(c);
  const or: Record<string, unknown>[] = [];
  if (ids.whatsapp_number) or.push({ 'channels.whatsapp.number': ids.whatsapp_number });
  if (ids.ig_handle) or.push({ 'channels.instagram.handle': ids.ig_handle });
  if (ids.email) or.push({ 'channels.email.address': ids.email });
  if (ids.website) or.push({ 'channels.website': ids.website });
  return or;
}

/** Build a Mongo `$or` clause to find a matching **banked candidate** (uses the
 *  denormalized identifier fields on DiscoveryCandidate, not nested channels). */
export function bankDedupOr(c: CandidateLead): Record<string, unknown>[] {
  const ids = identifiersFor(c);
  const or: Record<string, unknown>[] = [];
  if (ids.whatsapp_number) or.push({ whatsapp_number: ids.whatsapp_number });
  if (ids.ig_handle) or.push({ ig_handle: ids.ig_handle });
  if (ids.email) or.push({ email: ids.email });
  if (ids.website) or.push({ website: ids.website });
  return or;
}

/** Build a Mongo `$or` clause to find a matching **Contact** by its per-person
 *  identifiers. A person's identifier (e.g. a non-primary contact's personal IG
 *  handle) lives on the Contact, not the Lead — so discovery dedup must consult
 *  Contacts too, or rediscovering that handle would spawn a duplicate Lead. Note
 *  `website` is intentionally excluded: it's a business-level identifier that
 *  lives on the Lead, never on a Contact. */
export function contactDedupOr(c: CandidateLead): Record<string, unknown>[] {
  const ids = identifiersFor(c);
  const or: Record<string, unknown>[] = [];
  if (ids.whatsapp_number) or.push({ 'channels.whatsapp.number': ids.whatsapp_number });
  if (ids.ig_handle) or.push({ 'channels.instagram.handle': ids.ig_handle });
  if (ids.email) or.push({ 'channels.email.address': ids.email });
  return or;
}

/** True if a candidate carries at least one usable contact identifier. A
 *  candidate with no identifiers can't be deduped, so we never bank it (it
 *  would create endless duplicates on every run). */
export function hasIdentifier(c: CandidateLead): boolean {
  const ids = identifiersFor(c);
  return Boolean(ids.ig_handle || ids.whatsapp_number || ids.email || ids.website);
}

/**
 * Resolve the existing Lead id for a candidate, if any — checking BOTH the
 * Lead's own identifiers AND any Contact's per-person identifiers under a Lead.
 * Returns the business (Lead) id to merge into, or null to create a new Lead.
 *
 * This is the dedup guard that keeps the Contact model from spawning duplicate
 * Leads: once a person's personal handle/number/email lives on a Contact, a
 * later discovery run that finds that identifier again must resolve to the same
 * business rather than minting a second Lead.
 *
 * `brand` restricts both Lead and Contact lookup to one tenant. It defaults to
 * the configured default brand for older single-brand callers, but never falls
 * back to a global Contact query.
 */
export async function findDuplicateLeadId(
  c: CandidateLead,
  brand = defaultBrand(),
): Promise<Types.ObjectId | null> {
  const leadOr = leadDedupOr(c);
  if (leadOr.length > 0) {
    const lead = await Lead.findOne(withBrand(brand, { $or: leadOr })).select('_id').lean();
    if (lead) return lead._id as Types.ObjectId;
  }
  const contactOr = contactDedupOr(c);
  if (contactOr.length > 0) {
    const contact = await Contact.findOne(withBrand(brand, { $or: contactOr })).select('business_id').lean();
    if (contact) return contact.business_id as Types.ObjectId;
  }
  return null;
}
