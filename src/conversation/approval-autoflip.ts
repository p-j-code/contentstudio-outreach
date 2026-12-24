/**
 * Approval auto-flip.
 *
 * Implements approval_matrix.yaml > learning_promotions.auto_flip_to_auto_after.
 * For each approval stage that currently defaults to `review`, counts recent
 * operator decisions (from ConversationTrace, within sample_window_days). If the
 * stage has >= consecutive_approvals leading `approved_verbatim` decisions AND an
 * approval rate >= approval_rate_min, it flips that stage to `auto` via the
 * ApprovalOverride store and notifies the operator. Reversible via /approval revert.
 *
 * The approval stage is NOT stored on the trace (no schema change permitted), so
 * we re-derive it at job time from the trace's Message.variant_label + the same
 * intentToApprovalStage mapping the orchestrator uses. Never flips under
 * kill_switch or shadow_mode.
 */

import { ConversationTrace } from '../db/models/conversation-trace.js';
import { Message } from '../db/models/message.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { intentToApprovalStage } from './orchestrator.js';
import type { PipelineStage } from './planner.js';
import { setOverride, getOverrideMode, refreshOverrideCache } from './approval-overrides.js';
import { isKillSwitchActive } from '../engagement/halt-flag.js';
import { sendToOperator } from '../telegram/bot.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('approval-autoflip');

type Decision = 'approved_verbatim' | 'edited_and_approved' | 'rejected' | 'auto_sent';

/**
 * Derive (intent, source) from a Message.variant_label:
 *   "KB:intent/A" / "KB-semantic:intent/B" / "cache:intent" → source 'kb'
 *   "AI:intent" → source 'ai'
 */
export function parseVariantLabelForStage(label: string): { intent: string; source: 'kb' | 'ai' } | null {
  let m = label.match(/^KB(?:-\w+)?:([^/]+)(?:\/[A-Za-z0-9_]+)?$/);
  if (m?.[1]) return { intent: m[1], source: 'kb' };
  m = label.match(/^cache:(.+)$/);
  if (m?.[1]) return { intent: m[1], source: 'kb' };
  m = label.match(/^AI:(.+)$/);
  if (m?.[1]) return { intent: m[1], source: 'ai' };
  return null;
}

/**
 * Pure: given decisions newest-first, return the leading verbatim streak, the
 * approval rate, and the sample size. `auto_sent` rows are ignored (transparent);
 * the streak resets on the first `edited_and_approved` or `rejected`.
 */
export function countVerbatimStreak(decisionsNewestFirst: Decision[]): {
  consecutive: number;
  rate: number;
  sample: number;
} {
  const considered = decisionsNewestFirst.filter((d) => d !== 'auto_sent');
  let consecutive = 0;
  for (const d of considered) {
    if (d === 'approved_verbatim') consecutive++;
    else break;
  }
  const verbatim = considered.filter((d) => d === 'approved_verbatim').length;
  const sample = considered.length;
  return { consecutive, rate: sample > 0 ? verbatim / sample : 0, sample };
}

