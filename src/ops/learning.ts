/**
 * Learning + QA surfaces: bandit arms, conversation traces, the decision queue,
 * conversation scoring, sentiment, per-lead audit, and eval history.
 *
 * Most of this is read-only, but three operations spend real money and are
 * marked as such at the HTTP layer (they require explicit confirmation):
 *   - `scoreOneConversation` — one AI call per invocation;
 *   - `reclassifySentiment`  — one Haiku call, no cache;
 *   - `refreshTraces`        — an N+1 sweep over up to 500 traces per brand.
 *
 * Every read here adds the `{ brand }` clause the Telegram versions omit. That
 * is not a stylistic preference: `/bandit list`, `/traces approve`,
 * `/decisions`, `/score top` and `/sentiment` all run un-brand-scoped queries
 * today, so on a multi-brand deployment they read (and in `/traces approve`'s
 * case, WRITE) across the tenant boundary. The console does not inherit that.
 */

import { Types } from 'mongoose';
import { VariantStats } from '../db/models/variant-stats.js';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { PendingDecision } from '../db/models/pending-decision.js';
import { ConversationScore } from '../db/models/conversation-score.js';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { EvalRun } from '../db/models/eval-run.js';
import { withBrand } from '../db/brand-scope.js';
import { scoreConversation } from '../learning/score-conversation.js';
import { classifySentiment } from '../conversation/sentiment-classifier.js';
import { refreshTraceOutcomes } from '../conversation-traces/outcome-refresh.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:learning');

// ─────────────────────────────────────────────────────────── bandit arms

export interface BanditArm {
  intent_key: string;
  variant_letter: string;
  alpha: number;
  beta: number;
  /** Beta(α,β) mean — the arm's current estimated success rate. */
  mean: number;
  trials: number;
  updated_at: string | null;
}

export async function listBanditArms(
  brand: string,
  opts: { intent?: string; limit?: number } = {},
): Promise<OpsResult<{ arms: BanditArm[] }>> {
  const filter: Record<string, unknown> = {};
  if (opts.intent) filter['intent_key'] = opts.intent;

  const rows = await VariantStats.find(withBrand(brand, filter))
    .sort({ intent_key: 1, variant_letter: 1 })
    .limit(Math.min(Math.max(1, opts.limit ?? 200), 500))
    .lean();

  return opsOk({
    arms: rows.map((r) => {
      const x = r as Record<string, unknown>;
      const alpha = (x['alpha'] as number | undefined) ?? 1;
      const beta = (x['beta'] as number | undefined) ?? 1;
      return {
        intent_key: String(x['intent_key'] ?? ''),
        variant_letter: String(x['variant_letter'] ?? ''),
        alpha,
        beta,
        mean: alpha + beta > 0 ? alpha / (alpha + beta) : 0,
        // Beta(2,2) is the seeded prior, so trials is the mass added since.
        trials: Math.max(0, alpha + beta - 4),
        updated_at: x['updatedAt'] instanceof Date ? (x['updatedAt'] as Date).toISOString() : null,
      };
    }),
  });
}

// ──────────────────────────────────────────────────── conversation traces

export async function getTraceStats(
  brand: string,
  days = 30,
): Promise<OpsResult<{ window_days: number; total: number; training_eligible: number; gold: number }>> {
  const since = new Date(Date.now() - Math.min(Math.max(1, days), 365) * 86400000);
  const [total, eligible, gold] = await Promise.all([
    ConversationTrace.countDocuments(withBrand(brand, { createdAt: { $gte: since } })),
    ConversationTrace.countDocuments(withBrand(brand, { training_eligible: true })),
    ConversationTrace.countDocuments(withBrand(brand, { gold: true })),
  ]);
  return opsOk({ window_days: days, total, training_eligible: eligible, gold });
}

/**
 * Mark a trace as an operator-curated gold example.
 *
 * Brand-scoped, unlike the Telegram version's raw `findByIdAndUpdate` — which
 * lets an operator in one brand mark another brand's trace.
 */
