/**
 * AI Client — multi-provider abstraction.
 *
 * Routes calls to Anthropic / OpenAI / Google based on agent.yaml config.
 * Implements fallback chain on provider errors.
 * Tracks per-call cost for the budget watcher.
 *
 * All callers should use this client, never instantiate provider SDKs directly.
 */

import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { mockCall } from './ai-client-mock.js';
import { Types } from 'mongoose';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { DailyCostRollup } from '../db/models/daily-cost-rollup.js';
import { sendToOperator, sendToOperatorCritical } from '../telegram/bot.js';
import { computeCrossedRungs, costAlertRungs, shouldRetryAlert, MAX_ALERT_ATTEMPTS } from '../jobs/workers/cost-rungs.js';
import { escapeMarkdownLegacy } from '../telegram/markdown.js';

const log = createLogger('ai-client');

export type AiTaskKind =
  | 'planner'
  | 'opener_generation'
  | 'intent_classification'
  | 'sentiment'
  | 'enrichment_summary'
  | 'self_criticism'
  | 'proposal_generation'
  // cheap Haiku claim-extraction backing grounding-check.
  | 'grounding_extraction'
  // LLM-as-judge copy-quality scorer (grounded/on-voice/
  // no-oversell/correct-price) for a generated draft.
  | 'copy_quality_judge'
  // parse Vapi's end-of-call report into the
  // Zod CallOutcome (voice-schema.ts). Cheap Haiku — same cost profile as
  // grounding_extraction; falls back to `conversation` (Sonnet) if omitted.
  | 'voice_outcome_extraction'
  // LLM-as-judge scorer for a voice-call transcript — grounded /
  // objection-handling / booking-appropriateness — mirroring copy_quality_judge's
  // pattern exactly for the eval harness's voice-specific fixtures.
  | 'voice_transcript_judge'
  // onboarding-milestone free-form draft — the fallback
  // path workflow-runner.ts takes when a milestone's kb_intent doesn't resolve to
  // a config/kb/intents/ file. No dedicated mock case needed: falls through to
  // mockGenericTextOutput's `text` shape, which is all the fallback path reads.
  | 'onboarding_milestone_draft'
  // upgrade-nudge free-form draft — the fallback path
  // expansion-nudge.ts takes when neither `upsell_module_heavy_use` nor
  // `upsell_responding_to_module_interest` resolves to a config/kb/intents/
  // file. Has a dedicated mock (mockExpansionNudgeDraftOutput) so tests can
  // seed a wrong-price scenario for price-guard, mirroring
  // mockProposalGenerationOutput's `seedwrongprice` business-name marker.
  | 'expansion_nudge_draft'
  // Auto post-mortem generation on a terminal-stage
  // conversation (won/lost/parked/churned) — post-mortem-writer.ts's
  // generatePostMortem(). Falls back to `conversation` (Sonnet) if omitted from
  // agent.yaml, same as proposal_generation/expansion_nudge_draft.
  | 'post_mortem_generation'
  // llm-signal-extractor's cheap Gemini Flash pass
  // over text already gathered by web_research/website_profile —
  // derives signals.{celebration_focus, custom_cake_specialist, bread_focus_vs_cake,
  // target_demographic}. Same cost tier as enrichment_summary (Gemini Flash),
  // not Haiku, since the input is short pre-summarized text.
  | 'llm_signal_extraction'
  // approval-card Redraft/Persona regeneration
  // (src/conversation/draft-regenerator.ts) — rewrites a pending draft's body
  // with a "different angle" or persona-tone instruction. Sonnet-tier (same
  // cost profile as `conversation`/the planner), not Haiku — this is a
  // full-quality copy rewrite, not a cheap extraction.
  | 'draft_regeneration';

export type AiProvider = 'anthropic' | 'openai' | 'google';

export interface AiCallOptions {
  /** Task kind — determines model selection from config */
  task: AiTaskKind;
  /**
   * Tenant/brand. Threaded into resolveProvider() so a per-brand
   * model/provider can resolve, AND persisted on every AiCallLog row so cost +
   * learning data stay brand-attributable. Optional — an absent brand falls back
   * to defaultBrand() (NEVER null: a null-brand row is silent corruption, since
   * there is no compensating join to recover brand after the fact). Source it
   * from the in-scope lead/conversation/message; pass defaultBrand() explicitly
   * where no entity carries one.
   */
  brand?: string;
  /** System prompt (cacheable if Anthropic) */
  system: string;
  /** User-turn content */
  user: string;
  /** Tools for structured output (Anthropic tool_use, OpenAI function calling) */
  tools?: AiTool[];
  /** Lead ID for per-lead budget tracking */
  lead_id?: string;
  /** Optional: conversation this call belongs to, for cost/debug joining */
  conversation_id?: string;
  /** Optional: the inbound message that triggered this call */
  triggering_message_id?: string;
  /** Force a specific provider (skip routing) */
  force_provider?: AiProvider;
  /** Max tokens to generate */
  max_tokens?: number;
  /** Temperature 0-1 */
  temperature?: number;
  /**
   * Vision images to embed in the user turn. When present, callAnthropic() builds
   * a content block array: images first (each as base64 image block), then the
   * text prompt. Non-Anthropic providers ignore this field (text-only fallback).
   */
  images?: Array<{
    data: string;
    media_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  }>;
}

