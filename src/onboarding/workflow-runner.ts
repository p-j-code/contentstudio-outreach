/**
 * Onboarding milestone engine: due dates, dispatch and
 * tier overrides.
 *
 * Four parts:
 *
 *   1. Pure config parsing + due-date computation (getDefaultMilestones,
 *      computeDueMilestones). Loads config/onboarding/workflow.yaml's
 *      default_milestones (mirrors kb-matcher.ts's direct-YAML-read convention —
 *      this config isn't part of the config().agent.* cascade) and, given a
 *      lead's won_at + its Lead.onboarding.milestones_sent ledger + a reference
 *      `now`, returns which milestones are newly due and not yet sent. Does NOT
 *      apply tier_overrides — every lead is treated as default/Growth tier
 *      until a later phase reads config/onboarding/workflow.yaml's
 *      tier_overrides section.
 *
 *   2. runOnboardingKickoff — the actual won -> onboarding_kickoff transition
 *      analytics.ts's 'onboarding_kickoff' case delegates to (mirroring how
 *      that same file's 'no_show_detection_sweep' case delegates to
 *      no-show-detector.ts's runNoShowSweep). THE single won -> onboarding_kickoff
 *      pipeline_stage write site: an atomic CAS (findOneAndUpdate with a
 *      `pipeline_stage: 'won'` guard in the FILTER, mirroring won-reconciliation.ts's
 *      advanceLeadToWon / negotiation-tracker.ts's advanceLeadToVerbalYes exactly)
 *      that only ever fires once per lead — a replayed job (or a lead that has
 *      already progressed past onboarding_kickoff) finds the filter doesn't match
 *      and no-ops before touching anything else, so day_0_welcome can never be
 *      double-dispatched via this path either.
 *
 * day_0_welcome is evaluated AS OF its own due_at (wonAt + its configured
 * offset), not real wall-clock "now" — there is no delayed-job scheduler for
 * that one milestone, so this is the narrowest correct thing it could
 * do: fire the exact milestone that defines "kickoff" using the SAME pure
 * due-date engine every other milestone uses, satisfying the "kickoff within
 * 24h of won" requirement without inventing a scheduling mechanism it didn't need yet.
 *
 *   3. sweepOnboardingMilestones — the daily cron body that
 *      carries every OTHER default_milestones entry for every
 *      onboarding_kickoff+ customer. Reuses computeDueMilestones() and
 *      draftMilestoneMessage() unchanged. Also owns the ONE
 *      onboarding_kickoff -> onboarding_in_progress pipeline_stage write site
 *      (advanceLeadToOnboardingInProgress): a lead is bumped the first sweep
 *      pass that finds it still in onboarding_kickoff. 'review'-approval
 *      milestones are hardcoded review-gated like day_0_welcome; 'auto'
 *      milestones start pre-approved and are dispatched through the SAME
 *      executeDispatch() -> guardSend() chain every other outbound send uses
 *      (mirrors demo-reminder-runner.ts's fireDemoReminder) — dry-run/
 *      shadow/whitelist still gate an 'auto' milestone exactly like any other
 *      auto-sent touch; 'auto' here only skips the Telegram tap-approve step,
 *      never the safety floor.
 *
 *   4. resolveMilestonesForLead / tierForcesReviewOnly — layers
 *      config/onboarding/workflow.yaml's tier_overrides on top of the
 *      default_milestones list BEFORE it reaches computeDueMilestones(), so
 *      every downstream consumer (processDueMilestonesForLead today; any future
 *      caller) gets the tier-correct milestone set for free. Starter drops
 *      quarterly_review_meeting (by action name) and reduces its "check-in"
 *      milestones (kickoff_call/data_migration_setup/first_training/
 *      day_14_check/one_month_review/quarterly_prep — the mid-onboarding
 *      cadence between day_0_welcome and the recurring/renewal tail) to
 *      exactly the day_1/day_14/day_60 subset (kickoff_call/day_14_check/
 *      quarterly_prep, matched by each milestone's own opening day), then caps
 *      total meeting-bearing minutes — using a small additive
 *      MEETING_TYPE_MINUTES hint since no per-milestone duration field exists
 *      in config; only kickoff_call survives with a meeting_type after
 *      reduction, so the real Starter config lands at 45/60 minutes, but the
 *      cap itself is enforced generically (drops any further meeting-bearing
 *      milestone once the running total would exceed the tier's
 *      max_meeting_minutes_total, in day order). Growth (or no tier at all)
 *      hits `use_default: true` / no matching override key and returns the
 *      base list completely unchanged — byte-for-byte identical to.
 *      Scale/Enterprise append add_milestones (quarterly_chai_camera's
 *      `recurring: quarterly` cadence required extending computeRecurringDue()
 *      below, which previously only understood 'monthly'); a milestone's
 *      `condition` (only customer_in_pune_areas exists today, checked via
 *      Lead.geo.city) is evaluated here too — an unrecognized condition fails
 *      CLOSED (excluded) rather than open. tierForcesReviewOnly() (Enterprise's
 *      assigned_to_founder_only) is read separately by processDueMilestonesForLead
 *      to force approval:'review' on every dispatched Message for that lead
 *      regardless of the milestone's own approval field — "agent assists Alex,
 *      doesn't lead" — which also means an Enterprise 'auto' milestone never
 *      reaches executeDispatch().
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Types, type HydratedDocument } from 'mongoose';
import { parse as parseYaml } from 'yaml';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { isPhoneSuppressed } from '../db/models/phone-suppression.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { selectAccount } from '../engagement/account-selector.js';
import { guardedEmailRecipient } from '../engagement/email-suppression.js';
import { resolveConversationId } from '../outreach/demo-reminder-runner.js';
import { getIntent } from '../conversation/kb-matcher.js';
import { aiClient } from '../conversation/ai-client.js';

const log = createLogger('onboarding:workflow-runner');

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_CONFIG_PATH = join(__dirname, '..', '..', 'config', 'onboarding', 'workflow.yaml');

type LeadHydrated = HydratedDocument<LeadDoc>;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

// ============================================================
// Config shape + parsing
// ============================================================

export interface OnboardingMilestoneConfig {
  id: string;
  /** Day-based milestone: fires at wonAt + day (+ offset). */
  day?: number;
  /** day_range-based milestone: window opens at wonAt + day_range[0] days. */
  day_range?: [number, number];
  offset_unit?: 'hours' | 'days';
  offset?: number;
  /** Recurring milestone. Only 'monthly' is evaluated this phase (the only
   *  cadence default_milestones actually uses — monthly_usage_report). */
  recurring?: string;
  day_of_month?: number;
  action: string;
  approval: 'auto' | 'review';
  kb_intent?: string;
  meeting_type?: string;
  content_focus?: string;
  includes?: string[];
  escalate_if?: string[];
  /** Gates an add_milestones entry on a named, hand-coded predicate — see
   *  MILESTONE_CONDITIONS. Only set on tier_overrides add_milestones entries
   *  today (e.g. Scale's quarterly_chai_camera / customer_in_pune_areas). */
  condition?: string;
}

