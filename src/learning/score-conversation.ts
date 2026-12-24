/**
 * Score-conversation bridge.
 *
 * Loads conversation + lead + messages from Mongo, extracts the
 * `ConversationSignals` shape that the pure formula in conversation-scoring.ts
 * expects, runs the scoring, and persists the result to ConversationScore.
 *
 * Public entry points:
 *   scoreConversation(conv_id)            — score one
 *   scoreActiveConversations(days)        — batch score recent activity
 *   scoreTerminalConversations()          — score won/lost/parked for post-mortem
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Conversation, type ConversationDoc } from '../db/models/conversation.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { ConversationScore, type ConversationScoreDoc } from '../db/models/conversation-score.js';
import { computeQualityScore, type ConversationSignals } from './conversation-scoring.js';
import { recordOutcomesForConversation } from './bandit.js';
import { generatePostMortem, type PostMortemVerdict } from './post-mortem-writer.js';
import { enqueue } from '../jobs/queue.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('score-conv');

type ConvHydrated = HydratedDocument<ConversationDoc>;

const TERMINAL_STAGES = new Set([
  'won',
  'activated',
  'healthy',
  'expansion_ready',
  'churned',
  'lost',
  'parked',
  'do_not_contact',
]);

/**
 * Narrower than TERMINAL_STAGES above: only these three are deal-terminal
 * OUTCOMES that warrant a full AI-generated post-mortem (hypothesis_if_lost /
 * winning_signals_if_won). activated/healthy/expansion_ready are onboarding
 * lifecycle stages of an ALREADY-won deal — they get the post_mortem.verdict
 * stamp (via TERMINAL_STAGES, below) but must never trigger a post-mortem
 * generation job.
 */
const POST_MORTEM_TRIGGER_STAGES = new Set(['won', 'lost', 'churned']);

/**
 * Pure idempotency gate for post-mortem generation — shared by the
 * enqueue-time check (scoreConversation, below) and the job's own
 * execution-time check (generateAndPersistPostMortem, below), so a duplicate
 * or racing job never re-runs the AI call for a conversation that already has
 * a generated post-mortem.
 */
export function shouldEnqueuePostMortem(
  stage: string,
  postMortem?: { hypothesis_if_lost?: string | null; winning_signals_if_won?: string[] | null } | null,
): boolean {
  if (!POST_MORTEM_TRIGGER_STAGES.has(stage)) return false;
  const alreadyGenerated =
    !!postMortem?.hypothesis_if_lost ||
    !!(postMortem?.winning_signals_if_won && postMortem.winning_signals_if_won.length > 0);
  return !alreadyGenerated;
}

const PIPELINE_STAGE_ORDER: Record<string, number> = {
  cold: 0,
  touched: 1,
  engaged: 2,
  demo_booked: 3,
  /** Ranks EQUAL to demo_booked, deliberately. A no_show lead really did book a
   *  demo — that booking is exactly the outcome the outreach copy earned, and
   *  it's what this score credits back to the variant via recordOutcome(). Only
   *  the ATTENDANCE failed, and `demo_attended` is gated on >= demo_done (4), so
   *  3 credits the booking without ever claiming the demo happened.
   *
   *  Before this key existed the lookup fell through `?? 0` to the same value as
   *  `cold`, so a booked-then-no-showed lead scored `demo_booked:false` and the
   *  variant that won the booking was penalized as if it had never got a reply —
   *  a direct corruption of the bandit's Beta update (see bandit.ts recordOutcome). */
  no_show: 3,
  demo_done: 4,
  negotiating: 5,
  verbal_yes: 6,
  won: 7,
  onboarding_kickoff: 7,
  onboarding_in_progress: 8,
  activated: 9,
  healthy: 10,
  expansion_ready: 11,
  at_risk: 6,
  churned: 5, // demoted
  lost: 0,
  parked: 2,
  do_not_contact: 0,
};

export interface ScoreOutcome {
  conversation_id: string;
  /** Brand this conversation/score belongs to (surfaced for the
   *  /score card's brand tag). Already resolved here; this just exposes it. */
  brand: string;
  quality_score: number;
  dimensions: ReturnType<typeof computeQualityScore>;
  signals: ConversationSignals;
  verdict: 'won' | 'lost' | 'parked' | 'ongoing';
}

