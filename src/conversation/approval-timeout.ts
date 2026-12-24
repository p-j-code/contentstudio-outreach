/**
 * Approval-timeout sweep — makes `approval_matrix.yaml`'s `timeout_hours` /
 * `on_timeout` real.
 *
 * ── The gap this closes ────────────────────────────────────────────────────
 * Both keys have been parsed and typed since they were introduced
 * (config/schemas.ts, config/types.ts) but were read by NOTHING in `src/`. So
 * `first_touch_cold: { timeout_hours: 4, on_timeout: skip }` described a
 * behaviour that did not exist: a draft awaiting approval simply pended forever,
 * with no expiry and no aging signal anywhere — `/draft pending` is pull-only, so
 * a backlog was invisible unless the operator went looking for it.
 *
 * ── Policy ────────────────────────────────────────────────────────────────
 * All three declared modes are implemented, none of them half:
 *
 *   escalate  re-alert the operator, draft STAYS pending. Nothing is dropped.
 *             This is the shipped setting for `first_touch_cold` — with a
 *             single operator, a 4h no-tap window is routine,
 *             and silently discarding that day's cold outreach would quietly
 *             gut the funnel.
 *   skip      terminal: mark the draft `rejected` so it will never send.
 *             Deliberately does NOT call recordVariantRejection() — a timeout is
 *             an operator-CAPACITY signal, not a judgement on the copy, and
 *             feeding it to the bandit would penalize a variant nobody ever
 *             actually rejected.
 *   auto      graduate the draft to approved and dispatch it through the SAME
 *             dispatchApprovedDraft() path an operator tap uses. guardSend, the
 *             whitelist, the daily caps and the shadow gate all still apply —
 *             this is not a bypass, it's an unattended approval.
 *
 * ── Bounding ──────────────────────────────────────────────────────────────
 * `escalate` would otherwise re-alert on every tick forever. Escalations are
 * counted on the existing Mixed `outreach_metadata` field (no schema change),
 * capped, and followed by exactly one final "still unactioned" alert — the same
 * counter/cap/`*_alerted` shape as maintenance.ts's stuckApprovedSweep.
 */