/** One tier's block under onboarding_workflow.tier_overrides. */
export interface TierOverrideConfig {
  /** Growth: explicitly opts OUT of every override below — the base
   *  default_milestones list passes through unchanged. */
  use_default?: boolean;
  /** e.g. Starter's ['day_1', 'day_14', 'day_60'] — see checkInDayLabel(). */
  reduce_check_ins_to?: string[];
  /** Milestone **action** names (not ids) to drop entirely — matches
   *  config's `skip: [quarterly_review_meeting]`, quarterly_review's action. */
  skip?: string[];
  /** Caps cumulative meeting-bearing minutes across the tier's effective
   *  milestone list — see MEETING_TYPE_MINUTES + applyMeetingMinutesCap(). */
  max_meeting_minutes_total?: number;
  /** Extra milestones appended on top of the (possibly skip/reduce-filtered)
   *  base list — e.g. Scale's dedicated_success_session, Enterprise's
   *  founder_welcome_call. */
  add_milestones?: OnboardingMilestoneConfig[];
  /** Enterprise: every dispatched Message for this lead is forced approval:
   *  'review' regardless of the milestone's own `approval` field — read via
   *  tierForcesReviewOnly(), not applied inside resolveMilestonesForLead()
   *  itself (it doesn't change WHICH milestones fire, only how they dispatch). */
  assigned_to_founder_only?: boolean;
}

interface OnboardingWorkflowFile {
  onboarding_workflow?: {
    default_milestones?: OnboardingMilestoneConfig[];
    tier_overrides?: Record<string, TierOverrideConfig>;
  };
}

let cachedMilestones: OnboardingMilestoneConfig[] | null = null;
let cachedTierOverrides: Record<string, TierOverrideConfig> | null = null;

/**
 * Loads config/onboarding/workflow.yaml's default_milestones. Cached after the
 * first successful read (the file doesn't change at runtime); pass a
 * `configPath` override to bypass the cache (tests only).
 */
export function getDefaultMilestones(configPath?: string): OnboardingMilestoneConfig[] {
  if (!configPath && cachedMilestones) return cachedMilestones;
  const path = configPath ?? WORKFLOW_CONFIG_PATH;
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = parseYaml(raw) as OnboardingWorkflowFile;
    const milestones = parsed.onboarding_workflow?.default_milestones ?? [];
    if (!configPath) cachedMilestones = milestones;
    return milestones;
  } catch (err) {
    log.error({ err: (err as Error).message, path }, 'Failed to load onboarding workflow config');
    return [];
  }
}

/**
 * Loads config/onboarding/workflow.yaml's tier_overrides.
 * Cached the same way getDefaultMilestones() is; pass `configPath` to bypass
 * the cache (tests only).
 */
export function getTierOverrides(configPath?: string): Record<string, TierOverrideConfig> {
  if (!configPath && cachedTierOverrides) return cachedTierOverrides;
  const path = configPath ?? WORKFLOW_CONFIG_PATH;
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = parseYaml(raw) as OnboardingWorkflowFile;
    const overrides = parsed.onboarding_workflow?.tier_overrides ?? {};
    if (!configPath) cachedTierOverrides = overrides;
    return overrides;
  } catch (err) {
    log.error({ err: (err as Error).message, path }, 'Failed to load onboarding tier_overrides config');
    return {};
  }
}

// ============================================================
// Due-date computation — pure, no I/O.
// ============================================================

export interface MilestoneSentRecord {
  id: string;
  sent_at: Date;
}

export interface DueMilestone {
  id: string;
  action: string;
  approval: 'auto' | 'review';
  kb_intent?: string;
  due_at: Date;
}

function offsetMs(m: OnboardingMilestoneConfig): number {
  if (!m.offset) return 0;
  return m.offset_unit === 'days' ? m.offset * MS_PER_DAY : m.offset * MS_PER_HOUR;
}

/** due_at for a non-recurring (day or day_range) milestone. Null for a
 *  malformed def (neither day nor day_range set) — skipped defensively. */
