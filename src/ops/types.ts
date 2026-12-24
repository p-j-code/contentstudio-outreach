/**
 * Shared types for the ops console service layer (`src/ops/`).
 *
 * LAYERING RULE — the reason this directory exists.
 * `src/ops/` is transport-agnostic: it imports NO Express, NO Telegraf, and
 * critically NO `src/channels/**`. A send initiated here goes through exactly
 * the same spine a Telegram approval does —
 *   dispatchApprovedDraft() → BullMQ `outbound-sends` → executeDispatch()
 *   → guardSend() → reserveSendCounter() → adapter.send()
 * — so suppression, whitelist, shadow mode, dry-run, daily caps, warmup curves
 * and bandit credit all apply unchanged. There is no second send path, and
 * `test-ops-layering.mjs` fails the build if one ever appears.
 *
 * Telegram is deliberately left untouched: it keeps its own handlers and calls
 * the same orchestrator entry points. The two surfaces are peers.
 */

/** Who performed an operator action — persisted on the audit trail. */
export interface OpsActor {
  kind: 'telegram' | 'web' | 'system';
  /** Stable id: a Telegram user id, an ops operator name, or 'system'. */
  id: string;
  /** Human-readable label for display, e.g. '@alex' or 'ops:alex'. */
  label: string;
}

/** Failure taxonomy the HTTP layer maps to status codes. */
export type OpsErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'invalid'
  | 'held'
  | 'suppressed'
  | 'internal';

export type OpsResult<T = void> =
  | { ok: true; data: T }
  | { ok: false; code: OpsErrorCode; reason: string };

export function opsOk<T>(data: T): OpsResult<T> {
  return { ok: true, data };
}

export function opsFail<T = never>(code: OpsErrorCode, reason: string): OpsResult<T> {
  return { ok: false, code, reason };
}

/** HTTP status for each failure code — one mapping, used by every route. */
export const OPS_ERROR_STATUS: Record<OpsErrorCode, number> = {
  not_found: 404,
  forbidden: 403,
  conflict: 409,
  invalid: 400,
  held: 200, // a held send is a real, successful outcome — not an error
  suppressed: 409,
  internal: 500,
};
