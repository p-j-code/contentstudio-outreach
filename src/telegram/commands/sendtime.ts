/**
 * /sendtime — inspect (and re-mine) the learned send-time grid.
 *
 * Read-only against Mongo, zero AI calls — the same discipline as `/cost` and
 * `/score top`. The one write path is `/sendtime mine`, which enqueues the SAME
 * analytics job the nightly 05:20 cron fires; it never mines inline, so a manual
 * re-mine can't block the bot on a long scan.
 *
 * Subcommands:
 *   /sendtime            — status: is learned timing steering, and on what evidence
 *   /sendtime hours      — best hours-of-day, pooled across weekdays
 *   /sendtime grid       — the full weekday x hour heatmap
 *   /sendtime mine       — queue a re-mine now (does not wait for it)
 */

import type { Telegraf } from 'telegraf';
import { SendTimeStats } from '../../db/models/send-time-stats.js';
import { withBrand } from '../../db/brand-scope.js';
import { enqueue } from '../../jobs/queue.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { sendTimingConfig } from '../../config/send-timing.js';
import {
  rankSendSlots,
  isAllowedSlot,
  WEEKDAY_LABELS,
  type SendTimeBucket,
} from '../../outreach/send-time-optimizer.js';
import { createLogger } from '../../utils/logger.js';
import { brandTag } from '../brand-tag.js';
import { replyChunked } from '../paginate.js';

const log = createLogger('cmd:sendtime');

export function registerSendTimeCommand(tg: Telegraf): void {
  tg.command('sendtime', async (ctx) => {
    const tokens = ctx.message.text.replace('/sendtime', '').trim().split(/\s+/).filter(Boolean);
    const sub = (tokens[0] ?? 'status').toLowerCase();
    const brand = defaultBrand();

    if (sub === 'mine') {
      const jobId = await enqueue('analytics', { kind: 'send_time_mining', brand });
      log.info({ brand, jobId }, 'Send-time mining enqueued via /sendtime mine');
      return ctx.reply(
        `⏱️ Send-time re-mine queued for \`${brand}\`. Job \`${jobId}\`\n` +
          `Run \`/sendtime\` in a moment to see the refreshed grid.`,
        { parse_mode: 'Markdown' },
      );
    }

    if (sub !== 'status' && sub !== 'hours' && sub !== 'grid') {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const timing = sendTimingConfig(brand);
    const channel = channelForBrand();
    const rows = await SendTimeStats.find(withBrand(brand, { channel }))
      .select('weekday hour sends replies computed_at window_days attribution_hours')
      .lean();
    const buckets: SendTimeBucket[] = rows.map((r) => ({
      weekday: r.weekday,
      hour: r.hour,
      sends: r.sends ?? 0,
      replies: r.replies ?? 0,
    }));
    const observations = buckets.reduce((n, b) => n + b.sends, 0);
    const totalReplies = buckets.reduce((n, b) => n + b.replies, 0);

    if (sub === 'grid') {
      return replyChunked(ctx, renderGrid(brand, channel, buckets, timing), { parse_mode: 'Markdown' });
    }
    if (sub === 'hours') {
      return replyChunked(ctx, renderHours(brand, channel, buckets, timing), { parse_mode: 'Markdown' });
    }

    const computedAt = rows.reduce<Date | null>((latest, r) => {
      const at = r.computed_at as Date | undefined;
      if (!at) return latest;
      return !latest || at > latest ? at : latest;
    }, null);

    const steering = timing.enabled && observations >= timing.min_observations;
    const lines: string[] = [];
    lines.push(brandTag(brand));
    lines.push('⏱️ *Send-time learning*');
    lines.push('');
    lines.push(
      steering
        ? '*Status:* 🟢 steering — first touches are placed on learned hours'
        : timing.enabled
          ? `*Status:* 🟡 learning — need \`${timing.min_observations}\` sends, have \`${observations}\`. ` +
            'Until then the fixed pacing window schedules the batch.'
          : '*Status:* ⚪ off — `outreach.send_timing.enabled: false`. Mining still runs; nothing steers.',
    );
    lines.push('');
    lines.push('*Evidence*');
    lines.push(`  Channel: \`${channel}\``);
    lines.push(`  Sends in window: \`${observations}\``);
    lines.push(
      `  Replies attributed: \`${totalReplies}\`` +
        (observations > 0 ? ` (\`${((totalReplies / observations) * 100).toFixed(1)}%\` overall)` : ''),
    );
    lines.push(`  Window: \`${timing.window_days}d\` · attribution \`${timing.attribution_hours}h\``);
    lines.push(`  Last mined: ${computedAt ? `\`${computedAt.toISOString()}\`` : '`never` — run `/sendtime mine`'}`);
    lines.push('');
    lines.push('*Placement policy*');
    lines.push(
      `  Window: \`${pad2(timing.allowed_hours.start)}:00\`–\`${pad2(timing.allowed_hours.end)}:00\` ${timing.tz}`,
    );
    lines.push(`  Days: \`${timing.allowed_weekdays.map((d) => WEEKDAY_LABELS[d]).join(' ')}\``);
    lines.push(`  Spread across: \`${timing.max_slots}\` hour slots · horizon \`${timing.horizon_hours}h\``);
    lines.push(`  Shrinkage prior: \`${timing.prior_strength}\` sends`);

    if (steering) {
      const top = rankSendSlots(buckets, timing.prior_strength)
        .filter((s) => isAllowedSlot(s.weekday, s.hour, timing))
        .slice(0, 5);
      if (top.length > 0) {
        lines.push('');
        lines.push('*Top slots right now*');
        for (const s of top) {
          lines.push(
            `  \`${WEEKDAY_LABELS[s.weekday]} ${pad2(s.hour)}:00\` — ` +
              `floor ${(s.score * 100).toFixed(1)}% · est ${(s.mean_rate * 100).toFixed(1)}% · ${s.replies}/${s.sends} raw`,
          );
        }
      }
    }
    lines.push('');
    lines.push('`/sendtime hours` · `/sendtime grid` · `/sendtime mine`');
    return replyChunked(ctx, lines.join('\n'), { parse_mode: 'Markdown' });
  });
}

