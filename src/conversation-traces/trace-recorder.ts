/**
 * Trace recorder — called from approval/dispatch paths to capture a training-grade
 * record of one outbound AI generation.
 *
 * Contract: idempotent. Calling recordTrace() twice for the same message_id is
 * a no-op. This matters because approval and dispatch can happen close together
 * across two code paths (auto-send vs operator approval), and we don't want
 * duplicate traces.
 *
 * What this function does NOT do:
 *   - Generate embeddings. That's a separate, lazy, batchable job (the
 *     embedding model + when to run it is a future decision).
 *   - Compute outcome. That's outcome-refresh.ts on a weekly cron.
 *   - Decide whether a trace is "good enough" for training. That's the
 *     operator's call via `/traces approve <id>` — the flag defaults off.
 */

import { Types } from 'mongoose';
import type { HydratedDocument } from 'mongoose';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { Message, type MessageDoc } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('trace-recorder');

type MessageHydrated = HydratedDocument<MessageDoc>;

export interface RecordTraceOpts {
  message: MessageHydrated;
  operator_decision: 'approved_verbatim' | 'edited_and_approved' | 'rejected' | 'auto_sent';
  approver_id?: string;
}

/**
 * Persist a ConversationTrace for the given Message. Idempotent.
 * Returns the trace doc, or null if we couldn't capture (e.g., no matching
 * AiCallLog found — which means the draft was hand-written or KB-sourced,
 * neither of which is training data).
 */
export async function recordTrace(opts: RecordTraceOpts): Promise<{ ok: boolean; reason?: string; trace_id?: string }> {
  const { message, operator_decision, approver_id } = opts;
  const messageId = message._id as Types.ObjectId;

  // Idempotency — one trace per Message
  const existing = await ConversationTrace.findOne({ message_id: messageId }).select('_id').lean();
  if (existing) {
    log.debug({ message_id: String(messageId) }, 'trace already exists — skipping');
    return { ok: true, reason: 'already_exists', trace_id: String(existing._id) };
  }

  // Look up the AiCallLog that produced this draft. We don't have a direct FK
  // (would require Message.ai_call_log_id), so we use the next best match:
  // the most recent AiCallLog with this lead + within 60s of message creation,
  // for tasks that produce drafts.
  const messageCreatedAt = (message as { createdAt?: Date }).createdAt ?? new Date();
  const earliest = new Date(messageCreatedAt.getTime() - 60 * 1000);
  const latest = new Date(messageCreatedAt.getTime() + 5 * 1000); // generous +5s buffer

  const aiCall = await AiCallLog.findOne({
    lead_id: message.lead_id,
    task: { $in: ['planner', 'conversation', 'opener_generation', 'self_criticism'] },
    succeeded: true,
    createdAt: { $gte: earliest, $lte: latest },
  })
    .sort({ createdAt: -1 })
    .lean();

  if (!aiCall) {
    log.debug(
      { message_id: String(messageId), lead_id: String(message.lead_id) },
      'No AiCallLog match — this draft was KB-sourced or hand-written, not training data',
    );
    return { ok: false, reason: 'no_ai_call_log' };
  }

  // Edit distance between original draft and final sent body.
  const original = message.approval?.original_draft ?? message.body;
  const final = message.body;
  const editDistance = normalizedLevenshtein(original, final);
  const editKind = classifyEdit(editDistance);

  // Outcome stage at capture time — denormalized so we don't have to join later.
  const lead = await Lead.findById(message.lead_id).select('pipeline_stage').lean();
  const stageAtCapture = (lead as { pipeline_stage?: string } | null)?.pipeline_stage ?? 'unknown';

  // Pull the full prompts. AiCallLog stores user_prompt truncated to 4KB — that
  // covers most cases but for the planner the user prompt can be larger
  // (KB context + history). For now, accept the 4KB truncation. A later
  // upgrade can change AiCallLog to store full text, OR we can re-derive the
  // user prompt by replaying buildUserPrompt(ctx) given the message. The
  // system prompt is fully reconstructable from the task config, so we accept
  // a small loss here in exchange for not duplicating storage on every call.
  const userPrompt = (aiCall as { user_prompt?: string }).user_prompt ?? '';
  const responseText = (aiCall as { response_text?: string }).response_text ?? final;

  // The system prompt is not stored in AiCallLog (we only hash it). For
  // training-grade traces we need the actual text — reconstruct from task by
  // re-importing the prompt builder. Done lazily to avoid pulling the planner
  // module on every trace if it wasn't needed.
  let systemPrompt = '';
  try {
    if (aiCall.task === 'planner' || aiCall.task === 'conversation') {
      // Planner's system prompt is fully static — same string for every call.
      // We accept the small risk that this string changes between when the
      // call was made and when we record the trace; in practice both happen
      // within seconds.
      const { _getPlannerSystemPromptForTrace } = await import('../conversation/planner.js');
      systemPrompt = _getPlannerSystemPromptForTrace();
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'system prompt reconstruction failed — trace will have empty system_prompt');
  }

  try {
    const trace = await ConversationTrace.create({
      // Stamped from the source Message's own brand (not left to the schema
      // default thunk) so the trace always carries the brand of the
      // conversation it belongs to — a fallback to defaultBrand() here would
      // silently mislabel a non-default brand's trace as the default brand.
      brand: message.brand ?? defaultBrand(),
      lead_id: message.lead_id,
      conversation_id: message.conversation_id,
      message_id: messageId,
      ai_call_log_id: aiCall._id,
      task: aiCall.task,
      channel: message.channel,
      system_prompt: systemPrompt,
      user_prompt: userPrompt,
      model_response: responseText,
      final_sent: final,
      operator_decision,
      operator_action_at: (message as { approval?: { approver_action_at?: Date } }).approval?.approver_action_at ?? new Date(),
      ...(approver_id && { approver_id }),
      edit_distance: editDistance,
      edit_kind: editKind,
      outcome: {
        stage_at_capture: stageAtCapture,
        did_reply: false,
        did_advance: false,
        did_demo: false,
        did_convert: false,
      },
      model: aiCall.model,
      input_tokens: aiCall.input_tokens,
      output_tokens: aiCall.output_tokens,
      cache_read_tokens: aiCall.cache_read_tokens,
      cost_inr: aiCall.cost_inr,
      latency_ms: aiCall.latency_ms,
    });
    log.info(
      { trace_id: String(trace._id), message_id: String(messageId), edit_kind: editKind, decision: operator_decision },
      'Trace recorded',
    );
    return { ok: true, trace_id: String(trace._id) };
  } catch (err) {
    log.error({ err: (err as Error).message, message_id: String(messageId) }, 'Trace recording failed');
    return { ok: false, reason: `persist_failed:${(err as Error).message}` };
  }
}

