/**
 * "So what happens next?" — the suggestion that stops a logged touch being a
 * dead end.
 *
 * ── The failure this exists to prevent ─────────────────────────────────────
 * Logging a touch and creating the next task were two separate actions, and the
 * second one was optional. In practice that means: you finish a call, you type
 * up what was said because that part feels like the record, and you close the
 * panel. Nothing is due. Nothing reminds you. The lead is in `engaged` with a
 * lovely transcript and no next step, and it dies there — not because anyone
 * decided to stop chasing, but because nobody decided to continue.
 *
 * So every touch now offers its own successor, pre-filled, one tap to accept.
 * The suggestion is derived from the three things that actually determine the
 * next move: what the OUTCOME was, where the lead is in the PIPELINE, and which
 * channels are even usable.
 *
 * ── The outcome is the strongest signal, and it outranks the stage ──────────
 * `stage-policy.ts` already answers "who should own a lead at this stage". That
 * is the right default and the wrong answer at the exact moments that matter:
 * a lead sitting in `cold` (stage says: agent's job) who just said "send me
 * pricing" needs a human-checked reply today, not the next scheduled sequence
 * step. So the outcome mapping below wins where it has an opinion, and delegates
 * to `suggestOwnerForStage` only where it doesn't.
 *
 * ── It suggests; it never acts ─────────────────────────────────────────────
 * Pure and synchronous — no I/O, no config, no throw path — so the console can
 * call it while the operator is still typing, and the API can call it to
 * pre-fill a form. Creating the task is a separate, explicit step in
 * `logManualTouch`. A system that silently books your next fortnight off the
 * back of a dropdown is worse than one that forgets.
 */

import { suggestOwnerForStage } from './stage-policy.js';
import type { LeadTaskKind, LeadTaskOwner } from '../db/models/lead-task.js';
import type { ManualTouchChannel, ManualTouchOutcome } from './touch-log.js';
import type { LeadReach } from './channel-reach.js';

export interface NextStepSuggestion {
  owner: LeadTaskOwner;
  kind: LeadTaskKind;
  /** Channel to use next. Null when the suggestion is channel-agnostic (a
   *  research task, a decision) — the form leaves the dropdown untouched. */
  channel: string | null;
  /** Hours from the touch. The console turns this into a concrete due_at so the
   *  operator sees, and can change, a real date before anything is created. */
  due_in_hours: number;
  title: string;
  /** Whether the agent should be allowed to send this one for you if it goes stale.
   *  Only ever 'allow' where an unattended send is genuinely safe — see
   *  escalation.ts, which re-checks all of this at send time and is the real
   *  gate. This field is a default for a form, not an authorisation. */
  auto_send: 'allow' | 'never';
  /** One line under the form explaining the pick, in the operator's language. */
  reason: string;
  /** False when nothing sensible follows (they asked to be left alone). The UI
   *  shows no next-step block at all rather than proposing busywork. */
  actionable: boolean;
}

/** Working hours are the unit that matters for "tomorrow", but a plain +24h is
 *  honest and predictable, and the operator edits the date anyway. */
const HOURS = { fourHours: 4, sameDay: 6, tomorrow: 24, twoDays: 48, threeDays: 72, week: 168, fortnight: 336, quarter: 2160 };

/**
 * What each outcome implies, before the stage and the channels are considered.
 *
 * `null` means "this outcome has no opinion" and the stage policy decides.
 */
const BY_OUTCOME: Partial<
  Record<
    ManualTouchOutcome,
    {
      owner?: LeadTaskOwner;
      kind: LeadTaskKind;
      hours: number;
      title: (name: string) => string;
      auto_send?: 'allow' | 'never';
      reason: string;
      /** Try a DIFFERENT channel next — set where the failure was the channel
       *  itself rather than the message. */
      switch_channel?: boolean;
      actionable?: boolean;
    }
  >
> = {
  no_answer: {
    kind: 'call',
    hours: HOURS.tomorrow,
    title: (n) => `Try ${n} again`,
    reason: 'no answer is not a no — a second attempt at a different hour is the highest-yield retry there is',
    switch_channel: true,
    auto_send: 'never',
  },
  reached: {
    kind: 'followup',
    hours: HOURS.threeDays,
    title: (n) => `Follow up with ${n}`,
    reason: 'you got through — the follow-up is what turns a conversation into a pipeline',
  },
  interested: {
    owner: 'operator',
    kind: 'send',
    hours: HOURS.tomorrow,
    title: (n) => `Send ${n} what they asked for`,
    auto_send: 'allow',
    reason: 'interest decays fast; get the next thing in front of them while the call is still fresh',
  },
  asked_for_info: {
    // The single best case for a prepared draft: the content is known, the
    // urgency is real, and the operator's only job is to check it reads right.
    owner: 'operator',
    kind: 'send',
    hours: HOURS.fourHours,
    title: (n) => `Send ${n} the information they asked for`,
    auto_send: 'allow',
    reason: 'they asked you for something — the agent can draft it now, and send it itself if you get pulled away',
  },
  callback_requested: {
    owner: 'operator',
    kind: 'call',
    hours: HOURS.tomorrow,
    title: (n) => `Call ${n} back`,
    auto_send: 'never',
    reason: 'they asked you to call back — missing a callback you agreed to costs more than a cold call ever did',
  },
  meeting_set: {
    owner: 'operator',
    kind: 'followup',
    hours: HOURS.tomorrow,
    title: (n) => `Confirm the meeting with ${n}`,
    auto_send: 'allow',
    reason: 'a confirmation the day before is the cheapest no-show insurance available',
  },
  price_objection: {
    owner: 'operator',
    kind: 'followup',
    hours: HOURS.twoDays,
    title: (n) => `Answer ${n}'s pricing objection`,
    auto_send: 'never',
    reason: 'price talk stays with you — the agent is price-guarded and must not improvise here',
  },
  not_interested: {
    owner: 'agent',
    kind: 'followup',
    hours: HOURS.quarter,
    title: (n) => `Check back in with ${n}`,
    reason: 'a no today is often a not-yet; park it long and let the agent re-open the conversation in a quarter',
  },
  wrong_contact: {
    owner: 'operator',
    kind: 'custom',
    hours: HOURS.twoDays,
    title: (n) => `Find the decision maker at ${n}`,
    auto_send: 'never',
    reason: 'nothing else on this lead matters until you are talking to someone who can say yes',
  },
  do_not_contact: {
    kind: 'custom',
    hours: HOURS.tomorrow,
    title: (n) => `No further contact with ${n}`,
    reason: 'they asked you to stop — there is no next step, and proposing one would be the wrong instinct',
    actionable: false,
  },
};

