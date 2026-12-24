/**
 * Visibility dashboard API. Read-only `/api/dashboard/*` JSON
 * endpoints backing the `/dashboard` HTML page (see `page.ts`). Mongo-only
 * — ZERO AI calls, mirroring the `/cost` / `/bandit` / weekly-digest read-only convention.
 *
 * Every route requires either an HttpOnly dashboard session cookie or a token
 * in the `x-dashboard-token`/`Authorization: Bearer` header (timing-safe
 * compare, 401 on mismatch or absence). The HTML route supports a one-request
 * legacy `?token=` bootstrap, exchanges it for the cookie, then redirects to a
 * clean URL. API calls never carry the token in their URL.
 *
 * Every read is brand-scoped: `withBrand()` on finds, a hand-written
 * `$match: { brand }` as the FIRST stage of every aggregate (query middleware —
 * `attachBrandGuard` — does not run on `.aggregate()`). `?brand=<slug>` selects
 * the brand; absent → `defaultBrand()`.
 *
 * Numbers are computed by calling (or mirroring the exact aggregation shape of)
 * the equivalent Telegram surface, so a dashboard number and its Telegram
 * counterpart always reconcile:
 *   - spend        → the SAME `todaySpend()` used by `/cost`
 *   - sequences     → the SAME `rankSequenceStrategies()` used by `/sequences rank`
 *   - kb-hit-rate / demos-this-week → the same Message/OutreachSequence shape the
 *     weekly digest (`src/telegram/digest.ts`) already renders, brand-scoped here
 *   - eval          → the SAME `getLatestEvalRuns()` used by `/eval`
 *   - whatsapp      → sends/delivered/read/replies/demos are fresh brand-scoped
 *     Message/OutreachSequence aggregates (no prior Telegram command surfaces
 *     these yet); template_health reuses the SAME `listState()` reader `/platform`
 *     renders from; spend is a channel-filtered subset that reconciles
 *     against the SAME `getSpend()`/`todaySpend()` total this file already
 *     computes for `/spend`. `template_health` is intentionally NOT brand-scoped
 *     — WhatsApp templates/phone-numbers/WABA are single-tenant Meta account
 *     state (see `primaryPhoneNumberId()`'s doc comment), not per-brand, mirroring
 *     `/platform`'s existing brand-agnostic read.
 *   - calls   → calls_placed/connect_rate/booking_rate/avg_duration_sec/
 *     dnc_hits/escalations reuse the SAME `getCallsSummaryForBrand()` (→
 *     `computeVoiceCallMetrics()`, frozen eval harness) that the
 *     `/calls today` Telegram command calls, so the same brand/window always
 *     reconciles between the two surfaces; `recent_transcripts` is a fresh
 *     brand-scoped CallLog read, windowed + joined to Lead.business_name.
 *   - close → proposals_sent/close_rate/revenue_won_inr/
 *     no_show_rate/avg_demo_to_won_days/win_loss_by_tier/win_loss_by_sequence
 *     are fresh brand-scoped Proposal/Lead/OutreachSequence reads (no prior
 *     Telegram command surfaces these yet, same precedent as the WhatsApp
 *     panel). `revenue_won_inr` sums the SAME `Lead.revenue_inr` field the
 *     paid-webhook stamps (never re-derived). A proposal counts as
 *     "sent" only once its linked Message actually dispatches
 *     (`approval.status:'sent'`) — `Proposal.status` itself never transitions
 *     past `'draft'` in production code (see proposal-generator.ts), so it
 *     cannot be used to detect a real send.
 *   - retention (part 1) → lifecycle_stages/health_distribution are a
 *     current pipeline_stage snapshot (mirrors /funnel's non-window-scoped
 *     convention) over the §20 post-won stage range; milestone_completion_rate
 *     reuses the SAME resolveMilestonesForLead()/milestoneDueAt() pure
 *     functions src/onboarding/workflow-runner.ts's daily sweep calls, applied
 *     to the SAME ONBOARDING_SWEEP_STAGES lead set.
 *     (part 2) → at_risk_churn_trend is a window-over-window comparison
 *     of Lead.at_risk_since/churned_at event timestamps (this `days` window
 *     vs. the prior equal-length window — no existing trend precedent
 *     elsewhere in the codebase, so this is a fresh, simple two-window diff,
 *     not a reuse); expansion_pipeline's `expansion_ready` count is the SAME
 *     lifecycle_stages row (no second query), `nudges_sent` counts every Lead
 *     with `expansion.nudge_sent_at` set, and
 *     `converted_to_proposal` counts distinct nudged leads with a Proposal
 *     created at/after their nudge_sent_at — the closest available proxy for
 *     "the nudge led to a proposal", since neither Proposal nor
 *     generateProposal's forceTier param persists any marker
 *     distinguishing an operator-picked tier from a recommended one;
 *     won_lost_reasons calls the SAME `mineOutcomes()` (src/learning/
 *     outcome-mining.ts) the digest already surfaces — never
 *     re-derives the theme aggregation.
 *   - source-roi → leads/demos/won/cost_per_demo/
 *     cost_per_won/allocation_share per discovery source. Reuses the SAME
 *     `rankProvidersOverWindow()` (extended here with an optional `brand`
 *     filter — aggregations skip query middleware, so the filter is an
 *     explicit `$match:{brand}` on both its pipelines, mirroring every other
 *     hand-written aggregate brand-scope in this file) the `/discovery-rank`
 *     Telegram command already calls, and the SAME `allocateBudgetShares()`
 *     (src/discovery/budget-allocator.ts) the nightly scheduler
 *     calls for its live budget split — never re-derives either computation.
 *     `/sources` (src/telegram/commands/sources.ts) reads the SAME
 *     `getSourceRoiPanel()` this endpoint calls, so the two surfaces always
 *     reconcile (mirrors the `/calls` + Calls-panel precedent).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response, NextFunction } from 'express';
import { Router as createRouter } from 'express';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { DiscoveryRun } from '../db/models/discovery-run.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand, isValidBrandSlug } from '../config/brand.js';
import { enumerateBrands, registry } from '../config/registry.js';
import { config } from '../config/loader.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { todaySpend } from '../telegram/commands/cost.js';
import { rankSequenceStrategies, DEMO_STAGES } from '../outreach/sequence-ranker.js';
import { startOfIstWeek } from '../telegram/digest.js';
import { getLatestEvalRuns } from '../telegram/commands/eval.js';
import { getCallsSummaryForBrand } from '../telegram/commands/calls.js';
import { CallLog } from '../db/models/call-log.js';
import { Proposal } from '../db/models/proposal.js';
import { listState } from '../platform-monitor/store.js';
import {
  ONBOARDING_SWEEP_STAGES,
  resolveMilestonesForLead,
  milestoneDueAt,
  type MilestoneSentRecord,
} from '../onboarding/workflow-runner.js';
import { mineOutcomes, type ThemeFrequency } from '../learning/outcome-mining.js';
import { rankProvidersOverWindow } from '../discovery/ranker.js';
import { allocateBudgetShares } from '../discovery/budget-allocator.js';

const log = createLogger('dashboard-api');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DASHBOARD_SESSION_COOKIE = 'outreach_dashboard_session';
const DASHBOARD_SESSION_CONTEXT = 'outreach-dashboard-session:v1';
const DASHBOARD_SESSION_MAX_AGE_SEC = 8 * 60 * 60;
const dashboardBrandKey = Symbol('dashboardBrand');
let dashboardBrandsOverride: ReadonlySet<string> | null = null;

/** [start, end) of "today" in IST, expressed as UTC Date instants. */
function todayIstRange(now: Date = new Date()): { start: Date; end: Date } {
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const dateStr = nowIst.toISOString().slice(0, 10);
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

/** Every Lead.pipeline_stage enum value, in the same order as lead.ts — keeps the
 *  funnel response's stage ordering stable even for stages with zero leads.
 *  `no_show` (lead.ts's demo_booked -> no_show CAS transition) was missing here
 * — its leads still matched `{brand, deleted_at:null}` in getFunnel's
 *  aggregate, so they were counted by Lead.countDocuments elsewhere but silently
 *  dropped from every /funnel stage bucket, making the funnel's own stage counts
 *  undercount the total active lead count for the brand. */
const PIPELINE_STAGES = [
  'cold', 'touched', 'engaged', 'demo_booked', 'demo_done', 'negotiating',
  'verbal_yes', 'won', 'onboarding_kickoff', 'onboarding_in_progress',
  'activated', 'healthy', 'expansion_ready', 'at_risk', 'churned',
  'lost', 'parked', 'do_not_contact', 'no_show',
] as const;

function requestedBrand(req: Request): string {
  const q = req.query.brand;
  return typeof q === 'string' && q.trim().length > 0 ? q.trim() : defaultBrand();
}

/** The brand `requireKnownDashboardBrand` validated and stamped on the request.
 *  Exported so the ops console router (src/ops/api.ts) resolves the brand through
 *  the SAME validated value rather than re-reading the raw query string — a
 *  second reader that parsed `?brand=` itself could drift from the allowlist
 *  gate and read across a tenant boundary. */
export function resolveBrand(req: Request): string {
  return (req as Request & { [dashboardBrandKey]?: string })[dashboardBrandKey] ?? defaultBrand();
}

function windowDays(req: Request, fallback: number, max: number): number {
  const raw = req.query.days;
  const n = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function limitParam(req: Request, fallback: number, max: number): number {
  const raw = req.query.limit;
  const n = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/** Timing-safe token compare. Fail-closed: an unset DASHBOARD_TOKEN never
 *  matches ANY provided value (never falls back to "open"). */
function isValidDashboardToken(provided: string | undefined): boolean {
  const expected = env().DASHBOARD_TOKEN;
  if (!expected || !provided) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  try {
    return timingSafeEqual(expectedBuf, providedBuf);
  } catch {
    return false;
  }
}

function dashboardSessionValue(): string | undefined {
  const token = env().DASHBOARD_TOKEN;
  if (!token) return undefined;
  return createHmac('sha256', token).update(DASHBOARD_SESSION_CONTEXT).digest('base64url');
}

function requestHeader(req: Request, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function tokenFromHeaders(req: Request): string | undefined {
  const explicit = requestHeader(req, 'x-dashboard-token');
  if (explicit) return explicit;
  const authorization = requestHeader(req, 'authorization');
  if (!authorization) return undefined;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function cookieValue(req: Request, name: string): string | undefined {
  const cookieHeader = requestHeader(req, 'cookie');
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isValidDashboardSession(req: Request): boolean {
  const expected = dashboardSessionValue();
  const provided = cookieValue(req, DASHBOARD_SESSION_COOKIE);
  if (!expected || !provided) return false;
  return isTimingSafeEqual(expected, provided);
}

function isTimingSafeEqual(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  try {
    return timingSafeEqual(expectedBuf, providedBuf);
  } catch {
    return false;
  }
}

export function setDashboardSecurityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  next();
}

/** Exported so the HTML page and JSON API share one fail-closed auth gate. */
export function requireDashboardToken(req: Request, res: Response, next: NextFunction): void {
  if (!isValidDashboardToken(tokenFromHeaders(req)) && !isValidDashboardSession(req)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  next();
}

/** Test-only brand catalog seam; production resolves from default + registry. */
export function __setDashboardBrandsForTest(brands: readonly string[] | null): void {
  dashboardBrandsOverride = brands ? new Set(brands) : null;
}

function knownDashboardBrands(): ReadonlySet<string> {
  if (dashboardBrandsOverride) return dashboardBrandsOverride;
  const known = new Set(enumerateBrands());
  // A registry may be split across files and carry an account before its
  // optional brands-list metadata. The account's validated brand is still a
  // known registry brand and is safe to expose to the authenticated operator.
  for (const account of registry().accounts) known.add(account.brand);
  return known;
}

export function requireKnownDashboardBrand(req: Request, res: Response, next: NextFunction): void {
  const brand = requestedBrand(req);
  const known = knownDashboardBrands();
  if (!isValidBrandSlug(brand) || !known.has(brand)) {
    res.status(400).json({ ok: false, error: 'unknown_brand' });
    return;
  }
  (req as Request & { [dashboardBrandKey]?: string })[dashboardBrandKey] = brand;
  next();
}

/**
 * Legacy browser bootstrap: validate the query token once, issue an HttpOnly
 * session cookie, and redirect without the secret. Returns true when a query
 * token was present and the response has been completed.
 */
export function exchangeDashboardQueryToken(
  req: Request,
  res: Response,
  /** Where to land after the cookie is set. Defaults to '/dashboard' so the
   *  pre-existing caller is byte-identical. The ops console passes '/ops' —
   *  without it, `/ops?token=…` authenticates you and then drops you on the
   *  analytics page, which reads as the console being broken. */
  returnPath = '/dashboard',
): boolean {
  const provided = typeof req.query.token === 'string' ? req.query.token : undefined;
  if (provided === undefined) return false;
  if (!isValidDashboardToken(provided)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return true;
  }
  const session = dashboardSessionValue();
  if (!session) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return true;
  }
  const brand = requestedBrand(req);
  const known = knownDashboardBrands();
  if (!isValidBrandSlug(brand) || !known.has(brand)) {
    res.status(400).json({ ok: false, error: 'unknown_brand' });
    return true;
  }
  (req as Request & { [dashboardBrandKey]?: string })[dashboardBrandKey] = brand;
  const forwardedProto = requestHeader(req, 'x-forwarded-proto')?.split(',')[0]?.trim();
  const secure = req.secure || forwardedProto === 'https' || env().AGENT_ENV !== 'local';
  res.append(
    'Set-Cookie',
    `${DASHBOARD_SESSION_COOKIE}=${encodeURIComponent(session)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DASHBOARD_SESSION_MAX_AGE_SEC}${secure ? '; Secure' : ''}`,
  );
  const cleanLocation =
    brand === defaultBrand() ? returnPath : `${returnPath}?brand=${encodeURIComponent(brand)}`;
  res.redirect(303, cleanLocation);
  return true;
}

/** Wrap an async handler so a thrown error 500s instead of crashing the process
 *  (Express doesn't await route handlers). Every route is Mongo-read-only, so a
 *  failure here is a query/connectivity issue, never a partial mutation. */
function h(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response): void => {
    fn(req, res).catch((err: Error) => {
      log.error({ err: err.message, path: req.path }, 'Dashboard API route threw');
      res.status(500).json({ ok: false, error: 'internal_error' });
    });
  };
}

// ============================================================
// Funnel — pipeline_stage counts (reconciles with /lead + /score's stage tags)
// ============================================================
async function getFunnel(brand: string): Promise<{ stage: string; count: number }[]> {
  const rows = await Lead.aggregate<{ _id: string; count: number }>([
    { $match: { brand, deleted_at: null } },
    { $group: { _id: '$pipeline_stage', count: { $sum: 1 } } },
  ]);
  const byStage = new Map(rows.map((r) => [r._id, r.count]));
  return PIPELINE_STAGES.map((stage) => ({ stage, count: byStage.get(stage) ?? 0 }));
}

// ============================================================
// Today — discovery / enrichment / sends (IST calendar day)
// ============================================================
async function getToday(brand: string): Promise<{
  discovery: { runs: number; new_leads: number };
  enrichment: { leads_enriched: number };
  sends: { outbound: number };
  window: { start: string; end: string };
}> {
  const { start, end } = todayIstRange();

  const discoveryRows = await DiscoveryRun.aggregate<{ _id: null; runs: number; new_leads: number }>([
    { $match: { brand, started_at: { $gte: start, $lt: end } } },
    { $group: { _id: null, runs: { $sum: 1 }, new_leads: { $sum: '$new_leads_created' } } },
  ]);
  const discovery = discoveryRows[0] ?? { runs: 0, new_leads: 0 };

  // No dedicated "enrichment completed" audit log exists yet — icp_scorer is the
  // LAST provider in every enrichment run and unconditionally writes icp_score
  // (src/jobs/workers/enrichment.ts PROVIDERS order), so "updated today with a
  // computed ICP score" is the best available proxy for "enriched today".
  const leads_enriched = await Lead.countDocuments(
    withBrand(brand, { updatedAt: { $gte: start, $lt: end }, icp_score: { $gt: 0 } }),
  );

  const outbound = await Message.countDocuments(
    withBrand(brand, { direction: 'outbound', sent_at: { $gte: start, $lt: end } }),
  );

  return {
    discovery: { runs: discovery.runs, new_leads: discovery.new_leads },
    enrichment: { leads_enriched },
    sends: { outbound },
    window: { start: start.toISOString(), end: end.toISOString() },
  };
}

// ============================================================
// Demos booked this week (IST week, Mon 00:00 — mirrors weekly digest)
// ============================================================
async function getDemosThisWeek(brand: string): Promise<{ demos: number; window_start: string }> {
  const now = new Date();
  const since = startOfIstWeek(now);
  const ranked = await rankSequenceStrategies({ since, until: now, brand });
  const demos = ranked.reduce((s, r) => s + (r.demo ?? 0), 0);
  return { demos, window_start: since.toISOString() };
}

// ============================================================
// Spend vs ceiling — SAME function backing /cost
// ============================================================
async function getSpend(brand: string): Promise<{
  total_inr: number;
  ceiling_inr: number;
  pct_of_ceiling: number;
  by_model: { ai_model: string; cost: number }[];
}> {
  const { total, byModel } = await todaySpend(brand);
  const ceiling = config().forBrand(brand).agent.ai.cost_ceiling_inr_per_day;
  const pct = ceiling > 0 ? (total / ceiling) * 100 : 0;
  return { total_inr: total, ceiling_inr: ceiling, pct_of_ceiling: pct, by_model: byModel };
}

// ============================================================
// KB-hit-rate % / planner-share % — same shape as the weekly digest block
// ============================================================
async function getKbHitRate(
  brand: string,
  days: number,
): Promise<{ kb_hit_rate_pct: number; planner_share_pct: number; kb_count: number; ai_count: number; total: number; window_days: number }> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const kb_count = await Message.countDocuments(
    withBrand(brand, { direction: 'outbound', source: 'kb', createdAt: { $gte: since } }),
  );
  const ai_count = await Message.countDocuments(
    withBrand(brand, { direction: 'outbound', source: 'ai', createdAt: { $gte: since } }),
  );
  const total = kb_count + ai_count;
  return {
    kb_hit_rate_pct: total > 0 ? (kb_count / total) * 100 : 0,
    planner_share_pct: total > 0 ? (ai_count / total) * 100 : 0,
    kb_count,
    ai_count,
    total,
    window_days: days,
  };
}

// ============================================================
// Sequences — top/bottom strategy, SAME function backing /sequences rank
// ============================================================
async function getSequences(
  brand: string,
  days: number,
): Promise<{ top: unknown; bottom: unknown; all: unknown[]; window_days: number }> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const ranked = await rankSequenceStrategies({ since, brand });
  return {
    top: ranked[0] ?? null,
    bottom: ranked.length > 1 ? ranked[ranked.length - 1] : null,
    all: ranked,
    window_days: days,
  };
}

// ============================================================
// Channel breakdown — outbound sends grouped by channel, with delivered/read
// counts + a computed delivery rate (
// distinct from the WhatsApp-only panel below, which already had this).
// delivered/read are NOT re-windowed on their own timestamp — they count
// deliveries-so-far for the cohort of messages SENT in the window, mirroring
// the WhatsApp panel's existing "of what we sent, what landed" framing.
// ============================================================
async function getChannels(
  brand: string,
  days: number,
): Promise<{ channel: string; count: number; delivered: number; read: number; delivery_rate_pct: number }[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await Message.aggregate<{ _id: string; count: number; delivered: number; read: number }>([
    { $match: { brand, direction: 'outbound', sent_at: { $gte: since } } },
    {
      $group: {
        _id: '$channel',
        count: { $sum: 1 },
        // $ifNull, not $ne-against-null: a genuinely MISSING field (never
        // delivered) is NOT $eq/$ne-equal to null in aggregation expressions
        // (query-level {field:null} semantics don't carry over), so $ne here
        // would count every undelivered message as delivered.
        delivered: { $sum: { $cond: [{ $ifNull: ['$delivered_at', false] }, 1, 0] } },
        read: { $sum: { $cond: [{ $ifNull: ['$read_at', false] }, 1, 0] } },
      },
    },
    { $sort: { count: -1 } },
  ]);
  return rows.map((r) => ({
    channel: r._id ?? 'unknown',
    count: r.count,
    delivered: r.delivered,
    read: r.read,
    delivery_rate_pct: r.count > 0 ? (r.delivered / r.count) * 100 : 0,
  }));
}

// ============================================================
// WhatsApp panel
// ============================================================
export async function getWhatsAppPanel(
  brand: string,
  days: number,
): Promise<{
  sends: number;
  delivered: number;
  read: number;
  replies: number;
  opt_in: { opted_in: number; validated: number; rate_pct: number };
  template_health: { total: number; approved: number; needs_attention: number };
  window_open_conversations: number;
  demos_booked: number;
  spend: { wa_inr: number; total_inr: number; pct_of_total_spend: number };
  window_days: number;
}> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const sends = await Message.countDocuments(
    withBrand(brand, { channel: 'whatsapp', direction: 'outbound', sent_at: { $gte: since } }),
  );
  const delivered = await Message.countDocuments(
    withBrand(brand, { channel: 'whatsapp', direction: 'outbound', delivered_at: { $gte: since } }),
  );
  const read = await Message.countDocuments(
    withBrand(brand, { channel: 'whatsapp', direction: 'outbound', read_at: { $gte: since } }),
  );
  const replies = await Message.countDocuments(
    withBrand(brand, { channel: 'whatsapp', direction: 'inbound', createdAt: { $gte: since } }),
  );

  // Opt-in rate — current snapshot (not window-scoped), mirroring /funnel's
  // pipeline-stage snapshot convention: leads validated on WhatsApp (a number
  // on file) vs. the subset that has actually opted in (channels.whatsapp.opted_in).
  const validated = await Lead.countDocuments(
    withBrand(brand, { 'channels.whatsapp.number': { $exists: true, $ne: null } }),
  );
  const optedIn = await Lead.countDocuments(
    withBrand(brand, {
      'channels.whatsapp.number': { $exists: true, $ne: null },
      'channels.whatsapp.opted_in': true,
    }),
  );

  // Template health — SAME listState() reader /platform renders from. Not
  // brand-scoped: templates/phone-numbers/WABA are single-tenant Meta account
  // state, not per-brand (see primaryPhoneNumberId()'s doc comment).
  const templates = await listState('template');
  const approved = templates.filter((t) => (t.status ?? '').toUpperCase() === 'APPROVED').length;

  // 24h-window-open conversations — leads who WhatsApp-messaged us in the last
  // 24h (the Meta customer-service window), mirroring channel-selector.ts's
  // isInWhatsAppWindow() query shape, counted distinct per lead.
  const windowRows = await Message.aggregate<{ _id: unknown }>([
    { $match: { brand, channel: 'whatsapp', direction: 'inbound', createdAt: { $gte: since24h } } },
    { $group: { _id: '$lead_id' } },
  ]);
  const window_open_conversations = windowRows.length;

  // Demos booked from WhatsApp — sequences (in window) with at least one
  // WhatsApp touch, whose lead has since reached a demo-or-beyond pipeline
  // stage (DEMO_STAGES, imported from sequence-ranker.ts — the same set
  // rankSequenceStrategies() uses for /demos and /sequences, just now filtered
  // to WhatsApp-touched sequences instead of pooled across all channels).
  const waSeqs = await OutreachSequence.find(
    withBrand(brand, { started_at: { $gte: since }, 'touches.channel': 'whatsapp' }),
  )
    .select('lead_id')
    .lean();
  const waLeadIds = [...new Set(waSeqs.map((s) => String(s.lead_id)))];
  const demos_booked =
    waLeadIds.length === 0
      ? 0
      : await Lead.countDocuments(
          withBrand(brand, { _id: { $in: waLeadIds }, pipeline_stage: { $in: DEMO_STAGES } }),
        );

  // WA spend — the REAL per-conversation WhatsApp send fee,
  // not LLM generation cost. Sums outreach_metadata.wa_delivery.cost_inr,
  // which whatsapp-adapter.ts's send-time estimate stamps immediately and
  // webhooks/whatsapp.ts's handleStatus overwrites with Meta's authoritative
  // per-category figure once delivery confirms — so this always reads
  // whichever of the two has landed, never a dead write. Still windowed to
  // today's IST calendar day, same as before; NOT the same field as
  // getSpend()'s AI-generation-cost total below (a deliberately different
  // cost concept — WA send fee vs. LLM tokens).
  const { start: todayStart, end: todayEnd } = todayIstRange();
  const waSpendRows = await Message.aggregate<{ _id: null; total: number }>([
    {
      $match: {
        brand,
        channel: 'whatsapp',
        direction: 'outbound',
        sent_at: { $gte: todayStart, $lt: todayEnd },
      },
    },
    { $group: { _id: null, total: { $sum: '$outreach_metadata.wa_delivery.cost_inr' } } },
  ]);
  const wa_inr = waSpendRows[0]?.total ?? 0;
  const { total_inr } = await getSpend(brand);
  const pct_of_total_spend = total_inr > 0 ? (wa_inr / total_inr) * 100 : 0;

  return {
    sends,
    delivered,
    read,
    replies,
    opt_in: {
      opted_in: optedIn,
      validated,
      rate_pct: validated > 0 ? (optedIn / validated) * 100 : 0,
    },
    template_health: {
      total: templates.length,
      approved,
      needs_attention: templates.length - approved,
    },
    window_open_conversations,
    demos_booked,
    spend: { wa_inr, total_inr, pct_of_total_spend },
    window_days: days,
  };
}

// ============================================================
// Calls panel (voice channel operator visibility)
// ============================================================
interface RecentTranscriptItem {
  call_id: string;
  lead_id: string;
  business_name: string;
  started_at: string | null;
  outcome: string | null;
  transcript_excerpt: string | null;
}

export async function getCallsPanel(
  brand: string,
  days: number,
): Promise<{
  calls_placed: number;
  connect_rate: number;
  booking_rate: number;
  avg_duration_sec: number;
  dnc_hits: number;
  escalations: number;
  recent_transcripts: RecentTranscriptItem[];
  window_days: number;
}> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // Rate math reuses the SAME function /calls today calls — one counting
  // implementation, two surfaces (see file header note above).
  const summary = await getCallsSummaryForBrand(brand, since);

  const rows = await CallLog.find(withBrand(brand, { started_at: { $gte: since } }))
    .sort({ started_at: -1 })
    .limit(10)
    .select('lead_id started_at call_outcome transcript')
    .lean();

  const leadIds = [...new Set(rows.map((r) => String(r.lead_id)))];
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean();
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  const recent_transcripts: RecentTranscriptItem[] = rows.map((r) => {
    const transcript = (r as { transcript?: string }).transcript;
    return {
      call_id: String(r._id),
      lead_id: String(r.lead_id),
      business_name: nameById.get(String(r.lead_id)) ?? '?',
      started_at: (r as { started_at?: Date }).started_at?.toISOString() ?? null,
      outcome: (r as { call_outcome?: { outcome?: string } }).call_outcome?.outcome ?? null,
      transcript_excerpt: transcript ? (transcript.length > 280 ? `${transcript.slice(0, 280)}…` : transcript) : null,
    };
  });

  return { ...summary, recent_transcripts, window_days: days };
}