export async function markTraceGold(
  brand: string,
  traceId: string,
  gold: boolean,
  actor: OpsActor,
): Promise<OpsResult<{ trace_id: string; gold: boolean }>> {
  if (!Types.ObjectId.isValid(traceId)) return opsFail('invalid', 'trace id is not a valid ObjectId');

  const updated = await ConversationTrace.findOneAndUpdate(
    withBrand(brand, { _id: new Types.ObjectId(traceId) }),
    { $set: { gold, gold_marked_by: actor.label, gold_marked_at: new Date() } },
    { returnDocument: 'after' },
  );
  if (!updated) return opsFail('not_found', 'trace not found in this brand');

  log.info({ trace_id: traceId, gold, actor: actor.label }, 'Trace gold flag set from ops console');
  return opsOk({ trace_id: traceId, gold });
}

/** HEAVY: an N+1 sweep over up to `limit` traces. No AI, but slow. */
export async function refreshTraces(
  actor: OpsActor,
  limit = 500,
): Promise<OpsResult<{ scanned: number; updated: number }>> {
  const result = await refreshTraceOutcomes(Math.min(Math.max(1, limit), 500));
  log.info({ actor: actor.label, ...result }, 'Trace outcomes refreshed from ops console');
  return opsOk({
    scanned: (result as { scanned?: number }).scanned ?? 0,
    updated: (result as { updated?: number }).updated ?? 0,
  });
}

// ─────────────────────────────────────────────────────── decision queue

export interface DecisionRow {
  id: string;
  kind: string | null;
  summary: string;
  detail: string | null;
  status: string;
  created_at: string | null;
}

export async function listDecisions(
  brand: string,
  opts: { status?: string; limit?: number } = {},
): Promise<OpsResult<{ decisions: DecisionRow[]; total: number }>> {
  const filter: Record<string, unknown> = { status: opts.status ?? 'open' };
  const scoped = withBrand(brand, filter);
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);

  const [rows, total] = await Promise.all([
    PendingDecision.find(scoped).sort({ createdAt: -1 }).limit(limit).lean(),
    PendingDecision.countDocuments(scoped),
  ]);

  return opsOk({
    total,
    decisions: rows.map((d) => {
      const x = d as Record<string, unknown>;
      return {
        id: String(x['_id']),
        kind: (x['kind'] as string | undefined) ?? null,
        summary: String(x['summary'] ?? x['title'] ?? ''),
        detail: (x['detail'] as string | undefined) ?? (x['body'] as string | undefined) ?? null,
        status: String(x['status'] ?? 'open'),
        created_at: x['createdAt'] instanceof Date ? (x['createdAt'] as Date).toISOString() : null,
      };
    }),
  });
}

/**
 * Resolve a decision BY ID.
 *
 * Telegram also accepts a positional index (`/decisions approve 2`), which
 * races the list it was read from — item 2 can shift between render and tap.
 * The console only ever addresses decisions by id, and CASes on `status:'open'`
 * so a double resolution is a conflict rather than a silent overwrite.
 */
export async function resolveDecision(
  brand: string,
  decisionId: string,
  resolution: 'approved' | 'dismissed',
  actor: OpsActor,
): Promise<OpsResult<{ id: string; status: string }>> {
  if (!Types.ObjectId.isValid(decisionId)) return opsFail('invalid', 'decision id is not a valid ObjectId');
  if (resolution !== 'approved' && resolution !== 'dismissed') {
    return opsFail('invalid', 'resolution must be "approved" or "dismissed"');
  }

  const updated = await PendingDecision.findOneAndUpdate(
    withBrand(brand, { _id: new Types.ObjectId(decisionId), status: 'open' }),
    { $set: { status: resolution, resolved_at: new Date(), resolved_by: actor.label } },
    { returnDocument: 'after' },
  );

  if (!updated) {
    const exists = await PendingDecision.findOne(withBrand(brand, { _id: new Types.ObjectId(decisionId) }))
      .select('status')
      .lean();
    if (!exists) return opsFail('not_found', 'decision not found');
    return opsFail('conflict', `decision is already ${(exists as { status?: string }).status}`);
  }

  log.info({ decision_id: decisionId, resolution, actor: actor.label }, 'Decision resolved from ops console');
  return opsOk({ id: decisionId, status: resolution });
}

