/**
 * Account sync + selector.
 *
 * SYNC (startup):
 *   Read config/accounts.yaml, upsert each entry into Mongo Account collection,
 *   preserving runtime state (counter, last_used) for already-existing records.
 *
 * SELECT (per outbound):
 *   1. If lead.sticky_account is set and the account is active + capacity OK → use it
 *   2. Else: filter by channel + (optional persona/role hint) + status='active' + capacity
 *   3. Score: deterministic by lead_id (stable across retries) × least-used today preference
 *   4. Persist lead.sticky_account so future outbounds keep the same account
 *
 * Daily counter reset is LAZY: if `current_daily_reset_at` is before midnight IST today,
 * we treat the counter as 0 for selection and reset it on next increment.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Account, type AccountDoc } from '../db/models/account.js';
import { Lead } from '../db/models/lead.js';
import { config } from '../config/loader.js';
import { registry, interpolateEnvVars } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { startOfDayIST } from '../utils/ist-time.js';
import {
  reserveChannelSlots,
  releaseChannelSlots,
  type ChannelSlot,
} from './channel-caps.js';
import type { ChannelKind } from './types.js';

type AccountHydrated = HydratedDocument<AccountDoc>;

const log = createLogger('account-selector');

// ============================================================
// YAML → Mongo sync
// ============================================================
interface YamlAccountDef {
  id?: string;
  // Widened to `string` so an unrecognized account `type`
  // type-checks through mapChannel's best-effort pass-through instead of being
  // dropped. Known types still map identically (see mapChannel).
  type: string;
  phone_number_id?: string;
  handle?: string;
  address?: string;
  role?: string[];
  daily_cap?: number;
  daily_cap_dm?: number;
  daily_cap_comments?: number;
  // Widened alongside `type` so an unknown persona in YAML round-trips (the
  // schema enum is dropped too).
  persona: string;
  working_hours?: { start?: string; end?: string; tz?: string };
  sequence_timing_days?: number[];
  warmup_curve?: {
    week_1?: number;
    week_2?: number;
    week_3?: number;
    week_4_plus?: number;
  };
}

/**
 * RECONCILE RULE (PROVISIONAL, Q2 — kept here in ONE place).
 *
 * Two sources describe an account: the shared cross-repo REGISTRY (co-owned with
 * the social poster) and the bundled `config/accounts.yaml` (operational config). When the
 * registry is present and an entry matches `accounts.yaml` BY `account_key`:
 *
 *   - REGISTRY is authoritative for `brand` + `identifier` (the canonical,
 *     cross-repo-shared, routing-critical values). Its identifier is interpolated
 *     before persist (the Part-1 bug fix).
 *   - `accounts.yaml` is authoritative for everything operational it owns:
 *     `persona`, the `daily_cap*` family, `working_hours`, `warmup_curve`,
 *     `role`/`roles`, `channel` (via `mapChannel`), `sequence_timing_days`.
 *
 * REGISTRY EMPTY / no match ⇒ `accounts.yaml` drives entirely (current behavior):
 * identifier comes from accounts.yaml (still interpolated — the fix applies with or
 * without a registry) and `brand` is left UNSET so the `Account.brand` thunk
 * default (`defaultBrand()`) fires on create and the existing value is preserved on
 * update. This keeps the Acme-only deployment byte-identical except that
 * `${...}` identifiers now resolve to real ids.
 *
 * A frozen D1 that assigns field ownership differently is a localized edit to THIS
 * block + `registry.ts`'s reverse-index build.
 */