export interface AiTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * task kinds whose call site relies on
 * `opts.tools` (Anthropic tool_use). callAnthropic() is the ONLY branch that
 * honors `tools` — callOpenAI()/callGoogle() silently ignore it, so a fallback
 * to either on a tool-requiring task would "succeed" with plain text that never
 * made the tool call the caller needed (e.g. the planner never emits its
 * PLANNER_TOOL structured update). Named here for the three known call sites;
 * `isToolRequiringCall` below also treats ANY call carrying a non-empty
 * `tools:` array as tool-requiring, so a future voice-tool task is covered
 * without needing a matching entry in this set.
 */
export const TOOL_REQUIRING_TASKS: ReadonlySet<AiTaskKind> = new Set([
  'planner',
  'proposal_generation',
  'post_mortem_generation',
]);

export function isToolRequiringCall(task: AiTaskKind, tools?: AiTool[]): boolean {
  return TOOL_REQUIRING_TASKS.has(task) || Boolean(tools && tools.length > 0);
}

/** Dedup window for the tool-requiring-task-failed critical alert — an
 *  Anthropic outage spanning many turns/leads must alert the operator once,
 *  not once per inbound message. Keyed per (brand, task). */
const TOOL_FAILOVER_ALERT_WINDOW_MS = 15 * 60 * 1000;
const _toolFailoverAlertedAt = new Map<string, number>();

/**
 * Fires the "tool-requiring task failed, fail-fast, no fallback attempted"
 * critical alert at most once per (brand, task) per TOOL_FAILOVER_ALERT_WINDOW_MS.
 * Fire-and-forget — never blocks or masks the caller's thrown error.
 */
function maybeAlertToolFailoverBreaker(brand: string, task: AiTaskKind, err: Error): void {
  const key = `${brand}:${task}`;
  const now = Date.now();
  const last = _toolFailoverAlertedAt.get(key);
  if (last !== undefined && now - last < TOOL_FAILOVER_ALERT_WINDOW_MS) return;
  _toolFailoverAlertedAt.set(key, now);
  sendToOperatorCritical(
    brand,
    `⚠️ *AI failover blocked — tool-requiring task*\n` +
      `Task: \`${task}\`\n` +
      `Anthropic failed and this task needs tool-use, which the OpenAI/Google fallback would silently ignore — failing fast instead of degrading.\n` +
      `Error: \`${escapeMarkdownLegacy(err.message.slice(0, 300))}\`\n\n` +
      `The affected conversation is left unanswered — retry once Anthropic recovers.`,
  ).catch((alertErr: Error) =>
    log.warn({ err: alertErr.message }, 'Tool-failover critical alert failed — non-fatal'),
  );
}

export interface AiCallResult {
  provider: AiProvider;
  model: string;
  /** Plain text content (if no tool_use) */
  text?: string;
  /** Structured tool calls (if tool_use) */
  tool_uses?: Array<{ name: string; input: Record<string, unknown> }>;
  /** Token counts */
  input_tokens: number;
  output_tokens: number;
  /** Anthropic cache token counts — undefined for OpenAI/Google paths */
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Cost in INR */
  cost_inr: number;
  /** Latency in ms */
  latency_ms: number;
}

/** Thrown by aiClient().call() when today's live AI spend meets or exceeds
 *  cost_ceiling_inr_per_day. Only thrown in live mode — mock calls are never blocked. */
export class CostCeilingExceededError extends Error {
  readonly spent: number;
  readonly ceiling: number;

  constructor(spent: number, ceiling: number) {
    super(
      `Daily AI cost ceiling exceeded: spent ₹${spent.toFixed(2)} >= ceiling ₹${ceiling} — no further live AI calls today`,
    );
    this.name = 'CostCeilingExceededError';
    this.spent = spent;
    this.ceiling = ceiling;
  }
}

