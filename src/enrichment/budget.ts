/**
 * Per-lead + daily-global enrichment budget guard.
 *
 * The daily AI ceiling (checkSpendGuardrail in ai-client) protects overall AI
 * spend, but a single pathological lead — a huge site, repeated re-enrichment —
 * can still eat a disproportionate share. This caps spend PER LEAD using the
 * cost already logged in AiCallLog (which records lead_id + cost_inr per call)
 * PLUS the cost_inr stamps the paid non-AI providers (Google Places
 * Details — see lead-profile-from-gmaps-details.ts) write onto `lead.enrichment_data.<provider>.cost_inr`.
 * Those provider calls never went through aiClient(), so AiCallLog never saw
 * them.
 *
 * On top of the per-lead cap, a daily GLOBAL (cross-brand, cross-lead) ceiling
 * caps total paid-provider enrichment spend for the day and alerts the operator
 * once crossed — a system-wide backstop distinct from the per-lead cap and from
 * the per-brand AI cost ceiling.
 *
 * Callers (e.g. the web-research provider) check withinLeadBudget() before an
 * expensive call and skip gracefully when exceeded — both gates are folded into
 * that single call so every existing caller is covered with no changes on their
 * end.
 */

import { Types } from 'mongoose';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { Lead } from '../db/models/lead.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('enrichment:budget');

// Provider keys that stamp `enrichment_data.<key>.cost_inr` + `.researched_at`
// (mirrors the two cost-bearing enrichers). website_profile/llm_signal_
// extraction are HTML-parsing-only / already AI-ledgered with no separate stamp.
const ENRICHMENT_DATA_KEYS = ['web_research', 'gmaps_details'] as const;

/** Sum of every enrichment_data.<provider>.cost_inr stamp on a lead.
 *  NOTE: web_research's stamp is AI cost that is
 *  ALSO counted via AiCallLog below — summing both here is intentional
 *  over-counting, not a bug: it makes the per-lead cap trip slightly sooner,
 *  never later, which matches this repo's fail-closed budget philosophy. */
function sumEnrichmentDataCostInr(enrichmentData: unknown): number {
  if (!enrichmentData || typeof enrichmentData !== 'object') return 0;
  let total = 0;
  for (const key of ENRICHMENT_DATA_KEYS) {
    const cost = (enrichmentData as Record<string, { cost_inr?: unknown } | undefined>)[key]?.cost_inr;
    if (typeof cost === 'number' && Number.isFinite(cost)) total += cost;
  }
  return total;
}

/** Total live INR ever spent on AI calls attributed to this lead, PLUS every
 *  paid non-AI provider spend (Places) stamped on the lead's
 *  enrichment_data. */
export async function leadSpendInr(leadId: string): Promise<number> {
  if (!Types.ObjectId.isValid(leadId)) return 0;
  const [agg, lead] = await Promise.all([
    AiCallLog.aggregate<{ total: number }>([
      { $match: { lead_id: new Types.ObjectId(leadId), mode: 'live', cost_inr: { $ne: null } } },
      { $group: { _id: null, total: { $sum: '$cost_inr' } } },
    ]),
    Lead.findById(leadId).select('enrichment_data').lean(),
  ]);
  const aiSpend = agg[0]?.total ?? 0;
  const providerSpend = sumEnrichmentDataCostInr(lead?.enrichment_data);
  return aiSpend + providerSpend;
}

export function leadBudgetCapInr(): number {
  return config().agent.enrichment?.per_lead_budget_inr ?? 5;
}

/** Daily global (cross-brand) enrichment-spend ceiling in INR. 0/negative disables. */
export function dailyEnrichmentCeilingInr(): number {
  return config().agent.enrichment?.daily_spend_ceiling_inr ?? 300;
}

/**
 * Pure check — no DB access. Returns true when proceeding with a call
 * of estimatedCostInr will keep the total under the cap.
 */
export function budgetOk(spent: number, cap: number, estimatedCostInr: number): boolean {
  if (cap <= 0) return true; // 0/negative = disabled
  return spent + estimatedCostInr < cap;
}

