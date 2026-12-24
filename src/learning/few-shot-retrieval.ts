/**
 * Few-shot retrieval (
 *).
 *
 * Two halves:
 *
 *   1. Population (`embedQualifyingTraces` / `runFewShotEmbeddingSweep`) —
 *      embeds the TRIGGERING inbound message of each won conversation's sent
 *      `ConversationTrace` into `ConversationTrace.embedding`, using the same
 *      `embedTexts()` the docs-RAG/KB-trigger paths already use. Idempotent:
 *      only traces with no embedding yet are considered. Brand-scoped, fire-
 *      and-forget (never blocks a caller — errors are logged and swallowed at
 *      every call site, never thrown into a request/reply path).
 *
 *   2. Retrieval (`retrieveFewShotTraces`) — embeds the CURRENT situation
 *      (`queryText`, e.g. the live inbound message) and returns the top-K
 *      won-conversation traces by cosine similarity against the embedded
 *      index, brand-scoped. Still gated behind BOTH:
 *
 *        1. `learning.few_shot_retrieval.enabled === true` (default false)
 *        2. at least `min_traces` qualifying `won` conversations exist for
 *           the brand (default 50)
 *
 *      "Qualifying" mirrors outcome-mining.ts's own won-post-mortem
 *      definition: `ConversationScore.post_mortem.verdict === 'won'`, brand-
 *      scoped via a hand-written `$match: { brand }` (aggregations are NOT
 *      covered by the brand-guard query middleware).
 *
 * Wired into the live planner path in planner.ts's `planTurn()` as of phase
 * 174 — gated by the same config flag, which still defaults to `false`.
 */

import type { Types } from 'mongoose';
import { ConversationScore } from '../db/models/conversation-score.js';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { Message } from '../db/models/message.js';
import { embedTexts, cosineSimilarity } from './embedding-client.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('learning:few-shot-retrieval');

/** Default gate — off unless configured. */
export const DEFAULT_MIN_TRACES = 50;
/** Default number of top traces to return once both gates pass (brief's K=3 default). */
export const DEFAULT_FEW_SHOT_LIMIT = 3;
/** Default per-brand cap on how many un-embedded traces one population pass processes. */
export const DEFAULT_EMBED_BATCH_LIMIT = 50;

export interface FewShotTrace {
  conversation_id: string;
  quality_score: number;
  /** Cosine similarity of this trace's embedded situation to the query, [-1, 1]. */
  similarity: number;
  /** The triggering inbound message text that this good reply responded to. */
  situation: string;
  /** The reply that was actually sent and led to a won deal. */
  example_reply: string;
  winning_signals_if_won: string[];
  key_turning_points: Array<{ turn?: number; event?: string; deal_weight_delta?: number }>;
}

export interface RetrieveFewShotTracesOptions {
  brand?: string;
  /** Max traces to return once gated. Defaults to DEFAULT_FEW_SHOT_LIMIT (3). */
  limit?: number;
  /** The current situation to find similar past examples for (e.g. the live
   *  inbound message). Required — retrieval with no query text is a no-op. */
  queryText: string;
}

interface FewShotEvalOverride {
  enabled: boolean;
  traces: FewShotTrace[];
}

let _evalOverride: FewShotEvalOverride | null = null;

/**
 * Eval-harness seam — forces the `enabled` gate AND the
 * returned traces directly, bypassing config() and Mongo entirely. Lets
 * `npm run eval`'s few-shot on/off comparison (src/scripts/eval.ts's
 * runFewShotComparison) exercise the REAL prompt-injection + planner-call
 * code path deterministically, without depending on live won-conversation
 * volume or writing synthetic fixture data into whatever Mongo the script is
 * connected to. Mirrors the module-level override pattern
 * `__setQualityWeightsOverride` uses in conversation-scoring.ts. Pass `null`
 * to restore normal config()-driven + DB-backed behavior.
 */
export function __setFewShotEvalOverride(v: FewShotEvalOverride | null): void {
  _evalOverride = v;
}

interface QualifyingScore {
  conversation_id: Types.ObjectId;
  quality_score: number;
  winning_signals_if_won?: string[];
  key_turning_points?: Array<{ turn?: number; event?: string; deal_weight_delta?: number }>;
}

