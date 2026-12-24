/**
 * Per-stage approval modes — whether a given pipeline stage drafts
 * autonomously (`auto`) or waits for a human (`review`).
 *
 * The static defaults live in `approval_matrix` in agent.yaml. A runtime
 * override in the ApprovalOverride collection can raise or lower one stage
 * without a redeploy — that is what the auto-flip sweep writes when a stage has
 * earned autonomy, and what `/approval revert <stage>` removes.
 *
 * Telegram hardcodes `defaultBrand()` here (with a TODO for per-brand routing),
 * so on a multi-brand deployment `/approval revert` always reverts the default
 * brand's override regardless of who asks. The console passes the caller's
 * validated brand through properly.
 */

import { clearOverride, setOverride } from '../conversation/approval-overrides.js';
import { ApprovalOverride } from '../db/models/approval-override.js';
import { withBrand } from '../db/brand-scope.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:approval-modes');

export interface StageMode {
  stage: string;
  /** What agent.yaml's approval_matrix says. */
  configured: string;
  /** What is actually in force right now. */
  effective: string;
  /** Set when a runtime override is overriding the configured value. */
  override: { mode: string; reason: string | null; set_at: string | null } | null;
}

/** The configured matrix: stage → { mode }. */
function configuredMatrix(): Record<string, { mode?: string }> {
  return (config().approvalMatrix.approval_matrix ?? {}) as Record<string, { mode?: string }>;
}

/**
 * Every stage with its configured and effective mode.
 *
 * `effective` here is override-or-configured. It is NOT the final say for any
 * individual draft: computeApprovalMode additionally forces `review` for the
 * kill switch, shadow mode, low confidence and high-value deals at draft time.
 * The UI says so rather than implying an `auto` stage always sends autonomously.
 */
export async function listApprovalModes(brand: string): Promise<OpsResult<{ stages: StageMode[] }>> {
  const matrix = configuredMatrix();
  const overrides = await ApprovalOverride.find(withBrand(brand, {})).lean();
  const overrideByStage = new Map(
    overrides.map((o) => [String((o as { stage?: string }).stage), o as Record<string, unknown>]),
  );

  const rows: StageMode[] = Object.keys(matrix)
    .sort()
    .map((stage) => {
      const override = overrideByStage.get(stage);
      const configured = String(matrix[stage]?.mode ?? 'review');
      const overrideMode = override ? String(override['mode'] ?? '') : null;
      return {
        stage,
        configured,
        effective: overrideMode || configured,
        override: override
          ? {
              mode: overrideMode ?? '',
              reason: (override['reason'] as string | undefined) ?? null,
              set_at: override['createdAt'] instanceof Date ? (override['createdAt'] as Date).toISOString() : null,
            }
          : null,
      };
    });

  return opsOk({ stages: rows });
}

/**
 * Force a stage to `auto` or `review` at runtime.
 *
 * Setting `auto` means drafts at that stage stop waiting for a human — a real
 * autonomy increase, so the HTTP layer requires confirmation for it.
 */
export async function setApprovalMode(
  brand: string,
  stage: string,
  mode: 'auto' | 'review',
  actor: OpsActor,
  reason?: string,
): Promise<OpsResult<{ stage: string; mode: string }>> {
  if (mode !== 'auto' && mode !== 'review') return opsFail('invalid', 'mode must be "auto" or "review"');
  if (!stage.trim()) return opsFail('invalid', 'stage is required');

  const matrix = configuredMatrix();
  if (!(stage in matrix)) {
    return opsFail('invalid', `unknown stage "${stage}" — not present in approval_matrix`);
  }

  await setOverride(brand, stage, mode, {
    // 'manual' distinguishes this from the auto-flip sweep's own overrides, so
    // the autonomy audit can tell an earned flip from an operator decision.
    source: 'manual',
    set_by: actor.label,
    ...(reason && { reason }),
  });
  log.warn({ brand, stage, mode, actor: actor.label }, 'Approval mode override set from ops console');
  return opsOk({ stage, mode });
}

/** Drop the runtime override so the stage falls back to its configured mode. */
export async function revertApprovalMode(
  brand: string,
  stage: string,
  actor: OpsActor,
): Promise<OpsResult<{ stage: string; existed: boolean; configured: string }>> {
  if (!stage.trim()) return opsFail('invalid', 'stage is required');

  const existed = await clearOverride(brand, stage);
  const matrix = configuredMatrix();

  log.info({ brand, stage, existed, actor: actor.label }, 'Approval override reverted from ops console');
  return opsOk({ stage, existed, configured: String(matrix[stage]?.mode ?? 'review') });
}