export async function scoreConversation(
  conversation_id: string | Types.ObjectId,
): Promise<ScoreOutcome | null> {
  const convId = typeof conversation_id === 'string' ? new Types.ObjectId(conversation_id) : conversation_id;

  const conv = (await Conversation.findById(convId)) as ConvHydrated | null;
  if (!conv) {
    log.warn({ conversation_id: String(convId) }, 'Conversation not found');
    return null;
  }

  const lead = await Lead.findById(conv.lead_id);
  if (!lead) {
    log.warn({ conversation_id: String(convId) }, 'Lead not found');
    return null;
  }

  const messages = await Message.find({ conversation_id: convId }).sort({ createdAt: 1 });
  const signals = extractSignals(
    conv,
    lead as unknown as Parameters<typeof extractSignals>[1],
    messages as unknown as MessageLike[],
  );

  const result = computeQualityScore(signals);

  const stage = lead.pipeline_stage as string;
  const verdict = computeVerdict(stage);

  // Brand this score files under — resolved once, reused for the
  // persisted row AND the returned outcome.
  const brand = conv.brand ?? lead.brand ?? defaultBrand();

  // Persist. Stamp the CONVERSATION's own brand so a non-default
  // brand's score is filed under that brand — never the ConversationScore schema
  // default thunk (defaultBrand()), which would silently mis-file e.g. a Globex
  // score as Acme on the insert. The filter stays { conversation_id }: a
  // conversation belongs to one brand, so conversation_id is brand-unique
  // transitively (no brand needed in the key, no index change).
  const updatedScore = await ConversationScore.findOneAndUpdate(
    { conversation_id: convId },
    {
      brand,
      lead_id: lead._id,
      conversation_id: convId,
      outcome_score: result.outcome_score,
      engagement_score: result.engagement_score,
      sentiment_arc: result.sentiment_arc,
      progress_velocity: result.progress_velocity,
      friction_score: result.friction_score,
      cost_efficiency: result.cost_efficiency,
      message_quality: result.message_quality,
      quality_score: result.quality_score,
      signals: {
        total_outbound: signals.total_outbound,
        total_inbound: signals.total_inbound,
        reply_ratio: signals.total_outbound > 0 ? signals.total_inbound / signals.total_outbound : 0,
        days_since_first_touch: signals.days_since_first_touch,
        days_since_last_message: lastMessageDaysAgo(conv),
        ai_cost_inr_total: signals.ai_cost_inr_total,
        founder_minutes_involved: signals.founder_minutes_involved,
        approval_first_pass_rate: signals.approval_first_pass_rate,
        sentiment_first_msg: signals.sentiment_first_msg,
        sentiment_last_msg: signals.sentiment_last_msg,
        deal_weight_at_score: lead.deal_weight,
        pipeline_stage_at_score: stage,
        demo_booked: signals.demo_booked,
        demo_done: signals.demo_attended,
        deal_won: signals.deal_won,
        deal_value_inr: signals.deal_value_inr,
        hallucination_flags: signals.hallucination_flags,
      },
      // Dot-notation $set on the two leaf fields ONLY — never a nested
      // `post_mortem: {...}` object. Mongoose auto-wraps a bare (non-`$`)
      // update object into `$set`, and `$set: { post_mortem: {...} }`
      // REPLACES the whole subdocument — silently wiping hypothesis_if_lost /
      // winning_signals_if_won / key_turning_points that
      // generateAndPersistPostMortem() (below) wrote on an earlier terminal
      // transition, every time this function rescores an already-terminal
      // conversation (e.g. via scoreActiveConversations). Dot-paths touch
      // only these two leaves and leave siblings untouched (bug fix, phase
      // ).
      ...(TERMINAL_STAGES.has(stage) && {
        'post_mortem.generated_at': new Date(),
        'post_mortem.verdict': verdict,
      }),
    },
    { upsert: true, returnDocument: 'after' },
  );

  log.info(
    {
      conv_id: String(convId),
      quality_score: result.quality_score,
      stage,
      verdict,
    },
    'Conversation scored + persisted',
  );

  // Fire-and-forget: on a newly deal-terminal transition (won/lost/churned —
  // a strictly narrower set than TERMINAL_STAGES just above, which also
  // covers post-won onboarding lifecycle stages that are NOT deal outcomes),
  // enqueue AI post-mortem generation. shouldEnqueuePostMortem() is the same
  // idempotency gate the job re-checks at execution time (score-conversation
  // .ts's generateAndPersistPostMortem, below) — never blocks this function's
  // return (post-mortems must never block the pipeline).
  if (shouldEnqueuePostMortem(stage, updatedScore?.post_mortem)) {
    enqueue('analytics', { kind: 'generate_post_mortem', target_id: String(convId) }).catch((err: Error) =>
      log.warn({ conv_id: String(convId), err: err.message }, 'Post-mortem enqueue failed (non-fatal)'),
    );
  }

  return {
    conversation_id: String(convId),
    brand,
    quality_score: result.quality_score,
    dimensions: result,
    signals,
    verdict,
  };
}