/**
 * Reads top-K `ConversationTrace` docs (by embedding cosine similarity to
 * `queryText`) whose linked `ConversationScore.post_mortem.verdict === 'won'`,
 * for use as few-shot examples in the planner prompt — but ONLY once the
 * config flag is on AND enough qualifying traces exist. Otherwise this no-ops
 * (logs + returns `[]`) — it never throws, and makes no writes.
 */
export async function retrieveFewShotTraces(
  opts: RetrieveFewShotTracesOptions,
): Promise<FewShotTrace[]> {
  const brand = opts.brand ?? defaultBrand();
  const cfg = config().agent.learning?.few_shot_retrieval;
  const enabled = _evalOverride ? _evalOverride.enabled : cfg?.enabled === true;
  const minTraces = cfg?.min_traces ?? DEFAULT_MIN_TRACES;

  if (!enabled) {
    log.info({ brand }, 'Few-shot retrieval disabled by config — no-op');
    return [];
  }

  if (!opts.queryText || opts.queryText.trim().length === 0) {
    log.info({ brand }, 'Few-shot retrieval called with no queryText — no-op');
    return [];
  }

  if (_evalOverride) {
    const limit = opts.limit ?? DEFAULT_FEW_SHOT_LIMIT;
    const top = _evalOverride.traces.slice(0, limit);
    log.info({ brand, returned: top.length }, 'Few-shot traces retrieved (eval-harness override, no DB touch)');
    return top;
  }

  // Aggregations are NOT covered by the brand-guard query middleware — every
  // pipeline below hand-writes $match: { brand } as its first stage.
  const baseMatch = { brand, 'post_mortem.verdict': 'won' as const };
  const scoreDocs = await ConversationScore.aggregate<QualifyingScore>([
    { $match: baseMatch },
    {
      $project: {
        conversation_id: 1,
        quality_score: 1,
        winning_signals_if_won: '$post_mortem.winning_signals_if_won',
        key_turning_points: '$post_mortem.key_turning_points',
      },
    },
  ]);

  if (scoreDocs.length < minTraces) {
    log.info(
      { brand, qualifyingCount: scoreDocs.length, minTraces },
      'Few-shot retrieval gated — below min_traces threshold, no-op',
    );
    return [];
  }

  const scoreByConvId = new Map(scoreDocs.map((d) => [String(d.conversation_id), d]));
  const conversationIds = scoreDocs.map((d) => d.conversation_id);

  const embeddedTraces = await ConversationTrace.find(
    {
      brand,
      conversation_id: { $in: conversationIds },
      embedding: { $exists: true, $not: { $size: 0 } },
    },
    { conversation_id: 1, embedding: 1, final_sent: 1, embedding_source_text: 1 },
  ).lean();

  if (embeddedTraces.length === 0) {
    log.info(
      { brand, qualifyingCount: scoreDocs.length },
      'Few-shot retrieval — no embedded traces yet for this brand, no-op',
    );
    return [];
  }

  const queryResult = await embedTexts([opts.queryText], { brand });
  const queryVec = queryResult.vectors[0];
  if (!queryVec) return [];

  const ranked = embeddedTraces
    .map((t) => ({
      trace: t,
      similarity: cosineSimilarity(queryVec, (t.embedding as number[] | undefined) ?? []),
    }))
    .sort((a, b) => b.similarity - a.similarity);

  const limit = opts.limit ?? DEFAULT_FEW_SHOT_LIMIT;
  const top = ranked.slice(0, limit);

  log.info(
    { brand, qualifyingCount: scoreDocs.length, candidates: embeddedTraces.length, returned: top.length },
    'Few-shot traces retrieved',
  );

  return top.map(({ trace, similarity }) => {
    const score = scoreByConvId.get(String(trace.conversation_id));
    return {
      conversation_id: String(trace.conversation_id),
      quality_score: score?.quality_score ?? 0,
      similarity,
      situation: trace.embedding_source_text ?? '',
      example_reply: trace.final_sent ?? '',
      winning_signals_if_won: score?.winning_signals_if_won ?? [],
      key_turning_points: score?.key_turning_points ?? [],
    };
  });
}

// ============================================================
// Population — embedding index build
// ============================================================

export interface EmbedQualifyingTracesResult {
  embedded: number;
  skipped: number;
  considered: number;
}