export async function runApprovalAutoflip(): Promise<{ flipped: string[]; evaluated: number; skipped?: string }> {
  const am = config().approvalMatrix;

  // Hard guards — never flip in these states.
  if (am.global_overrides?.kill_switch) return { flipped: [], evaluated: 0, skipped: 'kill_switch' };
  if (config().isShadowMode()) return { flipped: [], evaluated: 0, skipped: 'shadow_mode' };
  // never graduate a stage to auto while the operator kill-switch (persisted
  // halt / `/pause`) is armed — a killed system must not quietly become MORE
  // autonomous. Mirrors the shadow/kill_switch guards above.
  if (await isKillSwitchActive()) return { flipped: [], evaluated: 0, skipped: 'halted' };

  const promo = am.learning_promotions?.auto_flip_to_auto_after;
  if (!promo) return { flipped: [], evaluated: 0, skipped: 'no_config' };
  if (promo.enabled === false) return { flipped: [], evaluated: 0, skipped: 'disabled' };
  const { consecutive_approvals, approval_rate_min, sample_window_days } = promo;

  await refreshOverrideCache();

  const since = new Date(Date.now() - sample_window_days * 86400000);
  const matrix = (am.approval_matrix ?? {}) as Record<string, { mode?: string }>;
  const flipped: string[] = [];
  let evaluated = 0;

  // Per-brand loop (Bug #1 fix): each brand's traces are evaluated independently
  // so an auto-flip for brand A does not affect brand B's override state.
  const brands = enumerateBrands([defaultBrand()]);

  for (const brand of brands) {
    // Hand-written brand filter — aggregation guard does not cover find().
    const traces = await ConversationTrace.find({
      brand,
      createdAt: { $gte: since },
      operator_decision: { $in: ['approved_verbatim', 'edited_and_approved', 'rejected'] },
    })
      .select('message_id operator_decision createdAt outcome.stage_at_capture')
      .sort({ createdAt: -1 })
      .lean();

    if (traces.length === 0) continue;

    const msgIds = traces.map((t) => (t as { message_id?: unknown }).message_id).filter(Boolean);
    const msgs = await Message.find({ brand, _id: { $in: msgIds } }).select('variant_label').lean();
    const labelById = new Map<string, string | undefined>(
      msgs.map((m) => [String((m as { _id: unknown })._id), (m as { variant_label?: string }).variant_label]),
    );

    // Group decisions by derived approval stage, preserving newest-first order.
    const byStage = new Map<string, Decision[]>();
    for (const t of traces) {
      const label = labelById.get(String((t as { message_id?: unknown }).message_id));
      if (!label) continue;
      const parsed = parseVariantLabelForStage(label);
      if (!parsed) continue;
      const captureStage =
        (t as { outcome?: { stage_at_capture?: string } }).outcome?.stage_at_capture ?? 'unknown';
      const stage = intentToApprovalStage(parsed.intent, captureStage as PipelineStage, parsed.source);
      const arr = byStage.get(stage) ?? [];
      arr.push((t as { operator_decision: Decision }).operator_decision);
      byStage.set(stage, arr);
    }

    for (const [stage, decisions] of byStage.entries()) {
      const entry = matrix[stage];
      const baseMode = entry?.mode === 'auto' ? 'auto' : 'review';
      if (baseMode !== 'review') continue; // only flip stages that default to review
      if (getOverrideMode(brand, stage)) continue; // already overridden for this brand
      evaluated++;

      const { consecutive, rate, sample } = countVerbatimStreak(decisions);
      if (consecutive >= consecutive_approvals && rate >= approval_rate_min && sample >= consecutive_approvals) {
        await setOverride(brand, stage, 'auto', {
          source: 'auto_flip',
          set_by: 'approval_autoflip',
          reason: `${consecutive} consecutive verbatim approvals, rate ${(rate * 100).toFixed(0)}% over ${sample_window_days}d`,
          consecutive_at_flip: consecutive,
          approval_rate_at_flip: rate,
          sample_at_flip: sample,
        });
        flipped.push(`${brand}:${stage}`);
        const sent = await sendToOperator(
          brand,
          `🔓 *Approval auto-flip*\nStage \`${stage}\` → *auto*.\n${consecutive} consecutive verbatim approvals (rate ${(rate * 100).toFixed(0)}%, window ${sample_window_days}d).\nRevert: \`/approval revert ${stage}\``,
        ).catch(() => false);
        if (!sent) {
          log.warn({ brand, stage }, 'Approval auto-flip alert not delivered — stage flipped to auto without operator notification');
        }
      }
    }

    log.debug({ brand, stages: byStage.size }, 'Approval auto-flip brand iteration complete');
  }

  log.info({ flipped, evaluated }, 'Approval auto-flip complete');
  return { flipped, evaluated };
}