// ============================================================
// Close panel (revenue / close-stage operator visibility)
// ============================================================
export interface WinLossByTier {
  tier: string;
  won: number;
  lost: number;
}

export interface WinLossBySequence {
  strategy: string;
  won: number;
  lost: number;
}

export async function getClosePanel(
  brand: string,
  days: number,
): Promise<{
  proposals_sent: number;
  close_rate: number;
  revenue_won_inr: number;
  no_show_rate: number;
  avg_demo_to_won_days: number;
  win_loss_by_tier: WinLossByTier[];
  win_loss_by_sequence: WinLossBySequence[];
  window_days: number;
}> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const proposals = await Proposal.find(withBrand(brand, { createdAt: { $gte: since } }))
    .select('lead_id tier message_id')
    .lean();
  const sequences = await OutreachSequence.find(withBrand(brand, { started_at: { $gte: since } }))
    .select('lead_id strategy_name')
    .lean();

  // A proposal only counts as "sent" once its linked Message actually
  // dispatched (approval.status:'sent') — Proposal.status itself never
  // transitions past 'draft' in production code (proposal-generator.ts
  // hardcodes it at creation and nothing since flips it), so it cannot be
  // used to detect a real send.
  const proposalMessageIds = proposals.filter((p) => p.message_id).map((p) => String(p.message_id));
  const sentMessages =
    proposalMessageIds.length === 0
      ? []
      : await Message.find(
          withBrand(brand, { _id: { $in: proposalMessageIds }, 'approval.status': 'sent' }),
        )
          .select('_id')
          .lean();
  const sentMessageIds = new Set(sentMessages.map((m) => String(m._id)));
  const sentProposals = proposals.filter((p) => p.message_id && sentMessageIds.has(String(p.message_id)));
  const proposals_sent = sentProposals.length;

  // Single Lead fetch, reused for close-rate, win/loss-by-tier and
  // win/loss-by-sequence — avoids repeated round-trips for overlapping lead
  // sets (a lead can appear in both the proposal set and the sequence set).
  const leadIds = [
    ...new Set([...proposals.map((p) => String(p.lead_id)), ...sequences.map((s) => String(s.lead_id))]),
  ];
  const leads =
    leadIds.length === 0
      ? []
      : await Lead.find(withBrand(brand, { _id: { $in: leadIds } }))
          .select('pipeline_stage')
          .lean();
  const stageByLeadId = new Map(leads.map((l) => [String(l._id), l.pipeline_stage]));

  const sentLeadIds = [...new Set(sentProposals.map((p) => String(p.lead_id)))];
  const wonSentLeadCount = sentLeadIds.filter((id) => stageByLeadId.get(id) === 'won').length;
  const close_rate = sentLeadIds.length > 0 ? wonSentLeadCount / sentLeadIds.length : 0;

  // Revenue won — SAME Lead.revenue_inr field the paid-webhook
  // stamps, summed via a hand-written $match (aggregations skip query
  // middleware, so brand must be matched explicitly here). Windowed on
  // won_at, not proposal/sequence createdAt.
  const revenueRows = await Lead.aggregate<{ _id: null; total: number }>([
    { $match: { brand, pipeline_stage: 'won', won_at: { $gte: since } } },
    { $group: { _id: null, total: { $sum: '$revenue_inr' } } },
  ]);
  const revenue_won_inr = revenueRows[0]?.total ?? 0;

  // No-show rate — current pipeline_stage snapshot (mirrors /funnel's and
  // the WhatsApp panel's opt-in-rate convention of NOT window-scoping a
  // point-in-time state), not window-scoped: a rebooked lead's no-show flag
  // does not survive rebooking (see lead.ts's meeting sub-object comment),
  // so a stage-based snapshot is the only stable signal available.
  const demoOrBeyondStages = [...DEMO_STAGES, 'no_show'];
  const [noShowCount, demoOrBeyondCount] = await Promise.all([
    Lead.countDocuments(withBrand(brand, { pipeline_stage: 'no_show' })),
    Lead.countDocuments(withBrand(brand, { pipeline_stage: { $in: demoOrBeyondStages } })),
  ]);
  const no_show_rate = demoOrBeyondCount > 0 ? noShowCount / demoOrBeyondCount : 0;

  // Avg demo-to-won duration — days between the booked meeting's start and
  // the CAS-stamped won_at, for won leads in window with a stored meeting.
  // A separate read (not `leads` above) since it needs fields the shared
  // lead-stage fetch doesn't select.
  const wonLeadsWithMeeting = await Lead.find(
    withBrand(brand, { pipeline_stage: 'won', won_at: { $gte: since }, 'meeting.start_at': { $ne: null } }),
  )
    .select('won_at meeting.start_at')
    .lean();
  const demoToWonDays: number[] = [];
  for (const l of wonLeadsWithMeeting) {
    if (l.won_at && l.meeting?.start_at) {
      demoToWonDays.push((l.won_at.getTime() - l.meeting.start_at.getTime()) / (24 * 60 * 60 * 1000));
    }
  }
  const avg_demo_to_won_days =
    demoToWonDays.length > 0 ? demoToWonDays.reduce((a, b) => a + b, 0) / demoToWonDays.length : 0;

  // Win/loss by tier — every proposal in window, tier from the Proposal
  // itself, won/lost from the SAME lead-stage map used for close_rate above.
  const tierMap = new Map<string, WinLossByTier>();
  for (const p of proposals) {
    const stage = stageByLeadId.get(String(p.lead_id));
    const entry = tierMap.get(p.tier) ?? { tier: p.tier, won: 0, lost: 0 };
    if (stage === 'won') entry.won += 1;
    else if (stage === 'lost') entry.lost += 1;
    tierMap.set(p.tier, entry);
  }

  // Win/loss by sequence — every sequence in window, strategy_name from the
  // OutreachSequence itself, won/lost from the SAME lead-stage map above.
  const seqMap = new Map<string, WinLossBySequence>();
  for (const s of sequences) {
    const stage = stageByLeadId.get(String(s.lead_id));
    const entry = seqMap.get(s.strategy_name) ?? { strategy: s.strategy_name, won: 0, lost: 0 };
    if (stage === 'won') entry.won += 1;
    else if (stage === 'lost') entry.lost += 1;
    seqMap.set(s.strategy_name, entry);
  }

  return {
    proposals_sent,
    close_rate,
    revenue_won_inr,
    no_show_rate,
    avg_demo_to_won_days,
    win_loss_by_tier: [...tierMap.values()],
    win_loss_by_sequence: [...seqMap.values()],
    window_days: days,
  };
}