/**
 * Idempotently embeds the triggering-inbound-message text of every not-yet-
 * embedded, actually-sent `ConversationTrace` linked to a `won` conversation
 * for `brand`. Never throws — a batch/AI failure is logged and surfaced via
 * the returned counts, so a caller running this fire-and-forget can `.catch`
 * defensively without ever seeing an unhandled rejection here.
 */
export async function embedQualifyingTraces(
  opts: { brand: string; limit?: number },
): Promise<EmbedQualifyingTracesResult> {
  const { brand } = opts;
  const limit = opts.limit ?? DEFAULT_EMBED_BATCH_LIMIT;

  const qualifyingScores = await ConversationScore.find(
    { brand, 'post_mortem.verdict': 'won' },
    { conversation_id: 1 },
  ).lean();
  const qualifyingIds = qualifyingScores.map((s) => s.conversation_id);
  if (qualifyingIds.length === 0) {
    return { embedded: 0, skipped: 0, considered: 0 };
  }

  // Idempotency: only traces with no embedding yet (absent or empty array —
  // Mongoose gives arrays no default, so an unembedded doc may lack the key
  // entirely). Only traces that were actually sent are useful examples.
  const candidates = await ConversationTrace.find({
    brand,
    conversation_id: { $in: qualifyingIds },
    triggering_inbound_id: { $exists: true, $ne: null },
    operator_decision: { $ne: 'rejected' },
    $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }],
  })
    .limit(limit)
    .lean();

  if (candidates.length === 0) {
    return { embedded: 0, skipped: 0, considered: 0 };
  }

  const triggerIds = candidates.map((c) => c.triggering_inbound_id).filter(Boolean);
  const triggerMsgs = await Message.find(withBrand(brand, { _id: { $in: triggerIds } }), { body: 1 }).lean();
  const bodyById = new Map(triggerMsgs.map((m) => [String(m._id), m.body]));

  const embeddable = candidates
    .map((c) => ({ trace: c, text: bodyById.get(String(c.triggering_inbound_id)) }))
    .filter((x): x is { trace: (typeof candidates)[number]; text: string } => !!x.text && x.text.trim().length > 0);

  const skipped = candidates.length - embeddable.length;
  if (embeddable.length === 0) {
    return { embedded: 0, skipped, considered: candidates.length };
  }

  const result = await embedTexts(
    embeddable.map((e) => e.text),
    { brand },
  );

  await Promise.all(
    embeddable.map((e, i) =>
      ConversationTrace.updateOne(
        { _id: e.trace._id },
        {
          $set: {
            embedding: result.vectors[i] ?? [],
            embedding_model: result.model,
            embedding_source_text: e.text,
          },
        },
      ),
    ),
  );

  log.info(
    { brand, embedded: embeddable.length, skipped, considered: candidates.length, model: result.model },
    'Few-shot traces embedded',
  );

  return { embedded: embeddable.length, skipped, considered: candidates.length };
}

export interface FewShotEmbeddingSweepResult {
  ok: true;
  embedded: number;
  skipped: number;
  per_brand: Array<{ brand: string; embedded: number; skipped: number }>;
}

/**
 * Per-brand-fairness sweep (mirrors maintenance.ts's reEnrichmentSweep,
 *): `limit` applies PER brand, brand set is enumerateBrands()'s
 * registry ∪ defaultBrand() ∪ every brand with a won conversation right now.
 */
export async function runFewShotEmbeddingSweep(
  limit = DEFAULT_EMBED_BATCH_LIMIT,
): Promise<FewShotEmbeddingSweepResult> {
  const dataDrivenBrands = (
    await ConversationScore.distinct('brand', { 'post_mortem.verdict': 'won' })
  ).filter((b): b is string => typeof b === 'string' && b.length > 0);
  const brands = enumerateBrands(dataDrivenBrands);

  let embedded = 0;
  let skipped = 0;
  const per_brand: Array<{ brand: string; embedded: number; skipped: number }> = [];
  for (const brand of brands) {
    const res = await embedQualifyingTraces({ brand, limit });
    embedded += res.embedded;
    skipped += res.skipped;
    per_brand.push({ brand, embedded: res.embedded, skipped: res.skipped });
  }

  log.info({ embedded, skipped, brands: per_brand.length }, 'Few-shot embedding sweep complete (per-brand)');
  return { ok: true, embedded, skipped, per_brand };
}
