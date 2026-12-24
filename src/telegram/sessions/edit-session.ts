/**
 * Edit-mode session store.
 *
 * When a Telegram user taps the "Edit" button on an approval card,
 * we set a session in Redis keyed by their Telegram user ID. The next
 * text message they send (within 5 minutes, non-command) is interpreted
 * as the edited draft body.
 *
 * Sessions auto-expire via Redis TTL — no cleanup logic needed.
 */

import { bullmqConnection } from '../../jobs/connection.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('edit-session');

export const EDIT_SESSION_TTL_SECONDS = 5 * 60; // 5 minutes
const KEY_PREFIX = 'edit_session:';

export interface EditSession {
  draft_id: string;
  started_at: number; // epoch ms
  original_message_id?: number; // Telegram message_id of the approval card, for in-place edits
  original_chat_id?: number;
}

function key(userId: number | string): string {
  return `${KEY_PREFIX}${userId}`;
}

export async function setEditSession(userId: number, session: EditSession): Promise<void> {
  const conn = bullmqConnection();
  await conn.set(key(userId), JSON.stringify(session), 'EX', EDIT_SESSION_TTL_SECONDS);
  log.debug({ userId, draft_id: session.draft_id }, 'Edit session set');
}

export async function getEditSession(userId: number): Promise<EditSession | null> {
  const conn = bullmqConnection();
  const raw = await conn.get(key(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as EditSession;
  } catch (err) {
    log.warn({ userId, err: (err as Error).message }, 'Failed to parse edit session — deleting');
    await deleteEditSession(userId);
    return null;
  }
}

export async function deleteEditSession(userId: number): Promise<void> {
  const conn = bullmqConnection();
  await conn.del(key(userId));
  log.debug({ userId }, 'Edit session deleted');
}

export async function hasEditSession(userId: number): Promise<boolean> {
  const conn = bullmqConnection();
  const exists = await conn.exists(key(userId));
  return exists > 0;
}

// ============================================================
// Second-tap confirmation: tapping Edit while a session for a
// DIFFERENT draft is already active must not silently discard it. The
// caller (approval-handler.ts) warns and records a pending confirmation
// here; a second Edit tap on the SAME draftId within the TTL consumes it
// and proceeds to switch sessions.
// ============================================================

const CONFIRM_KEY_PREFIX = 'edit_confirm:';
const EDIT_CONFIRM_TTL_SECONDS = 2 * 60; // 2 minutes — long enough to re-tap, short enough to not linger

function confirmKey(userId: number | string): string {
  return `${CONFIRM_KEY_PREFIX}${userId}`;
}

export async function setPendingEditConfirm(userId: number, draftId: string): Promise<void> {
  const conn = bullmqConnection();
  await conn.set(confirmKey(userId), draftId, 'EX', EDIT_CONFIRM_TTL_SECONDS);
}

/** Consumes (deletes) the pending confirmation if it matches draftId — returns
 *  true when it matched, meaning this Edit tap confirms the session switch. */
export async function consumePendingEditConfirm(userId: number, draftId: string): Promise<boolean> {
  const conn = bullmqConnection();
  const stored = await conn.get(confirmKey(userId));
  if (stored !== draftId) return false;
  await conn.del(confirmKey(userId));
  return true;
}