export async function syncAccountsFromYaml(): Promise<{ created: number; updated: number }> {
  const yamlAccounts = (config().accounts as { accounts?: Record<string, YamlAccountDef> })?.accounts;
  if (!yamlAccounts) {
    log.warn('No accounts defined in accounts.yaml — sync skipped');
    return { created: 0, updated: 0 };
  }

  // Registry accounts indexed by account_key for the reconcile match. Empty when
  // no REGISTRY_DIR is configured ⇒ the loop below falls through to accounts.yaml.
  const registryByKey = new Map(registry().accounts.map((a) => [a.account_key, a] as const));

  let created = 0;
  let updated = 0;

  for (const [key, def] of Object.entries(yamlAccounts)) {
    const channel = mapChannel(def.type);
    // No-drop: mapChannel never returns null anymore. For a known
    // type the channel is the canonical whatsapp/instagram/email value; for an
    // unrecognized type it's the raw `type` string passed through best-effort.
    // Surface the pass-through informatively — but never skip the account.
    if (!KNOWN_ACCOUNT_TYPES.has(def.type)) {
      log.warn(
        { key, type: def.type },
        'account type not a known channel — passing through best-effort (concrete mapping deferred to decision #1)',
      );
    }

    // RECONCILE: registry wins for brand + identifier when it claims this key;
    // otherwise accounts.yaml drives and brand defaults via the schema thunk.
    const regAccount = registryByKey.get(key);
    const accountBrand = regAccount?.brand ?? defaultBrand();
    const yamlIdentifierSource = def.phone_number_id ?? def.handle ?? def.address;
    const identifier = regAccount
      ? resolveIdentifier(regAccount.identifier, key, 'identifier')
      : resolveIdentifier(yamlIdentifierSource, key, 'identifier');
    const displayName = resolveIdentifier(
      def.handle ?? def.address ?? def.phone_number_id,
      key,
      'display_name',
    );

    const update = {
      account_key: key,
      // Registry-authoritative brand only when matched; otherwise omit so the
      // Account.brand thunk default fires on create / existing value is kept on update.
      brand: accountBrand,
      channel,
      persona: def.persona,
      identifier,
      display_name: displayName,
      roles: def.role ?? [],
      daily_cap: def.daily_cap ?? def.daily_cap_dm ?? 0,
      daily_cap_dm: def.daily_cap_dm,
      daily_cap_comments: def.daily_cap_comments,
      working_hours: def.working_hours
        ? {
            start: def.working_hours.start,
            end: def.working_hours.end,
            tz: def.working_hours.tz,
          }
        : undefined,
      sequence_timing_days: def.sequence_timing_days ?? [],
      warmup_curve: def.warmup_curve,
    };

    // Warn here so a misconfigured account is visible immediately at startup.
    if (update.daily_cap === 0) {
      log.warn(
        { account_key: key, channel },
        'account daily_cap resolved to 0 — this account is BLOCKED from DM sends. Set daily_cap or daily_cap_dm in accounts.yaml if DM sending is intended.',
      );
    }

    const existing = await Account.findOne(withBrand(accountBrand, { account_key: key }));
    if (existing) {
      await Account.updateOne(withBrand(accountBrand, { _id: existing._id }), { $set: update });
      updated++;
    } else {
      await Account.create({
        ...update,
        status: def.warmup_curve ? 'warming_up' : 'active',
        warming_started_at: def.warmup_curve ? new Date() : undefined,
        current_daily_count: 0,
        current_daily_reset_at: new Date(),
        total_sent_lifetime: 0,
      });
      created++;
    }
  }

  log.info({ created, updated, total: created + updated }, 'Accounts synced from YAML');
  return { created, updated };
}

/**
 * Resolve an identifier / display-name source to a concrete, persistable string.
 *
 * Interpolates `${ENV_VAR}` via the shared `interpolateEnvVars` (the
 * `account-selector.ts:81` bug: the literal `"${WHATSAPP_OFFICIAL_PHONE_NUMBER_ID}"`
 * used to persist verbatim and could never match a real inbound). The invariant:
 * NO literal `${...}` ever lands on the Account. When a referenced var is UNSET we
 * REPORT it (var name + account_key + field) and fall back to the `account_key` as
 * a NON-ROUTING placeholder — the account is still created (back-compat for local,
 * where the WhatsApp phone-id vars are intentionally unset) but the placeholder
 * can't match a real inbound and the registry reverse index excludes it. An absent
 * source (no phone_number_id/handle/address at all) also falls back to the key.
 * In prod/staging the real vars are set, so the real identifier persists — the fix.
 */
