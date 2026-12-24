/**
 * /digest [weekly] — render + show the current weekly digest on demand.
 *
 * Reuses renderWeeklyDigest() (src/telegram/digest.ts) — the SAME aggregation
 * code the Monday cron (jobs/workers/maintenance.ts's 'weekly_digest' case)
 * calls — so there is exactly one digest-rendering code path. This command
 * only differs from the cron in delivery: it replies straight into the
 * requesting chat via replyChunked() rather than pushing through notify()/
 * sendWeeklyDigest(), so an on-demand pull never risks tripping the cron's
 * failed-send job-failure signal (maintenance.ts).
 *
 * `weekly` is accepted as an explicit (currently only) mode keyword for
 * future-proofing against other digest cadences; it renders identically to
 * a bare `/digest` today. Any other first token is treated as a brand
 * override, mirroring /sources's `[days] [brand]` convention.
 */

import type { Telegraf } from 'telegraf';
import { renderWeeklyDigest } from '../digest.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';
import { replyChunked } from '../paginate.js';

const log = createLogger('cmd:digest');

export function registerDigestCommand(tg: Telegraf): void {
  tg.command('digest', async (ctx) => {
    const text = ctx.message.text.replace('/digest', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    let brand = defaultBrand();
    if (tokens[0] && tokens[0] !== 'weekly') {
      brand = tokens[0];
    } else if (tokens[1]) {
      brand = tokens[1];
    }

    log.info({ operator: ctx.from?.id, brand }, '/digest requested on demand');

    const body = await renderWeeklyDigest(new Date(), brand);
    await replyChunked(ctx, body, { parse_mode: 'Markdown' });
  });
}