// ──────────────────────────────────────────────────── conversation scores

export interface ScoreRow {
  conversation_id: string;
  lead_id: string | null;
  business_name: string | null;
  score: number | null;
  scored_at: string | null;
}

/** Best/worst scored conversations. Read-only — no AI. */
export async function listScores(
  brand: string,
  opts: { order?: 'top' | 'bottom'; limit?: number } = {},
): Promise<OpsResult<{ scores: ScoreRow[] }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);
  const dir = opts.order === 'bottom' ? 1 : -1;

  const rows = await ConversationScore.find(withBrand(brand, {}))
    .sort({ score: dir })
    .limit(limit)
    .lean();

  // Batched lead read rather than the per-row lookup the Telegram version does.
  const leadIds = [...new Set(rows.map((r) => String((r as { lead_id?: Types.ObjectId }).lead_id)))]
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
  const leads = leadIds.length
    ? await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean()
    : [];
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  return opsOk({
    scores: rows.map((r) => {
      const x = r as Record<string, unknown>;
      return {
        conversation_id: String(x['conversation_id'] ?? ''),
        lead_id: x['lead_id'] ? String(x['lead_id']) : null,
        business_name: nameById.get(String(x['lead_id'])) ?? null,
        score: (x['score'] as number | undefined) ?? null,
        scored_at: x['updatedAt'] instanceof Date ? (x['updatedAt'] as Date).toISOString() : null,
      };
    }),
  });
}

/** SPENDS MONEY — one AI call, and may enqueue a post-mortem. */
export async function scoreOneConversation(
  brand: string,
  conversationId: string,
  actor: OpsActor,
): Promise<OpsResult<{ conversation_id: string; outcome: string; score: number | null }>> {
  if (!Types.ObjectId.isValid(conversationId)) {
    return opsFail('invalid', 'conversation id is not a valid ObjectId');
  }

  // Brand is NOT a parameter — scoreConversation resolves it from the
  // conversation itself. The brand check below is what keeps a cross-tenant id
  // from being scored via this route.
  const owned = await Conversation.findOne(withBrand(brand, { _id: new Types.ObjectId(conversationId) }))
    .select('_id')
    .lean();
  if (!owned) return opsFail('not_found', 'conversation not found in this brand');

  const result = await scoreConversation(conversationId);
  if (!result) return opsFail('not_found', 'conversation could not be scored');

  log.info({ conversation_id: conversationId, actor: actor.label }, 'Conversation scored from ops console');

  const r = result as unknown as Record<string, unknown>;
  return opsOk({
    conversation_id: conversationId,
    outcome: String(r['outcome'] ?? 'scored'),
    score: (r['score'] as number | undefined) ?? null,
  });
}

// ──────────────────────────────────────────────────────────── sentiment

/** SPENDS MONEY — one Haiku call per invocation, no cache. */
export async function reclassifySentiment(
  brand: string,
  messageId: string,
  actor: OpsActor,
): Promise<OpsResult<{ message_id: string; label: string | null; confidence: number | null; cost_inr: number }>> {
  if (!Types.ObjectId.isValid(messageId)) return opsFail('invalid', 'message id is not a valid ObjectId');

  const message = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(messageId) }));
  if (!message) return opsFail('not_found', 'message not found');

  const result = await classifySentiment(message.body, String(message.lead_id), brand);
  if (!result) return opsFail('invalid', 'message body is empty — nothing to classify');

  await Message.updateOne(
    withBrand(brand, { _id: message._id }),
    {
      $set: {
        'sentiment.label': result.label,
        'sentiment.confidence': result.confidence,
        'sentiment.classified_at': new Date(),
        ...(result.model && { 'sentiment.classifier_model': result.model }),
      },
    },
  );

  log.info({ message_id: messageId, label: result.label, actor: actor.label }, 'Sentiment reclassified from ops console');
  return opsOk({
    message_id: messageId,
    label: result.label ?? null,
    confidence: result.confidence ?? null,
    cost_inr: (result as { cost_inr?: number }).cost_inr ?? 0,
  });
}