export function milestoneDueAt(m: OnboardingMilestoneConfig, wonAt: Date): Date | null {
  if (typeof m.day === 'number') {
    return new Date(wonAt.getTime() + m.day * MS_PER_DAY + offsetMs(m));
  }
  if (m.day_range) {
    return new Date(wonAt.getTime() + m.day_range[0] * MS_PER_DAY);
  }
  return null;
}

/** Calendar period key a Date falls into for a given cadence — used to dedupe
 *  recurring-milestone sends against Lead.onboarding.milestones_sent. Monthly =
 *  UTC year-month; quarterly = UTC year-quarter (distinct key space so a
 *  quarterly milestone's dedup never collides with a monthly one sharing the
 *  same id namespace). */
function periodKey(d: Date, cadence: 'monthly' | 'quarterly'): string {
  if (cadence === 'quarterly') return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3)}`;
  return `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
}

/** The most recent monthly occurrence (on `dayOfMonth`) at or before `now`. */
function currentMonthlyOccurrence(now: Date, dayOfMonth: number): Date {
  const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), dayOfMonth));
  if (candidate.getTime() <= now.getTime()) return candidate;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, dayOfMonth));
}

/** The most recent quarterly occurrence (on `dayOfMonth` of the first month of
 *  each UTC quarter) at or before `now` — Scale's quarterly_chai_camera is the
 *  only default_milestones/tier_overrides entry using this cadence (
 *  previously unsupported — computeRecurringDue only understood 'monthly'). */
function currentQuarterlyOccurrence(now: Date, dayOfMonth: number): Date {
  const quarterStartMonth = Math.floor(now.getUTCMonth() / 3) * 3;
  const candidate = new Date(Date.UTC(now.getUTCFullYear(), quarterStartMonth, dayOfMonth));
  if (candidate.getTime() <= now.getTime()) return candidate;
  return new Date(Date.UTC(now.getUTCFullYear(), quarterStartMonth - 3, dayOfMonth));
}

function computeRecurringDue(
  m: OnboardingMilestoneConfig,
  wonAt: Date,
  now: Date,
  sentForId: MilestoneSentRecord[],
): DueMilestone | null {
  if (m.recurring !== 'monthly' && m.recurring !== 'quarterly') return null; // only cadences in use
  const cadence = m.recurring;
  const occurrence =
    cadence === 'quarterly'
      ? currentQuarterlyOccurrence(now, m.day_of_month ?? 1)
      : currentMonthlyOccurrence(now, m.day_of_month ?? 1);
  if (occurrence.getTime() < wonAt.getTime()) return null; // predates the customer's onboarding
  const alreadySent = sentForId.some((s) => periodKey(s.sent_at, cadence) === periodKey(occurrence, cadence));
  if (alreadySent) return null;
  return { id: m.id, action: m.action, approval: m.approval, kb_intent: m.kb_intent, due_at: occurrence };
}

/**
 * Given a lead's won_at + its milestones_sent ledger + a reference `now`,
 * returns every default_milestones entry that is due and not yet sent.
 * Non-recurring milestones fire at most once ever (excluded once their id
 * appears anywhere in milestonesSent); the recurring 'monthly' cadence fires
 * once per calendar period (excluded only for periods already recorded).
 */
export function computeDueMilestones(input: {
  wonAt: Date;
  milestonesSent: MilestoneSentRecord[];
  now: Date;
  milestones?: OnboardingMilestoneConfig[];
}): DueMilestone[] {
  const milestones = input.milestones ?? getDefaultMilestones();
  const sentById = new Map<string, MilestoneSentRecord[]>();
  for (const s of input.milestonesSent) {
    const arr = sentById.get(s.id) ?? [];
    arr.push(s);
    sentById.set(s.id, arr);
  }

  const due: DueMilestone[] = [];
  for (const m of milestones) {
    if (m.recurring) {
      const result = computeRecurringDue(m, input.wonAt, input.now, sentById.get(m.id) ?? []);
      if (result) due.push(result);
      continue;
    }
    if (sentById.has(m.id)) continue; // non-recurring: sent once, never again
    const dueAt = milestoneDueAt(m, input.wonAt);
    if (!dueAt) continue;
    if (dueAt.getTime() <= input.now.getTime()) {
      due.push({ id: m.id, action: m.action, approval: m.approval, kb_intent: m.kb_intent, due_at: dueAt });
    }
  }
  return due;
}

/**
 * day_0_welcome specifically, evaluated as of its OWN due_at (wonAt + its
 * configured offset) rather than real "now" — see file header. Returns null if
 * day_0_welcome isn't in default_milestones (defensive) or already sent.
 */
export function computeDay0WelcomeDue(wonAt: Date, milestonesSent: MilestoneSentRecord[]): DueMilestone | null {
  const milestones = getDefaultMilestones();
  const day0 = milestones.find((m) => m.id === 'day_0_welcome');
  if (!day0) return null;
  const evalAt = milestoneDueAt(day0, wonAt) ?? wonAt;
  const due = computeDueMilestones({ wonAt, milestonesSent, now: evalAt, milestones: [day0] });
  return due.find((d) => d.id === 'day_0_welcome') ?? null;
}

// ============================================================
// Tier overrides — layered on top of default_milestones
// BEFORE computeDueMilestones() ever sees the list. day_0_welcome is
// untouched by every tier_overrides entry (Starter/Scale/Enterprise only skip,
// reduce, cap, or add milestones elsewhere in the timeline), so
// runOnboardingKickoff/computeDay0WelcomeDue above deliberately stay tier-
// unaware — only processDueMilestonesForLead (the daily sweep) needs this.
// ============================================================

