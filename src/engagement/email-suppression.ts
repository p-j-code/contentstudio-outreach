/**
 * Single recipient-gating guard for outbound email.
 *
 * Extracted from orchestrator.ts's `recipientForChannel` email branch, which
 * was the only genuinely correct implementation of "can this address receive
 * an email" — but was not the only email egress path. `guardedEmailRecipient`
 * is now THE one place that decides this: hard-bounce/complaint flag
 * (channels.email.verified===false), unsubscribe (channels.email.unsubscribed
 * ===true), and the global EmailSuppression list (catches duplicate lead docs
 * sharing one address). Every email-sending call site must route through it
 * instead of re-deriving the check — mirrors the project's guardSend()/
 * executeDispatch() single-chokepoint convention (never a parallel gate).
 */

import { createLogger } from '../utils/logger.js';
import { isEmailSuppressed } from '../db/models/email-suppression.js';

const log = createLogger('email-suppression-guard');

export interface EmailChannelLike {
  address?: string | null;
  verified?: boolean | null;
  unsubscribed?: boolean | null;
}

/**
 * Returns the address when clear to send, else null. Never throws — a
 * missing/malformed channel is treated the same as "no recipient available",
 * matching every existing caller's `if (!recipient) ...` fallback shape.
 */
export async function guardedEmailRecipient(
  emailChannel: EmailChannelLike | null | undefined,
  context?: { lead_id?: string },
): Promise<string | null> {
  const address = emailChannel?.address;
  if (!address) return null;

  // Honour hard-bounce/complaint flag (set by resend-events webhook on email.bounced/complained)
  if (emailChannel?.verified === false) {
    log.info(
      { lead_id: context?.lead_id },
      'Email suppressed — hard-bounce/complaint flag (verified===false)',
    );
    return null;
  }

  // Honour unsubscribe request (set by /unsub route or manual opt-out)
  if (emailChannel?.unsubscribed === true) {
    log.info({ lead_id: context?.lead_id }, 'Email suppressed — unsubscribed');
    return null;
  }

  // Check global suppression list — catches duplicate lead docs sharing one address
  const normalized = address.toLowerCase().trim();
  if (normalized && (await isEmailSuppressed(normalized))) {
    log.warn(
      { lead_id: context?.lead_id, address: normalized },
      'Email suppressed — address is globally suppressed',
    );
    return null;
  }

  return address;
}
