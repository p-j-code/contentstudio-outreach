/**
 * Negotiation-stage tracking — the SINGLE
 * `pipeline_stage -> 'verbal_yes'` write site, mirroring the atomic-CAS
 * discipline of advanceLeadToWon (won-reconciliation.ts) and
 * advanceLeadToDemoBooked (booking-flow.ts).
 *
 * advanceLeadToVerbalYes() atomically flips a lead into 'verbal_yes' and
 * stamps `expected_close_date` in the SAME update. The CAS guard
 * (`pipeline_stage != 'verbal_yes'` in the FILTER) makes a duplicate/replayed
 * call (e.g. the planner recommending 'verbal_yes' again on a later turn) a
 * no-op that returns null — it does NOT clobber an already-stamped
 * expected_close_date with a second, possibly-stale guess.
 *
 * This module has NO authority over discounts — a verbal "yes" is a stage
 * transition only; any discount language in the turn's reply is caught
 * independently by price-guard.ts's detectDiscountLanguage() and forced to
 * review regardless of what happens here (NFR "never send a discount without
 * operator approval").
 */

import { Types, type HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';

const log = createLogger('negotiation-tracker');

type LeadHydrated = HydratedDocument<LeadDoc>;

/** The subset of a Lead advanceLeadToVerbalYes needs — its id. */
export interface VerbalYesLeadLike {
  _id: unknown;
}

/**
 * Parses the planner's free-form `expected_close_date` string (ISO date or
 * datetime) into a Date. Returns undefined for missing/unparseable input —
 * never throws, since a malformed planner string must not fail the whole
 * lead-state-update write.
 */
export function parseExpectedCloseDate(raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    log.warn({ raw }, 'expected_close_date unparseable — leaving unset');
    return undefined;
  }
  return parsed;
}

/**
 * THE single pipeline_stage -> 'verbal_yes' write site. Atomic CAS: flips any
 * non-'verbal_yes' stage -> 'verbal_yes' and stamps expected_close_date (when
 * provided) in ONE update, returning the updated lead — OR returns null when
 * the lead is ALREADY 'verbal_yes' (idempotent replay guard, mirroring
 * advanceLeadToWon).
 */
export async function advanceLeadToVerbalYes(
  lead: VerbalYesLeadLike,
  expectedCloseDate?: Date,
): Promise<LeadHydrated | null> {
  const _id =
    lead._id instanceof Types.ObjectId ? lead._id : new Types.ObjectId(String(lead._id));

  const setFields: Record<string, unknown> = { pipeline_stage: 'verbal_yes' };
  if (expectedCloseDate) setFields.expected_close_date = expectedCloseDate;

  const updated = await Lead.findOneAndUpdate(
    { _id, pipeline_stage: { $ne: 'verbal_yes' } },
    { $set: setFields },
    { returnDocument: 'after' },
  );

  if (!updated) {
    log.info(
      { lead_id: String(_id) },
      'advanceLeadToVerbalYes — lead already verbal_yes; no-op (idempotent replay guard)',
    );
    return null;
  }

  log.info(
    { lead_id: String(_id), expected_close_date: expectedCloseDate?.toISOString() },
    'Lead advanced to verbal_yes (CAS)',
  );
  return updated;
}