/** The subset of a Lead resolveMilestonesForLead needs. */
export interface OnboardingLeadLike {
  subscription_tier?: string;
  geo?: { city?: string | null; area?: string | null; state?: string | null } | null;
}

/** No per-milestone duration field exists in config/onboarding/workflow.yaml
 *  (only the `# 45 min` comment next to kickoff_call/first_training's
 *  meeting_type: deep_dive) — this is a minimal additive hint used ONLY to
 *  enforce a tier's max_meeting_minutes_total. A meeting_type absent from this
 *  map (or a milestone with no meeting_type at all) counts as 0 minutes — not
 *  a meeting. */
const MEETING_TYPE_MINUTES: Record<string, number> = {
  deep_dive: 45,
  chai_camera: 90,
  phone_call: 20,
};

function meetingMinutes(m: OnboardingMilestoneConfig): number {
  if (!m.meeting_type) return 0;
  return MEETING_TYPE_MINUTES[m.meeting_type] ?? 0;
}

/** The mid-onboarding "check-in" milestones a tier's reduce_check_ins_to can
 *  thin out — everything between day_0_welcome and the recurring/renewal tail
 *  (monthly_usage_report, renewal_warmup), which no tier_overrides entry
 *  touches. Milestones outside this set are never affected by
 *  reduce_check_ins_to, however short the list. */
const CHECK_IN_MILESTONE_IDS = new Set([
  'kickoff_call',
  'data_migration_setup',
  'first_training',
  'day_14_check',
  'one_month_review',
  'quarterly_prep',
]);

/** reduce_check_ins_to speaks in `day_<N>` labels (Starter's
 *  ['day_1','day_14','day_60']) keyed off each check-in milestone's OWN
 *  opening day (day, or day_range's lower bound) — e.g. kickoff_call's
 *  day_range:[1,3] is 'day_1', day_14_check's day:14 is 'day_14'. */
function checkInDayLabel(m: OnboardingMilestoneConfig): string | null {
  if (typeof m.day === 'number') return `day_${m.day}`;
  if (m.day_range) return `day_${m.day_range[0]}`;
  return null;
}

function applySkip(milestones: OnboardingMilestoneConfig[], skipActions: string[]): OnboardingMilestoneConfig[] {
  const skip = new Set(skipActions);
  return milestones.filter((m) => !skip.has(m.action));
}

function applyReduceCheckIns(
  milestones: OnboardingMilestoneConfig[],
  keepDayLabels: string[],
): OnboardingMilestoneConfig[] {
  const keep = new Set(keepDayLabels);
  return milestones.filter((m) => {
    if (!CHECK_IN_MILESTONE_IDS.has(m.id)) return true; // not a check-in — unaffected
    const label = checkInDayLabel(m);
    return label !== null && keep.has(label);
  });
}

/** Day used to order milestones for meeting-minutes-cap purposes — recurring
 *  milestones (no fixed day) sort last, same relative order as everything
 *  else in default_milestones. */
function milestoneSortDay(m: OnboardingMilestoneConfig): number {
  if (typeof m.day === 'number') return m.day;
  if (m.day_range) return m.day_range[0];
  return Number.MAX_SAFE_INTEGER;
}

/** Drops meeting-bearing milestones (in day order) once their cumulative
 *  minutes would exceed `capMinutes` — a non-meeting milestone is never
 *  dropped by this pass regardless of position. */
function applyMeetingMinutesCap(
  milestones: OnboardingMilestoneConfig[],
  capMinutes: number,
): OnboardingMilestoneConfig[] {
  const ordered = [...milestones].sort((a, b) => milestoneSortDay(a) - milestoneSortDay(b));
  let total = 0;
  const keptIds = new Set<string>();
  for (const m of ordered) {
    const minutes = meetingMinutes(m);
    if (minutes > 0 && total + minutes > capMinutes) continue; // would exceed the cap — drop
    total += minutes;
    keptIds.add(m.id);
  }
  return milestones.filter((m) => keptIds.has(m.id));
}

/** Named predicates an add_milestones `condition` can reference. Only
 *  customer_in_pune_areas exists today (Scale's quarterly_chai_camera) —
 *  a heuristic on Lead.geo.city (no dedicated list of Pune areas
 *  exists elsewhere in the codebase). */
const MILESTONE_CONDITIONS: Record<string, (lead: OnboardingLeadLike) => boolean> = {
  customer_in_pune_areas: (lead) => /pune/i.test(lead.geo?.city ?? ''),
};

/** An unrecognized condition fails CLOSED (excluded) — never dispatch a
 *  milestone whose gate we can't evaluate. */
function applyConditions(
  milestones: OnboardingMilestoneConfig[],
  lead: OnboardingLeadLike,
): OnboardingMilestoneConfig[] {
  return milestones.filter((m) => {
    if (!m.condition) return true;
    const check = MILESTONE_CONDITIONS[m.condition];
    return check ? check(lead) : false;
  });
}

/**
 * The tier-effective milestone list for ONE lead — resolves
 * config/onboarding/workflow.yaml's tier_overrides (skip -> reduce_check_ins_to
 * -> add_milestones -> condition filter -> max_meeting_minutes_total, in that
 * order) against `lead.subscription_tier`. Undefined tier, an override with
 * `use_default: true` (Growth), or a tier name absent from tier_overrides all
 * take the SAME fast path: the base list, unchanged (still condition-filtered,
 * a no-op for every tier that adds no conditional milestones) — byte-for-byte
 * identical to the untiered behavior.
 */
