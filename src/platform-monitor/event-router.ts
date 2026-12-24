/**
 * Webhook account-field parser.
 *
 * Maps a Meta Cloud API account-level webhook change ({ field, value }) to a
 * normalized upsert descriptor. Pure (no I/O) so routing is unit-testable; the
 * events worker applies the result to the store and fires alerts.
 *
 * Meta's payload shapes vary by field and have shifted across API versions, so
 * parsing is defensive: we read several candidate keys and fall back to a hint
 * (single-tenant phone_number_id / waba_id) when the value omits an id.
 */

import type { PhoneNumberUpsert, TemplateUpsert, WabaUpsert } from './store.js';

export type ParsedPlatformEvent =
  | { kind: 'template'; upsert: TemplateUpsert; stateUpdatedAt: Date; dedupe: string }
  | { kind: 'phone_number'; upsert: PhoneNumberUpsert; stateUpdatedAt: Date; dedupe: string }
  | { kind: 'waba'; upsert: WabaUpsert; stateUpdatedAt: Date; dedupe: string }
  | { kind: 'capability'; info: CapabilityInfo; stateUpdatedAt: Date; dedupe: string }
  | { kind: 'ignored'; field: string };

export interface CapabilityInfo {
  max_phone_numbers?: number;
  max_daily_conversation_per_phone?: number;
}

export interface ParseContext {
  /** Single-tenant fallbacks when the value omits an id. */
  phoneNumberIdHint?: string;
  wabaIdHint?: string;
  /** Entry-level timestamp (epoch seconds) if present. */
  entryTime?: number;
}

// Loose value shape — Meta fields differ; read defensively.
type WaValue = Record<string, unknown> & {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  event?: string;
  timestamp?: string | number;
  restriction_info?: Array<{ restriction_type?: string; expiration?: string | number }>;
};

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function eventTime(value: WaValue, ctx: ParseContext): Date {
  const t = value.timestamp;
  if (typeof t === 'number') return new Date(t > 1e12 ? t : t * 1000);
  if (typeof t === 'string') {
    const n = Number(t);
    if (Number.isFinite(n)) return new Date(n > 1e12 ? n : n * 1000);
  }
  if (ctx.entryTime) return new Date(ctx.entryTime > 1e12 ? ctx.entryTime : ctx.entryTime * 1000);
  return new Date();
}

function parseRestrictions(
  value: WaValue,
): Array<{ type: string; expiration?: Date | null }> | undefined {
  const info = value.restriction_info;
  if (!Array.isArray(info)) return undefined;
  return info
    .map((r) => {
      const type = str(r.restriction_type);
      if (!type) return null;
      let expiration: Date | null = null;
      const e = r.expiration;
      if (typeof e === 'number') expiration = new Date(e > 1e12 ? e : e * 1000);
      else if (typeof e === 'string' && Number.isFinite(Number(e)))
        expiration = new Date(Number(e) > 1e12 ? Number(e) : Number(e) * 1000);
      return { type, expiration };
    })
    .filter((x): x is { type: string; expiration: Date | null } => x !== null);
}

const QUALITY = new Set(['GREEN', 'YELLOW', 'RED']);

