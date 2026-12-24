/**
 * Dry-run helper.
 *
 * When DRY_RUN=true in .env, channel adapters call logDryRun() instead of
 * actually dispatching messages. Used for local testing — you can exercise
 * the entire pipeline (lead intake → orchestrator → planner → approval →
 * dispatch) without sending real messages to anyone.
 *
 * Every channel adapter should:
 *   if (isDryRun()) return logDryRun(...) and return early
 *   else perform real API call
 */

import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('dry-run');

export function isDryRun(): boolean {
  return env().DRY_RUN;
}

export function logDryRun(adapter: string, payload: unknown): { ok: true; dry_run: true } {
  log.warn({ adapter, payload }, '[DRY RUN] Would have sent — actual dispatch skipped');
  return { ok: true, dry_run: true };
}

/**
 * Shared shadow-send result (send-truth).
 *
 * When a channel adapter finds its (brand, channel) is held in shadow — resolved
 * through the SINGLE source `isChannelHeldInShadow()`, the exact function
 * guardSend uses — it returns THIS instead of performing a real send. The result
 * carries `shadow: true` and deliberately NO `provider_message_id`, so the
 * dispatch layer records an explicit shadow outcome and never a fabricated
 * `shadow_<ts>` 'sent'. This replaces each adapter's old self-deciding
 * `shadow_in_nonprod` branch (which fabricated fake ids and diverged from
 * guardSend's per-brand resolution).
 */
export function logShadowSend(adapter: string, payload: unknown): { ok: true; shadow: true } {
  log.info({ adapter, payload }, '[SHADOW] Channel held in shadow (isChannelHeldInShadow) — no real send, no fabricated sent');
  return { ok: true, shadow: true };
}