async function persistAiCallLog(
  result: AiCallResult,
  opts: AiCallOptions,
  mode: 'live' | 'mock',
): Promise<void> {
  await AiCallLog.create({
    task: opts.task,
    // Brand from the call site. Written explicitly — NOT left to the
    // schema's defaultBrand() thunk — so all three write seams agree and the
    // value survives any future schema change. Absent → defaultBrand(), never null.
    brand: opts.brand ?? defaultBrand(),
    provider: result.provider,
    model: result.model,
    mode,
    lead_id: opts.lead_id ? (opts.lead_id as unknown as Types.ObjectId) : undefined,
    conversation_id: opts.conversation_id
      ? (opts.conversation_id as unknown as Types.ObjectId)
      : undefined,
    triggering_message_id: opts.triggering_message_id
      ? (opts.triggering_message_id as unknown as Types.ObjectId)
      : undefined,
    user_prompt: opts.user.slice(0, 4096),
    response_text: result.text?.slice(0, 4096),
    tool_use_input: result.tool_uses?.[0]?.input,
    input_tokens: result.input_tokens,
    output_tokens: result.output_tokens,
    cache_read_tokens: result.cache_read_tokens,
    cache_write_tokens: result.cache_write_tokens,
    cost_inr: result.cost_inr,
    latency_ms: result.latency_ms,
    succeeded: true,
  });
}

// Per-(brand, day, rung) attempt counter — resets on restart; keyed by
// `${brand}:${dateStr}:${rung}` so a brand-A retry never collides with brand-B.
const _alertAttempts = new Map<string, number>();

/**
 * Per-brand intra-day spend guardrail. All cost reads/writes are scoped to
 * `brand` so a brand-A spend can never trip a brand-B rung: the spend aggregate
 * filters by brand, the ceiling/rungs resolve through `forBrand(brand)`, and every
 * DailyCostRollup read/write is keyed `{ brand, date }`. Absent brand → defaultBrand().
 */
export async function checkSpendGuardrail(task: string, brand: string = defaultBrand()): Promise<void> {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowUtc = new Date();
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);
  const todayStr = nowIst.toISOString().slice(0, 10);
  const start = new Date(`${todayStr}T00:00:00.000+05:30`);

  const totalInr = await readLiveSpendInr(start, brand);

  // Per-brand ceiling/rungs ride on the overlay: a brand with no overlay
  // inherits the base ceiling (single-brand identical).
  const brandAi = config().forBrand(brand).agent.ai;
  const ceiling = brandAi.cost_ceiling_inr_per_day;
  if (ceiling <= 0) return;

  const existing = await DailyCostRollup.findOne({ brand, date: todayStr }).lean();
  const alreadyFired: number[] = (existing?.alerts_fired as number[] | undefined) ?? [];

  const rungs = costAlertRungs(brandAi.alert_at_pct, (totalInr / ceiling) * 100);

  const newRungs = computeCrossedRungs(totalInr, ceiling, alreadyFired, rungs);
  if (newRungs.length === 0) return;

  const chatIds = env().TELEGRAM_ALLOWED_CHAT_IDS;
  const pctStr = ((totalInr / ceiling) * 100).toFixed(1);
  if (chatIds.length > 0) {
    // Ensure the doc exists before the per-rung claim loop so the $nin filter can match.
    // Two-step avoids $setOnInsert + $addToSet on the same field in one op.
    // `brand` is carried in BOTH the filter and $setOnInsert so a real brand never
    // creates a silent default-brand rung row.
    await DailyCostRollup.updateOne(
      { brand, date: todayStr },
      {
        $set: { total_cost_inr: totalInr, ceiling_inr: ceiling },
        $setOnInsert: { brand, by_model: [], call_count: 0, alerts_fired: [] },
      },
      { upsert: true },
    );
    for (const rung of newRungs) {
      // Atomic per-rung claim: at most one concurrent caller wins. The update only
      // executes when alerts_fired does not yet contain this rung; the returned doc
      // is null when the filter didn't match (rung already claimed by another caller).
      const claimed = await DailyCostRollup.findOneAndUpdate(
        { brand, date: todayStr, alerts_fired: { $nin: [rung] } },
        { $addToSet: { alerts_fired: rung } },
        { returnDocument: 'before' },
      );
      if (!claimed) continue; // concurrent call already claimed this rung — skip send
      // Through the ONE operator seam: sendToOperator prepends the
      // brand tag (so the manual `Brand:` line is gone) and resolves the brand's
      // chat. The outer `chatIds.length > 0` guard still gates the rung-claim DB
      // writes; the chat sendToOperator targets is the same shared chat by default.
      const sent = await sendToOperator(
        brand,
        `⚡ *AI cost guardrail — ${rung}% crossed (intra-day)*\n` +
          `Task: ${escapeMarkdownLegacy(task)}\n` +
          `Today: ₹${totalInr.toFixed(2)} / ₹${ceiling} (${pctStr}%)\n` +
          `Daily ceiling: ₹${ceiling}`,
      );
      if (!sent) {
        const key = `${brand}:${todayStr}:${rung}`;
        const attempts = (_alertAttempts.get(key) ?? 0) + 1;
        _alertAttempts.set(key, attempts);
        if (shouldRetryAlert(attempts, MAX_ALERT_ATTEMPTS)) {
          // Transient failure — $pull so the rung can be re-claimed on the next AI call.
          await DailyCostRollup.updateOne(
            { brand, date: todayStr },
            { $pull: { alerts_fired: rung } },
          );
        } else {
          // Permanent failure — stop re-attempting this rung today.
          log.warn(
            { brand, rung, day: todayStr, attempts },
            'alert delivery degraded — giving up after max attempts; rung left claimed',
          );
          // Leave alerts_fired with rung (no $pull) — loop terminates.
        }
      }
    }
  } else {
    // No Telegram configured — warn loudly. Rungs are not claimed without a chat to
    // send to: repeated warns are intentional — silent overspend is worse than noisy logs.
    log.warn(
      { brand, suppressed_rungs: newRungs, total_inr: totalInr, ceiling, day: todayStr },
      'Cost guardrail: no Telegram chat configured — alert suppressed, rungs NOT recorded as fired',
    );
  }
  // Belt-and-suspenders: force fresh read on next pre-call gate so a call that
  // just crossed THIS brand's ceiling is visible within the TTL window.
  _spendCache.delete(brand);
}