export async function scoreActiveConversations(
  withinDays = 7,
  brand?: string,
): Promise<{ scored: number; failed: number }> {
  const cutoff = new Date(Date.now() - withinDays * 86400000);
  // when a brand is supplied, scope the active-conv read
  // to that brand via withBrand() (find-style → withBrand, never a brand-less
  // brand-scoped read). Omitted ⇒ all brands — keeps the function callable
  // un-scoped for back-compat (the bandit-outcomes integration test + any caller
  // that wants the whole active set). A conversation belongs to exactly one brand,
  // so per-brand scoping partitions the active set with no overlap or omission.
  const filter = brand
    ? withBrand(brand, { last_activity_at: { $gte: cutoff } })
    : { last_activity_at: { $gte: cutoff } };
  const convs = await Conversation.find(filter).select('_id');

  let scored = 0;
  let failed = 0;
  for (const c of convs) {
    try {
      const r = await scoreConversation(c._id as Types.ObjectId);
      if (r) {
        scored++;
        // close the bandit learning loop. scoreConversation persists
        // the score row; feed it into the variant bandit here so the scheduled
        // path and `/score batch` actually move the Beta arms. (The only other
        // writer — the analytics-worker conversation_score branch — is never
        // enqueued.) Best-effort and isolated: a bandit failure must not affect
        // the scoring tally.
        try {
          await recordOutcomesForConversation(String(c._id), r.brand);
        } catch (err) {
          log.warn(
            { conv_id: String(c._id), err: (err as Error).message },
            'Bandit outcome record failed (non-fatal)',
          );
        }
      } else failed++;
    } catch (err) {
      log.error({ conv_id: String(c._id), err: (err as Error).message }, 'Scoring failed');
      failed++;
    }
  }
  log.info({ scored, failed, total: convs.length, withinDays }, 'Active conversation scoring complete');
  return { scored, failed };
}

// ============================================================
// Signal extraction
// ============================================================
type MessageLike = {
  _id?: unknown;
  direction?: string;
  body?: string;
  createdAt?: Date;
  sent_at?: Date;
  ai_cost_inr?: number;
  approval?: { status?: string; mode?: string; original_draft?: string };
  sentiment?: { label?: string };
  hallucination_flags?: number;
};

