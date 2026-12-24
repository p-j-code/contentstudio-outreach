/**
 * Handles the operator's slot-picker tap on a meeting_booking_attempt
 * approval card. Callback data: `book:slot:<draft_id>:<idx>`.
 *
 * The state-mutating work lives in `confirmBookingForDraft` — a pure,
 * ctx-free function (mirrors orchestrator.ts's `_buildEscalationTextForTest`
 * pattern of splitting Telegram glue from testable logic) so it can be driven
 * directly by a mock-mode test without a live Telegraf update.
 *
 * Human-in-the-loop only: this handler fires exclusively from an operator's
 * Telegram tap. Nothing in the planner/orchestrator calls it autonomously.
 */
import type { Telegraf } from 'telegraf';
import { Types, type HydratedDocument } from 'mongoose';
import { Message, type MessageDoc } from '../../db/models/message.js';
import { Lead, type LeadDoc } from '../../db/models/lead.js';
import { Contact, type ContactDoc } from '../../db/models/contact.js';
import {
  bookSlotForLead,
  isSlotWithinPolicy,
  leadGeoKey,
  formatSlotLabel,
  advanceLeadToDemoBooked,
  sendBookingConfirmation,
  buildConfirmationBody,
  type BookingSlot,
} from '../../conversation/booking-flow.js';
import { isCalendarWriteBlocked } from '../../calendar/google-calendar.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { defaultBrand } from '../../config/brand.js';
import { commandBrandsForChat, isChatAuthorizedForBrand } from '../operator-scope.js';
import { withBrand } from '../../db/brand-scope.js';

// Re-exported from its new home (booking-flow.ts) so the shared post-booking
// path is owned in one place; kept exported here for backward-compatible imports.
export { buildConfirmationBody };

const log = createLogger('booking-handler');

type LeadHydrated = HydratedDocument<LeadDoc>;
type MessageHydrated = HydratedDocument<MessageDoc>;

export interface BookingConfirmResult {
  ok: boolean;
  reason?:
    | 'not_found'
    | 'already_actioned'
    | 'slot_not_found'
    | 'lead_not_found'
    | 'slot_no_longer_valid'
    /** A calendar safety rail (dry-run / halt / non-prod whitelist) REFUSED the
     *  write — kept distinct from `booking_failed` (a transient Google error)
     *  because the fix is an operator action, not a retry. Rendering both as
     *  "Booking failed" read like a Google outage and hid the fact that the
     *  operator's own kill switch was the cause. */
    | 'booking_blocked'
    | 'booking_failed';
  error?: string;
  event_id?: string;
  meet_link?: string;
  confirmation_draft_id?: string;
  slot?: BookingSlot;
}

function getBookingSlots(draft: Pick<MessageHydrated, 'outreach_metadata'>): BookingSlot[] {
  return (draft.outreach_metadata as { booking_slots?: BookingSlot[] } | undefined)?.booking_slots ?? [];
}

/** Reverts the atomic claim on failure so the draft stays actionable. */
async function revertClaim(draftId: Types.ObjectId, brand: string): Promise<void> {
  await Message.updateOne(
    withBrand(brand, { _id: draftId, 'approval.status': 'sending' }),
    { $set: { 'approval.status': 'pending' } },
  ).catch((err) => {
    log.warn({ err: (err as Error).message, draftId: String(draftId) }, 'Failed to revert booking claim');
  });
}

/**
 * The full tap-to-book flow: atomically claim the draft, validate the slot
 * still satisfies deal-weight/notice policy (re-checked against the lead's
 * CURRENT state — defense in depth beyond render-time gating), book the
 * calendar event, advance pipeline_stage → demo_booked, create the
 * confirmation Message, and dispatch it through the normal
 * dispatchApprovedDraft → executeDispatch → guardSend path (never a direct
 * adapter call).
 */
