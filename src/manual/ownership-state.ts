/**
 * Lead-ownership PREDICATES — pure, dependency-free reads of
 * `Lead.outreach_control`.
 *
 * WHY THIS IS SEPARATE FROM ownership.ts. The three enforcement points
 * (`outreach-gate.ts`, `touch-runner.ts`, `orchestrator.ts`'s
 * `resolveApprovalMode`) only need to ASK whether a lead is held. The action
 * side — writing the mode, notifying Telegram, re-arming the outreach queue —
 * pulls in the bot and the queue, and `resolveApprovalMode` in particular is a
 * synchronous function on the reply hot path that has no business dragging
 * either into its import graph. Keeping the questions here and the answers in
 * `ownership.ts` also keeps the pure unit tests that import `outreach-gate.ts`
 * runnable without a Telegram token or a Redis connection.
 *
 * Everything here is synchronous, allocation-light and total: no throw path, no
 * I/O, no config read.
 */

export const OUTREACH_MODES = ['agent', 'manual', 'paused'] as const;
export type OutreachMode = (typeof OUTREACH_MODES)[number];

export interface OutreachControl {
  mode: OutreachMode;
  owner: string | null;
  since: Date | null;
  reason: string | null;
  auto_resume_at: Date | null;
}

/**
 * Per-channel ownership, layered under `mode`.
 *
 * `mode` answers "whose lead is this?"; this answers the narrower and much more
 * useful question "whose CHANNEL is this?". The shape that made the coarse
 * switch inadequate is ordinary: the agent should keep the WhatsApp follow-ups
 * running, but nobody except the operator should ever ring the shop. Expressing
 * that with `mode` alone meant taking the whole lead manual and losing the
 * automated follow-ups too.
 */
export const CHANNEL_POLICIES = ['agent', 'operator', 'off'] as const;
export type ChannelPolicy = (typeof CHANNEL_POLICIES)[number];

/** The narrow shape we read — so callers can pass a lean doc, a hydrated doc, or
 *  a projection, without any of them needing to be the full LeadDoc. */
export interface LeadControlLike {
  outreach_control?: {
    mode?: string | null;
    owner?: string | null;
    since?: Date | null;
    reason?: string | null;
    auto_resume_at?: Date | null;
    /** Mongoose Map, a plain object from `.lean()`, or absent. All three are
     *  read by `resolveChannelPolicy` — a lean read is the common case on the
     *  hot paths and must not need a hydrated document. */
    channel_policy?: Map<string, string> | Record<string, string> | null;
  } | null;
}

/**
 * Read a lead's control block, defaulting anything absent or unrecognised to
 * `agent`.
 *
 * DEFAULTING OPEN IS DELIBERATE, and is the opposite of the usual fail-closed
 * instinct. Every lead that existed before this feature has no
 * `outreach_control` at all, and those leads must keep being worked exactly as
 * they were. A missing field means "nobody has claimed this", not "hold it" —
 * fail-closed here would have silently stopped all outreach on the entire
 * existing book the moment this shipped.
 */
export function readOutreachControl(lead: LeadControlLike | null | undefined): OutreachControl {
  const raw = lead?.outreach_control ?? null;
  const mode = (OUTREACH_MODES as readonly string[]).includes(raw?.mode ?? '')
    ? (raw?.mode as OutreachMode)
    : 'agent';
  return {
    mode,
    owner: raw?.owner ?? null,
    since: raw?.since ?? null,
    reason: raw?.reason ?? null,
    auto_resume_at: raw?.auto_resume_at ?? null,
  };
}

/** True when the agent must not START or CONTINUE outbound of its own accord. */
export function isAgentOutreachHeld(lead: LeadControlLike | null | undefined): boolean {
  return readOutreachControl(lead).mode !== 'agent';
}

/**
 * True when the agent must not SEND without a human tap.
 *
 * Identical to `isAgentOutreachHeld` today. It exists as its own named predicate
 * because the two questions are genuinely different — "may it initiate?" versus
 * "may it send?" — and a future mode (say, inbound-replies-only) would separate
 * them. Call sites reading the right name document their own intent.
 */