// ============================================================
// Pre-call spend gate
// ============================================================

/** Short-lived in-memory cache for the rollup read on the hot path.
 *  Avoids a Mongo round-trip on every AI call. TTL is short enough that
 *  a ceiling breach is detected within seconds of checkSpendGuardrail
 *  writing the updated total post-call.
 *
 *  Keyed PER BRAND: the pre-call gate reads this, so a brand-B gate must never
 *  serve brand-A's cached spend (that would gate brand-B on the wrong total).
 *  Same lesson as the per-brand docs cache. */
const SPEND_CACHE_TTL_MS = 10_000; // 10 s
const _spendCache = new Map<string, { date: string; spent: number; checkedAt: number }>();

// Test seam — replace the Mongo read without modifying the DB schema. Brand-aware
// `(brand, date) => spent` so the seam can drive per-brand gating in tests.
let _rollupReader: ((brand: string, date: string) => Promise<number>) | null = null;
export function __setRollupReader(fn: ((brand: string, date: string) => Promise<number>) | null): void {
  _rollupReader = fn;
  _spendCache.clear(); // invalidate cache when reader is swapped
}

// Computes the true live spend from AiCallLog for the given IST-day start Date,
// scoped to `brand` (the aggregate carries a hand-written $match: { brand }).
// When the _rollupReader test seam is active it is used instead of the real aggregate.
async function readLiveSpendInr(start: Date, brand: string): Promise<number> {
  if (_rollupReader) {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const todayStr = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
    return _rollupReader(brand, todayStr);
  }
  type AggRow = { total: number };
  const agg = await AiCallLog.aggregate<AggRow>([
    { $match: { brand, createdAt: { $gte: start }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
    { $group: { _id: null, total: { $sum: '$cost_inr' } } },
  ]);
  return agg[0]?.total ?? 0;
}

// Test seam — call directly to verify aggregate wiring without a live-mode call().
export const __readLiveSpendInr = readLiveSpendInr;

/**
 * Global (cross-brand) live AI spend for the current IST day — the SAME
 * AiCallLog aggregate `readLiveSpendInr` runs, minus the `brand` filter. This
 * is "the live ai-client.ts daily accumulator" a worker's daily
 * ceiling reads directly, instead of `DailyCostRollup` — that
 * collection's `total_cost_inr` for a given day is only ever written by
 * `checkSpendGuardrail`'s intra-day updates (which never run unless an operator
 * chat is configured) and the nightly `cost_rollup` cron, so a `DailyCostRollup`
 * read at any point before that nightly cron fires understates the true spend.
 */
export async function readTodayGlobalLiveSpendInr(): Promise<number> {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const todayStr = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const start = new Date(`${todayStr}T00:00:00.000+05:30`);
  type AggRow = { total: number };
  const agg = await AiCallLog.aggregate<AggRow>([
    { $match: { createdAt: { $gte: start }, mode: 'live', cost_inr: { $exists: true, $ne: null } } },
    { $group: { _id: null, total: { $sum: '$cost_inr' } } },
  ]);
  return agg[0]?.total ?? 0;
}

async function readTodaySpend(brand: string): Promise<{ spent: number; date: string }> {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const todayStr = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

  // Serve from cache if fresh and same IST day — per brand.
  const cached = _spendCache.get(brand);
  if (cached && cached.date === todayStr && Date.now() - cached.checkedAt < SPEND_CACHE_TTL_MS) {
    return { spent: cached.spent, date: todayStr };
  }

  const start = new Date(`${todayStr}T00:00:00.000+05:30`);
  const spent = await readLiveSpendInr(start, brand);

  _spendCache.set(brand, { date: todayStr, spent, checkedAt: Date.now() });
  return { spent, date: todayStr };
}

class AiClient {
  private anthropic: Anthropic | null = null;
  private openai: OpenAI | null = null;
  private google: GoogleGenerativeAI | null = null;

  private getAnthropic(): Anthropic {
    if (!this.anthropic) {
      const key = env().ANTHROPIC_API_KEY;
      if (!key) throw new Error('ANTHROPIC_API_KEY not set in .env');
      this.anthropic = new Anthropic({ apiKey: key });
    }
    return this.anthropic;
  }

  private getOpenAI(): OpenAI {
    if (!this.openai) {
      const key = env().OPENAI_API_KEY;
      if (!key) throw new Error('OPENAI_API_KEY not set in .env');
      this.openai = new OpenAI({ apiKey: key });
    }
    return this.openai;
  }

  private getGoogle(): GoogleGenerativeAI {
    if (!this.google) {
      const key = env().GOOGLE_AI_API_KEY;
      if (!key) throw new Error('GOOGLE_AI_API_KEY not set in .env');
      this.google = new GoogleGenerativeAI(key);
    }
    return this.google;
  }

  /**
   * Resolve which provider+model to use for a task.
   * Reads agent.yaml > ai.models which maps task → model name.
   * Model name prefix determines provider.
   *
   * brand-capable signature + read through the brand-overlaid view, so
   * a per-brand `ai.models` override picks a different provider/model. `brand` is
   * optional/defaulted — the single-brand path is unchanged. (Threading
   * `opts.brand` from `call()` onto here and `AiCallLog` is deferred to.)
   */
  private resolveProvider(task: AiTaskKind, force?: AiProvider, brand?: string): {
    provider: AiProvider;
    model: string;
  } {
    const cfg = config().forBrand(brand ?? defaultBrand()).agent.ai;
    const modelName = cfg.models[task] ?? cfg.models['conversation'] ?? 'claude-sonnet-4-5-20250929';
    const naturalProvider = providerForModel(modelName);

    if (force) {
      // `modelName` was resolved for `naturalProvider` (the
      // task's configured, non-forced provider). Pairing it UNCHANGED with a
      // DIFFERENT forced provider previously produced an invalid model id there
      // (e.g. a `claude-…` id sent to OpenAI). When the force matches the
      // natural provider the id is already correct; otherwise reach for the
      // same provider-appropriate id the fallback chain uses
      // (`ai.fallback_models`), mirroring resolveStepModel() exactly.
      if (force === naturalProvider) return { provider: force, model: modelName };
      const fallbackModels = (cfg.fallback_models ?? {}) as Partial<Record<AiProvider, string>>;
      const forcedModel = fallbackModels[force];
      if (!forcedModel) {
        log.warn(
          { task, force, natural: naturalProvider },
          'force_provider: no ai.fallback_models entry for the forced provider — falling back to the natural model id, which may be invalid for it',
        );
      }
      return { provider: force, model: forcedModel ?? modelName };
    }

    return { provider: naturalProvider, model: modelName };
  }

  /**
   * Test seam: exercise brand-threaded provider resolution directly.
   * `call()` short-circuits to the mock provider BEFORE `resolveProvider` in mock
   * mode, so the unit test reaches the brand path here. Mirrors the `__*ForTest` /
   * `__readLiveSpendInr` seams in this module.
   */
  __resolveProviderForTest(task: AiTaskKind, force?: AiProvider, brand?: string): {
    provider: AiProvider;
    model: string;
  } {
    return this.resolveProvider(task, force, brand);
  }

  /**
   * Main entry point. Implements fallback chain on errors.
   * Short-circuits to mock provider when AI_PROVIDER_MODE=mock (for local testing).
   */
  async call(opts: AiCallOptions): Promise<AiCallResult> {
    if (env().AI_PROVIDER_MODE === 'mock') {
      log.debug({ task: opts.task }, 'Routing to mock AI provider');
      const result = mockCall(opts);
      persistAiCallLog(result, opts, 'mock').catch((err: Error) =>
        log.warn({ err: err.message }, 'AiCallLog mock write failed — non-fatal'),
      );
      return result;
    }

    // ── Pre-call cost ceiling gate (per-brand) ──────────────────────────
    // Read today's rollup (cached; updated post-call by checkSpendGuardrail).
    // Throws CostCeilingExceededError before any provider SDK call is made.
    // Disabled when ceiling <= 0 (config opt-out). Gates on THIS call's own brand:
    // brand-A's spend vs brand-A's ceiling, so one brand never blocks another.
    const gateBrand = opts.brand ?? defaultBrand();
    const ceiling = config().forBrand(gateBrand).agent.ai.cost_ceiling_inr_per_day;
    if (ceiling > 0) {
      const { spent } = await readTodaySpend(gateBrand);
      if (spent >= ceiling) {
        log.error(
          { brand: gateBrand, task: opts.task, spent_inr: spent, ceiling_inr: ceiling },
          'Daily AI cost ceiling reached — blocking live call',
        );
        throw new CostCeilingExceededError(spent, ceiling);
      }
    }
    // ── end gate ─────────────────────────────────────────────────────────

    const { provider, model } = this.resolveProvider(opts.task, opts.force_provider, gateBrand);
    // brand-scoped — mirrors resolveProvider() above. A brand
    // overlay's ai.fallback_chain/ai.fallback_models must apply on the
    // fallback-SELECTION path too, not just the primary provider pick (this used
    // to read the un-overlaid base config, so a brand overlay silently had no
    // effect once the primary provider failed).
    const brandAi = config().forBrand(gateBrand).agent.ai;
    const fallbackChain = brandAi.fallback_chain as AiProvider[];
    const fallbackModels = (brandAi.fallback_models ?? {}) as Partial<Record<AiProvider, string>>;

    // a tool-requiring task (planner, proposal
    // generation, post-mortem generation, any future voice-tool task) must run on
    // Anthropic ONLY — callOpenAI()/callGoogle() silently ignore `opts.tools`, so
    // "falling back" to either would return a response that looks successful but
    // never made the tool call the caller needed. Skip the fallback chain
    // entirely for these tasks: an Anthropic failure fails fast instead of
    // silently degrading.
    const toolRequiring = isToolRequiringCall(opts.task, opts.tools);

    // Try primary, then fall back through chain (skipped for tool-requiring tasks)
    const tried: AiProvider[] = [];
    const order = toolRequiring ? [provider] : [provider, ...fallbackChain.filter((p) => p !== provider)];

    for (const p of order) {
      tried.push(p);
      // each provider gets a model id IT understands (primary keeps its
      // task model; fallbacks use ai.fallback_models[p]) — previously every
      // provider was called with the primary's `claude-…` id, so failover errored.
      const stepModel = resolveStepModel(p, provider, model, fallbackModels);
      try {
        const result = await this.callProvider(p, stepModel, opts);
        if (tried.length > 1) {
          log.warn({ tried, succeeded: p }, 'AI call succeeded after fallback');
        }
        // Chain persist → guardrail so the aggregate sees this call's cost.
        // If persist rejects the guardrail is skipped for this call (logged, non-fatal).
        persistAiCallLog(result, opts, 'live')
          .then(() => checkSpendGuardrail(opts.task, opts.brand ?? defaultBrand()))
          .catch((err: Error) =>
            log.warn({ err: err.message }, 'AiCallLog/guardrail failed — non-fatal'),
          );
        return result;
      } catch (err) {
        log.warn({ provider: p, err: (err as Error).message }, 'AI provider call failed');
        if (p === order[order.length - 1]) {
          if (toolRequiring) {
            log.error(
              { task: opts.task, brand: gateBrand, tried },
              'Tool-requiring AI task failed on Anthropic — failing fast, no fallback attempted',
            );
            maybeAlertToolFailoverBreaker(gateBrand, opts.task, err as Error);
          }
          // All providers exhausted. Write a failure row before propagating.
          // Fire-and-forget: never block, never mask the thrown error.
          AiCallLog.create({
            task: opts.task,
            brand: opts.brand ?? defaultBrand(),
            provider: p,
            model,
            mode: 'live',
            lead_id: opts.lead_id ? (opts.lead_id as unknown as Types.ObjectId) : undefined,
            input_tokens: 0,
            output_tokens: 0,
            cost_inr: 0,
            latency_ms: 0,
            succeeded: false,
            error_message: (err as Error).message.slice(0, 512),
            fallback_chain_used: tried,
            conversation_id: opts.conversation_id
              ? (opts.conversation_id as unknown as Types.ObjectId)
              : undefined,
            triggering_message_id: opts.triggering_message_id
              ? (opts.triggering_message_id as unknown as Types.ObjectId)
              : undefined,
          }).catch((logErr: Error) =>
            log.warn({ err: logErr.message }, 'AiCallLog failure row write failed — non-fatal'),
          );
          throw err;
        }
      }
    }
    throw new Error('All AI providers failed');
  }

  private async callProvider(
    provider: AiProvider,
    model: string,
    opts: AiCallOptions
  ): Promise<AiCallResult> {
    switch (provider) {
      case 'anthropic':
        return this.callAnthropic(model, opts);
      case 'openai':
        return this.callOpenAI(model, opts);
      case 'google':
        return this.callGoogle(model, opts);
    }
  }

  private async callAnthropic(model: string, opts: AiCallOptions): Promise<AiCallResult> {
    const start = Date.now();
    const client = this.getAnthropic();

    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: opts.max_tokens ?? 1500,
      temperature: opts.temperature ?? 0.7,
      // Mark system prompt as cacheable — ~90% cheaper on repeat calls.
      // cache_control is a beta feature; type-cast for SDK version compatibility.
      system: [
        {
          type: 'text',
          text: opts.system,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          cache_control: { type: 'ephemeral' },
        } as Anthropic.TextBlockParam,
      ],
      messages: [
        {
          role: 'user',
          content:
            opts.images && opts.images.length > 0
              ? [
                  ...opts.images.map((img) => ({
                    type: 'image' as const,
                    source: {
                      type: 'base64' as const,
                      media_type: img.media_type,
                      data: img.data,
                    },
                  })),
                  { type: 'text' as const, text: opts.user },
                ]
              : opts.user,
        },
      ],
    };

    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.input_schema as Anthropic.Tool.InputSchema,
      }));
    }

    const res = await client.messages.create(body);

    // cache_read_input_tokens and cache_creation_input_tokens are beta usage fields — access via cast for SDK compat.
    const usage = res.usage as Anthropic.Usage & {
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    const uncachedInput = usage.input_tokens;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreation = usage.cache_creation_input_tokens ?? 0;
    const outputTokens = usage.output_tokens;
    const cost = computeAnthropicCostInr(model, uncachedInput, cacheRead, cacheCreation, outputTokens);

    const tool_uses = res.content
      .filter((c): c is Anthropic.ToolUseBlock => c.type === 'tool_use')
      .map((c) => ({ name: c.name, input: c.input as Record<string, unknown> }));

    const text = res.content
      .filter((c): c is Anthropic.TextBlock => c.type === 'text')
      .map((c) => c.text)
      .join('\n');

    return {
      provider: 'anthropic',
      model,
      text: text || undefined,
      tool_uses: tool_uses.length > 0 ? tool_uses : undefined,
      input_tokens: uncachedInput,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead || undefined,
      cache_write_tokens: cacheCreation || undefined,
      cost_inr: cost,
      latency_ms: Date.now() - start,
    };
  }

  private async callOpenAI(model: string, opts: AiCallOptions): Promise<AiCallResult> {
    const start = Date.now();
    const client = this.getOpenAI();
    const res = await client.chat.completions.create({
      model,
      max_tokens: opts.max_tokens ?? 1500,
      temperature: opts.temperature ?? 0.7,
      messages: [
        { role: 'system', content: opts.system },
        { role: 'user', content: opts.user },
      ],
    });
    const inputTokens = res.usage?.prompt_tokens ?? 0;
    const outputTokens = res.usage?.completion_tokens ?? 0;
    return {
      provider: 'openai',
      model,
      text: res.choices[0]?.message?.content ?? '',
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_inr: computeOpenAICostInr(model, inputTokens, outputTokens),
      latency_ms: Date.now() - start,
    };
  }

  private async callGoogle(model: string, opts: AiCallOptions): Promise<AiCallResult> {
    const start = Date.now();
    const client = this.getGoogle();
    const gen = client.getGenerativeModel({ model });
    const res = await gen.generateContent({
      contents: [
        { role: 'user', parts: [{ text: `${opts.system}\n\n${opts.user}` }] },
      ],
      generationConfig: {
        maxOutputTokens: opts.max_tokens ?? 1500,
        temperature: opts.temperature ?? 0.7,
      },
    });
    const text = res.response.text();
    const usage = res.response.usageMetadata;
    return {
      provider: 'google',
      model,
      text,
      input_tokens: usage?.promptTokenCount ?? 0,
      output_tokens: usage?.candidatesTokenCount ?? 0,
      cost_inr: computeGoogleCostInr(model, usage?.promptTokenCount ?? 0, usage?.candidatesTokenCount ?? 0),
      latency_ms: Date.now() - start,
    };
  }
}

