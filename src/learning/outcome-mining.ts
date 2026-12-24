/**
 * Outcome mining — mines the
 * per-conversation post-mortems into funnel-wide "what's working / what's
 * not" signal.
 *
 * Mirrors signal-performance.ts's own documented philosophy exactly: this is
 * ADVISORY ONLY. It frequency-ranks recurring `winning_signals_if_won` /
 * `hypothesis_if_lost` themes from `ConversationScore.post_mortem` across a
 * trailing window (default 30 days — a wider net than the digest's 7-day
 * cadence since post-mortems are comparatively rare events; the window is
 * still parameterizable per-call) — it never applies a weight change or any
 * other side effect. A human keeps the wheel.
 *
 * Both narrative fields are free text (the AI writes prose, not a fixed
 * category enum — see post-mortem-writer.ts's system prompt), so "theme"
 * here means "exact text, trimmed + lowercased for grouping" rather than an
 * NLP-derived cluster — the same hand-written-`$match`-aggregation spirit as
 * signal-performance.ts, deliberately no fuzzier than that. Two post-mortems
 * that happen to use identical wording (e.g. a recurring `winning_signals_
 * if_won` entry like "Fast reply times") count as the same theme; near-
 * duplicates with different wording are counted separately — that's a
 * conscious simplicity trade-off, not an oversight.
 *
 * `ConversationScore` is upserted per `conversation_id` (see
 * score-conversation.ts's `findOneAndUpdate(..., {upsert:true})`), so this
 * aggregation naturally sees each conversation's LATEST post-mortem exactly
 * once — no de-dup step needed here.
 */

import { ConversationScore } from '../db/models/conversation-score.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('learning:outcome-mining');

/** Default trailing window, in days, when the caller doesn't specify one. */
export const DEFAULT_OUTCOME_MINING_WINDOW_DAYS = 30;

export interface ThemeFrequency {
  /** Normalized (trimmed + lowercased) theme text. */
  theme: string;
  /** How many distinct conversations produced this exact theme in the window. */
  count: number;
  /** Up to a handful of conversation ids this theme was drawn from, for traceability. */
  conversation_ids: string[];
}

export interface OutcomeMiningReport {
  brand: string;
  window_start: Date;
  window_end: Date;
  window_days: number;
  won_count: number;
  lost_count: number;
  /** Recurring winning_signals_if_won themes, most-frequent first. */
  winning_themes: ThemeFrequency[];
  /** Recurring hypothesis_if_lost themes, most-frequent first. */
  losing_themes: ThemeFrequency[];
  /** Average ConversationScore.signals.hallucination_flags across this window's
   *  lost conversations — folds real grounding-check/price-guard flag counts
   *  into the lost-conversation theme analysis, alongside the free-text
   *  hypothesis_if_lost themes above. 0 when there are no lost conversations
   *  in the window (not a placeholder — a genuine "no lost convs" reading). */
  avg_hallucination_flags_lost: number;
}

export interface MineOutcomesOptions {
  brand?: string;
  /** Trailing window length in days. Defaults to DEFAULT_OUTCOME_MINING_WINDOW_DAYS. */
  windowDays?: number;
  /** Window end instant. Defaults to now. Exposed for deterministic tests. */
  now?: Date;
}

interface ThemeAggRow {
  _id: string;
  count: number;
  conversation_ids: unknown[];
}

/**
 * Mines the brand's `won`/`lost` post-mortems from the last `windowDays` days
 * into frequency-ranked recurring themes. Read-only — makes no writes, no AI
 * calls, and recommends nothing beyond the ranking itself.
 */
export async function mineOutcomes(opts: MineOutcomesOptions = {}): Promise<OutcomeMiningReport> {
  const brand = opts.brand ?? defaultBrand();
  const windowDays = opts.windowDays ?? DEFAULT_OUTCOME_MINING_WINDOW_DAYS;
  const windowEnd = opts.now ?? new Date();
  const windowStart = new Date(windowEnd.getTime() - windowDays * 24 * 3600_000);

  // Aggregations are NOT covered by the brand-guard query middleware — every
  // pipeline below hand-writes $match: { brand } as its first stage.
  const baseMatch = {
    brand,
    'post_mortem.generated_at': { $gte: windowStart, $lte: windowEnd },
  };

  const [wonCount, lostCount, winningThemes, losingThemes, hallucinationAgg] = await Promise.all([
    ConversationScore.countDocuments({ ...baseMatch, 'post_mortem.verdict': 'won' }),
    ConversationScore.countDocuments({ ...baseMatch, 'post_mortem.verdict': 'lost' }),
    ConversationScore.aggregate<ThemeAggRow>([
      { $match: { ...baseMatch, 'post_mortem.verdict': 'won' } },
      { $unwind: '$post_mortem.winning_signals_if_won' },
      {
        $group: {
          _id: { $trim: { input: { $toLower: '$post_mortem.winning_signals_if_won' } } },
          count: { $sum: 1 },
          conversation_ids: { $addToSet: '$conversation_id' },
        },
      },
      { $sort: { count: -1, _id: 1 } },
    ]),
    ConversationScore.aggregate<ThemeAggRow>([
      {
        $match: {
          ...baseMatch,
          'post_mortem.verdict': 'lost',
          'post_mortem.hypothesis_if_lost': { $exists: true, $nin: [null, ''] },
        },
      },
      {
        $group: {
          _id: { $trim: { input: { $toLower: '$post_mortem.hypothesis_if_lost' } } },
          count: { $sum: 1 },
          conversation_ids: { $addToSet: '$conversation_id' },
        },
      },
      { $sort: { count: -1, _id: 1 } },
    ]),
    ConversationScore.aggregate<{ _id: null; avg_flags: number }>([
      { $match: { ...baseMatch, 'post_mortem.verdict': 'lost' } },
      {
        $group: {
          _id: null,
          avg_flags: { $avg: { $ifNull: ['$signals.hallucination_flags', 0] } },
        },
      },
    ]),
  ]);

  const toThemeFrequency = (rows: ThemeAggRow[]): ThemeFrequency[] =>
    rows.map((r) => ({
      theme: r._id,
      count: r.count,
      conversation_ids: r.conversation_ids.map((id) => String(id)),
    }));

  const avg_hallucination_flags_lost = hallucinationAgg[0]?.avg_flags ?? 0;

  log.info(
    {
      brand,
      windowDays,
      wonCount,
      lostCount,
      winningThemes: winningThemes.length,
      losingThemes: losingThemes.length,
      avg_hallucination_flags_lost,
    },
    'Outcome mining computed',
  );

  return {
    brand,
    window_start: windowStart,
    window_end: windowEnd,
    window_days: windowDays,
    won_count: wonCount,
    lost_count: lostCount,
    winning_themes: toThemeFrequency(winningThemes),
    losing_themes: toThemeFrequency(losingThemes),
    avg_hallucination_flags_lost,
  };
}