function resolveIdentifier(
  raw: string | undefined,
  key: string,
  field: 'identifier' | 'display_name',
): string {
  if (raw === undefined) return key;
  const { value, missing } = interpolateEnvVars(raw);
  if (missing.length > 0) {
    log.warn(
      { account_key: key, field, missing },
      `account ${field} references unset env var(s) [${missing.join(', ')}] — using account_key '${key}' as a non-routing placeholder (cannot match a real inbound; excluded from the registry reverse index). Set the var(s) for real routing.`,
    );
    return key;
  }
  // The config loader now interpolates every `${VAR}` at load time, so an unset var
  // reaches us as an empty string (not a literal `${...}` with `missing` populated).
  // Treat an empty/whitespace-only source identically to the unset-var case above:
  // fall back to the account_key as a non-routing placeholder rather than persisting
  // an empty string, which would fail Account's `required` validators.
  if (value.trim() === '') {
    log.warn(
      { account_key: key, field },
      `account ${field} interpolated to an empty string (referenced env var is unset) — using account_key '${key}' as a non-routing placeholder (cannot match a real inbound; excluded from the registry reverse index). Set the var(s) for real routing.`,
    );
    return key;
  }
  return value;
}

/** YAML `type` values that map to a canonical channel. Used only to decide
 *  whether to emit the best-effort pass-through info log — mapChannel itself
 *  is the source of truth for the mapping. */
const KNOWN_ACCOUNT_TYPES = new Set<string>(['whatsapp_cloud_api', 'instagram', 'email']);

/**
 * Map a YAML account `type` to a canonical channel.
 *
 * an unrecognized type is no longer dropped — it's returned
 * as-is (best-effort pass-through) so syncAccountsFromYaml still creates the
 * account. The three known mappings are unchanged. Return type is ChannelKind
 * (= `string` now), so the raw pass-through compiles. Concrete posting→outbound
 * mapping for non-channel account types is deferred to decision #1.
 */
function mapChannel(t: YamlAccountDef['type']): ChannelKind {
  if (t === 'whatsapp_cloud_api') return 'whatsapp';
  if (t === 'instagram') return 'instagram';
  if (t === 'email') return 'email';
  return t;
}

// ============================================================
// Selection
// ============================================================
export interface SelectAccountOptions {
  lead_id: string | Types.ObjectId;
  channel: ChannelKind;
  /** Persona hint — used to prefer founder vs team vs specialist personas */
  persona_hint?: 'brand_team' | 'founder_personal' | 'product_specialist';
  /** Role hint to match against account.roles, e.g. 'tier_a_outbound', 'founder_touch' */
  role_hint?: string;
  /** If true, attempt to honor sticky_account; if the sticky is unusable, fall back to fresh select */
  honor_sticky?: boolean;
  /** Brand of the lead/receiving account. When set,
   *  the candidate query is brand-scoped (so a brand-A lead can only bind a
   *  brand-A account) AND a sticky account whose brand ≠ this brand is
   *  treated as unusable (fall through to a fresh brand-scoped pick). When OMITTED
   *  (e.g. the proactive outbound/touch-runner callers, out of scope this phase)
   *  selection is brand-agnostic exactly as before — single-brand byte-identical,
   *  since defaultBrand() scopes to the only brand present. */
  brand?: string;
}

export interface SelectionResult {
  account: AccountHydrated;
  was_sticky: boolean;
  capacity_remaining: number;
}