// === Pricing (read from config().agent.ai.pricing, with the previous
// hardcoded literals as defaults so omitting `pricing` reproduces exact numbers) ===

interface ModelRate { input: number; output: number; cache_read?: number; cache_write?: number }
type PricingCfg = NonNullable<NonNullable<ReturnType<typeof config>['agent']['ai']['pricing']>>;

// Defaults == the previous in-code literals.
const ANTHROPIC_RATE_DEFAULTS: Record<string, ModelRate> = {
  sonnet: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  haiku: { input: 0.25, output: 1.25, cache_read: 0.025, cache_write: 0.3125 },
  opus: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
};
const OPENAI_RATE_DEFAULTS: Record<string, ModelRate> = {
  'gpt-4': { input: 5, output: 15 },
  gpt: { input: 0.5, output: 1.5 },
};
const GOOGLE_RATE_DEFAULTS: Record<string, ModelRate> = {
  flash: { input: 0.075, output: 0.3 },
  pro: { input: 1.25, output: 5.0 },
};
const DEFAULT_USD_TO_INR = 84;

function readPricing(): PricingCfg | undefined {
  try {
    return config().agent.ai.pricing;
  } catch {
    return undefined;
  }
}
function usdToInrOf(pricing?: PricingCfg): number {
  return pricing?.usd_to_inr ?? DEFAULT_USD_TO_INR;
}
function rateOf(pricing: PricingCfg | undefined, family: string, def: ModelRate): ModelRate {
  const o = pricing?.models?.[family];
  if (!o) return def;
  return {
    input: o.input ?? def.input,
    output: o.output ?? def.output,
    cache_read: o.cache_read ?? def.cache_read,
    cache_write: o.cache_write ?? def.cache_write,
  };
}