// ============================================================
// Retention panel (, part 1: lifecycle / health / milestones)
// ============================================================
export interface LifecycleStageCount {
  stage: string;
  count: number;
}

/** Every post-won Lead.pipeline_stage value, in the same order lead.ts
 *  declares them — mirrors PIPELINE_STAGES's stable-zero-count discipline
 *  above, scoped down to just the §20 lifecycle range. */
const POST_WON_LIFECYCLE_STAGES = [
  'onboarding_kickoff',
  'onboarding_in_progress',
  'activated',
  'healthy',
  'expansion_ready',
  'at_risk',
  'churned',
] as const;

async function getLifecycleStageCounts(brand: string): Promise<LifecycleStageCount[]> {
  const rows = await Lead.aggregate<{ _id: string; count: number }>([
    { $match: { brand, pipeline_stage: { $in: POST_WON_LIFECYCLE_STAGES }, deleted_at: null } },
    { $group: { _id: '$pipeline_stage', count: { $sum: 1 } } },
  ]);
  const byStage = new Map(rows.map((r) => [r._id, r.count]));
  return POST_WON_LIFECYCLE_STAGES.map((stage) => ({ stage, count: byStage.get(stage) ?? 0 }));
}

/** A simple 3-way split of the SAME lifecycle-stage counts above — no
 *  separate query, just a narrower read of stages already computed. */