export function resolveMilestonesForLead(
  lead: OnboardingLeadLike,
  opts?: { milestones?: OnboardingMilestoneConfig[]; overrides?: Record<string, TierOverrideConfig> },
): OnboardingMilestoneConfig[] {
  const base = opts?.milestones ?? getDefaultMilestones();
  const overrides = opts?.overrides ?? getTierOverrides();
  const override = lead.subscription_tier ? overrides[lead.subscription_tier] : undefined;

  if (!override || override.use_default) {
    return applyConditions(base, lead);
  }

  let result = base;
  if (override.skip?.length) result = applySkip(result, override.skip);
  if (override.reduce_check_ins_to?.length) result = applyReduceCheckIns(result, override.reduce_check_ins_to);
  if (override.add_milestones?.length) result = [...result, ...override.add_milestones];
  result = applyConditions(result, lead);
  if (typeof override.max_meeting_minutes_total === 'number') {
    result = applyMeetingMinutesCap(result, override.max_meeting_minutes_total);
  }
  return result;
}

/** Enterprise's assigned_to_founder_only — "agent assists Alex, doesn't lead": every
 *  dispatched onboarding Message for this lead must be approval:'review'
 *  regardless of the milestone's own `approval` field. Read separately from
 *  resolveMilestonesForLead() because it changes HOW a milestone dispatches,
 *  not WHICH milestones fire. */
export function tierForcesReviewOnly(
  tier: string | undefined,
  overrides: Record<string, TierOverrideConfig> = getTierOverrides(),
): boolean {
  if (!tier) return false;
  return Boolean(overrides[tier]?.assigned_to_founder_only);
}

// ============================================================
// KB-or-planner draft rendering for a due milestone.
// ============================================================

interface MilestoneDraft {
  body: string;
  variant_label: string;
  source: 'kb' | 'ai';
}

/** {{placeholder}} interpolation — unresolved keys are left as literal
 *  `{{key}}` text (mirrors opener-generator.ts's renderTemplate) since this
 *  draft is always approval:review — an operator inspects/fills the rest
 *  before anything sends. */
function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
}

function leadFirstName(lead: LeadHydrated): string {
  const ownerName = (lead as unknown as { owner_name?: string }).owner_name;
  if (ownerName) return ownerName.split(/\s+/)[0]!;
  return lead.business_name ?? 'there';
}

/** KB variants intended for a specific pricing tier aren't gated by any field
 *  in the KbVariant shape (there's no tier metadata on a variant) — since this
 *  phase treats every lead as default/Growth tier (tier_overrides is phase
 *  103's job), we exclude any variant letter that names a tier this phase
 *  isn't handling yet, rather than risk sending Enterprise-only copy to a
 *  default-tier customer. */
function isTierRestrictedVariantLetter(letter: string): boolean {
  return /enterprise/i.test(letter);
}

/**
 * Drafts the message body for a due milestone: KB intent (channel-filtered,
 * first compatible non-tier-restricted variant) when kb_intent resolves to a
 * loaded config/kb/intents/ file, else a planner-generated fallback. NEVER
 * throws — a missing/failed KB or AI path still returns a usable draft.
 */
export async function draftMilestoneMessage(
  lead: LeadHydrated,
  milestone: DueMilestone,
  channel: string,
  brand: string,
): Promise<MilestoneDraft> {
  if (milestone.kb_intent) {
    const intent = getIntent(milestone.kb_intent, brand);
    if (intent) {
      const compatible = intent.variants.filter((v) => {
        if (isTierRestrictedVariantLetter(v.variant_letter)) return false;
        if (!v.channel_constraints || v.channel_constraints.length === 0) return true;
        return v.channel_constraints.includes('any') || v.channel_constraints.includes(channel);
      });
      const variant = compatible[0];
      if (variant) {
        const vars: Record<string, string> = {
          first_name: leadFirstName(lead),
          business_name: lead.business_name ?? 'your business',
        };
        return {
          body: renderTemplate(variant.copy_template, vars),
          variant_label: `KB:${milestone.kb_intent}/${variant.variant_letter}`,
          source: 'kb',
        };
      }
      log.warn(
        { kb_intent: milestone.kb_intent, channel },
        'Onboarding milestone KB intent found but no channel-compatible variant — falling back to planner',
      );
    } else {
      log.warn(
        { kb_intent: milestone.kb_intent },
        'Onboarding milestone kb_intent not found in loaded KB — falling back to planner',
      );
    }
  }

  // Fallback: planner-generated free-form draft. Never throws — aiClient()'s
  // mock branch (AI_PROVIDER_MODE=mock, the dev/test default) always returns a
  // usable `text` for an unrecognized task via mockGenericTextOutput.
  const result = await aiClient().call({
    task: 'onboarding_milestone_draft',
    brand,
    system:
      'You are drafting a short onboarding message for a customer of Acme (B2B SaaS for Indian bakeries) ' +
      'who just reached a new onboarding milestone. Write a warm, concise, founder-voice message (Hinglish is fine) ' +
      'appropriate for the milestone described in the user turn. Never invent a price or a specific date/time.',
    user: `Business: ${lead.business_name ?? 'the customer'}\nMilestone: ${milestone.action}\nChannel: ${channel}`,
    lead_id: String(lead._id),
    max_tokens: 400,
    temperature: 0.4,
  });

  return {
    body: result.text ?? `Hi! Quick update on your Acme onboarding — ${milestone.action}.`,
    variant_label: `AI:${milestone.kb_intent ?? milestone.action}`,
    source: 'ai',
  };
}

// ============================================================
// Channel resolution — mirrors no-show-detector.ts's resolveRebookChannel
// (WhatsApp first if non-suppressed, email fallback); this draft is always
// approval:review, so the compliance bar an AUTO-sent touch needs doesn't
// apply — picking a reasonable channel for the operator to review is enough.
// ============================================================