export function computeAnthropicCostInr(
  model: string,
  uncachedInputTokens: number,
  cacheReadTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  pricing: PricingCfg | undefined = readPricing(),
): number {
  const usdToInr = usdToInrOf(pricing);
  let r: ModelRate;
  if (model.includes('sonnet')) r = rateOf(pricing, 'sonnet', ANTHROPIC_RATE_DEFAULTS.sonnet!);
  else if (model.includes('haiku')) r = rateOf(pricing, 'haiku', ANTHROPIC_RATE_DEFAULTS.haiku!);
  else if (model.includes('opus')) r = rateOf(pricing, 'opus', ANTHROPIC_RATE_DEFAULTS.opus!);
  else {
    // Unknown Anthropic model id — fall back to sonnet rates (over-count, not silent-zero).
    log.warn({ model }, 'computeAnthropicCostInr: unknown model id — using sonnet rates as fallback');
    r = rateOf(pricing, 'sonnet', ANTHROPIC_RATE_DEFAULTS.sonnet!);
  }
  const uncachedUsd = (uncachedInputTokens / 1_000_000) * r.input;
  const cacheReadUsd = (cacheReadTokens / 1_000_000) * (r.cache_read ?? r.input * 0.1);
  const cacheCreationUsd = (cacheCreationTokens / 1_000_000) * (r.cache_write ?? r.input * 1.25);
  const outputUsd = (outputTokens / 1_000_000) * r.output;
  return (uncachedUsd + cacheReadUsd + cacheCreationUsd + outputUsd) * usdToInr;
}