function extractSignals(
  conv: ConvHydrated,
  lead: HydratedDocument<{
    deal_weight: number;
    tier: string;
    pipeline_stage: string;
    activated_at?: Date;
  }> &
    Record<string, unknown>,
  messages: MessageLike[],
): ConversationSignals {
  const stage = lead.pipeline_stage;
  const stageVal = PIPELINE_STAGE_ORDER[stage] ?? 0;
  const startedAt = conv.started_at?.getTime() ?? messages[0]?.createdAt?.getTime() ?? Date.now();
  const daysSinceStart = Math.max(1, (Date.now() - startedAt) / 86400000);

  // Outcome signals
  const demo_booked = stageVal >= PIPELINE_STAGE_ORDER.demo_booked!;
  const demo_attended = stageVal >= PIPELINE_STAGE_ORDER.demo_done!;
  const deal_won = stageVal >= PIPELINE_STAGE_ORDER.won!;
  // activated_at is a real, typed Lead schema field —
  // no forward-compat cast needed anymore.
  const activatedAt = lead.activated_at;
  const churned_within_60d = stage === 'churned' && !!activatedAt &&
    (Date.now() - activatedAt.getTime()) / 86400000 < 60;

  // Tier-based expected deal value when actual not yet recorded. REPORTING ONLY
  // (post-mortem + ConversationScore) — never an outcome signal, since it is
  // non-zero for every tiered lead from creation. See outcomeScore's note.
  const tier = lead.tier;
  const expectedValueInr = tier === 'A' ? 200000 : tier === 'B' ? 60000 : tier === 'C' ? 12000 : 0;
  const deal_value_inr = (lead as { deal_value_inr?: number }).deal_value_inr ?? expectedValueInr;
  // ACTUAL money, no tier fallback — `Lead.revenue_inr`, written only by
  // advanceLeadToWon's CAS from the Razorpay paid webhook.
  const revenue_recorded_inr = (lead as { revenue_inr?: number }).revenue_inr ?? 0;

  // Engagement
  const total_outbound = conv.total_outbound ?? 0;
  const total_inbound = conv.total_inbound ?? 0;
  const inbounds = messages.filter((m) => m.direction === 'inbound');
  const avg_reply_length =
    inbounds.length > 0
      ? inbounds.reduce((s, m) => s + (m.body?.length ?? 0), 0) / inbounds.length
      : 0;
  const conversation_turn_count = conv.total_turns ?? messages.length;

  // Time to first reply (after first outbound)
  let time_to_first_reply_minutes = 0;
  const firstOutbound = messages.find((m) => m.direction === 'outbound' && m.sent_at);
  if (firstOutbound?.sent_at) {
    const firstInbound = messages.find(
      (m) => m.direction === 'inbound' && m.createdAt && firstOutbound.sent_at && m.createdAt > firstOutbound.sent_at,
    );
    if (firstInbound?.createdAt) {
      time_to_first_reply_minutes =
        (firstInbound.createdAt.getTime() - firstOutbound.sent_at.getTime()) / 60000;
    }
  }

  // Sentiment (per inbound, if classifier was run)
  const inboundSentiments = inbounds
    .map((m) => m.sentiment?.label)
    .filter((s): s is 'positive' | 'neutral' | 'negative' | 'confused' =>
      ['positive', 'neutral', 'negative', 'confused'].includes(s ?? ''),
    );
  const sentiment_first_msg = inboundSentiments[0] ?? null;
  const sentiment_last_msg = inboundSentiments[inboundSentiments.length - 1] ?? null;

  // Progress
  const deal_weight_delta = (lead.deal_weight ?? 0) - 10; // default start was 10
  // Without a stored per-conversation stage history, approximate forward transitions
  // from turn count: a conversation can realistically advance at most 1 stage per 5
  // turns. This caps imported-at-high-stage leads (few turns → few estimated
  // transitions) while preserving genuine signal for active conversations.
  // Tech debt: accurate fix requires storing `starting_stage` on the Conversation
  // document (a future pass) to compute actual transitions.
  const pipeline_stage_movement = Math.min(stageVal, Math.floor(conversation_turn_count / 5));

  // Friction
  const gaps = computeGaps(messages);
  const dead_silence_periods = gaps.filter((g) => g > 48).length;
  const turn_count_to_next_stage =
    pipeline_stage_movement > 0 ? conversation_turn_count / pipeline_stage_movement : conversation_turn_count;

  // Followups → ghosting estimate
  let ghosting_after_n_followups = 0;
  let consecutiveOutboundsSinceLastInbound = 0;
  for (const m of messages) {
    if (m.direction === 'outbound') consecutiveOutboundsSinceLastInbound++;
    else if (m.direction === 'inbound') consecutiveOutboundsSinceLastInbound = 0;
  }
  if (total_inbound === 0 && total_outbound > 0) ghosting_after_n_followups = total_outbound;
  else if (consecutiveOutboundsSinceLastInbound >= 3) ghosting_after_n_followups = consecutiveOutboundsSinceLastInbound;

  // Cost
  const ai_cost_inr_total = messages.reduce((s, m) => s + (m.ai_cost_inr ?? 0), 0);

  // Quality
  const outbounds = messages.filter((m) => m.direction === 'outbound');
  const approved = outbounds.filter((m) => {
    const status = m.approval?.status;
    return status === 'sent' || status === 'approved';
  });
  const drafts_edited = outbounds.filter((m) => m.approval?.original_draft && m.approval.original_draft !== m.body).length;
  const drafts_rejected = outbounds.filter((m) => m.approval?.status === 'rejected').length;
  const approval_first_pass_rate =
    outbounds.length > 0 ? (approved.length - drafts_edited) / outbounds.length : 0.5;

  const approvals_required = outbounds.filter((m) => m.approval?.mode === 'review').length;
  const founder_minutes_involved = drafts_edited * 1.5 + drafts_rejected * 0.5 + approvals_required * 0.25;

  // The grounding-check + price-guard stamp Message.hallucination_flags per
  // outbound draft (orchestrator.ts's createDraftAndRoute) — sum across this
  // conversation's outbound messages so the existing messageQualityScore()
  // -20-per-flag penalty (conversation-scoring.ts) is fed real data instead
  // of a hardcoded 0.
  const hallucination_flags = outbounds.reduce((s, m) => s + (m.hallucination_flags ?? 0), 0);

  return {
    demo_booked,
    demo_attended,
    deal_won,
    churned_within_60d,
    deal_value_inr,
    revenue_recorded_inr,

    total_outbound,
    total_inbound,
    avg_reply_length,
    conversation_turn_count,
    time_to_first_reply_minutes,

    sentiment_first_msg,
    sentiment_last_msg,

    deal_weight_delta,
    days_since_first_touch: daysSinceStart,
    pipeline_stage_movement,

    turn_count_to_next_stage,
    dead_silence_periods,
    ghosting_after_n_followups,

    ai_cost_inr_total,
    founder_minutes_involved,
    approvals_required,

    approval_first_pass_rate: Math.max(0, approval_first_pass_rate),
    drafts_rejected,
    drafts_edited,
    hallucination_flags,
  };
}

