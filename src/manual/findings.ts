/**
 * Structured findings — "here is what I learned when I actually spoke to them".
 *
 * ── The gap this closes ────────────────────────────────────────────────────
 * `logManualTouch` records WHAT WAS SAID (a body, an outcome enum, a note). That
 * is the transcript. It is not the same thing as what you now KNOW, and the
 * difference is where manual outreach quietly leaks value:
 *
 *   "Spoke to Rakesh — turns out the owner is his father Suresh, decision is
 *    with him. They're on WhatsApp, never check email. Currently with LedgerPro,
 *    contract ends after Diwali. Wants to see the custom order form. Call after 6,
 *    never Tuesday."
 *
 * Every one of those facts changes what the system should do next, and every one
 * of them used to land in a prose blob that no gate, no ladder and no planner
 * could read. The next automated touch would still go to email, at 11am, on a
 * Tuesday, pitching the wrong thing to the wrong person.
 *
 * ── What this does ─────────────────────────────────────────────────────────
 * Takes a structured `TouchFindings` block alongside the touch body and lands it
 * in the three places that each read a different shape:
 *
 *   1. THE LEAD RECORD — discovered handles/numbers/emails onto `lead.channels`,
 *      confirmed ICP facts onto `lead.signals`, contact preferences onto
 *      `outreach_control.preferences`. Structured, queryable, read by the
 *      channel ladder and the outreach gates.
 *   2. A TRAIL — `enrichment_data.manual_findings`, append-only and capped, so
 *      "when did we first hear they were with LedgerPro" has an answer.
 *   3. AN OPERATOR BRIEFING — one prose line, newest-first, which is the ONLY
 *      one of the three the planner actually reads (buildPlannerContext). The
 *      structured fields steer the machinery; the briefing steers the writing.
 *
 * ── Two rules that matter more than the field list ─────────────────────────
 * NEVER CLOBBER. Every channel write is fill-if-empty. A mis-heard number typed
 * into a form must not overwrite a WhatsApp number we have an opted-in
 * conversation on. Conflicts are not silently dropped either — they come back in
 * `skipped[]` with both values, so the console can show "you said 98xxx, we have
 * 99xxx — which is right?" rather than picking one.
 *
 * NEVER SUPPRESS BY ACCIDENT. `channels.email.verified === false` is how a hard
 * bounce suppresses a lead (engagement/email-suppression.ts). An address the
 * shop owner read out to you is BETTER evidence than anything discovery
 * collected, so a discovered email is written with the schema's default and never
 * stamped unverified — writing `verified: false` here would take a lead the
 * operator just qualified and quietly remove it from email outreach.
 *
 * Pure-ish and total: this module validates, computes a mutation and applies it.
 * It sends nothing, queues nothing, and returns a description of what it did.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from '../ops/types.js';

const log = createLogger('manual:findings');

/** How warm they actually sounded. Coarse on purpose — this is a tap between
 *  calls, and the nuance lives in the touch body. */
export const FINDING_INTEREST = ['hot', 'warm', 'lukewarm', 'cold', 'dead'] as const;
export type FindingInterest = (typeof FINDING_INTEREST)[number];

/**
 * Objection vocabulary. Enumerated (rather than free text) precisely because the
 * point of recording an objection is to be able to COUNT it: "price" showing up
 * on 40% of calls is a pricing problem, and that only surfaces if forty
 * operators tapping the same button produce the same string.
 */
export const FINDING_OBJECTIONS = [
  'price',
  'already_have_vendor',
  'no_time',
  'not_decision_maker',
  'no_need',
  'bad_timing',
  'trust',
  'tech_hesitant',
  'wants_references',
  'other',
] as const;
export type FindingObjection = (typeof FINDING_OBJECTIONS)[number];

/** Role of the person actually spoken to — drives "are we even talking to
 *  someone who can say yes", which is the single most common reason a
 *  promising-looking pipeline produces nothing. */
export const FINDING_ROLES = ['owner', 'partner', 'manager', 'family', 'staff', 'unknown'] as const;
export type FindingRole = (typeof FINDING_ROLES)[number];