/**
 * Pick the channel for the next step.
 *
 * Precedence, strongest first:
 *   1. What they TOLD us they prefer. Someone who said "email me" and gets a
 *      phone call has been ignored, and the system knew better.
 *   2. The next usable channel, when the outcome says the channel itself failed
 *      (nobody picked up — calling the same number tomorrow is the definition of
 *      doing the same thing again).
 *   3. The channel this touch was on, if it is still usable.
 *   4. Any usable channel at all.
 */
function pickChannel(
  touchChannel: ManualTouchChannel,
  reach: LeadReach | null,
  wantSwitch: boolean,
): string | null {
  if (!reach) return touchChannel;

  const usable = reach.channels.filter((c) => c.available && !c.blocked_reason);
  const usableNames = new Set(usable.map((c) => c.channel));

  const preferred = reach.preferred_channel;
  if (preferred && usableNames.has(preferred as never)) return preferred;

  if (wantSwitch) {
    // Prefer a channel we have never tried, then the one with the longest
    // silence — anything but the one that just failed.
    const others = usable.filter((c) => c.channel !== touchChannel);
    if (others.length > 0) {
      const untried = others.filter((c) => c.touches === 0);
      const pool = untried.length > 0 ? untried : others;
      pool.sort((a, b) => (b.silent_days ?? Number.MAX_SAFE_INTEGER) - (a.silent_days ?? Number.MAX_SAFE_INTEGER));
      return pool[0]?.channel ?? touchChannel;
    }
  }

  if (usableNames.has(touchChannel as never)) return touchChannel;
  return usable[0]?.channel ?? null;
}

export interface SuggestNextStepInput {
  business_name?: string | null;
  outcome?: ManualTouchOutcome | null;
  /** The channel the touch that just happened was on. */
  channel: ManualTouchChannel;
  pipeline_stage?: string | null;
  reach?: LeadReach | null;
  /** Inbound touches mean THEY moved — the next step is a reply, and it is
   *  urgent in a way an outbound follow-up never is. */
  direction?: 'inbound' | 'outbound';
}

export function suggestNextStep(input: SuggestNextStepInput): NextStepSuggestion {
  const name = (input.business_name ?? 'them').trim() || 'them';
  const stageSuggestion = suggestOwnerForStage(input.pipeline_stage);
  const rule = input.outcome ? BY_OUTCOME[input.outcome] : undefined;

  // An inbound with no explicit outcome is a reply waiting on you. Nothing in
  // the outcome table beats "they just wrote to you and nobody has answered".
  if (!rule && input.direction === 'inbound') {
    return {
      owner: 'operator',
      kind: 'send',
      channel: pickChannel(input.channel, input.reach ?? null, false),
      due_in_hours: HOURS.fourHours,
      title: `Reply to ${name}`,
      auto_send: 'allow',
      reason: 'they contacted you — a same-day reply is the difference between a conversation and a missed one',
      actionable: true,
    };
  }

  if (!rule) {
    return {
      owner: stageSuggestion.owner,
      kind: 'followup',
      channel: pickChannel(input.channel, input.reach ?? null, false),
      due_in_hours: HOURS.threeDays,
      title: `Follow up with ${name}`,
      auto_send: stageSuggestion.owner === 'agent' ? 'allow' : 'never',
      reason: stageSuggestion.confident
        ? stageSuggestion.reason
        : 'no strong signal from this touch — a routine follow-up keeps the lead alive',
      actionable: true,
    };
  }

  const owner = rule.owner ?? stageSuggestion.owner;
  const channel = pickChannel(input.channel, input.reach ?? null, rule.switch_channel === true);

  // A `call` task on a lead we have no number for is a task nobody can do.
  // Degrade to a channel-agnostic follow-up rather than proposing the
  // impossible — the operator noticing that themselves is the system failing.
  const kind: LeadTaskKind = rule.kind === 'call' && channel !== 'call' && channel !== 'voice' ? 'followup' : rule.kind;

  return {
    owner,
    kind,
    channel,
    due_in_hours: rule.hours,
    title: rule.title(name),
    // Never propose an unattended send for an operator-only outcome, and never
    // for a channel with no adapter — escalation.ts re-checks both, but a form
    // that offers an option which can never fire is a form that lies.
    auto_send:
      rule.auto_send === 'never' || channel === 'call' || channel === null
        ? 'never'
        : (rule.auto_send ?? (owner === 'agent' ? 'allow' : 'never')),
    reason: rule.reason,
    actionable: rule.actionable !== false,
  };
}
