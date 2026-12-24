/**
 * Weekly digest — read-only. Pulls only stored data (no AI calls, per
 * the /cost convention) and renders one Telegram summary covering the last 7 days:
 * sends/replies/demos, spend vs ceiling, top/bottom sequence strategy, KB-hit-rate,
 * planner-share, trace edit-kind histogram, auto-flips since the window, and the
 * count of open /decisions. Urgent alerts remain separate and immediate.
 */

import { Message } from '../db/models/message.js';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { ApprovalOverride } from '../db/models/approval-override.js';
import { PendingDecision } from '../db/models/pending-decision.js';
import { rankSequenceStrategies } from '../outreach/sequence-ranker.js';
import { mineOutcomes } from '../learning/outcome-mining.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { withBrand } from '../db/brand-scope.js';
import { env } from '../utils/env.js';
import { notify } from './bot.js';
import { escapeMarkdownLegacy } from './escape.js';
import { createLogger } from '../utils/logger.js';
import { startOfWeekIST } from '../utils/ist-time.js';

const log = createLogger('weekly-digest');

/** Test seam — inject a fake notify fn to exercise sendWeeklyDigest's
 *  success/failure branches without a real Telegram round-trip. Mirrors
 *  bot.ts's __setCriticalSendFnForTest. Never call in production code. */
let notifyFn: typeof notify = notify;
export function __setNotifyForTest(fn: typeof notify | null): void {
  notifyFn = fn ?? notify;
}

/** Returns UTC Date corresponding to Monday 00:00 IST of the week containing `now`.
 *  Re-exported from utils/ist-time.js (shared with the channel weekly cap) —
 *  kept as a named export here because callers and tests import it from digest. */
export const startOfIstWeek = startOfWeekIST;

function pct(n: number, d: number): string {
  if (d <= 0) return 'n/a';
  return `${Math.round((n / d) * 100)}%`;
}

/**
 * `brand` (brand scoping) scopes EVERY metric below to a single
 * brand — without it, a multi-brand deployment's weekly digest would silently
 * mix sends/spend/strategies/etc. across brands. Defaults to `defaultBrand()`
 * so the pre-existing zero-arg call site (jobs/workers/maintenance.ts's
 * `weekly_digest` cron) keeps its exact current single-tenant behavior
 * unchanged. `open decisions` is the one exception — see the comment at that
 * section.
 */