export async function selectAccount(opts: SelectAccountOptions): Promise<SelectionResult | null> {
  const honorSticky = opts.honor_sticky !== false; // default true
  const leadId = typeof opts.lead_id === 'string' ? new Types.ObjectId(opts.lead_id) : opts.lead_id;
  const brand = opts.brand ?? defaultBrand();

  // 1. Honor existing sticky_account if usable. A sticky whose brand ≠ the
  //    requested brand is treated as UNUSABLE — a Globex lead must never
  //    keep an Acme sticky — so we fall through to a fresh brand-scoped pick.
  if (honorSticky) {
    const lead = await Lead.findOne(withBrand(brand, { _id: leadId }));
    if (lead?.sticky_account) {
      const sticky = await Account.findOne(withBrand(brand, { _id: lead.sticky_account }));
      if (sticky && isAccountUsable(sticky, opts.channel) && accountMatchesBrand(sticky, brand)) {
        log.debug({ lead_id: String(leadId), account: sticky.account_key }, 'Using sticky account');
        return {
          account: sticky,
          was_sticky: true,
          capacity_remaining: capacityRemaining(sticky),
        };
      }
      log.info(
        { lead_id: String(leadId), sticky: String(lead.sticky_account) },
        'Sticky account unusable — selecting fresh'
      );
    }
  }

  // 2. Filter candidates. Brand-scoped when a brand is supplied — uses the
  //    brand-fronted {brand,channel,status,persona} selection index (account.ts).
  const baseFilter: Record<string, unknown> = {
    channel: opts.channel,
    status: { $in: ['active', 'warming_up'] },
  };
  const candidates = await Account.find(withBrand(brand, baseFilter));
  if (candidates.length === 0) {
    log.warn({ channel: opts.channel }, 'No active accounts for channel');
    return null;
  }

  // Apply working-hours + capacity filter
  const withinHours = candidates.filter((a) => isWithinWorkingHours(a));
  if (withinHours.length === 0) {
    log.warn({ channel: opts.channel }, 'No accounts within working hours right now');
    return null;
  }

  let filtered = withinHours.filter((a) => capacityRemaining(a) > 0);
  if (filtered.length === 0) {
    log.warn({ channel: opts.channel }, 'All in-hours accounts at daily cap');
    return null;
  }

  // 3. Optional persona/role filtering — fall back to all-with-capacity if filter empties
  if (opts.persona_hint) {
    const personaMatched = filtered.filter((a) => a.persona === opts.persona_hint);
    if (personaMatched.length > 0) filtered = personaMatched;
  }
  if (opts.role_hint) {
    const roleMatched = filtered.filter((a) => a.roles.includes(opts.role_hint as string));
    if (roleMatched.length > 0) filtered = roleMatched;
  }

  // 4. Score and pick
  const seed = hashSeed(String(leadId));
  const scored = filtered
    .map((a) => ({ account: a, score: scoreAccount(a, seed) }))
    .sort((x, y) => y.score - x.score);

  const chosen = scored[0]!.account;
  log.info(
    {
      lead_id: String(leadId),
      chosen: chosen.account_key,
      candidates_considered: filtered.length,
      score: scored[0]!.score.toFixed(3),
    },
    'Account selected'
  );

  // 5. Persist sticky on lead
  await Lead.updateOne(withBrand(brand, { _id: leadId }), { $set: { sticky_account: chosen._id } });

  return { account: chosen, was_sticky: false, capacity_remaining: capacityRemaining(chosen) };
}

/**
 * Atomically increment the daily counter + lifetime total on actual send.
 * Resets the counter if `current_daily_reset_at` is before today's IST midnight.
 * Returns true on success, false if cap exceeded (race condition guard).
 *
 * Uses a two-step approach:
 *   1. findById().lean() to compute effectiveDailyCap (requires warmup-curve JS logic)
 *   2. Single aggregation-pipeline findOneAndUpdate that handles lazy reset + cap check atomically
 *
 * The cap read in step 1 is safe: daily_cap only changes on syncAccountsFromYaml (startup),
 * never under concurrent dispatch pressure.
 */
export interface SendCounterReservation {
  account_id: Types.ObjectId;
  brand: string;
  /** Exact counter generation created/used by the reservation. */
  reset_at: Date;
  /** Per-channel day/week slots consumed alongside the account counter
   *  (`outreach.channel_caps`). Empty when the channel is uncapped. Callers
   *  MUST release via `releaseSendCounter()` rather than `decrementSendCounter()`
   *  so these are refunded too. */
  channel_slots: ChannelSlot[];
}