export function isAgentSendHeld(lead: LeadControlLike | null | undefined): boolean {
  return readOutreachControl(lead).mode !== 'agent';
}

/**
 * Mongo clause matching leads the agent is free to work.
 *
 * `$in: [null, 'agent']` covers all three real shapes: an absent sub-document, a
 * present sub-document with no `mode`, and an explicit `'agent'`. A `$ne:
 * 'manual'` style clause would look equivalent and quietly behave differently on
 * the missing-field case across Mongo versions.
 */
export function agentControlledClause(): Record<string, unknown> {
  return { 'outreach_control.mode': { $in: [null, 'agent'] } };
}

/** Human-readable one-liner for logs, cards and the console header. */
export function describeControl(control: OutreachControl): string {
  if (control.mode === 'agent') return 'The agent is driving';
  const who = control.owner ? ` by ${control.owner}` : '';
  return control.mode === 'manual' ? `held${who} (manual)` : `paused${who}`;
}


/** Read one key out of a Mongoose Map / lean object / undefined, uniformly. */
function readPolicyEntry(
  raw: Map<string, string> | Record<string, string> | null | undefined,
  channel: string,
): string | undefined {
  if (!raw) return undefined;
  if (raw instanceof Map) return raw.get(channel) ?? undefined;
  return (raw as Record<string, string>)[channel];
}

/**
 * Resolve who owns one channel on one lead.
 *
 * PRECEDENCE, and why it runs this way round:
 *   1. An explicit per-channel entry wins outright — it is the most specific
 *      thing anyone said, and it is always something a human typed.
 *   2. Otherwise fall through to `mode`: an agent-controlled lead is 'agent' on
 *      every channel, a held or paused lead is 'operator' on every channel.
 *
 * A held lead therefore stays fully held unless you carve out an exception, and
 * an agent lead stays fully automatic unless you fence off a channel — which
 * means this field can be introduced without changing the behaviour of a single
 * existing lead. Same fail-open reasoning as `readOutreachControl`.
 *
 * Note the asymmetry with `LeadTask.auto_send`, which fails CLOSED. That is
 * deliberate: this function answers "is this channel automatable in principle",
 * a question whose safe default is "carry on as before". `auto_send` answers
 * "may I send THIS text unattended", whose safe default is no.
 */
export function resolveChannelPolicy(
  lead: LeadControlLike | null | undefined,
  channel: string,
): ChannelPolicy {
  const explicit = readPolicyEntry(lead?.outreach_control?.channel_policy, channel);
  if (explicit && (CHANNEL_POLICIES as readonly string[]).includes(explicit)) {
    return explicit as ChannelPolicy;
  }
  return readOutreachControl(lead).mode === 'agent' ? 'agent' : 'operator';
}

/**
 * True when the agent may send on this channel WITHOUT a human tap.
 *
 * The narrow question the escalation ladder asks before it sends something on
 * your behalf. `'off'` and `'operator'` both answer no, for different reasons
 * the caller usually wants to distinguish — use `resolveChannelPolicy` when the
 * reason matters.
 */
export function isChannelAgentSendable(
  lead: LeadControlLike | null | undefined,
  channel: string,
): boolean {
  return resolveChannelPolicy(lead, channel) === 'agent';
}

/** Every channel with an explicit per-channel override, for display. */
export function explicitChannelPolicies(
  lead: LeadControlLike | null | undefined,
): Record<string, ChannelPolicy> {
  const raw = lead?.outreach_control?.channel_policy;
  if (!raw) return {};
  const entries = raw instanceof Map ? [...raw.entries()] : Object.entries(raw as Record<string, string>);
  const out: Record<string, ChannelPolicy> = {};
  for (const [k, v] of entries) {
    if ((CHANNEL_POLICIES as readonly string[]).includes(v)) out[k] = v as ChannelPolicy;
  }
  return out;
}