export function parsePlatformEvent(
  field: string,
  rawValue: unknown,
  ctx: ParseContext = {},
): ParsedPlatformEvent {
  const value = (rawValue ?? {}) as WaValue;
  const stateUpdatedAt = eventTime(value, ctx);
  const ts = stateUpdatedAt.getTime();

  switch (field) {
    case 'message_template_status_update': {
      const name = str(value['message_template_name']) ?? str(value['name']);
      const language = str(value['message_template_language']) ?? str(value['language']) ?? 'en';
      const status = (str(value.event) ?? str(value['status']))?.toUpperCase();
      if (!name) return { kind: 'ignored', field };
      return {
        kind: 'template',
        stateUpdatedAt,
        dedupe: `tpl:${name}/${language}:${status}:${ts}`,
        upsert: {
          name,
          language,
          status,
          category: str(value['category']),
          reason: str(value['reason']),
        },
      };
    }

    case 'message_template_quality_update': {
      const name = str(value['message_template_name']) ?? str(value['name']);
      const language = str(value['message_template_language']) ?? str(value['language']) ?? 'en';
      const quality = (str(value['new_quality_score']) ?? str(value['quality_score']))?.toUpperCase();
      if (!name) return { kind: 'ignored', field };
      return {
        kind: 'template',
        stateUpdatedAt,
        dedupe: `tplq:${name}/${language}:${quality}:${ts}`,
        upsert: { name, language, quality_rating: quality },
      };
    }

    case 'phone_number_quality_update': {
      const phoneNumberId = str(value.metadata?.phone_number_id) ?? ctx.phoneNumberIdHint;
      if (!phoneNumberId) return { kind: 'ignored', field };
      const ev = str(value.event)?.toUpperCase();
      const quality =
        str(value['quality_rating'])?.toUpperCase() ??
        str(value['quality'])?.toUpperCase() ??
        (ev && QUALITY.has(ev) ? ev : undefined);
      const flagged = ev === 'FLAGGED' ? true : ev === 'UNFLAGGED' ? false : undefined;
      return {
        kind: 'phone_number',
        stateUpdatedAt,
        dedupe: `pnq:${phoneNumberId}:${quality ?? ev}:${ts}`,
        upsert: {
          phone_number_id: phoneNumberId,
          quality_rating: quality,
          flagged,
          messaging_limit_tier: str(value['current_limit'])?.toUpperCase(),
          number_status: str(value['status'])?.toUpperCase(),
        },
      };
    }

    case 'phone_number_name_update': {
      const phoneNumberId = str(value.metadata?.phone_number_id) ?? ctx.phoneNumberIdHint;
      if (!phoneNumberId) return { kind: 'ignored', field };
      const decision = (str(value['decision']) ?? str(value.event))?.toUpperCase();
      return {
        kind: 'phone_number',
        stateUpdatedAt,
        dedupe: `pnn:${phoneNumberId}:${decision}:${ts}`,
        upsert: { phone_number_id: phoneNumberId, name_status: decision },
      };
    }

    case 'account_update': {
      const wabaId = str(value['waba_info']) ?? ctx.wabaIdHint ?? str(value['business_id']);
      const key = wabaId ?? ctx.wabaIdHint;
      if (!key) return { kind: 'ignored', field };
      const ev = str(value.event)?.toUpperCase();
      const parsed = parseRestrictions(value);
      // Fail-safe: a violation/restriction event with no restriction_info[] (or an
      // unparseable one) still carries restriction semantics — synthesize a minimal
      // entry so alertWabaChange sees an added restriction and fires the pause.
      const isRestrictionEvent = ev === 'ACCOUNT_VIOLATION' || ev === 'ACCOUNT_RESTRICTION';
      const restrictions =
        parsed !== undefined && parsed.length > 0
          ? parsed
          : isRestrictionEvent
            ? [{ type: ev as string, expiration: null as Date | null }]
            : parsed; // undefined for non-restriction events → omit from upsert (existing behavior)
      // VERIFIED_ACCOUNT / APPROVED-style events update review status.
      const reviewStatus =
        ev === 'ACCOUNT_VIOLATION' || ev === 'ACCOUNT_RESTRICTION'
          ? undefined
          : str(value['account_review_status'])?.toUpperCase() ?? (ev && !restrictions ? ev : undefined);
      return {
        kind: 'waba',
        stateUpdatedAt,
        dedupe: `acct:${key}:${ev}:${ts}`,
        upsert: {
          waba_id: key,
          account_review_status: reviewStatus,
          ...(restrictions !== undefined && { restrictions }),
        },
      };
    }

    case 'business_capability_update': {
      return {
        kind: 'capability',
        stateUpdatedAt,
        dedupe: `cap:${ts}`,
        info: {
          max_phone_numbers: num(value['max_phone_numbers']),
          max_daily_conversation_per_phone: num(value['max_daily_conversation_per_phone']),
        },
      };
    }

    default:
      return { kind: 'ignored', field };
  }
}

/** The set of account-level fields the monitor consumes (everything else,
 *  including `messages`, is left untouched by the monitor). */
export const MONITORED_FIELDS = new Set([
  'message_template_status_update',
  'message_template_quality_update',
  'phone_number_quality_update',
  'phone_number_name_update',
  'account_update',
  'business_capability_update',
]);
