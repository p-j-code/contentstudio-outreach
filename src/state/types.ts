/**
 * "Alex state" — single live state value combining:
 *   - manual override (Telegram /status command)
 *   - calendar (in_meeting, deep_work, traveling)
 *   - time of day (asleep default)
 *   - Telegram activity (passive downgrade)
 */

export type FounderStateValue =
  | 'available_chat'
  | 'available_approve'
  | 'deep_work'
  | 'in_meeting'
  | 'traveling'
  | 'asleep'
  | 'holiday';

export type StateSource = 'manual_override' | 'calendar' | 'time_of_day' | 'telegram_activity';

export interface FounderState {
  value: FounderStateValue;
  source: StateSource;
  /** ISO timestamp when this state will recompute (e.g. override expiry) */
  expires_at?: string;
  /** Human-readable reason — shown in /status output */
  reason: string;
  /** When agent should next ping you with queued items */
  next_check_at?: string;
}

export interface ManualOverride {
  value: FounderStateValue;
  expires_at: string; // ISO
  set_at: string; // ISO
  note?: string;
}