async function resolveOnboardingChannel(
  lead: LeadHydrated,
): Promise<{ channel: string; account_id: Types.ObjectId } | null> {
  const brand = lead.brand ?? defaultBrand();
  const phone = (lead as unknown as { channels?: { whatsapp?: { number?: string } } }).channels?.whatsapp?.number;
  if (phone && !(await isPhoneSuppressed(phone))) {
    const acct = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel: 'whatsapp', brand });
    if (acct) return { channel: 'whatsapp', account_id: acct.account._id as Types.ObjectId };
  }

  const email = (
    lead as unknown as {
      channels?: { email?: { address?: string; verified?: boolean; unsubscribed?: boolean } };
    }
  ).channels?.email;
  const recipient = await guardedEmailRecipient(email, { lead_id: String(lead._id) });
  if (recipient) {
    const acct = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel: 'email', brand });
    if (acct) return { channel: 'email', account_id: acct.account._id as Types.ObjectId };
  }

  return null;
}

// ============================================================
// runOnboardingKickoff — the analytics 'onboarding_kickoff' job body.
// ============================================================

export interface OnboardingKickoffResult {
  ok: boolean;
  reason?: 'lead_not_found' | 'not_won' | 'no_channel_available';
  lead_id: string;
  pipeline_stage?: string;
  day0_dispatched: boolean;
  day0_message_id?: string;
}

/**
 * THE single won -> onboarding_kickoff pipeline_stage write site. Atomic CAS:
 * flips 'won' -> 'onboarding_kickoff' — or returns null when the lead is no
 * longer 'won' (already advanced past kickoff, or a replayed/duplicate job),
 * mirroring advanceLeadToWon / advanceLeadToVerbalYes's guard-in-the-filter
 * idempotent-replay-guard pattern exactly.
 */
export async function advanceLeadToOnboardingKickoff(leadId: Types.ObjectId): Promise<LeadHydrated | null> {
  return Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'won' },
    { $set: { pipeline_stage: 'onboarding_kickoff' } },
    { returnDocument: 'after' },
  );
}

/**
 * The analytics worker's 'onboarding_kickoff' case body (mirrors
 * no-show-detector.ts's runNoShowSweep delegation). Runs the CAS above, and on
 * a winning transition immediately drafts + creates the review-gated
 * day_0_welcome Message (KB-or-planner via draftMilestoneMessage), recording it
 * in Lead.onboarding.milestones_sent so it can never fire twice for this lead.
 * A replayed job (or a lead already past onboarding_kickoff) is a strict no-op:
 * the CAS filter simply won't match, so day_0_welcome is never re-dispatched.
 */
export async function runOnboardingKickoff(input: {
  lead_id: string;
  brand?: string;
}): Promise<OnboardingKickoffResult> {
  if (!Types.ObjectId.isValid(input.lead_id)) {
    return { ok: false, reason: 'lead_not_found', lead_id: input.lead_id, day0_dispatched: false };
  }
  const _id = new Types.ObjectId(input.lead_id);

  const updated = await advanceLeadToOnboardingKickoff(_id);
  if (!updated) {
    const exists = await Lead.exists({ _id });
    log.info(
      { lead_id: input.lead_id, exists: Boolean(exists) },
      'runOnboardingKickoff — lead not in won stage (already advanced, or missing); no-op (idempotent replay guard)',
    );
    return {
      ok: true,
      reason: exists ? 'not_won' : 'lead_not_found',
      lead_id: input.lead_id,
      day0_dispatched: false,
    };
  }

  const brand = input.brand ?? updated.brand ?? defaultBrand();
  const wonAt = updated.won_at ?? new Date();
  const milestonesSent = ((updated.onboarding?.milestones_sent ?? []) as MilestoneSentRecord[]).map((s) => ({
    id: s.id,
    sent_at: s.sent_at,
  }));

  const day0Due = computeDay0WelcomeDue(wonAt, milestonesSent);
  if (!day0Due) {
    log.warn({ lead_id: input.lead_id }, 'runOnboardingKickoff — day_0_welcome not found/already sent — skipping dispatch');
    return { ok: true, lead_id: input.lead_id, pipeline_stage: updated.pipeline_stage, day0_dispatched: false };
  }

  const dest = await resolveOnboardingChannel(updated);
  if (!dest) {
    log.warn({ lead_id: input.lead_id }, 'runOnboardingKickoff — no channel available for day_0_welcome');
    return {
      ok: true,
      reason: 'no_channel_available',
      lead_id: input.lead_id,
      pipeline_stage: updated.pipeline_stage,
      day0_dispatched: false,
    };
  }

  const draft = await draftMilestoneMessage(updated, day0Due, dest.channel, brand);
  const conversationId = await resolveConversationId(_id, dest.channel, new Date(), brand);

  const message = await Message.create({
    conversation_id: conversationId,
    lead_id: _id,
    account_id: dest.account_id,
    brand,
    channel: dest.channel,
    direction: 'outbound',
    body: draft.body,
    source: draft.source === 'kb' ? 'kb' : 'ai',
    variant_label: draft.variant_label,
    approval: { mode: 'review', status: 'pending', original_draft: draft.body },
  });

  await Lead.updateOne(
    { _id },
    { $push: { 'onboarding.milestones_sent': { id: day0Due.id, sent_at: new Date() } } },
  );

  log.info(
    { lead_id: input.lead_id, message_id: String(message._id), variant_label: draft.variant_label },
    'Onboarding kickoff — pipeline_stage advanced + day_0_welcome drafted (review-gated, no auto-send path)',
  );

  return {
    ok: true,
    lead_id: input.lead_id,
    pipeline_stage: updated.pipeline_stage,
    day0_dispatched: true,
    day0_message_id: String(message._id),
  };
}