function getHealthDistribution(
  stages: LifecycleStageCount[],
): { healthy: number; at_risk: number; churned: number } {
  const byStage = new Map(stages.map((s) => [s.stage, s.count]));
  return {
    healthy: byStage.get('healthy') ?? 0,
    at_risk: byStage.get('at_risk') ?? 0,
    churned: byStage.get('churned') ?? 0,
  };
}

/** Avg (milestones sent / milestones expected-by-now) across every active
 *  onboarding lead — "active" = ONBOARDING_SWEEP_STAGES, the SAME
 *  pipeline_stage set src/onboarding/workflow-runner.ts's daily sweep
 *  processes (onboarding_kickoff/onboarding_in_progress/activated/healthy).
 *  "Expected by now" reuses resolveMilestonesForLead() (tier-aware) +
 *  milestoneDueAt() (the SAME pure due-date functions the sweep itself
 *  calls) restricted to non-recurring milestones due at-or-before `now` —
 *  recurring milestones (monthly_usage_report) have no fixed "expected
 *  count" and are excluded from both the numerator and denominator. A lead
 *  with zero milestones expected yet (e.g. won moments ago) is excluded
 *  from the average entirely rather than counted as 0% or 100%.
 */
async function getMilestoneCompletionRate(brand: string, now: Date = new Date()): Promise<number> {
  const leads = await Lead.find(
    withBrand(brand, { pipeline_stage: { $in: ONBOARDING_SWEEP_STAGES }, won_at: { $ne: null } }),
  )
    .select('won_at onboarding.milestones_sent subscription_tier geo')
    .lean();

  const rates: number[] = [];
  for (const lead of leads) {
    const wonAt = lead.won_at as Date;
    const tierMilestones = resolveMilestonesForLead({
      subscription_tier: (lead as { subscription_tier?: string }).subscription_tier,
      geo: lead.geo,
    });
    const expectedIds = tierMilestones
      .filter((m) => !m.recurring)
      .map((m) => ({ id: m.id, dueAt: milestoneDueAt(m, wonAt) }))
      .filter((m): m is { id: string; dueAt: Date } => m.dueAt !== null && m.dueAt.getTime() <= now.getTime())
      .map((m) => m.id);
    if (expectedIds.length === 0) continue;

    const sentIds = new Set(
      ((lead.onboarding?.milestones_sent ?? []) as MilestoneSentRecord[]).map((s) => s.id),
    );
    const sentAmongExpected = expectedIds.filter((id) => sentIds.has(id)).length;
    rates.push(sentAmongExpected / expectedIds.length);
  }

  return rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
}

