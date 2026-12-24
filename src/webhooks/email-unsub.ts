/**
 * Unsubscribe handler.
 *
 * GET  /unsub?lead=<leadId>&token=<hmac> — read-only. Validates the token and
 *   renders a confirm-click page (or an "already unsubscribed" notice); NEVER
 *   mutates state. This is what protects against email security scanners
 *   (SafeLinks/Proofpoint) that prefetch footer links — a bare GET must be a
 *   no-op or those scanners auto-unsubscribe real leads.
 * POST /unsub?lead=<leadId>&token=<hmac> — performs the actual mutation: sets
 *   lead.channels.email.unsubscribed = true and upserts EmailSuppression.
 *   Idempotent. Also the RFC 8058 List-Unsubscribe-Post target — mailbox
 *   providers' one-click unsubscribe POSTs here directly (same URL as the
 *   List-Unsubscribe header) with no page load.
 *
 * Security: timingSafeEqual comparison prevents timing-oracle attacks on the token.
 * Token scope: one token per lead — valid indefinitely (no expiry by design, since
 * unsubscribes should be permanent and we can't email a reminder to re-confirm).
 */

import { timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import type { HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { EmailSuppression } from '../db/models/email-suppression.js';
import { generateUnsubscribeToken } from '../channels/email-adapter.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('email-unsub');

function isValidToken(leadId: string, token: string): boolean {
  const expected = generateUnsubscribeToken(leadId);
  try {
    // Both values must be the same byte length for timingSafeEqual.
    // HMAC-SHA256 hex is always 64 chars; if token is wrong length, comparison is skipped.
    const expectedBuf = Buffer.from(expected, 'hex');
    const actualBuf = Buffer.from(token, 'hex');
    return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  } catch {
    return false;
  }
}

export function createEmailUnsubRouter(): Router {
  const router = createRouter();

  router.get('/', async (req: Request, res: Response) => {
    const { lead: leadId, token } = req.query as { lead?: string; token?: string };

    if (!leadId || !token) {
      res.status(400).send(unsubPage('Invalid unsubscribe link — missing parameters.', false));
      return;
    }

    if (!isValidToken(leadId, token)) {
      log.warn({ lead_id: leadId }, 'Unsubscribe: invalid token — rejected (GET)');
      res.status(400).send(unsubPage('Invalid or expired unsubscribe link.', false));
      return;
    }

    // Read-only — report current state without ever mutating. A security-scanner
    // prefetch of this URL causes zero side effects.
    const lead = (await Lead.findById(leadId).catch(() => null)) as HydratedDocument<LeadDoc> | null;
    if (lead?.channels?.email?.unsubscribed) {
      res.send(unsubPage('You are already unsubscribed from our emails.', true));
      return;
    }

    res.send(confirmPage(leadId, token));
  });

  router.post('/', async (req: Request, res: Response) => {
    const { lead: leadId, token } = req.query as { lead?: string; token?: string };

    if (!leadId || !token) {
      res.status(400).send(unsubPage('Invalid unsubscribe link — missing parameters.', false));
      return;
    }

    if (!isValidToken(leadId, token)) {
      log.warn({ lead_id: leadId }, 'Unsubscribe: invalid token — rejected (POST)');
      res.status(400).send(unsubPage('Invalid or expired unsubscribe link.', false));
      return;
    }

    // Find and update the lead
    const lead = (await Lead.findById(leadId).catch(() => null)) as HydratedDocument<LeadDoc> | null;
    if (!lead) {
      // Return success even when lead not found — prevents lead-existence enumeration.
      res.send(unsubPage('You have been successfully unsubscribed.', true));
      return;
    }

    if (lead.channels?.email?.unsubscribed) {
      // Already unsubscribed — idempotent
      res.send(unsubPage('You are already unsubscribed from our emails.', true));
      return;
    }

    if (lead.channels?.email) {
      lead.channels.email.unsubscribed = true;
      lead.markModified('channels.email');
      await lead.save();
      log.info({ lead_id: String(lead._id) }, 'Lead unsubscribed via email link');

      const rawAddress = lead.channels.email.address;
      if (rawAddress) {
        const address = rawAddress.toLowerCase().trim();
        await EmailSuppression.updateOne(
          { address },
          { $set: { address, source: 'unsubscribe_link', lead_id: lead._id } },
          { upsert: true },
        );
        log.info({ address }, 'Address added to global suppression list');
      }
    }

    res.send(unsubPage('You have been successfully unsubscribed from Acme emails.', true));
  });

  return router;
}

function confirmPage(leadId: string, token: string): string {
  // encodeURIComponent neutralizes quote/HTML-breaking characters in leadId/token
  // before they land inside the form action attribute.
  const action = `/unsub?lead=${encodeURIComponent(leadId)}&token=${encodeURIComponent(token)}`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Acme — Unsubscribe</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:60px auto;text-align:center;color:#333">
  <p style="font-size:18px">Unsubscribe from Acme emails?</p>
  <form method="POST" action="${action}">
    <button type="submit" style="font-size:16px;padding:10px 24px;background:#c0392b;color:#fff;border:none;border-radius:4px;cursor:pointer">
      Yes, unsubscribe me
    </button>
  </form>
  <p style="font-size:13px;color:#999;margin-top:24px">Acme — Software for bakeries</p>
</body>
</html>`;
}

function unsubPage(message: string, success: boolean): string {
  const color = success ? '#2d7a4f' : '#c0392b';
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Acme — Unsubscribe</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:60px auto;text-align:center;color:#333">
  <p style="font-size:18px;color:${color}">${message}</p>
  <p style="font-size:13px;color:#999;margin-top:24px">Acme — Software for bakeries</p>
</body>
</html>`;
}
