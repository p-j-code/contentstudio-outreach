/**
 * Defaults and accessors for `agent.yaml`'s `manual_outreach` block.
 *
 * ── Why the defaults live here and not in the YAML ─────────────────────────
 * Two things in this feature act on the operator's behalf without being asked
 * at the moment they act: the escalation ladder can SEND a message, and the
 * channel ladder can move a lead onto a channel nobody chose. Both are the
 * right behaviour and both are, in the wrong configuration, a way to embarrass
 * someone in front of a customer.
 *
 * So the safe reading of an absent config is "do neither", and that has to be
 * enforced in code rather than by remembering to write `enabled: false` in a
 * file. An operator upgrading this repo without touching agent.yaml gets the
 * drafting, the reminders and the dashboard — and nothing that sends or
 * switches on its own until they say so. `enabled` therefore defaults to FALSE
 * for both ladders, which is the one default in this file that is not merely a
 * sensible number.
 *
 * Everything else is a plain number with a defensible default, kept here so the
 * sweeps read one shape and the console can render the live policy back to the
 * operator ("The agent will send this in 36h") using the same numbers the sweep will
 * actually use.
 */

import { config } from '../config/loader.js';

export interface EscalationPolicy {
  enabled: boolean;
  warn_after_hours: number;
  auto_send_after_hours: number;
  max_holds: number;
  hold_hours: number;
  auto_channels: string[];
  guarded_stages: string[];
  max_per_sweep: number;
}

export interface LadderRung {
  channel: string;
  after_silent_days: number;
}

export interface ChannelLadderPolicy {
  enabled: boolean;
  confirm_first_switch: boolean;
  max_switches: number;
  stages: string[];
  max_per_sweep: number;
  rungs: LadderRung[];
}

/**
 * Stages where an unattended send is never acceptable.
 *
 * Mirrors `stage-policy.ts`'s OPERATOR_STAGES and exists separately on purpose:
 * that file answers "who should DO the next step" (advice), this one answers
 * "may a machine send unsupervised" (a safety rule). They agree today, and the
 * day someone decides the agent should draft no-show recovery messages, only one
 * of the two should move.
 */
const DEFAULT_GUARDED_STAGES = [
  'negotiating',
  'verbal_yes',
  'at_risk',
  'demo_booked',
  'no_show',
  'lost',
  'churned',
  'do_not_contact',
  'parked',
];

/** Channels with an adapter the agent can dispatch through. `call` is absent and
 *  always will be — a human phone call has no adapter. */
const DEFAULT_AUTO_CHANNELS = ['whatsapp', 'email', 'instagram', 'voice'];

/**
 * The default ladder: cheapest and least intrusive first, most intrusive last.
 *
 * WhatsApp opens because it is where Indian retail actually talks and has the
 * highest read rate. Instagram second because a baker's shop account is often
 * run by the same person and a DM is still low-friction. Email third: slower,
 * but it survives being ignored in a way a DM does not. The phone last, because
 * once you have rung someone who did not want to be rung, no later channel gets
 * a fair hearing — and because it is the one rung that costs the operator's own
 * time.
 *
 * The day thresholds are deliberately not aggressive. Four days of silence on
 * WhatsApp is a busy week, not a rejection; two would turn a considered ladder
 * into pestering across four channels inside a fortnight.
 */
const DEFAULT_RUNGS: LadderRung[] = [
  { channel: 'whatsapp', after_silent_days: 4 },
  { channel: 'instagram', after_silent_days: 4 },
  { channel: 'email', after_silent_days: 5 },
  { channel: 'call', after_silent_days: 4 },
];

/** Stages where chasing at all makes sense. A won customer and a lead that told
 *  you to stop both need leaving alone. */
const DEFAULT_LADDER_STAGES = ['cold', 'touched', 'engaged'];

function block(): NonNullable<ReturnType<typeof config>['agent']['manual_outreach']> {
  return config().agent.manual_outreach ?? {};
}

export function escalationPolicy(): EscalationPolicy {
  const e = block().escalation ?? {};
  const warn = e.warn_after_hours ?? 24;
  // The guarantee this clamp preserves: you are ALWAYS warned before anything
  // is sent for you. A config with auto_send_after_hours <= warn_after_hours
  // would silently skip the warning rung, so the send time is pushed out rather
  // than the warning being dropped — erring toward the operator keeping control.
  const autoRaw = e.auto_send_after_hours ?? 48;
  const auto = autoRaw > warn ? autoRaw : warn + 12;
  return {
    enabled: e.enabled === true,
    warn_after_hours: warn,
    auto_send_after_hours: auto,
    max_holds: e.max_holds ?? 3,
    hold_hours: e.hold_hours ?? 24,
    auto_channels: e.auto_channels ?? DEFAULT_AUTO_CHANNELS,
    guarded_stages: e.guarded_stages ?? DEFAULT_GUARDED_STAGES,
    max_per_sweep: e.max_per_sweep ?? 10,
  };
}

export function channelLadderPolicy(): ChannelLadderPolicy {
  const l = block().channel_ladder ?? {};
  const rungs = (l.rungs ?? DEFAULT_RUNGS).filter((r) => r && typeof r.channel === 'string');
  return {
    enabled: l.enabled === true,
    // Defaults to asking. The unattended version is a legitimate choice, but it
    // has to be one somebody made.
    confirm_first_switch: l.confirm_first_switch !== false,
    max_switches: l.max_switches ?? 3,
    stages: l.stages ?? DEFAULT_LADDER_STAGES,
    max_per_sweep: l.max_per_sweep ?? 25,
    rungs: rungs.length > 0 ? rungs : DEFAULT_RUNGS,
  };
}

/**
 * Stages where an unattended send is acceptable IN PRINCIPLE.
 *
 * This is an allowlist, and it is the reason `isGuardedStage` can honestly claim
 * to fail closed. A denylist (`guarded_stages` alone) silently permits every
 * stage nobody thought of — including any stage added to the pipeline after this
 * config was last edited, which is precisely the case where nobody has considered
 * whether a machine should be messaging unsupervised.
 *
 * Prospecting and routine post-sale contact only. Everything else — money,
 * commitments, strained relationships, and anything unrecognised — is guarded.
 */
const AUTO_SENDABLE_STAGES = new Set([
  'cold',
  'touched',
  'engaged',
  'won',
  'onboarding_kickoff',
  'onboarding_in_progress',
  'activated',
  'healthy',
  'expansion_ready',
]);

/**
 * True when a stage forbids unattended sending.
 *
 * Guarded when the stage is absent, explicitly listed in `guarded_stages`, or
 * simply not recognised — the one place in this feature that fails closed on an
 * unrecognised value, because the cost of guessing wrong is a message we cannot
 * recall. Note that `guarded_stages` can therefore only ever ADD restrictions:
 * removing a stage from the config does not make it sendable unless it is also
 * in the allowlist above, which is a code change and a deliberate one.
 */
export function isGuardedStage(stage: string | null | undefined, policy = escalationPolicy()): boolean {
  if (!stage) return true;
  if (policy.guarded_stages.includes(stage)) return true;
  return !AUTO_SENDABLE_STAGES.has(stage);
}