import type { HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { Message, type MessageDoc } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { withBrand } from '../db/brand-scope.js';
import { notifyOperatorRespectingFounderState } from '../telegram/bot.js';
import { intentToApprovalStage } from './orchestrator.js';
import { parseVariantLabelForStage } from './approval-autoflip.js';
import type { PipelineStage } from './planner.js';
import type { ApprovalStage } from '../config/types.js';

const log = createLogger('approval-timeout');

/** Applied when a stage declares no `timeout_hours` of its own. Deliberately
 *  generous — this sweep's job is to surface a forgotten draft, not to rush the
 *  operator. */
export const DEFAULT_APPROVAL_TIMEOUT_HOURS = 24;
/** Escalation alerts per draft before it goes quiet (plus one final notice). */
export const MAX_ESCALATIONS_PER_DRAFT = 3;

export type TimeoutAction = 'escalated' | 'skipped' | 'auto_approved' | 'capped' | 'noop';

export interface ApprovalTimeoutRow {
  message_id: string;
  brand: string;
  stage: ApprovalStage | 'unknown';
  pending_hours: number;
  action: TimeoutAction;
}

export interface ApprovalTimeoutSweepSummary {
  checked: number;
  timed_out: number;
  escalated: number;
  skipped: number;
  auto_approved: number;
  capped: number;
  rows: ApprovalTimeoutRow[];
}

interface TimeoutSweepState {
  escalations?: number;
  last_escalated_at?: Date;
  capped_alerted?: boolean;
}

/**
 * Recover a pending draft's approval stage the SAME way approval-autoflip.ts
 * does — `variant_label` gives the intent + source, the lead gives the pipeline
 * stage, and `intentToApprovalStage` maps the pair. The stage is not persisted on
 * Message, so this is the established recovery path, not a new one.
 *
 * Returns null when the label is absent or unparseable (e.g. an opener/booking
 * label, which carries no intent); the caller then falls back to the default
 * timeout with an `escalate` action, which is the safe direction — surface it.
 */
async function resolveStageForDraft(
  msg: Pick<MessageDoc, 'variant_label' | 'lead_id'>,
  brand: string,
): Promise<ApprovalStage | null> {
  const label = msg.variant_label;
  if (!label) return null;
  const parsed = parseVariantLabelForStage(label);
  if (!parsed) return null;
  const lead = await Lead.findOne(withBrand(brand, { _id: msg.lead_id }))
    .select('pipeline_stage')
    .lean();
  const pipelineStage = (lead?.pipeline_stage ?? 'cold') as PipelineStage;
  return intentToApprovalStage(parsed.intent, pipelineStage, parsed.source, brand) as ApprovalStage;
}

function stageConfig(
  stage: ApprovalStage | null,
  brand: string,
): { timeoutHours: number; onTimeout: 'skip' | 'auto' | 'escalate' } {
  // forBrand()'s approvalMatrix is the overlay-merged view — same source
  // approval-autoflip.ts reads, so a stage's timeout can be tuned per env.
  const matrix = (config().forBrand(brand).approvalMatrix?.approval_matrix ?? {}) as Partial<
    Record<string, { timeout_hours?: number; on_timeout?: 'skip' | 'auto' | 'escalate' }>
  >;
  const entry = stage ? matrix[stage] : undefined;
  return {
    timeoutHours: entry?.timeout_hours ?? DEFAULT_APPROVAL_TIMEOUT_HOURS,
    // Default 'escalate', NOT 'skip': an unset policy must never silently drop a
    // draft. A stage that wants dropping has to say so explicitly.
    onTimeout: entry?.on_timeout ?? 'escalate',
  };
}

/**
 * One sweep tick. Reads pending drafts across brands (each row carries its own
 * `brand`, and every alert/config read below is resolved per-row), applies each
 * draft's configured timeout policy, and returns a full audit of what it did.
 */
export async function runApprovalTimeoutSweep(opts?: {
  now?: Date;
  limit?: number;
}): Promise<ApprovalTimeoutSweepSummary> {
  const now = opts?.now ?? new Date();
  const limit = opts?.limit ?? 200;

  // Widest possible candidate window: anything still pending. The per-draft
  // timeout is resolved from its own stage below, so a single query-level cutoff
  // would be wrong (stages declare different timeouts).
  const pending = (await Message.find({
    direction: 'outbound',
    'approval.status': 'pending',
  })
    .sort({ createdAt: 1 })
    .limit(limit)) as HydratedDocument<MessageDoc>[];

  const rows: ApprovalTimeoutRow[] = [];
  let escalated = 0;
  let skipped = 0;
  let autoApproved = 0;
  let capped = 0;

  for (const msg of pending) {
    const brand = (msg.brand as string | undefined) ?? defaultBrand();
    const msgId = String(msg._id);
    const createdAt = (msg as { createdAt?: Date }).createdAt;
    if (!createdAt) continue;

    const stage = await resolveStageForDraft(msg, brand);
    const { timeoutHours, onTimeout } = stageConfig(stage, brand);
    const pendingMs = now.getTime() - createdAt.getTime();
    if (pendingMs < timeoutHours * 3600_000) continue; // still inside its window

    const pendingHours = Math.round(pendingMs / 3600_000);
    const meta = (msg.outreach_metadata ?? {}) as Record<string, unknown>;
    const state = (meta.approval_timeout_sweep ?? {}) as TimeoutSweepState;

    const push = (action: TimeoutAction): void => {
      rows.push({ message_id: msgId, brand, stage: stage ?? 'unknown', pending_hours: pendingHours, action });
    };

    if (onTimeout === 'skip') {
      // Terminal. 'rejected' is the existing "will never send" status — reused
      // rather than adding a new Message.approval.status enum value, which would
      // fan out to every write path that branches on it.
      msg.set('approval.status', 'rejected');
      msg.set('approval.approver_action_at', now);
      msg.set('outreach_metadata.approval_timeout_sweep', { ...state, skipped_at: now });
      await msg.save();
      skipped++;
      push('skipped');
      log.info(
        { message_id: msgId, brand, stage, pending_hours: pendingHours },
        'Pending draft timed out with on_timeout=skip — marked rejected (no bandit penalty: capacity, not copy quality)',
      );
      continue;
    }

    if (onTimeout === 'auto') {
      const { dispatchApprovedDraft } = await import('./orchestrator.js');
      msg.set('approval.status', 'approved');
      msg.set('approval.approver_action_at', now);
      msg.set('outreach_metadata.approval_timeout_sweep', { ...state, auto_approved_at: now });
      await msg.save();
      const result = await dispatchApprovedDraft(msgId, { brand }).catch((err) => {
        log.warn({ err: (err as Error).message, message_id: msgId }, 'Timeout auto-approval dispatch threw');
        return { ok: false, reason: 'dispatch_threw' as const };
      });
      autoApproved++;
      push('auto_approved');
      log.info(
        { message_id: msgId, brand, stage, pending_hours: pendingHours, dispatch_ok: result.ok },
        'Pending draft timed out with on_timeout=auto — approved and dispatched (all send guards still applied)',
      );
      continue;
    }

    // ---- escalate (default) ----
    const escalations = state.escalations ?? 0;
    if (escalations >= MAX_ESCALATIONS_PER_DRAFT) {
      capped++;
      push('capped');
      if (!state.capped_alerted) {
        await notifyOperatorRespectingFounderState(
          brand,
          `🚨 *Draft still unactioned after ${escalations} nudges*\n\n` +
            `Draft \`${msgId}\` (stage \`${stage ?? 'unknown'}\`) has been pending approval for ` +
            `${pendingHours}h. No further reminders will be sent for it — action it with ` +
            `\`/draft ${msgId}\` or it will sit here indefinitely.`,
        ).catch((err) =>
          log.warn({ err: (err as Error).message, message_id: msgId }, 'Capped approval-timeout alert failed'),
        );
        await Message.updateOne(
          withBrand(brand, { _id: msg._id }),
          { $set: { 'outreach_metadata.approval_timeout_sweep': { ...state, capped_alerted: true } } },
          // timestamps:false — sweep bookkeeping, not a draft edit. Bumping
          // updatedAt here would not move it out of this sweep's window (which
          // keys off createdAt), but keeping the two sweeps consistent matters.
          { timestamps: false },
        ).catch((err) =>
          log.warn({ err: (err as Error).message, message_id: msgId }, 'Failed to persist capped_alerted'),
        );
      }
      continue;
    }

    await notifyOperatorRespectingFounderState(
      brand,
      `⏰ *Draft awaiting approval for ${pendingHours}h*\n\n` +
        `Stage \`${stage ?? 'unknown'}\` (timeout ${timeoutHours}h, reminder ` +
        `${escalations + 1}/${MAX_ESCALATIONS_PER_DRAFT}).\n` +
        `Review it with \`/draft ${msgId}\`. It stays pending until you action it — nothing is dropped.`,
    ).catch((err) =>
      log.warn({ err: (err as Error).message, message_id: msgId }, 'Approval-timeout escalation alert failed'),
    );

    await Message.updateOne(
      withBrand(brand, { _id: msg._id }),
      {
        $set: {
          'outreach_metadata.approval_timeout_sweep': {
            ...state,
            escalations: escalations + 1,
            last_escalated_at: now,
          },
        },
      },
      { timestamps: false },
    ).catch((err) =>
      log.warn({ err: (err as Error).message, message_id: msgId }, 'Failed to persist escalation counter'),
    );

    escalated++;
    push('escalated');
  }

  const summary: ApprovalTimeoutSweepSummary = {
    checked: pending.length,
    timed_out: rows.length,
    escalated,
    skipped,
    auto_approved: autoApproved,
    capped,
    rows,
  };
  log.info(
    { checked: summary.checked, timed_out: summary.timed_out, escalated, skipped, auto_approved: autoApproved, capped },
    'Approval-timeout sweep complete',
  );
  return summary;
}