// ============================================================
// sweepOnboardingMilestones. Daily cron body that
// carries every post-kickoff customer through the REST of default_milestones,
// reusing computeDueMilestones()/draftMilestoneMessage() above unchanged.
// Mirrors no-show-detector.ts's runNoShowSweep per-brand-loop-inside-the-job
// discipline exactly.
// ============================================================

/** Every pipeline_stage this sweep processes — the brief's stated range.
 *  `onboarding_kickoff` leads get bumped to `onboarding_in_progress` (see
 *  advanceLeadToOnboardingInProgress) the FIRST time this sweep touches them,
 *  before due milestones are computed for that same pass — so a lead's very
 *  first sweep run both advances its stage AND may dispatch its first
 *  post-kickoff milestone in one pass. */
export const ONBOARDING_SWEEP_STAGES = [
  'onboarding_kickoff',
  'onboarding_in_progress',
  'activated',
  'healthy',
] as const;

/**
 * THE onboarding_kickoff -> onboarding_in_progress pipeline_stage write site.
 * Atomic CAS, same guard-in-the-filter idempotent-replay-guard discipline as
 * advanceLeadToOnboardingKickoff above. Fires exactly once per lead: the sweep
 * only ever calls this when it finds a lead still sitting in
 * onboarding_kickoff, and the very next sweep run for that lead is already
 * onboarding_in_progress, so the CAS filter no longer matches — no separate
 * "already advanced" flag needed.
 */
export async function advanceLeadToOnboardingInProgress(leadId: Types.ObjectId): Promise<LeadHydrated | null> {
  return Lead.findOneAndUpdate(
    { _id: leadId, pipeline_stage: 'onboarding_kickoff' },
    { $set: { pipeline_stage: 'onboarding_in_progress' } },
    { returnDocument: 'after' },
  );
}

export interface MilestoneDispatchResult {
  lead_id: string;
  milestone_id: string;
  approval: 'auto' | 'review';
  channel?: string;
  message_id?: string;
  /** Only set for 'auto' milestones — executeDispatch()'s own result, proving
   *  this went through guardSend (dry-run/whitelist/shadow) rather than being
   *  force-marked sent. A blocked reason (e.g. 'dry_run') is expected and NOT
   *  an error — the Message + milestones_sent ledger entry still stand; the
   *  dry-run/whitelist/shadow machinery owns whether it actually transmits,
   *  same as every other auto-sent touch in this codebase. */
  auto_dispatch?: { ok: boolean; reason?: string };
  reason?: 'no_channel_available';
}

/**
 * Computes + dispatches every due milestone for ONE already-loaded lead. Bumps
 * onboarding_kickoff -> onboarding_in_progress first (see
 * advanceLeadToOnboardingInProgress) when that's this lead's current stage,
 * then runs computeDueMilestones() against its (possibly just-updated) state.
 * Never throws — a missing channel just defers the milestone to the next
 * sweep (no ledger write), mirroring day_0_welcome's own no_channel_available
 * handling in runOnboardingKickoff above.
 */