export interface ReserveSendCounterOptions {
  brand?: string;
  channel?: ChannelKind;
  /**
   * True when this send is COLD/PROACTIVE outbound — a sequence touch or an
   * outbound dial we initiated. Only these consume `outreach.channel_caps`.
   *
   * Replies, booking confirmations, payment links, proposals and demo reminders
   * pass false (the default) and are NOT charged against the channel cap. That
   * asymmetry is the whole point: the channel cap exists to bound *unsolicited*
   * volume, and a reply to someone who messaged us is the safest message on any
   * platform — on WhatsApp it is literally the customer-service window. Charging
   * replies would mean two cold templates could exhaust `whatsapp.daily: 2` and
   * then leave every inbound reply unanswered for the rest of the day, killing
   * conversations inside their 24h window. Uncounted traffic is still bounded by
   * the per-account cap and the env-global `daily_send_cap`.
   */
  cold_outbound?: boolean;
}

/**
 * Reserve one send slot and return the exact daily-counter generation that was
 * consumed. Callers must pass that generation back when compensating a failed
 * send, so a failure straddling IST midnight can never decrement the new day's
 * legitimate traffic.
 */
export async function reserveSendCounter(
  account_id: Types.ObjectId | string,
  opts?: ReserveSendCounterOptions,
): Promise<SendCounterReservation | null> {
  const accountId = typeof account_id === 'string' ? new Types.ObjectId(account_id) : account_id;
  const brand = opts?.brand ?? defaultBrand();

  const account = await Account.findOne(withBrand(brand, { _id: accountId })).lean();
  if (!account) return null;

  // Final admission is independent of the earlier selector. Account status,
  // brand, channel, and working-hours can all change while a draft waits for
  // approval or in a BullMQ backlog; fail closed at the mutating CAS.
  if (account.status !== 'active' && account.status !== 'warming_up') return null;
  const reservationChannel =
    opts?.channel === 'sms' && account.channel === 'voice' ? 'voice' : opts?.channel;
  if (reservationChannel !== undefined && account.channel !== reservationChannel) return null;
  if (!isWithinWorkingHours(account as unknown as AccountHydrated)) return null;

  const cap = effectiveDailyCap(account as unknown as AccountHydrated);
  const todayMidnightIst = startOfDayIST();
  const now = new Date();

  const resetCond = { $lt: ['$current_daily_reset_at', todayMidnightIst] };
  const pipelineUpdate = [
    {
      $set: {
        current_daily_count: {
          $cond: { if: resetCond, then: 1, else: { $add: ['$current_daily_count', 1] } },
        },
        current_daily_reset_at: {
          $cond: { if: resetCond, then: todayMidnightIst, else: '$current_daily_reset_at' },
        },
        total_sent_lifetime: { $add: ['$total_sent_lifetime', 1] },
        last_used_at: now,
      },
    },
  ];

  if (cap === 0) {
    // Cap of 0 means no DM sends configured (comments-only account or
    // misconfigured YAML). Block unconditionally — no increment.
    return null;
  }

  // cap > 0: only update if stale day (reset makes space) OR still under cap
  const result = await Account.findOneAndUpdate(
    {
      _id: accountId,
      brand,
      channel: reservationChannel ?? account.channel,
      status: { $in: ['active', 'warming_up'] },
      $or: [
        { current_daily_reset_at: { $lt: todayMidnightIst } },
        { current_daily_reset_at: { $gte: todayMidnightIst }, current_daily_count: { $lt: cap } },
      ],
    },
    pipelineUpdate,
    { returnDocument: 'after', updatePipeline: true },
  );

  if (result === null) {
    log.warn(
      { account_key: account.account_key, current: account.current_daily_count, cap },
      'Cap exceeded — counter increment refused',
    );
    return null;
  }

  const resetAt = new Date(result.current_daily_reset_at ?? todayMidnightIst);

  // Per-CHANNEL ceiling (outreach.channel_caps) — the platform-level cap the
  // account cap cannot express, since N accounts on one channel each permit
  // their own daily_cap. Charged against the REQUESTED channel, not the
  // account's: an SMS rides the voice account but must count as sms.
  // No-op (zero DB work) when the channel is uncapped, which is every channel
  // until an operator sets one — so this is inert by default.
  //
  // Cold/proactive sends only — see ReserveSendCounterOptions.cold_outbound for
  // why replies and transactional sends are exempt.
  const capChannel = (opts?.channel ?? account.channel) as ChannelKind;
  if (opts?.cold_outbound !== true) {
    return { account_id: accountId, brand, reset_at: resetAt, channel_slots: [] };
  }
  let slots: Awaited<ReturnType<typeof reserveChannelSlots>>;
  try {
    slots = await reserveChannelSlots(brand, capChannel);
  } catch (err) {
    // A Mongo blip here would otherwise strand the account slot we just took:
    // the caller never receives a reservation, so its own rollback path has
    // nothing to release and the account silently loses a send from its daily
    // allowance. Refund, then rethrow so BullMQ retries with backoff.
    await decrementSendCounter(accountId, resetAt, brand).catch(() => {});
    log.error(
      { account_key: account.account_key, channel: capChannel, err: (err as Error).message },
      'Channel-cap reservation threw — account counter refunded, rethrowing for retry',
    );
    throw err;
  }
  if (!slots.ok) {
    // The account counter is already consumed; give it back so a channel-cap
    // denial doesn't silently burn this account's daily allowance.
    await decrementSendCounter(accountId, resetAt, brand);
    log.warn(
      { account_key: account.account_key, channel: capChannel, scope: slots.scope, cap: slots.cap },
      'Channel cap reached — send refused (account counter rolled back)',
    );
    return null;
  }

  return {
    account_id: accountId,
    brand,
    reset_at: resetAt,
    channel_slots: slots.slots,
  };
}