// ─────────────────────────────────────────────────────────── lead audit

/** Everything that happened to one lead, stitched across four collections. */
export async function auditLead(
  brand: string,
  leadId: string,
): Promise<
  OpsResult<{
    lead: { id: string; business_name: string; pipeline_stage: string | null; created_at: string | null };
    messages: { id: string; direction: string; channel: string; status: string | null; at: string | null }[];
    scores: { conversation_id: string; score: number | null; at: string | null }[];
    ai_calls: { task: string; model: string | null; cost_inr: number | null; at: string | null }[];
    total_ai_cost_inr: number;
  }>
> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');
  const oid = new Types.ObjectId(leadId);

  const lead = await Lead.findOne(withBrand(brand, { _id: oid }))
    .select('business_name pipeline_stage createdAt')
    .lean();
  if (!lead) return opsFail('not_found', 'lead not found');

  const [messages, scores, aiCalls] = await Promise.all([
    Message.find(withBrand(brand, { lead_id: oid })).sort({ createdAt: -1 }).limit(100).lean(),
    ConversationScore.find(withBrand(brand, { lead_id: oid })).sort({ updatedAt: -1 }).limit(50).lean(),
    AiCallLog.find(withBrand(brand, { lead_id: oid })).sort({ createdAt: -1 }).limit(100).lean(),
  ]);

  const totalCost = aiCalls.reduce(
    (sum, c) => sum + ((c as { cost_inr?: number }).cost_inr ?? 0),
    0,
  );

  return opsOk({
    lead: {
      id: String(lead._id),
      business_name: lead.business_name,
      pipeline_stage: (lead as { pipeline_stage?: string }).pipeline_stage ?? null,
      created_at: (lead as { createdAt?: Date }).createdAt?.toISOString() ?? null,
    },
    messages: messages.map((m) => {
      const x = m as Record<string, unknown>;
      return {
        id: String(x['_id']),
        direction: String(x['direction'] ?? ''),
        channel: String(x['channel'] ?? ''),
        status: ((x['approval'] as { status?: string } | undefined)?.status) ?? null,
        at: x['createdAt'] instanceof Date ? (x['createdAt'] as Date).toISOString() : null,
      };
    }),
    scores: scores.map((s) => {
      const x = s as Record<string, unknown>;
      return {
        conversation_id: String(x['conversation_id'] ?? ''),
        score: (x['score'] as number | undefined) ?? null,
        at: x['updatedAt'] instanceof Date ? (x['updatedAt'] as Date).toISOString() : null,
      };
    }),
    ai_calls: aiCalls.map((c) => {
      const x = c as Record<string, unknown>;
      return {
        task: String(x['task'] ?? ''),
        model: (x['model'] as string | undefined) ?? null,
        cost_inr: (x['cost_inr'] as number | undefined) ?? null,
        at: x['createdAt'] instanceof Date ? (x['createdAt'] as Date).toISOString() : null,
      };
    }),
    total_ai_cost_inr: totalCost,
  });
}

// ────────────────────────────────────────────────────────── eval history

export async function listEvalRuns(
  brand: string,
  limit = 10,
): Promise<OpsResult<{ runs: Record<string, unknown>[] }>> {
  const rows = await EvalRun.find(withBrand(brand, {}))
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(1, limit), 50))
    .lean();

  return opsOk({
    runs: rows.map((r) => {
      const x = r as Record<string, unknown>;
      return {
        id: String(x['_id']),
        status: x['status'] ?? null,
        pass_rate: x['pass_rate'] ?? null,
        total_cases: x['total_cases'] ?? null,
        passed: x['passed'] ?? null,
        failed: x['failed'] ?? null,
        created_at: x['createdAt'] instanceof Date ? (x['createdAt'] as Date).toISOString() : null,
      };
    }),
  });
}