function computeGaps(messages: MessageLike[]): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < messages.length; i++) {
    const prev = messages[i - 1]!.createdAt;
    const curr = messages[i]!.createdAt;
    if (!prev || !curr) continue;
    const hours = (curr.getTime() - prev.getTime()) / 3600000;
    gaps.push(hours);
  }
  return gaps;
}

function lastMessageDaysAgo(conv: ConvHydrated): number | null {
  if (!conv.last_activity_at) return null;
  return (Date.now() - conv.last_activity_at.getTime()) / 86400000;
}

function computeVerdict(stage: string): 'won' | 'lost' | 'parked' | 'ongoing' {
  if (
    stage === 'won' ||
    stage === 'activated' ||
    stage === 'healthy' ||
    stage === 'expansion_ready'
  ) {
    return 'won';
  }
  if (stage === 'lost' || stage === 'do_not_contact' || stage === 'churned') {
    return 'lost';
  }
  if (stage === 'parked') return 'parked';
  return 'ongoing';
}

// ============================================================
// Post-mortem generation — job-side orchestration.
// ============================================================

export interface GenerateAndPersistPostMortemResult {
  ok: boolean;
  reason?: 'already_generated' | 'not_terminal' | 'conversation_not_found' | 'lead_not_found' | 'generation_failed';
  ai_cost_inr?: number;
}

/**
 * `generate_post_mortem` analytics job body — loads the conversation/lead/
 * messages + the latest persisted ConversationScore signals, calls the pure
 * generatePostMortem(), and persists the result via the SAME
 * dot-notation $set pattern scoreConversation() uses above (never a full
 * `post_mortem: {...}` replace, so a later rescore of this conversation can't
 * clobber it back).
 *
 * Idempotent by construction: shouldEnqueuePostMortem() gates both the
 * enqueue-time check in scoreConversation() and this execution-time check, so
 * a duplicate/racing job for an already-post-mortemed conversation returns
 * `{ ok: true, reason: 'already_generated' }` WITHOUT ever calling the AI —
 * no duplicate spend.
 */