/**
 * Release EVERYTHING a reservation consumed — the account daily counter and
 * any per-channel day/week slots — on the failure path.
 *
 * This is the correct counterpart to `reserveSendCounter()`. `decrementSendCounter()`
 * still exists for the account counter alone, but a caller holding a
 * SendCounterReservation should always use this: calling the former leaks the
 * channel slot, which then throttles real sends for the rest of the day/week.
 */
export async function releaseSendCounter(reservation: SendCounterReservation): Promise<void> {
  await decrementSendCounter(reservation.account_id, reservation.reset_at, reservation.brand);
  await releaseChannelSlots(reservation.channel_slots);
}

/** Back-compatible boolean API for commands/tests that only need admission. */
export async function incrementSendCounter(account_id: Types.ObjectId | string): Promise<boolean> {
  return (await reserveSendCounter(account_id)) !== null;
}

/**
 * Compensate for a failed send by rolling back the daily counter.
 * Only call on the failure path after incrementSendCounter returned true.
 * Uses $max to floor at 0 — safe against concurrent writes.
 *
 * IST-reset-aware: only decrements when current_daily_reset_at belongs to the
 * current IST day. If reset_at is from a prior day, the paired increment fired
 * on a stale counter; the next increment's lazy reset handles today's count
 * correctly and a decrement here would undercount today's sends.
 */
export async function decrementSendCounter(
  account_id: Types.ObjectId | string,
  expectedResetAt?: Date,
  brand: string = defaultBrand(),
): Promise<void> {
  const accountId = typeof account_id === 'string' ? new Types.ObjectId(account_id) : account_id;
  const todayMidnightIst = startOfDayIST();
  await Account.findOneAndUpdate(
    withBrand(brand, {
      _id: accountId,
      ...(expectedResetAt
        ? { current_daily_reset_at: expectedResetAt }
        : { current_daily_reset_at: { $gte: todayMidnightIst } }),
    }),
    [
      {
        $set: {
          current_daily_count: { $max: [0, { $subtract: ['$current_daily_count', 1] }] },
          total_sent_lifetime: { $max: [0, { $subtract: ['$total_sent_lifetime', 1] }] },
        },
      },
    ],
    { updatePipeline: true },
  );
}

// ============================================================
// Startup warming graduation
// ============================================================
/**
 * Find accounts that have been in `warming_up` status for ≥28 days
 * (full warmup curve completed) and transition them to `active`.
 * Returns the list of graduated account_keys for caller to log/notify.
 */
