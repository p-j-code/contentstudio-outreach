import { createHash } from 'node:crypto';

/**
 * Build a BullMQ-safe, stable id for provider-owned webhook events.
 *
 * Provider ids may contain colons or other characters BullMQ rejects in custom
 * ids, so the external value never appears verbatim.  The three-segment shape
 * is the queue registry's established convention for custom ids.
 */
export function stableWebhookJobId(source: string, providerEventId: string): string {
  const digest = createHash('sha256')
    .update(source)
    .update('\0')
    .update(providerEventId)
    .digest('hex');
  return `webhook:${digest}:job`;
}