// ------------------------------------------------------------
// Retention panel, part 2 — at-risk/churn trend, expansion pipeline,
// won/lost-reason breakdown. See file header for the rationale behind each.
// ------------------------------------------------------------

export interface WindowOverWindowCount {
  current: number;
  prior: number;
  delta: number;
}

/**
 * Window-over-window comparison of `at_risk_since`/`churned_at` EVENT
 * timestamps — `days` window
 * vs. the immediately preceding equal-length window. No existing trend/delta
 * precedent elsewhere in this codebase (checked digest.ts, eval-run.ts,
 * sequence-ranker.ts) to mirror, so this is a fresh, simple two-window diff.
 */
async function getAtRiskChurnTrend(
  brand: string,
  days: number,
  now: Date,
): Promise<{ at_risk: WindowOverWindowCount; churned: WindowOverWindowCount }> {
  const windowMs = days * 24 * 60 * 60 * 1000;
  const windowStart = new Date(now.getTime() - windowMs);
  const priorWindowStart = new Date(windowStart.getTime() - windowMs);

  const [atRiskCurrent, atRiskPrior, churnedCurrent, churnedPrior] = await Promise.all([
    Lead.countDocuments(withBrand(brand, { at_risk_since: { $gte: windowStart, $lt: now } })),
    Lead.countDocuments(withBrand(brand, { at_risk_since: { $gte: priorWindowStart, $lt: windowStart } })),
    Lead.countDocuments(withBrand(brand, { churned_at: { $gte: windowStart, $lt: now } })),
    Lead.countDocuments(withBrand(brand, { churned_at: { $gte: priorWindowStart, $lt: windowStart } })),
  ]);

  return {
    at_risk: { current: atRiskCurrent, prior: atRiskPrior, delta: atRiskCurrent - atRiskPrior },
    churned: { current: churnedCurrent, prior: churnedPrior, delta: churnedCurrent - churnedPrior },
  };
}