async function processDueMilestonesForLead(
  lead: LeadHydrated,
  now: Date,
): Promise<{ advanced: boolean; results: MilestoneDispatchResult[] }> {
  let current = lead;
  let advanced = false;
  if (current.pipeline_stage === 'onboarding_kickoff') {
    const bumped = await advanceLeadToOnboardingInProgress(current._id as Types.ObjectId);
    if (bumped) {
      current = bumped;
      advanced = true;
    }
  }

  const leadId = String(current._id);
  if (!current.won_at) {
    log.warn(
      { lead_id: leadId },
      'sweepOnboardingMilestones: lead past won with no won_at — skipping (data integrity gap)',
    );
    return { advanced, results: [] };
  }

  const brand = current.brand ?? defaultBrand();
  const milestonesSent = ((current.onboarding?.milestones_sent ?? []) as MilestoneSentRecord[]).map((s) => ({
    id: s.id,
    sent_at: s.sent_at,
  }));
  const subscriptionTier = (current as unknown as { subscription_tier?: string }).subscription_tier;
  const tierMilestones = resolveMilestonesForLead({ subscription_tier: subscriptionTier, geo: current.geo });
  const due = computeDueMilestones({ wonAt: current.won_at, milestonesSent, now, milestones: tierMilestones });
  const forceReview = tierForcesReviewOnly(subscriptionTier);

  const results: MilestoneDispatchResult[] = [];
  for (const milestone of due) {
    const effectiveApproval: 'auto' | 'review' = forceReview ? 'review' : milestone.approval;
    const dest = await resolveOnboardingChannel(current);
    if (!dest) {
      log.warn(
        { lead_id: leadId, milestone_id: milestone.id },
        'Onboarding sweep: no channel available — will retry next sweep',
      );
      results.push({
        lead_id: leadId,
        milestone_id: milestone.id,
        approval: effectiveApproval,
        reason: 'no_channel_available',
      });
      continue;
    }

    const draft = await draftMilestoneMessage(current, milestone, dest.channel, brand);
    const conversationId = await resolveConversationId(current._id as Types.ObjectId, dest.channel, now, brand);

    // review milestones mirror day_0_welcome's hardcoded review-gate; auto
    // milestones start pre-approved so executeDispatch() below can claim them
    // immediately (mirrors demo-reminder-runner.ts's fireDemoReminder). Neither
    // path reads config/approval_matrix.yaml — that file stays documentation-
    // only for this stage, same discipline as proposal_share/payment_link_share.
    // forceReview (Enterprise's assigned_to_founder_only) overrides an 'auto'
    // milestone's own approval field the same way — "agent assists Alex,
    // doesn't lead" applies to every milestone, not just the ones config
    // already marks review.
    const approvalField =
      effectiveApproval === 'review'
        ? ({ mode: 'review', status: 'pending', original_draft: draft.body } as const)
        : ({ mode: 'auto', status: 'approved', original_draft: draft.body } as const);

    const message = await Message.create({
      conversation_id: conversationId,
      lead_id: current._id,
      account_id: dest.account_id,
      brand,
      channel: dest.channel,
      direction: 'outbound',
      body: draft.body,
      source: draft.source === 'kb' ? 'kb' : 'ai',
      variant_label: draft.variant_label,
      approval: approvalField,
    });

    let autoDispatch: { ok: boolean; reason?: string } | undefined;
    if (effectiveApproval === 'auto') {
      // NEVER a bypass — routes through the SAME executeDispatch() every other
      // outbound send uses (guardSend -> incrementSendCounter -> adapter.send),
      // mirroring demo-reminder-runner.ts's fireDemoReminder exactly. A guard
      // block (dry_run/shadow/whitelist) is expected in non-prod and reverts
      // approval.status back to 'approved' — never force-written to 'sent'.
      const { executeDispatch } = await import('../conversation/orchestrator.js');
      const dispatchResult = await executeDispatch(String(message._id), brand);
      autoDispatch = { ok: dispatchResult.ok, reason: dispatchResult.reason };
    }

    // Recorded once the milestone has been drafted (+ dispatch attempted for
    // 'auto') regardless of guard outcome — mirrors day_0_welcome's own
    // discipline (runOnboardingKickoff records milestones_sent right after
    // Message.create, before any operator/guard decision is known). sent_at is
    // the milestone's OWN due_at (not wall-clock "now") so the recurring
    // monthly_usage_report cadence's periodKey exclusion in computeRecurringDue
    // lines up with the occurrence this dispatch actually represents.
    await Lead.updateOne(
      { _id: current._id },
      { $push: { 'onboarding.milestones_sent': { id: milestone.id, sent_at: milestone.due_at } } },
    );

    results.push({
      lead_id: leadId,
      milestone_id: milestone.id,
      approval: effectiveApproval,
      channel: dest.channel,
      message_id: String(message._id),
      ...(autoDispatch ? { auto_dispatch: autoDispatch } : {}),
    });
  }

  return { advanced, results };
}

export interface OnboardingSweepBrandSummary {
  brand: string;
  checked: number;
  advanced_to_in_progress: number;
  dispatched: number;
  results: MilestoneDispatchResult[];
}

/** Brand-scoped sweep body — one iteration of the per-brand loop below. */
export async function sweepOnboardingMilestonesForBrand(
  brand: string,
  opts?: { now?: Date },
): Promise<OnboardingSweepBrandSummary> {
  const now = opts?.now ?? new Date();
  const filter = withBrand(brand, { pipeline_stage: { $in: ONBOARDING_SWEEP_STAGES } });
  const leads = await Lead.find(filter);

  let advancedCount = 0;
  const allResults: MilestoneDispatchResult[] = [];
  for (const lead of leads) {
    const { advanced, results } = await processDueMilestonesForLead(lead, now);
    if (advanced) advancedCount++;
    allResults.push(...results);
  }

  return {
    brand,
    checked: leads.length,
    advanced_to_in_progress: advancedCount,
    dispatched: allResults.filter((r) => r.message_id).length,
    results: allResults,
  };
}

export interface OnboardingSweepSummary {
  checked: number;
  advanced_to_in_progress: number;
  dispatched: number;
  per_brand: OnboardingSweepBrandSummary[];
}

/**
 * Cron BODY (daily, scheduler.ts) — loops brands INSIDE the job so a brand
 * added to the registry is picked up on the next tick with no cron
 * re-registration, mirroring runNoShowSweep's discipline exactly. Brand set =
 * enumerateBrands(dataDrivenBrands): registry brands UNION defaultBrand()
 * UNION Lead.distinct('brand', {pipeline_stage: {$in: ONBOARDING_SWEEP_STAGES}})
 * (lossless — a post-kickoff lead on a brand not yet in the registry is still
 * swept).
 */
export async function sweepOnboardingMilestones(opts?: { now?: Date }): Promise<OnboardingSweepSummary> {
  const now = opts?.now ?? new Date();
  const dataDrivenRaw = await Lead.distinct('brand', { pipeline_stage: { $in: ONBOARDING_SWEEP_STAGES } });
  const dataDrivenBrands = dataDrivenRaw.filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  const perBrand: OnboardingSweepBrandSummary[] = [];
  let checked = 0;
  let advancedTotal = 0;
  let dispatchedTotal = 0;

  for (const brand of brands) {
    const summary = await sweepOnboardingMilestonesForBrand(brand, { now });
    perBrand.push(summary);
    checked += summary.checked;
    advancedTotal += summary.advanced_to_in_progress;
    dispatchedTotal += summary.dispatched;
  }

  log.info(
    { brands: perBrand.length, checked, advanced_to_in_progress: advancedTotal, dispatched: dispatchedTotal },
    'Onboarding milestone sweep complete (per-brand)',
  );
  return { checked, advanced_to_in_progress: advancedTotal, dispatched: dispatchedTotal, per_brand: perBrand };
}
