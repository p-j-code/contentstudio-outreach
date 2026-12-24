/**
 * /approval — inspect and revert approval-stage mode overrides.
 *
 * Subcommands:
 *   /approval status         — per-stage effective mode + override source
 *   /approval revert <stage> — drop a stage's override back to the matrix default
 */

import type { Telegraf } from 'telegraf';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import {
  refreshOverrideCache,
  getOverrideMode,
  clearOverride,
} from '../../conversation/approval-overrides.js';
import { ApprovalOverride } from '../../db/models/approval-override.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:approval');

export function registerApprovalCommand(tg: Telegraf): void {
  tg.command('approval', async (ctx) => {
    const text = ctx.message.text.replace('/approval', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const sub = tokens[0];

    if (!sub || sub === 'status') {
      return ctx.reply(await renderStatus(), { parse_mode: 'Markdown' });
    }

    if (sub === 'revert') {
      const stage = tokens[1];
      if (!stage) {
        return ctx.reply('Usage: `/approval revert <stage>`', { parse_mode: 'Markdown' });
      }
      // Single-operator-chat default: use defaultBrand() until O5 per-brand routing.
      const existed = await clearOverride(defaultBrand(), stage);
      log.info({ stage, existed, by: ctx.from?.username }, '/approval revert');
      const base = matrixMode(stage);
      return ctx.reply(
        existed
          ? `↩️ Reverted \`${stage}\` — now using matrix default (*${base ?? 'unknown'}*).`
          : `No override on \`${stage}\` to revert (already matrix default${base ? `: *${base}*` : ''}).`,
        { parse_mode: 'Markdown' },
      );
    }

    return ctx.reply(usage(), { parse_mode: 'Markdown' });
  });
}

function matrixMode(stage: string): 'auto' | 'review' | undefined {
  const matrix = config().approvalMatrix.approval_matrix as Record<string, { mode?: string }> | undefined;
  const m = matrix?.[stage]?.mode;
  return m === 'auto' ? 'auto' : m === 'review' ? 'review' : undefined;
}

async function renderStatus(): Promise<string> {
  await refreshOverrideCache();
  const matrix = (config().approvalMatrix.approval_matrix ?? {}) as Record<string, { mode?: string }>;
  const overrideMeta = new Map<string, { source?: string; reason?: string }>();
  try {
    const rows = await ApprovalOverride.find({}).select('stage source reason').lean();
    for (const r of rows) {
      const s = (r as { stage?: string }).stage;
      if (s) overrideMeta.set(s, { source: (r as { source?: string }).source, reason: (r as { reason?: string }).reason });
    }
  } catch {
    /* best-effort */
  }

  const shadow = config().isShadowMode();
  const kill = config().approvalMatrix.global_overrides?.kill_switch === true;

  const lines = ['*Approval stages — effective mode*'];
  if (shadow) lines.push('_⚠️ shadow_mode ON — everything forced to review at runtime._');
  if (kill) lines.push('_⚠️ kill_switch ON — everything forced to review at runtime._');

  for (const [stage, entry] of Object.entries(matrix)) {
    const base = entry.mode === 'auto' ? 'auto' : 'review';
    // Single-operator-chat default: show defaultBrand() overrides until.
    const override = getOverrideMode(defaultBrand(), stage);
    const effective = override ?? base;
    const meta = overrideMeta.get(stage);
    const tag = override
      ? ` ← override (${meta?.source ?? 'manual'})`
      : '';
    const star = effective === 'auto' ? '🟢' : '🟡';
    lines.push(`${star} \`${stage}\`: *${effective}*${override && override !== base ? ` (base ${base})` : ''}${tag}`);
  }

  lines.push('\nRevert an override: `/approval revert <stage>`');
  return lines.join('\n');
}

function usage(): string {
  return [
    '*/approval* — approval-stage mode overrides',
    '`/approval status` — per-stage effective mode + override source',
    '`/approval revert <stage>` — drop an override back to the matrix default',
  ].join('\n');
}