// IST day-boundary helper — mirrors ai-client.ts's checkSpendGuardrail so
// "today" means the same thing for the AI ceiling and the enrichment ceiling.
function istDayStartIso(now: Date = new Date()): string {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const todayStr = nowIst.toISOString().slice(0, 10);
  return new Date(`${todayStr}T00:00:00.000+05:30`).toISOString();
}

/**
 * Global (cross-brand, cross-lead) total of every enrichment_data.*.cost_inr
 * stamp written today (IST) — the "daily-accumulator pattern" already used by
 * ai-client.ts's readLiveSpendInr, applied to Lead's provider-cost stamps
 * instead of AiCallLog. Deliberately not brand-scoped: this is a system-wide
 * backstop distinct from the per-brand AI cost ceiling.
 */
export async function dailyEnrichmentSpendInr(now: Date = new Date()): Promise<number> {
  const dayStart = istDayStartIso(now);
  const agg = await Lead.aggregate<{ total: number }>([
    {
      $match: {
        $or: ENRICHMENT_DATA_KEYS.map((key) => ({
          [`enrichment_data.${key}.researched_at`]: { $gte: dayStart },
        })),
      },
    },
    {
      $project: {
        cost: {
          $add: ENRICHMENT_DATA_KEYS.map((key) => ({
            $cond: [
              { $gte: [`$enrichment_data.${key}.researched_at`, dayStart] },
              { $ifNull: [`$enrichment_data.${key}.cost_inr`, 0] },
              0,
            ],
          })),
        },
      },
    },
    { $group: { _id: null, total: { $sum: '$cost' } } },
  ]);
  return agg[0]?.total ?? 0;
}

// In-process dedup so a burst of enrichment calls (all tripping the daily
// ceiling) fires the operator alert once per IST day, not once per call.
// Resets on process restart — acceptable (a repeat alert after a restart is
// far safer than a missed one; fail loud over fail silent).
let _lastAlertedDay: string | null = null;

/** Test-only seam — reset the in-process alert-dedup. Never call from production code. */
export function __resetDailyEnrichmentAlertStateForTest(): void {
  _lastAlertedDay = null;
}

async function alertDailyEnrichmentCeiling(spent: number, cap: number): Promise<void> {
  const today = istDayStartIso().slice(0, 10);
  if (_lastAlertedDay === today) return;
  _lastAlertedDay = today;
  const sent = await sendToOperatorCritical(
    defaultBrand(),
    `🚨 *Daily enrichment spend ceiling crossed*\n` +
      `Spent: ₹${spent.toFixed(2)} / ₹${cap} today\n` +
      `Further paid enrichment (Google Places) is blocked until tomorrow (IST).`,
  );
  if (!sent) {
    log.error(
      { spent, cap, day: today },
      '[ALERT DELIVERY FAILED] daily enrichment ceiling alert dropped after retries',
    );
  }
}

export async function withinLeadBudget(
  leadId: string,
  estimatedCostInr = 0,
): Promise<{ ok: boolean; spent: number; cap: number }> {
  const cap = leadBudgetCapInr();
  const spent = cap > 0 ? await leadSpendInr(leadId) : 0;
  if (cap > 0 && !budgetOk(spent, cap, estimatedCostInr)) {
    return { ok: false, spent, cap };
  }

  // Daily global ceiling — gated on the SAME leadId validity check leadSpendInr()
  // already applies. A syntactically invalid leadId is never a real DB-backed
  // lead (production always passes a Lead's real ObjectId); several enricher
  // suites (e.g. tests/unit/gmaps-details-enricher.test.mjs) deliberately pass a fake,
  // invalid ObjectId to exercise enricher logic Mongo-free. Gating here on the
  // same check keeps that convention working — it never affects production.
  const dailyCap = dailyEnrichmentCeilingInr();
  if (dailyCap > 0 && Types.ObjectId.isValid(leadId)) {
    const dailySpent = await dailyEnrichmentSpendInr();
    if (!budgetOk(dailySpent, dailyCap, estimatedCostInr)) {
      await alertDailyEnrichmentCeiling(dailySpent, dailyCap);
      return { ok: false, spent: dailySpent, cap: dailyCap };
    }
  }

  return { ok: true, spent, cap };
}