export async function renderWeeklyDigest(
  now: Date = new Date(),
  brand: string = defaultBrand(),
): Promise<string> {
  const since = startOfIstWeek(now);
  const lines: string[] = [`📊 *Weekly digest* — week of ${since.toISOString().slice(0, 10)} IST`];

  // --- sends / replies ---
  try {
    const sends = await Message.countDocuments(
      withBrand(brand, { direction: 'outbound', sent_at: { $gte: since } }),
    );
    const replies = await Message.countDocuments(
      withBrand(brand, { direction: 'inbound', createdAt: { $gte: since } }),
    );
    lines.push(`• Sends: *${sends}*  ·  Replies: *${replies}*  (${pct(replies, sends)} reply rate)`);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: sends/replies');
  }

  // --- spend vs ceiling ---
  try {
    const agg = await AiCallLog.aggregate([
      { $match: { brand, createdAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: '$cost_inr' } } },
    ]);
    const spend = agg[0]?.total ?? 0;
    const ceilingWeek = (config().forBrand(brand).agent.ai?.cost_ceiling_inr_per_day ?? 0) * 7;
    lines.push(`• AI spend: *₹${spend.toFixed(2)}* / ₹${ceilingWeek.toFixed(0)} weekly ceiling (${pct(spend, ceilingWeek)})`);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: spend');
  }

  // --- KB-hit-rate vs planner-share (outbound replies by source) ---
  try {
    const kb = await Message.countDocuments(
      withBrand(brand, { direction: 'outbound', source: 'kb', createdAt: { $gte: since } }),
    );
    const ai = await Message.countDocuments(
      withBrand(brand, { direction: 'outbound', source: 'ai', createdAt: { $gte: since } }),
    );
    const total = kb + ai;
    lines.push(`• KB hit-rate: *${pct(kb, total)}*  ·  Planner share: *${pct(ai, total)}*  (${total} sourced replies)`);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: kb/planner share');
  }

  // --- demos + top/bottom strategy ---
  try {
    const ranked = await rankSequenceStrategies({ since, until: now, brand });
    const demos = ranked.reduce((s, r) => s + (r.demo ?? 0), 0);
    lines.push(`• Demos booked: *${demos}*`);
    if (ranked.length > 0) {
      const top = ranked[0]!;
      const bottom = ranked[ranked.length - 1]!;
      lines.push(`• Top strategy: \`${top.strategy}\` (score ${top.composite_score}, ${top.runs} runs)`);
      if (ranked.length > 1) {
        lines.push(`• Bottom strategy: \`${bottom.strategy}\` (score ${bottom.composite_score}, ${bottom.runs} runs)`);
      }
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: strategies');
  }

  // --- trace edit-kind histogram ---
  try {
    const hist = await ConversationTrace.aggregate([
      { $match: { brand, createdAt: { $gte: since } } },
      { $group: { _id: '$edit_kind', n: { $sum: 1 } } },
    ]);
    if (hist.length > 0) {
      const order = ['verbatim', 'minor', 'major', 'rewrite'];
      const map = new Map<string, number>(hist.map((h) => [String(h._id), h.n as number]));
      const parts = order.filter((k) => map.has(k)).map((k) => `${k} ${map.get(k)}`);
      lines.push(`• Edit kinds: ${parts.join(' · ') || 'none'}`);
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: edit kinds');
  }

  // --- auto-flips this window ---
  try {
    const flips = await ApprovalOverride.find({ brand, source: 'auto_flip', updatedAt: { $gte: since } })
      .select('stage')
      .lean();
    if (flips.length > 0) {
      lines.push(`• Auto-flips: ${flips.map((f) => `\`${(f as { stage?: string }).stage}\``).join(', ')}`);
    } else {
      lines.push('• Auto-flips: none');
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: auto-flips');
  }

  // --- outcome mining: top recurring won/lost post-mortem themes ---
  try {
    const windowDays = Math.max(1, Math.ceil((now.getTime() - since.getTime()) / (24 * 3600_000)));
    const outcomes = await mineOutcomes({ windowDays, now, brand });
    const topWin = outcomes.winning_themes[0];
    const topLoss = outcomes.losing_themes[0];
    if (topWin || topLoss) {
      const parts: string[] = [];
      if (topWin) parts.push(`winning: "${escapeMarkdownLegacy(topWin.theme)}" (${topWin.count}x)`);
      if (topLoss) parts.push(`losing: "${escapeMarkdownLegacy(topLoss.theme)}" (${topLoss.count}x)`);
      lines.push(`• Top signals (${outcomes.won_count}W/${outcomes.lost_count}L): ${parts.join('  ·  ')}`);
    } else {
      lines.push(`• Top signals: no won/lost post-mortems in window`);
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: outcome mining');
  }

  // --- open decisions ---
  try {
    const open = await PendingDecision.countDocuments(withBrand(brand, { status: 'open' }));
    lines.push(`• Open decisions: *${open}* — review with \`/decisions list\``);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'digest: decisions');
  }

  return lines.join('\n');
}

/** Render + push the weekly digest to the operator. Best-effort. */
export async function sendWeeklyDigest(brand: string = defaultBrand()): Promise<{ ok: boolean; sent: boolean }> {
  const chat = env().TELEGRAM_DEFAULT_CHAT_ID;
  const body = await renderWeeklyDigest(new Date(), brand);
  if (!chat) {
    log.warn('No TELEGRAM_DEFAULT_CHAT_ID — digest rendered but not sent');
    return { ok: true, sent: false };
  }
  const sent = await notifyFn(chat, body);
  if (!sent) {
    // The job still completes (re-running the whole aggregation next week is
    // fine), but a silent {ok:true, sent:false} hid the loss entirely —
    //. Loud, grep-able marker instead.
    log.error(
      { chat },
      '[ALERT DELIVERY FAILED] weekly digest rendered but the Telegram send failed — digest lost for this week',
    );
  }
  return { ok: true, sent };
}