export async function graduateOverdueWarmingAccounts(): Promise<{ graduated: string[] }> {
  const cutoff = new Date(Date.now() - 28 * 24 * 3600 * 1000);
  const ready = await Account.find({
    brand: { $exists: true },
    status: 'warming_up',
    warming_started_at: { $lt: cutoff, $ne: null },
  });

  const graduated: string[] = [];
  for (const acct of ready) {
    acct.status = 'active';
    await acct.save();
    graduated.push(acct.account_key);
    log.info({ account_key: acct.account_key, warming_started: acct.warming_started_at }, 'Account graduated from warming');
  }

  return { graduated };
}

// ============================================================
// Helpers
// ============================================================
function isAccountUsable(a: AccountHydrated, channel: ChannelKind): boolean {
  if (a.channel !== channel) return false;
  if (a.status !== 'active' && a.status !== 'warming_up') return false;
  if (!isWithinWorkingHours(a)) return false;
  return capacityRemaining(a) > 0;
}

/**
 * Whether an account belongs to the requested brand.
 * When `brand` is omitted the check is a no-op (brand-agnostic selection, the
 * earlier behaviour). The account's brand is its persisted value, falling
 * back to `defaultBrand()` defensively (the schema thunk always sets it, but a
 * pre-O2 row could be unset). Used to reject a wrong-brand sticky so a brand-A
 * lead never keeps a brand-B account.
 */
function accountMatchesBrand(a: AccountHydrated, brand?: string): boolean {
  if (brand === undefined) return true;
  return ((a.brand as string | undefined) ?? defaultBrand()) === brand;
}

/**
 * Effective daily cap honoring warmup curve AND the env-level hard send cap.
 *
 *   warming_up + curve set → use curve[current_week]
 *   active OR no curve     → use daily_cap
 *
 * After week 4+ a warming account stays at week_4_plus value;
 * caller may transition status to 'active' separately.
 *
 * the env-level `agent.daily_send_cap` (canary = 5) is applied on the STRICT
 * side (Math.min) as documented on the config field. Because incrementSendCounter()
 * reads its cap from HERE, the env cap is enforced in exactly ONE place — no
 * reproduction of the atomic counter logic. Unset (local) → no-op.
 */
function effectiveDailyCap(a: AccountHydrated): number {
  const base = baseDailyCap(a);
  const hardCap = config().agent.daily_send_cap;
  return typeof hardCap === 'number' ? Math.min(base, hardCap) : base;
}

/** Per-account cap honoring the warmup curve, BEFORE the env-level hard cap. */
function baseDailyCap(a: AccountHydrated): number {
  if (a.status === 'warming_up' && a.warmup_curve && a.warming_started_at) {
    const weeksSince = Math.floor(
      (Date.now() - a.warming_started_at.getTime()) / (7 * 24 * 3600 * 1000),
    );
    const c = a.warmup_curve as { week_1?: number; week_2?: number; week_3?: number; week_4_plus?: number };
    if (weeksSince < 1) return c.week_1 ?? a.daily_cap;
    if (weeksSince < 2) return c.week_2 ?? a.daily_cap;
    if (weeksSince < 3) return c.week_3 ?? a.daily_cap;
    return c.week_4_plus ?? a.daily_cap;
  }
  return a.daily_cap ?? a.daily_cap_dm ?? 0;
}

function capacityRemaining(a: AccountHydrated): number {
  const cap = effectiveDailyCap(a);
  // cap=0 means no DM sends configured — zero capacity (blocked).
  // Remove the old `return 999` shortcut that treated 0 as unlimited.
  // Lazy reset: if counter is stale, treat as 0 used
  const today = startOfDayIST();
  if (!a.current_daily_reset_at || a.current_daily_reset_at < today) {
    return cap; // cap=0 → 0 remaining; cap>0 → full cap available after reset
  }
  return Math.max(0, cap - (a.current_daily_count ?? 0));
}

/**
 * Pure window check — exported for tests only.
 * start/end are "HH:MM" strings; nowMin is minutes-since-midnight (0–1439).
 * End is exclusive: a window 09:00–18:00 excludes exactly 18:00.
 */