export interface ExpansionPipelineCounts {
  expansion_ready: number;
  nudges_sent: number;
  converted_to_proposal: number;
}

/**
 * `expansion_ready` reuses the SAME lifecycle_stages row already computed
 * above (no second query). `nudges_sent` counts every Lead with
 * `expansion.nudge_sent_at` set (the single write site,
 * createExpansionNudgeDraft), all-time — not window-scoped, since a nudge is
 * a one-shot ledger entry, not a recurring event. `converted_to_proposal`
 * counts DISTINCT nudged leads with a Proposal created at/after their own
 * `nudge_sent_at` — the closest available proxy for "the nudge led to a
 * proposal": neither `Proposal` nor `generateProposal`'s `forceTier` param
 * (/propose <lead_id> <tier>) persists any marker distinguishing
 * an operator-picked tier from a recommended one, so this can't be detected
 * any more precisely than "a proposal followed the nudge".
 */
async function getExpansionPipeline(
  brand: string,
  lifecycleStages: LifecycleStageCount[],
): Promise<ExpansionPipelineCounts> {
  const expansion_ready = lifecycleStages.find((s) => s.stage === 'expansion_ready')?.count ?? 0;

  const nudgedLeads = await Lead.find(withBrand(brand, { 'expansion.nudge_sent_at': { $exists: true } }))
    .select('expansion.nudge_sent_at')
    .lean();
  const nudgeSentAtById = new Map(
    nudgedLeads.map((l) => [
      String(l._id),
      (l as { expansion?: { nudge_sent_at?: Date } }).expansion?.nudge_sent_at,
    ]),
  );
  const nudgedLeadIds = [...nudgeSentAtById.keys()];

  let converted_to_proposal = 0;
  if (nudgedLeadIds.length > 0) {
    const proposals = await Proposal.find(withBrand(brand, { lead_id: { $in: nudgedLeadIds } }))
      .select('lead_id createdAt')
      .lean();
    const convertedLeadIds = new Set<string>();
    for (const p of proposals) {
      const nudgeAt = nudgeSentAtById.get(String(p.lead_id));
      const createdAt = (p as { createdAt?: Date }).createdAt;
      if (nudgeAt && createdAt && createdAt.getTime() >= nudgeAt.getTime()) {
        convertedLeadIds.add(String(p.lead_id));
      }
    }
    converted_to_proposal = convertedLeadIds.size;
  }

  return { expansion_ready, nudges_sent: nudgedLeads.length, converted_to_proposal };
}