export async function generateAndPersistPostMortem(
  conversation_id: string | Types.ObjectId,
): Promise<GenerateAndPersistPostMortemResult> {
  const convId = typeof conversation_id === 'string' ? new Types.ObjectId(conversation_id) : conversation_id;

  const conv = (await Conversation.findById(convId)) as ConvHydrated | null;
  if (!conv) {
    log.warn({ conversation_id: String(convId) }, 'Post-mortem: conversation not found');
    return { ok: false, reason: 'conversation_not_found' };
  }
  const lead = await Lead.findById(conv.lead_id);
  if (!lead) {
    log.warn({ conversation_id: String(convId) }, 'Post-mortem: lead not found');
    return { ok: false, reason: 'lead_not_found' };
  }

  const stage = lead.pipeline_stage as string;
  const existingScore = (await ConversationScore.findOne({
    conversation_id: convId,
  })) as HydratedDocument<ConversationScoreDoc> | null;

  if (!shouldEnqueuePostMortem(stage, existingScore?.post_mortem)) {
    const already = !!(
      existingScore?.post_mortem?.hypothesis_if_lost ||
      existingScore?.post_mortem?.winning_signals_if_won?.length
    );
    log.debug(
      { conversation_id: String(convId), stage, already },
      'Post-mortem: skipping — already generated or stage not deal-terminal (idempotent no-op)',
    );
    return { ok: true, reason: already ? 'already_generated' : 'not_terminal' };
  }

  const verdict = computeVerdict(stage) as PostMortemVerdict;
  const messages = await Message.find({ conversation_id: convId }).sort({ createdAt: 1 });
  const brand = conv.brand ?? lead.brand ?? defaultBrand();

  const genResult = await generatePostMortem({
    lead_id: String(lead._id),
    conversation_id: String(convId),
    brand,
    business_name: (lead as unknown as { business_name?: string }).business_name,
    verdict,
    messages: messages.map((m) => ({
      direction: m.direction,
      body: m.body,
      sentiment: m.sentiment?.label ? { label: m.sentiment.label } : null,
      variant_label: m.variant_label ?? null,
      createdAt: m.createdAt,
    })),
    signals: existingScore
      ? {
          quality_score: existingScore.quality_score,
          outcome_score: existingScore.outcome_score,
          engagement_score: existingScore.engagement_score,
          sentiment_arc: existingScore.sentiment_arc,
          deal_weight_at_score: existingScore.signals?.deal_weight_at_score ?? undefined,
          ai_cost_inr_total: existingScore.signals?.ai_cost_inr_total ?? undefined,
          deal_value_inr: existingScore.signals?.deal_value_inr ?? undefined,
          demo_booked: existingScore.signals?.demo_booked ?? undefined,
          demo_done: existingScore.signals?.demo_done ?? undefined,
        }
      : undefined,
  });

  if (!genResult.ok) {
    log.warn({ conversation_id: String(convId), reason: genResult.reason }, 'Post-mortem generation failed');
    return { ok: false, reason: 'generation_failed' };
  }

  // Same dot-notation discipline as scoreConversation()'s persist above —
  // touches only the post_mortem leaves this call produced, never the whole
  // subdocument.
  await ConversationScore.findOneAndUpdate(
    { conversation_id: convId },
    {
      'post_mortem.generated_at': genResult.post_mortem.generated_at,
      'post_mortem.verdict': genResult.post_mortem.verdict,
      ...(genResult.post_mortem.hypothesis_if_lost !== undefined && {
        'post_mortem.hypothesis_if_lost': genResult.post_mortem.hypothesis_if_lost,
      }),
      ...(genResult.post_mortem.winning_signals_if_won !== undefined && {
        'post_mortem.winning_signals_if_won': genResult.post_mortem.winning_signals_if_won,
      }),
      'post_mortem.key_turning_points': genResult.post_mortem.key_turning_points,
    },
    { upsert: true },
  );

  log.info(
    { conversation_id: String(convId), verdict, ai_cost_inr: genResult.ai_cost_inr },
    'Post-mortem generated + persisted',
  );

  // Fire-and-forget: a newly-won post-mortem is exactly when
  // this conversation's traces become "qualifying" for few-shot retrieval —
  // enqueue a brand-scoped embed pass. embedQualifyingTraces() is idempotent
  // (only touches un-embedded traces), so this never duplicates spend even if
  // the same conversation somehow re-triggers. Never blocks this function's
  // return (same NFR as the post-mortem enqueue in scoreConversation above).
  if (verdict === 'won') {
    enqueue('analytics', { kind: 'few_shot_embed_sweep', brand }).catch((err: Error) =>
      log.warn({ conversation_id: String(convId), brand, err: err.message }, 'Few-shot embed enqueue failed (non-fatal)'),
    );
  }

  return { ok: true, ai_cost_inr: genResult.ai_cost_inr };
}

/** Test seam — exposes extractSignals for direct unit testing. Never import in production code. */
export { extractSignals as _extractSignalsForTest };