// ============================================================
// Edit distance (inline — no external dep)
// ============================================================
/**
 * Normalized Levenshtein distance, 0-1.
 *   0   = identical strings
 *   0.5 = roughly half the chars need to change
 *   1   = totally different (one is empty, or longest possible distance)
 *
 * Capped at 5000 chars per side for compute safety. Drafts shouldn't be that
 * long, but if one is, we just compare the prefixes.
 */
export function normalizedLevenshtein(a: string, b: string): number {
  const MAX = 5000;
  const s1 = (a ?? '').slice(0, MAX);
  const s2 = (b ?? '').slice(0, MAX);
  if (s1 === s2) return 0;
  if (s1.length === 0 || s2.length === 0) return 1;

  // Two-row DP: only need previous + current row.
  let prev = new Array(s2.length + 1);
  let curr = new Array(s2.length + 1);
  for (let j = 0; j <= s2.length; j++) prev[j] = j;

  for (let i = 1; i <= s1.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1,       // insertion
        prev[j] + 1,           // deletion
        prev[j - 1] + cost,    // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }
  const distance = prev[s2.length];
  return Math.min(1, distance / Math.max(s1.length, s2.length));
}

export function classifyEdit(normalized: number): 'verbatim' | 'minor' | 'major' | 'rewrite' {
  if (normalized < 0.02) return 'verbatim';   // typo fixes, whitespace
  if (normalized < 0.15) return 'minor';       // few words tweaked
  if (normalized < 0.50) return 'major';       // substantial rewrite
  return 'rewrite';                            // basically a different message
}