export interface WonLostReasonBreakdown {
  won_count: number;
  lost_count: number;
  top_winning_themes: ThemeFrequency[];
  top_losing_themes: ThemeFrequency[];
}

/**
 * Calls the SAME `mineOutcomes()` (src/learning/outcome-mining.ts)
 * the weekly digest already surfaces (digest.ts's "Top signals" line) —
 * never re-derives the theme aggregation. `days` is forwarded as
 * `windowDays`; top-5 slice of each already-sorted (most-frequent-first)
 * theme list.
 */
async function getWonLostReasonBreakdown(
  brand: string,
  days: number,
  now: Date,
): Promise<WonLostReasonBreakdown> {
  const outcomes = await mineOutcomes({ brand, windowDays: days, now });
  return {
    won_count: outcomes.won_count,
    lost_count: outcomes.lost_count,
    top_winning_themes: outcomes.winning_themes.slice(0, 5),
    top_losing_themes: outcomes.losing_themes.slice(0, 5),
  };
}

export async function getRetentionPanel(
  brand: string,
  days: number,
  now: Date = new Date(),
): Promise<{
  lifecycle_stages: LifecycleStageCount[];
  health_distribution: { healthy: number; at_risk: number; churned: number };
  milestone_completion_rate: number;
  at_risk_churn_trend: { at_risk: WindowOverWindowCount; churned: WindowOverWindowCount };
  expansion_pipeline: ExpansionPipelineCounts;
  won_lost_reasons: WonLostReasonBreakdown;
  window_days: number;
}> {
  const lifecycle_stages = await getLifecycleStageCounts(brand);
  const health_distribution = getHealthDistribution(lifecycle_stages);
  const milestone_completion_rate = await getMilestoneCompletionRate(brand, now);
  const at_risk_churn_trend = await getAtRiskChurnTrend(brand, days, now);
  const expansion_pipeline = await getExpansionPipeline(brand, lifecycle_stages);
  const won_lost_reasons = await getWonLostReasonBreakdown(brand, days, now);
  return {
    lifecycle_stages,
    health_distribution,
    milestone_completion_rate,
    at_risk_churn_trend,
    expansion_pipeline,
    won_lost_reasons,
    window_days: days,
  };
}