export async function confirmBookingForDraft(
  draftId: string,
  slotIndex: number,
  opts?: { now?: Date; brand?: string },
): Promise<BookingConfirmResult> {
  const now = opts?.now ?? new Date();
  const brand = opts?.brand ?? defaultBrand();

  if (!Types.ObjectId.isValid(draftId)) {
    return { ok: false, reason: 'not_found' };
  }

  // Atomic claim — mirrors executeDispatch's compare-and-swap so a double-tap
  // (or a retried Telegram callback) can never book the same draft twice.
  const claimed = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draftId),
      'approval.status': { $in: ['pending', 'queued'] },
    }),
    { $set: { 'approval.status': 'sending' } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    const existing = await Message.findOne(withBrand(brand, { _id: draftId })).lean();
    if (!existing) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: 'already_actioned' };
  }

  const slots = getBookingSlots(claimed);
  const slot = slots[slotIndex];
  if (!slot) {
    await revertClaim(claimed._id as Types.ObjectId, brand);
    return { ok: false, reason: 'slot_not_found' };
  }

  const lead = await Lead.findOne(withBrand(brand, { _id: claimed.lead_id }));
  if (!lead) {
    await revertClaim(claimed._id as Types.ObjectId, brand);
    return { ok: false, reason: 'lead_not_found' };
  }

  const geo = leadGeoKey(lead);
  if (!isSlotWithinPolicy(slot, lead.deal_weight ?? 0, geo, now)) {
    await revertClaim(claimed._id as Types.ObjectId, brand);
    log.warn(
      { draftId, lead_id: String(lead._id), deal_weight: lead.deal_weight },
      'Tapped slot no longer satisfies deal-weight/notice policy — booking refused',
    );
    return { ok: false, reason: 'slot_no_longer_valid', slot };
  }

  const contact = await Contact.findOne(
    withBrand(brand, { business_id: lead._id, is_primary: true }),
  ).catch(() => null);

  let outcome;
  try {
    outcome = await bookSlotForLead(lead, contact, slot);
  } catch (err) {
    await revertClaim(claimed._id as Types.ObjectId, brand);
    // A rail refusal is a deliberate "no", not an outage — surface it as its own
    // reason so the operator is told to lift the halt / fix the whitelist rather
    // than sit waiting for Google to recover. Either way the claim is reverted
    // and nothing below has run, so the draft stays actionable.
    const blocked = isCalendarWriteBlocked(err);
    log.error(
      { err: (err as Error).message, draftId, ...(blocked ? { reason: err.reason } : {}) },
      blocked ? 'Calendar booking REFUSED by a safety rail' : 'Calendar booking failed',
    );
    return {
      ok: false,
      reason: blocked ? 'booking_blocked' : 'booking_failed',
      error: (err as Error).message,
    };
  }

  // Retire the original draft — superseded by the booking (not a content
  // rejection), so /draft <id> retry never re-dispatches its raw body.
  if (claimed.approval) {
    claimed.approval.status = 'rejected';
    claimed.approval.approver_action_at = now;
  }
  await claimed.save();

  // Pipeline advance via the SHARED atomic advance — the same single
  // write site the voice agent uses. `lead` here is already the loaded doc; the
  // CAS returns the updated one (or null only if it was concurrently advanced,
  // in which case the loaded lead already reflects the demo_booked intent).
  await advanceLeadToDemoBooked(claimed.lead_id, brand);

  // Fire the confirmation via the SHARED follow-up path (Message + dispatch).
  const { confirmation_draft_id } = await sendBookingConfirmation({
    lead,
    slot,
    outcome,
    conversation_id: claimed.conversation_id,
    account_id: claimed.account_id,
    brand: claimed.brand,
    channel: claimed.channel,
  });

  log.info(
    { draftId, lead_id: String(lead._id), event_id: outcome.event_id, mock: outcome.mock },
    'Slot booked — confirmation dispatched, pipeline_stage advanced to demo_booked',
  );

  return {
    ok: true,
    event_id: outcome.event_id,
    meet_link: outcome.meet_link,
    confirmation_draft_id,
    slot,
  };
}

export function registerBookingHandlers(tg: Telegraf): void {
  tg.action(/^book:slot:([a-f0-9]{24}):(\d+)$/, async (ctx) => {
    const draftId = ctx.match[1] as string;
    const slotIndex = Number(ctx.match[2]);
    log.info({ draftId, slotIndex, from: ctx.from?.username }, 'Slot-tap callback received');

    await ctx.answerCbQuery('Booking...');

    const scopedDraft = await Message.findOne({
      _id: draftId,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    })
      .select('brand')
      .lean()
      .catch(() => null);
    if (!scopedDraft) {
      log.warn({ chat_id: ctx.chat?.id, draftId }, 'Rejected missing or cross-brand booking callback');
      await ctx.reply('❌ Draft not found in this chat’s authorized brand scope.');
      return;
    }
    if (ctx.chat !== undefined && !isChatAuthorizedForBrand(ctx.chat.id, scopedDraft.brand ?? defaultBrand())) {
      log.warn({ chat_id: ctx.chat.id, brand: scopedDraft.brand, draftId }, 'Rejected cross-brand booking callback');
      await ctx.reply('❌ This chat is not authorized for that brand.');
      return;
    }

    const result = await confirmBookingForDraft(draftId, slotIndex, {
      brand: scopedDraft.brand ?? defaultBrand(),
    });

    if (result.ok) {
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      const label = result.slot ? formatSlotLabel(result.slot) : 'slot';
      await ctx.reply(
        `✅ Booked \`${draftId}\` — ${escapeMarkdownLegacy(label)}` +
          (result.meet_link ? `\nMeet: ${result.meet_link}` : '') +
          `\nConfirmation queued: \`${result.confirmation_draft_id}\``,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const messages: Record<string, string> = {
      not_found: `❌ Draft \`${draftId}\` not found (may have expired)`,
      already_actioned: `⚠️ Draft \`${draftId}\` was already actioned`,
      slot_not_found: `❌ That slot is no longer on this draft — refresh with \`/draft ${draftId}\``,
      lead_not_found: `❌ Lead not found for draft \`${draftId}\``,
      slot_no_longer_valid: `⚠️ This slot no longer qualifies (policy changed) — refresh with \`/draft ${draftId}\` for updated options`,
      // CalendarWriteBlockedError builds its own message and already wraps every
      // interpolated value (brand, blocked address, env, fixture path) in a code
      // span, so it is passed through VERBATIM — escaping it here would render
      // those spans as literal backslashes and mangle the fix instructions.
      booking_blocked: `🛑 Booking refused — nothing was booked.\n\n${result.error ?? 'unknown reason'}`,
      // …whereas booking_failed carries an arbitrary Google/Mongoose error
      // string. Unescaped, a stray `_` or `*` in it makes this very ctx.reply
      // throw "can't parse entities" and the operator sees NOTHING at all —
      // a silent failure inside the message about the failure.
      booking_failed: `❌ Booking failed: ${escapeMarkdownLegacy(result.error ?? 'unknown error')}`,
    };
    await ctx.reply(messages[result.reason ?? 'booking_failed'] ?? '❌ Booking failed', {
      parse_mode: 'Markdown',
    });
  });
}