export interface TouchFindings {
  /** Who you actually spoke to, and whether they can say yes. */
  contact_name?: string;
  contact_role?: FindingRole;
  decision_maker?: boolean;
  /** Named the real decision maker without you reaching them yet. */
  decision_maker_name?: string;

  /** Contact details you picked up in the conversation. Fill-if-empty, always. */
  discovered?: {
    whatsapp?: string;
    instagram?: string;
    email?: string;
    website?: string;
  };

  /** How they want to be reached, in their words. */
  preferred_channel?: string;
  best_time?: string;
  do_not_call?: boolean;
  language?: string;

  /** Commercial read. */
  interest?: FindingInterest;
  objections?: FindingObjection[];
  budget_note?: string;
  current_vendor?: string;
  /** "after Diwali", "next quarter" — verbatim, not parsed into a date. A
   *  guessed date becomes a reminder that fires on a day nobody agreed to. */
  timeline?: string;

  /** ICP facts you can now CONFIRM rather than infer from a Maps listing. */
  signals?: {
    celebration_focus?: boolean;
    has_website?: boolean;
    ig_active?: boolean;
    festival_campaigns?: boolean;
    store_count?: number;
    /** They turned out not to be a fit at all — wholesale-only, not a bakery. */
    wholesale_only?: boolean;
    non_bakery_primary?: boolean;
  };

  /** Anything the fields above have no home for. */
  note?: string;
}

export interface FindingsApplication {
  /** Human-readable list of what changed on the lead ("filled WhatsApp number"). */
  applied: string[];
  /** Conflicts we refused to overwrite, with both values, for the UI to resolve. */
  skipped: { field: string; had: string; offered: string; reason: string }[];
  /** The prose line appended to `operator_briefings` — what the planner sees. */
  briefing: string | null;
}

const MAX_TRAIL = 20;
const MAX_TEXT = 400;

function clean(v: string | undefined | null, max = MAX_TEXT): string | undefined {
  const t = (v ?? '').trim();
  return t ? t.slice(0, max) : undefined;
}

/** Strip an @ and a profile URL down to a bare handle. Operators paste both. */
function normaliseHandle(raw: string | undefined): string | undefined {
  const v = clean(raw, 120);
  if (!v) return undefined;
  const fromUrl = v.match(/instagram\.com\/([A-Za-z0-9._]+)/i);
  const handle = (fromUrl?.[1] ?? v).replace(/^@+/, '').trim();
  return handle ? handle.slice(0, 100) : undefined;
}

/**
 * Digits-only comparison for phone numbers.
 *
 * "+91 XXXXX XXXXX", "XXXXXXXXXX" and "91XXXXXXXXXX" are the same number and an
 * operator will type whichever one is in front of them. Treating them as
 * different is how a lead ends up with a "conflict" against itself, and how the
 * fill-if-empty rule quietly stops protecting anything.
 */
function samePhone(a: string | undefined, b: string | undefined): boolean {
  const d = (s: string | undefined) => (s ?? '').replace(/\D/g, '').replace(/^0+/, '');
  const x = d(a);
  const y = d(b);
  if (!x || !y) return false;
  // Compare on the last 10 digits so a country-coded value matches a local one.
  return x.slice(-10) === y.slice(-10);
}