// ============================================================
// Source-ROI panel (dashboard/`/sources` surfacing
// half of the ranker/allocator backend)
// ============================================================
export interface SourceRoiRow {
  source: string;
  leads: number;
  demos: number;
  won: number;
  /** null when zero demos booked yet (Infinity guard on the ranker side —
   *  JSON has no Infinity, so this is normalized to null here, once). */
  cost_per_demo: number | null;
  /** null when zero closes yet (same Infinity guard as cost_per_demo). */
  cost_per_won: number | null;
  /** Current revenue-weighted, floored budget-allocator share (0–1) for this
   *  source over the SAME window, from allocateBudgetShares(). 0 for a
   *  source with no run history in window (allocateBudgetShares only
   *  allocates to sources with runs > 0). */
  allocation_share: number;
}

/**
 * Per-source discovery ROI + current budget-allocation share. Reuses
 * `rankProvidersOverWindow()` (brand-scoped here) for every metric and
 * `allocateBudgetShares()` for the share column — does not re-derive either
 * computation. Includes every source with ANY run/lead activity in the
 * window (not just currently-`available()` sources), so a since-disabled
 * source's historical ROI stays visible, matching `/discovery-rank`'s
 * existing convention of ranking whatever `rankProvidersOverWindow()` returns.
 */
export async function getSourceRoiPanel(
  brand: string,
  days: number,
): Promise<{ sources: SourceRoiRow[]; window_days: number }> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const ranked = await rankProvidersOverWindow({ since, brand });

  const allocCfg = config().agent.discovery?.budget_allocation;
  const shares = allocateBudgetShares(ranked, {
    floorPct: allocCfg?.floor_pct,
    revenueWeighted: allocCfg?.revenue_weighted,
  });
  const shareBySource = new Map<string, number>(shares.map((s) => [s.source, s.share]));

  const sources: SourceRoiRow[] = ranked.map((m) => ({
    source: m.source,
    leads: m.new_leads,
    demos: m.leads_demo_booked,
    won: m.leads_won,
    cost_per_demo: Number.isFinite(m.cost_per_demo) ? m.cost_per_demo : null,
    cost_per_won: Number.isFinite(m.cost_per_won) ? m.cost_per_won : null,
    allocation_share: shareBySource.get(m.source) ?? 0,
  }));

  return { sources, window_days: days };
}

// ============================================================
// Recent-activity feed
// ============================================================
interface ActivityItem {
  ts: string;
  lead_id: string;
  business_name: string;
  channel: string;
  direction: string;
  source: string | null;
  approval_status: string | null;
}

async function getActivity(brand: string, limit: number): Promise<ActivityItem[]> {
  const rows = await Message.find(withBrand(brand, {}))
    .sort({ createdAt: -1 })
    .limit(limit)
    .select('lead_id channel direction source approval.status createdAt sent_at')
    .lean();

  const leadIds = [...new Set(rows.map((r) => String(r.lead_id)))];
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean();
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  return rows.map((r) => {
    const ts = (r.sent_at as Date | undefined) ?? (r as { createdAt?: Date }).createdAt ?? new Date();
    return {
      ts: ts.toISOString(),
      lead_id: String(r.lead_id),
      business_name: nameById.get(String(r.lead_id)) ?? '?',
      channel: r.channel,
      direction: r.direction,
      source: (r as { source?: string }).source ?? null,
      approval_status: (r as { approval?: { status?: string } }).approval?.status ?? null,
    };
  });
}

// ============================================================
// Router
// ============================================================
export function createDashboardRouter(): Router {
  const router = createRouter();
  router.use(setDashboardSecurityHeaders);
  router.use(requireDashboardToken);
  router.use(requireKnownDashboardBrand);

  router.get(
    '/funnel',
    h(async (req, res) => {
      res.json({ ok: true, brand: resolveBrand(req), funnel: await getFunnel(resolveBrand(req)) });
    }),
  );

  router.get(
    '/today',
    h(async (req, res) => {
      res.json({ ok: true, brand: resolveBrand(req), ...(await getToday(resolveBrand(req))) });
    }),
  );

  router.get(
    '/demos',
    h(async (req, res) => {
      res.json({ ok: true, brand: resolveBrand(req), ...(await getDemosThisWeek(resolveBrand(req))) });
    }),
  );

  router.get(
    '/spend',
    h(async (req, res) => {
      res.json({ ok: true, brand: resolveBrand(req), ...(await getSpend(resolveBrand(req))) });
    }),
  );

  router.get(
    '/kb-hit-rate',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 7, 90);
      res.json({ ok: true, brand, ...(await getKbHitRate(brand, days)) });
    }),
  );

  router.get(
    '/sequences',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 60, 365);
      res.json({ ok: true, brand, ...(await getSequences(brand, days)) });
    }),
  );

  router.get(
    '/channels',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 7, 90);
      res.json({ ok: true, brand, window_days: days, channels: await getChannels(brand, days) });
    }),
  );

  router.get(
    '/eval',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const limit = limitParam(req, 10, 50);
      res.json({ ok: true, brand, runs: await getLatestEvalRuns(brand, limit) });
    }),
  );

  router.get(
    '/whatsapp',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 7, 90);
      res.json({ ok: true, brand, ...(await getWhatsAppPanel(brand, days)) });
    }),
  );

  router.get(
    '/calls',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 7, 90);
      res.json({ ok: true, brand, ...(await getCallsPanel(brand, days)) });
    }),
  );

  router.get(
    '/close',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 60, 365);
      res.json({ ok: true, brand, ...(await getClosePanel(brand, days)) });
    }),
  );

  router.get(
    '/retention',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 60, 365);
      res.json({ ok: true, brand, ...(await getRetentionPanel(brand, days)) });
    }),
  );

  router.get(
    '/source-roi',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = windowDays(req, 60, 365);
      res.json({ ok: true, brand, ...(await getSourceRoiPanel(brand, days)) });
    }),
  );

  router.get(
    '/activity',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const limit = limitParam(req, 20, 100);
      res.json({ ok: true, brand, activity: await getActivity(brand, limit) });
    }),
  );

  return router;
}