export function _checkWorkingHoursWindow(start: string, end: string, nowMin: number): boolean {
  const [sH, sM] = parseHHMM(start);
  const [eH, eM] = parseHHMM(end);
  const startMin = sH * 60 + sM;
  const endMin = eH * 60 + eM;
  if (startMin <= endMin) {
    // Normal window: start=09:00, end=18:00
    return nowMin >= startMin && nowMin < endMin;  // ← exclusive end
  }
  // Midnight-crossing: start=22:00, end=06:00
  return nowMin >= startMin || nowMin < endMin;    // ← exclusive end
}

/**
 * Whether the current time is within the account's configured working hours.
 * No working_hours config → always allowed (true).
 * Handles midnight-crossing windows (e.g. 22:00–06:00).
 */
function isWithinWorkingHours(a: AccountHydrated): boolean {
  return isWithinCallWindow(a.working_hours);
}

/** A working-hours-bearing config, decoupled from the Account model so the voice
 *  compliance gate can reuse the SAME window logic without importing
 *  the full hydrated Account type. */
export type WorkingHoursLike =
  | { start?: string | null; end?: string | null; tz?: string | null }
  | null
  | undefined;

/**
 * Whether the current wall-clock time falls inside a `working_hours` window.
 * Exported so voice's pre-dial call-time-window gate honors the voice
 * account's working_hours via the EXACT same tz + `_checkWorkingHoursWindow` math
 * account selection uses — no parallel call-window implementation. An unset/partial
 * window means "no restriction" → always allowed (true); a tz that fails to resolve
 * is treated as out-of-hours (false), never as host-local (a UTC server would shift IST).
 */
export function isWithinCallWindow(wh: WorkingHoursLike): boolean {
  if (!wh?.start || !wh?.end) return true;
  const tz = wh.tz || 'Asia/Kolkata';
  const { hour, minute } = nowInTz(tz);
  if (hour < 0) return false; // tz resolution failed entirely — treat as out-of-hours
  const nowMin = hour * 60 + minute;
  return _checkWorkingHoursWindow(wh.start, wh.end, nowMin);
}

function nowInTz(tz: string): { hour: number; minute: number } {
  function parseFromTz(tzStr: string): { hour: number; minute: number } | null {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        hour12: false,
        hour: 'numeric',
        minute: 'numeric',
        timeZone: tzStr,
      }).formatToParts(new Date());
      let h = 0;
      let m = 0;
      for (const p of parts) {
        if (p.type === 'hour') h = parseInt(p.value, 10);
        if (p.type === 'minute') m = parseInt(p.value, 10);
      }
      return { hour: h, minute: m };
    } catch {
      return null;
    }
  }

  const primary = parseFromTz(tz);
  if (primary) return primary;

  // Invalid tz — fall back to Asia/Kolkata rather than host-local time.
  // Host-local on a UTC server would shift the IST window by −5h30m.
  log.warn({ tz }, 'Invalid working_hours tz — falling back to Asia/Kolkata');
  const fallback = parseFromTz('Asia/Kolkata');
  if (fallback) return fallback;

  // 'Asia/Kolkata' failed (should never happen in a standards-compliant runtime).
  // Return a sentinel that isWithinWorkingHours explicitly treats as out-of-hours.
  return { hour: -1, minute: -1 };
}

function parseHHMM(s: string): [number, number] {
  const [h, m] = s.split(':');
  return [parseInt(h ?? '0', 10), parseInt(m ?? '0', 10)];
}

function scoreAccount(a: AccountHydrated, leadSeed: number): number {
  // Higher score = better choice.
  // Components:
  //   - capacity utilization: 1 - (used/cap), heavily preferred so least-used accounts win
  //   - deterministic tiebreaker from lead seed
  const cap = effectiveDailyCap(a);
  const capacityScore = cap > 0 ? 1 - (a.current_daily_count ?? 0) / cap : 0.5;
  const tiebreaker = (hashStr(a.account_key + ':' + leadSeed) % 1000) / 1000;
  return capacityScore * 1.0 + tiebreaker * 0.01;
}

function hashSeed(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function hashStr(s: string): number {
  return hashSeed(s);
}

// startOfDayIST now lives in src/utils/ist-time.ts (shared with channel-caps.ts
// and the discovery intake-cap check, which each used to carry their own copy).