function validate(f: TouchFindings): string | null {
  if (f.contact_role && !(FINDING_ROLES as readonly string[]).includes(f.contact_role)) {
    return `contact_role must be one of ${FINDING_ROLES.join(', ')}`;
  }
  if (f.interest && !(FINDING_INTEREST as readonly string[]).includes(f.interest)) {
    return `interest must be one of ${FINDING_INTEREST.join(', ')}`;
  }
  for (const o of f.objections ?? []) {
    if (!(FINDING_OBJECTIONS as readonly string[]).includes(o)) {
      return `objection must be one of ${FINDING_OBJECTIONS.join(', ')}`;
    }
  }
  const email = clean(f.discovered?.email, 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'discovered email is not a valid address';
  const count = f.signals?.store_count;
  if (count !== undefined && (!Number.isFinite(count) || count < 0 || count > 10_000)) {
    return 'store_count must be a plausible non-negative number';
  }
  return null;
}

/** True when the findings block carries nothing worth writing. */
export function isEmptyFindings(f: TouchFindings | undefined | null): boolean {
  if (!f) return true;
  return !(
    clean(f.contact_name) ||
    f.contact_role ||
    f.decision_maker !== undefined ||
    clean(f.decision_maker_name) ||
    clean(f.discovered?.whatsapp) ||
    clean(f.discovered?.instagram) ||
    clean(f.discovered?.email) ||
    clean(f.discovered?.website) ||
    clean(f.preferred_channel) ||
    clean(f.best_time) ||
    f.do_not_call !== undefined ||
    clean(f.language) ||
    f.interest ||
    (f.objections?.length ?? 0) > 0 ||
    clean(f.budget_note) ||
    clean(f.current_vendor) ||
    clean(f.timeline) ||
    (f.signals && Object.values(f.signals).some((v) => v !== undefined)) ||
    clean(f.note)
  );
}

/**
 * Compose the one-line briefing the planner reads.
 *
 * Deliberately prose, deliberately short, deliberately NOT a dump of every
 * field: this is injected into a prompt alongside the transcript, and a
 * key:value wall crowds out the conversation it is supposed to contextualise.
 * Only facts that change how you'd write the next message make it in — a
 * confirmed store count is useful to the scorer and useless to the copywriter.
 */
export function briefingFrom(f: TouchFindings): string | null {
  const bits: string[] = [];

  const who = clean(f.contact_name, 80);
  if (who) {
    const role = f.contact_role && f.contact_role !== 'unknown' ? ` (${f.contact_role})` : '';
    const dm = f.decision_maker === false ? ', not the decision maker' : f.decision_maker ? ', decision maker' : '';
    bits.push(`spoke to ${who}${role}${dm}`);
  }
  const dmName = clean(f.decision_maker_name, 80);
  if (dmName) bits.push(`real decision maker is ${dmName}`);

  const vendor = clean(f.current_vendor, 120);
  if (vendor) bits.push(`currently with ${vendor}`);

  if (f.objections?.length) bits.push(`objections: ${f.objections.join(', ')}`);

  const budget = clean(f.budget_note, 200);
  if (budget) bits.push(`budget: ${budget}`);

  const timeline = clean(f.timeline, 120);
  if (timeline) bits.push(`timeline: ${timeline}`);

  const pref = clean(f.preferred_channel, 40);
  const time = clean(f.best_time, 120);
  if (pref || time) {
    bits.push(`prefers ${[pref, time && `at ${time}`].filter(Boolean).join(' ')}`.trim());
  }
  if (f.do_not_call) bits.push('asked not to be phoned');

  const lang = clean(f.language, 40);
  if (lang) bits.push(`speaks ${lang}`);

  if (f.interest) bits.push(`read: ${f.interest}`);

  const note = clean(f.note, 300);
  if (note) bits.push(note);

  if (bits.length === 0) return null;
  // Sentence case, single line — it is rendered inline in a prompt.
  const text = bits.join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Apply findings to a lead.
 *
 * Takes a HYDRATED lead so the caller (logManualTouch) can apply findings and
 * its own side effects in one save, rather than racing two updates against the
 * same document. Returns a description of what happened; it never throws on a
 * conflict, because a conflict is information, not a failure.
 */
export async function applyFindings(
  brand: string,
  lead: HydratedDocument<LeadDoc>,
  findings: TouchFindings,
  actor: OpsActor,
  occurredAt: Date = new Date(),
): Promise<{ ok: false; reason: string } | { ok: true; data: FindingsApplication }> {
  const invalid = validate(findings);
  if (invalid) return { ok: false, reason: invalid };

  const applied: string[] = [];
  const skipped: FindingsApplication['skipped'] = [];
  const set: Record<string, unknown> = {};

  // ── Contact identity ─────────────────────────────────────────────────────
  const contactName = clean(findings.contact_name, 120);
  // Only fill owner_name when the person we spoke to actually IS the owner —
  // writing a shop assistant's name into owner_name is how the next opener
  // greets the wrong person by name, which reads worse than no name at all.
  const ownerish = findings.contact_role === 'owner' || findings.contact_role === 'partner';
  const namedOwner = clean(findings.decision_maker_name, 120) ?? (ownerish ? contactName : undefined);
  if (namedOwner) {
    const existing = clean(lead.owner_name as string | undefined, 120);
    if (!existing) {
      set.owner_name = namedOwner;
      applied.push(`owner name set to ${namedOwner}`);
    } else if (existing.toLowerCase() !== namedOwner.toLowerCase()) {
      skipped.push({
        field: 'owner_name',
        had: existing,
        offered: namedOwner,
        reason: 'lead already names someone else — resolve by hand',
      });
    }
  }

  // ── Discovered channels (fill-if-empty, never clobber) ───────────────────
  const channels = (lead.channels ?? {}) as {
    whatsapp?: { number?: string };
    instagram?: { handle?: string };
    email?: { address?: string };
    website?: string;
  };

  const wa = clean(findings.discovered?.whatsapp, 40);
  if (wa) {
    const had = clean(channels.whatsapp?.number, 40);
    if (!had) {
      set['channels.whatsapp.number'] = wa;
      applied.push(`WhatsApp number added (${wa})`);
    } else if (!samePhone(had, wa)) {
      skipped.push({ field: 'channels.whatsapp.number', had, offered: wa, reason: 'a different number is already on file' });
    }
  }

  const ig = normaliseHandle(findings.discovered?.instagram);
  if (ig) {
    const had = normaliseHandle(channels.instagram?.handle);
    if (!had) {
      set['channels.instagram.handle'] = ig;
      applied.push(`Instagram handle added (@${ig})`);
    } else if (had.toLowerCase() !== ig.toLowerCase()) {
      skipped.push({ field: 'channels.instagram.handle', had, offered: ig, reason: 'a different handle is already on file' });
    }
  }

  const email = clean(findings.discovered?.email, 200)?.toLowerCase();
  if (email) {
    const had = clean(channels.email?.address, 200)?.toLowerCase();
    if (!had) {
      // NOTE: address only. `verified` keeps the schema default — see the file
      // header. Stamping verified:false here would suppress the lead.
      set['channels.email.address'] = email;
      // A lead previously marked "we could not find an email" now has one.
      set['signals.email_unavailable'] = false;
      applied.push(`email added (${email})`);
    } else if (had !== email) {
      skipped.push({ field: 'channels.email.address', had, offered: email, reason: 'a different address is already on file' });
    }
  }

  const site = clean(findings.discovered?.website, 300);
  if (site) {
    const had = clean(channels.website, 300);
    if (!had) {
      set['channels.website'] = site;
      set['signals.has_website'] = true;
      applied.push('website added');
    } else if (had !== site) {
      skipped.push({ field: 'channels.website', had, offered: site, reason: 'a different website is already on file' });
    }
  }

  // ── Contact preferences (these DO overwrite — they are the latest word) ───
  // Unlike an identifier, a preference is a statement about right now. If they
  // said "email me instead" today, that supersedes what they said in March, and
  // holding the old value because a field was non-empty would be the bug.
  const prefs: Record<string, unknown> = {};
  const pref = clean(findings.preferred_channel, 40);
  if (pref) {
    prefs['outreach_control.preferences.preferred_channel'] = pref;
    applied.push(`prefers ${pref}`);
  }
  const bestTime = clean(findings.best_time, 200);
  if (bestTime) {
    prefs['outreach_control.preferences.best_time'] = bestTime;
    applied.push(`best time: ${bestTime}`);
  }
  if (findings.do_not_call !== undefined) {
    prefs['outreach_control.preferences.do_not_call'] = findings.do_not_call === true;
    if (findings.do_not_call) applied.push('marked do-not-call (phone only — other channels unaffected)');
  }
  const lang = clean(findings.language, 40);
  if (lang) {
    prefs['outreach_control.preferences.language'] = lang;
    applied.push(`language: ${lang}`);
  }
  if (Object.keys(prefs).length > 0) {
    Object.assign(set, prefs, {
      'outreach_control.preferences.noted_at': occurredAt,
      'outreach_control.preferences.noted_by': actor.label,
    });
  }

  // ── Confirmed ICP signals ────────────────────────────────────────────────
  // These overwrite too: discovery GUESSED these from a Maps listing, and a
  // human who has just been inside the shop is strictly better evidence.
  const s = findings.signals ?? {};
  const signalMap: [keyof typeof s, string, string][] = [
    ['celebration_focus', 'signals.celebration_focus', 'celebration cakes'],
    ['has_website', 'signals.has_website', 'has website'],
    ['ig_active', 'signals.ig_active', 'IG active'],
    ['festival_campaigns', 'signals.festival_campaigns', 'runs festival campaigns'],
    ['wholesale_only', 'signals.wholesale_only_hint', 'wholesale only'],
    ['non_bakery_primary', 'signals.non_bakery_primary_hint', 'not primarily a bakery'],
  ];
  for (const [key, path, label] of signalMap) {
    const v = s[key];
    if (typeof v === 'boolean') {
      set[path] = v;
      applied.push(`${label}: ${v ? 'yes' : 'no'} (confirmed)`);
    }
  }
  if (typeof s.store_count === 'number') {
    set['signals.estimated_store_count'] = Math.round(s.store_count);
    applied.push(`${Math.round(s.store_count)} store(s) confirmed`);
  }

  // ── The trail + the briefing ─────────────────────────────────────────────
  const briefing = briefingFrom(findings);

  const trailEntry = {
    at: occurredAt,
    by: actor.label,
    ...(findings.interest && { interest: findings.interest }),
    ...(findings.objections?.length && { objections: findings.objections }),
    ...(clean(findings.current_vendor, 120) && { current_vendor: clean(findings.current_vendor, 120) }),
    ...(clean(findings.budget_note, 300) && { budget_note: clean(findings.budget_note, 300) }),
    ...(clean(findings.timeline, 120) && { timeline: clean(findings.timeline, 120) }),
    ...(clean(findings.note, 500) && { note: clean(findings.note, 500) }),
    ...(contactName && { contact_name: contactName }),
    ...(findings.contact_role && { contact_role: findings.contact_role }),
    ...(findings.decision_maker !== undefined && { decision_maker: findings.decision_maker }),
  };

  // `enrichment_data` is Mixed, so the whole blob is read-modify-write rather
  // than a `$push` on a typed array. Cap the trail here — an unbounded array on
  // a Mixed field is how a hot lead's document grows past the 16MB limit.
  const enrichment = ((lead.enrichment_data as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
  const existingTrail = Array.isArray(enrichment.manual_findings)
    ? (enrichment.manual_findings as unknown[])
    : [];
  set['enrichment_data.manual_findings'] = [...existingTrail, trailEntry].slice(-MAX_TRAIL);

  const update: Record<string, unknown> = { $set: set };
  if (briefing) {
    update.$push = {
      operator_briefings: {
        $each: [{ at: occurredAt, by: actor.label, text: briefing.slice(0, 1000), source: 'note' }],
        // Trim the oldest — buildPlannerContext only reads the newest 8 anyway,
        // and an unbounded array is a document-growth problem, not a feature.
        $slice: -25,
      },
    };
  }

  await Lead.updateOne(withBrand(brand, { _id: lead._id as Types.ObjectId }), update);

  log.info(
    {
      lead_id: String(lead._id),
      brand,
      actor: actor.label,
      applied: applied.length,
      skipped: skipped.length,
      has_briefing: Boolean(briefing),
    },
    'Manual findings applied',
  );

  return { ok: true, data: { applied, skipped, briefing } };
}


/**
 * Record findings against a lead id, outside any touch.
 *
 * The touch path is the common one — you learn things by talking to people —
 * but not the only one: a mutual contact tells you who really decides, you find
 * their Instagram while looking at something else. Those facts are worth the
 * same as the ones from a call and should not require inventing a fake touch to
 * record, which is what the alternative would have driven operators to do.
 */
export async function recordFindings(
  brand: string,
  leadId: string,
  findings: TouchFindings,
  actor: OpsActor,
): Promise<OpsResult<FindingsApplication>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  if (isEmptyFindings(findings)) return opsFail('invalid', 'no findings supplied');

  const lead = (await Lead.findOne(
    withBrand(brand, { _id: new Types.ObjectId(leadId), deleted_at: null }),
  )) as HydratedDocument<LeadDoc> | null;
  if (!lead) return opsFail('not_found', 'lead not found');

  const applied = await applyFindings(brand, lead, findings, actor);
  if (!applied.ok) return opsFail('invalid', applied.reason);
  return opsOk(applied.data);
}