function computeOpenAICostInr(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricing: PricingCfg | undefined = readPricing(),
): number {
  const usdToInr = usdToInrOf(pricing);
  const r = model.startsWith('gpt-4')
    ? rateOf(pricing, 'gpt-4', OPENAI_RATE_DEFAULTS['gpt-4']!)
    : rateOf(pricing, 'gpt', OPENAI_RATE_DEFAULTS.gpt!);
  return ((inputTokens / 1_000_000) * r.input + (outputTokens / 1_000_000) * r.output) * usdToInr;
}

export function computeGoogleCostInr(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricing: PricingCfg | undefined = readPricing(),
): number {
  const usdToInr = usdToInrOf(pricing);
  let r: ModelRate;
  if (model.includes('flash')) r = rateOf(pricing, 'flash', GOOGLE_RATE_DEFAULTS.flash!);
  else if (model.includes('pro')) r = rateOf(pricing, 'pro', GOOGLE_RATE_DEFAULTS.pro!);
  else {
    // Unknown Gemini model id — fall back to pro rates (over-count, not silent-zero).
    log.warn({ model }, 'computeGoogleCostInr: unknown Gemini model variant — using pro rates as fallback');
    r = rateOf(pricing, 'pro', GOOGLE_RATE_DEFAULTS.pro!);
  }
  return ((inputTokens / 1_000_000) * r.input + (outputTokens / 1_000_000) * r.output) * usdToInr;
}

/** Infers the provider a model id "naturally" belongs to from its prefix —
 *  shared by resolveProvider()'s primary-pick and force_provider fix. */
function providerForModel(modelName: string): AiProvider {
  if (modelName.startsWith('claude-')) return 'anthropic';
  if (modelName.startsWith('gemini-')) return 'google';
  if (modelName.startsWith('gpt-')) return 'openai';
  return 'anthropic'; // default
}

/**
 * pick a provider-appropriate model for a step in the fallback chain.
 * The primary provider keeps its task-resolved model; fallback providers use
 * ai.fallback_models[provider] (so OpenAI/Google get a valid id, not `claude-…`).
 */
export function resolveStepModel(
  stepProvider: AiProvider,
  primaryProvider: AiProvider,
  primaryModel: string,
  fallbackModels: Partial<Record<AiProvider, string>>,
): string {
  if (stepProvider === primaryProvider) return primaryModel;
  return fallbackModels[stepProvider] ?? primaryModel;
}

// Singleton
let instance: AiClient | null = null;
export function aiClient(): AiClient {
  if (!instance) instance = new AiClient();
  return instance;
}