// ============================================================
// Renderers
// ============================================================

/** Best hours-of-day, pooling every weekday. This is usually the more actionable
 *  view: 7x24 buckets are thin individually, but "11:00 beats 16:00" holds up on
 *  7x the evidence. */
function renderHours(
  brand: string,
  channel: string,
  buckets: SendTimeBucket[],
  timing: ReturnType<typeof sendTimingConfig>,
): string {
  const byHour = new Map<number, { sends: number; replies: number }>();
  for (const b of buckets) {
    const agg = byHour.get(b.hour) ?? { sends: 0, replies: 0 };
    agg.sends += b.sends;
    agg.replies += b.replies;
    byHour.set(b.hour, agg);
  }
  // weekday 0 is a placeholder — these rows are already pooled across weekdays,
  // and rankSendSlots only reads weekday for tie-breaking.
  const pooled = [...byHour].map(([hour, agg]) => ({ weekday: 0, hour, ...agg }));
  if (pooled.length === 0) return `${brandTag(brand)}\n⏱️ No send-time data yet. Run \`/sendtime mine\`.`;

  const ranked = rankSendSlots(pooled, timing.prior_strength);
  const maxScore = Math.max(...ranked.map((r) => r.score), 0.0001);

  const lines = [brandTag(brand), `⏱️ *Best hours* — \`${channel}\`, last \`${timing.window_days}d\``, ''];
  lines.push('`hour  floor    est   replies/n`');
  for (const r of ranked) {
    const inWindow = isAllowedSlot(1, r.hour, timing); // weekday 1 = a normal allowed day
    const bar = '█'.repeat(Math.max(1, Math.round((r.score / maxScore) * 8)));
    lines.push(
      `\`${pad2(r.hour)}:00 ${(r.score * 100).toFixed(1).padStart(5)}% ${(r.mean_rate * 100).toFixed(1).padStart(5)}%  ` +
        `${String(r.replies).padStart(3)}/${String(r.sends).padEnd(4)}\` ${bar}${inWindow ? '' : ' ⛔'}`,
    );
  }
  lines.push('');
  lines.push(
    '`floor` is the reply rate we can *defend* for that hour (lower bound of its posterior) — ' +
      'it is what the ranking uses, so a lucky 1-of-1 hour cannot outrank a proven one. ' +
      '`est` is the best guess.',
  );
  lines.push('⛔ = outside the configured send window, so it is never used regardless of score.');
  return lines.join('\n');
}

/** Full weekday x hour heatmap, restricted to the configured window (the rest is
 *  unreachable by construction, so printing it is noise). */
function renderGrid(
  brand: string,
  channel: string,
  buckets: SendTimeBucket[],
  timing: ReturnType<typeof sendTimingConfig>,
): string {
  if (buckets.length === 0) return `${brandTag(brand)}\n⏱️ No send-time data yet. Run \`/sendtime mine\`.`;

  const ranked = rankSendSlots(buckets, timing.prior_strength);
  const scoreOf = new Map(ranked.map((r) => [`${r.weekday}-${r.hour}`, r]));
  const maxScore = Math.max(...ranked.map((r) => r.score), 0.0001);

  const hours: number[] = [];
  for (let h = 0; h < 24; h++) if (isAllowedSlot(1, h, timing)) hours.push(h);

  const lines = [brandTag(brand), `⏱️ *Send-time grid* — \`${channel}\`, last \`${timing.window_days}d\``, ''];
  lines.push('`     ' + hours.map((h) => pad2(h)).join(' ') + '`');
  for (const day of timing.allowed_weekdays.length > 0 ? timing.allowed_weekdays : [0, 1, 2, 3, 4, 5, 6]) {
    const cells = hours.map((h) => {
      const r = scoreOf.get(`${day}-${h}`);
      if (!r || r.sends === 0) return ' ·';
      return heatCell(r.score / maxScore);
    });
    lines.push(`\`${WEEKDAY_LABELS[day]}  ` + cells.join(' ') + '`');
  }
  lines.push('');
  lines.push('Darker = higher shrunk reply rate. `·` = no sends in that slot yet.');
  lines.push('`/sendtime hours` for the pooled per-hour ranking with counts.');
  return lines.join('\n');
}

/** Two-char heat cell — block density, so it renders in a monospace Telegram
 *  code span without relying on colour. */
function heatCell(rel: number): string {
  if (rel >= 0.85) return '██';
  if (rel >= 0.65) return '▓▓';
  if (rel >= 0.45) return '▒▒';
  if (rel >= 0.25) return '░░';
  return '..';
}

/** The channel the seed learns timing for — the first live adapter, matching
 *  planTimedSeedDelays' own choice so `/sendtime` never shows a grid that is not
 *  the one actually steering. */
function channelForBrand(): string {
  const live = config().agent.outreach?.live_adapters as string[] | undefined;
  return live?.[0] ?? 'email';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function usage(): string {
  return (
    '*⏱️ /sendtime — learned send-time placement*\n\n' +
    '`/sendtime` — status: is it steering, and on what evidence\n' +
    '`/sendtime hours` — best hours-of-day, pooled across weekdays\n' +
    '`/sendtime grid` — full weekday × hour heatmap\n' +
    '`/sendtime mine` — queue a re-mine now'
  );
}
