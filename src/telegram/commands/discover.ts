/**
 * /discover — manually trigger lead discovery.
 *
 * Modes:
 *   /discover [source] [geo] [max]                — single-source ad-hoc
 *   /discover hybrid [geo] [max]                   — legacy alias for `strategy hybrid_all`
 *   /discover strategy <name> [geo] [max]          — run a named strategy
 *   /discover auto [geo] [max]                     — auto-pick a strategy
 *
 * Examples:
 *   /discover                                   — mock, Pune, 10 leads
 *   /discover mock "Pune/Market Road" 8
 *   /discover gmaps Pune 20
 *   /discover hybrid Pune 15                  — runs the built-in hybrid_all strategy
 *   /discover strategy gmaps_only Pune 20
 *   /discover auto Pune 20                    — picker decides
 *
 * All paths enqueue async jobs and reply immediately with job ID(s). Summaries
 * fire to Telegram when each provider completes.
 */

import { randomUUID } from 'node:crypto';
import type { Context, Telegraf } from 'telegraf';
import { enqueue } from '../../jobs/queue.js';
import type { DiscoverySource, DiscoveryProvider } from '../../discovery/types.js';
import { mockDiscoveryProvider } from '../../discovery/mock-provider.js';
import { gmapsDiscoveryProvider } from '../../discovery/gmaps-provider.js';
import {
  BUILTIN_HYBRID_ALL,
  getStrategy,
  listStrategies,
  pickAutoStrategy,
  resolveHybridAllStrategy,
  type DiscoveryStrategy,
} from '../../discovery/strategies.js';
import { rankStrategiesOverWindow } from '../../discovery/ranker.js';
import { config } from '../../config/loader.js';
import { env } from '../../utils/env.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:discover');

const VALID_SOURCES: DiscoverySource[] = ['mock', 'gmaps', 'referral', 'manual'];
const HYBRID_KEYWORD = 'hybrid';
const STRATEGY_KEYWORD = 'strategy';
const AUTO_KEYWORD = 'auto';

/** Paid/real discovery sources go live in staging+ only — `mock` stays the local
 *  default (go-live P1 guardrail). Providers stay key-gated regardless (see
 *  `available()` in gmaps-provider.ts); this is the
 *  operator-facing selection gate at the actual `/discover` UX surface, so a
 *  key configured for staging/canary testing can't be accidentally triggered
 *  by a local `/discover gmaps ...` run. */
const REAL_SOURCES: ReadonlySet<DiscoverySource> = new Set(['gmaps']);
export function isRealSourceBlockedInLocal(source: DiscoverySource, agentEnv: string): boolean {
  return REAL_SOURCES.has(source) && agentEnv === 'local';
}

/** `available()` (key-gated) AND not blocked by the local-env guardrail above.
 *  Used everywhere PROVIDER_REGISTRY is filtered for strategy/hybrid/auto dispatch. */
function isSelectable(source: DiscoverySource, provider: DiscoveryProvider): boolean {
  return provider.available() && !isRealSourceBlockedInLocal(source, env().AGENT_ENV);
}

/** Must mirror PROVIDERS in src/jobs/workers/discovery.ts. Strategy execution
 *  checks `available()` per provider to decide which to include in fan-out. */
const PROVIDER_REGISTRY: { source: DiscoverySource; provider: DiscoveryProvider }[] = [
  { source: 'mock', provider: mockDiscoveryProvider },
  { source: 'gmaps', provider: gmapsDiscoveryProvider },
];

/** Inner handlers receive Telegraf's plain Context — sufficient because they
 *  only call `ctx.reply()`. The outer registerDiscoverCommand callback handles
 *  the command-specific parsing before delegating. */
type Ctx = Context;

export function registerDiscoverCommand(tg: Telegraf): void {
  tg.command('discover', async (ctx) => {
    const text = ctx.message.text.replace('/discover', '').trim();
    const tokens = parseTokens(text);
    const head = tokens[0] ?? 'mock';

    if (head === AUTO_KEYWORD) return handleAuto(ctx, tokens.slice(1));
    if (head === STRATEGY_KEYWORD) return handleStrategy(ctx, tokens.slice(1));
    if (head === HYBRID_KEYWORD) return handleHybrid(ctx, tokens.slice(1));

    // Single-source path (back-compat).
    const source = head as DiscoverySource;
    const geo = tokens[1] ?? 'Pune';
    const maxResults = tokens[2] ? parseInt(tokens[2], 10) : 10;

    if (!VALID_SOURCES.includes(source)) {
      return ctx.reply(
        `❌ Invalid source \`${source}\`. Valid: ${VALID_SOURCES.map((s) => `\`${s}\``).join(', ')}, or \`${HYBRID_KEYWORD}\`/\`${STRATEGY_KEYWORD}\`/\`${AUTO_KEYWORD}\`\n\n${usage()}`,
        { parse_mode: 'Markdown' },
      );
    }
    if (isNaN(maxResults) || maxResults < 1 || maxResults > 50) {
      return ctx.reply(`❌ max must be 1–50, got \`${tokens[2]}\``, { parse_mode: 'Markdown' });
    }
    if (isRealSourceBlockedInLocal(source, env().AGENT_ENV)) {
      return ctx.reply(
        `🚫 \`${source}\` is a real (paid) discovery provider — only selectable in \`staging\`+ envs.\n\n` +
          `\`AGENT_ENV=local\` stays on \`mock\` by default. Use \`/discover mock ${geo} ${maxResults}\` here, ` +
          `or run against a staging+ deployment for real leads.`,
        { parse_mode: 'Markdown' },
      );
    }

    // Optional 4th+ tokens pin the gmaps search term for this run, overriding
    // the nightly category rotation — the operator's escape hatch for when a
    // rotated term is returning junk. Joined so `/discover gmaps Pune 10 cake
    // buyer` reads naturally rather than needing quoting. Previously these
    // tokens were parsed and then SILENTLY DROPPED: you were billed for the
    // rotated term while believing you had pinned one.
    const categoryOverride = tokens.slice(3).join(' ').trim();
    const categories = categoryOverride ? [categoryOverride] : undefined;

    log.info({ source, geo, maxResults, categories }, 'Discovery triggered via /discover');
    const jobId = await enqueue('discovery', {
      source,
      geo,
      max_results: maxResults,
      ...(categories ? { categories_override: categories } : {}),
    });
    await ctx.reply(
      `🔍 *Discovery queued*\n\n` +
        `Source: \`${source}\`\n` +
        `Geo: \`${geo}\`\n` +
        `Max: \`${maxResults}\`\n` +
        (categoryOverride ? `Category: \`${categoryOverride}\` _(pinned)_\n` : '') +
        `Job: \`${jobId}\`\n\n` +
        `_Summary will follow when complete._`,
      { parse_mode: 'Markdown' },
    );
  });
}

async function handleStrategy(ctx: Ctx, args: string[]): Promise<void> {
  const name = args[0];
  const geo = args[1] ?? 'Pune';
  const maxOverride = args[2] ? parseInt(args[2], 10) : undefined;

  if (!name) {
    const available = listStrategies()
      .map((s) => `  • \`${s.name}\`${s.description ? ` — ${s.description}` : ''}`)
      .join('\n');
    await ctx.reply(
      `*Usage:* \`/discover strategy <name> [geo] [max-per-provider]\`\n\n` +
        `*Available strategies:*\n${available || '  _(none configured — see config/agent.yaml > discovery_strategies)_'}\n\n` +
        `*Built-in:*\n  • \`${BUILTIN_HYBRID_ALL}\` — fan out to all available providers`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const strategy = await resolveStrategyByName(name, maxOverride);
  if (!strategy) {
    await ctx.reply(`❌ Strategy \`${name}\` not found.`, { parse_mode: 'Markdown' });
    return;
  }
  await dispatchStrategy(ctx, strategy, geo, 'strategy');
}

async function handleHybrid(ctx: Ctx, args: string[]): Promise<void> {
  const geo = args[0] ?? 'Pune';
  const maxPerProvider = args[1] ? parseInt(args[1], 10) : 10;
  if (isNaN(maxPerProvider) || maxPerProvider < 1 || maxPerProvider > 50) {
    await ctx.reply(`❌ max must be 1–50, got \`${args[1]}\``, { parse_mode: 'Markdown' });
    return;
  }
  const strategy = await resolveStrategyByName(BUILTIN_HYBRID_ALL, maxPerProvider);
  if (!strategy) {
    await ctx.reply(
      `⚠️ No providers available for hybrid fan-out. Set \`AI_PROVIDER_MODE=mock\` or add API keys.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }
  await dispatchStrategy(ctx, strategy, geo, 'hybrid');
}

async function handleAuto(ctx: Ctx, args: string[]): Promise<void> {
  const geo = args[0] ?? 'Pune';
  const maxOverride = args[1] ? parseInt(args[1], 10) : undefined;

  const availableSources = new Set(
    PROVIDER_REGISTRY.filter((r) => isSelectable(r.source, r.provider)).map((r) => r.source),
  );
  const candidates = listStrategies()
    .filter((s) => s.composition.some((c) => availableSources.has(c.source)))
    .map((s) =>
      maxOverride
        ? { ...s, composition: s.composition.map((c) => ({ ...c, max_results: maxOverride })) }
        : s,
    );

  if (candidates.length === 0) {
    await ctx.reply(
      `⚠️ No runnable strategies — no provider in any configured strategy reports \`available()=true\`.\n\n` +
        `Set \`AI_PROVIDER_MODE=mock\` or add the API keys for at least one provider.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const days = config().agent.scoring?.discovery_ranking?.window_days_default ?? 30;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const ranked = await rankStrategiesOverWindow({ since });

  const runs_by_strategy: Record<string, number> = {};
  for (const r of ranked) runs_by_strategy[r.strategy] = r.runs;

  const pick = pickAutoStrategy({
    candidates,
    history: {
      runs_by_strategy,
      ranked: ranked.map((r) => ({ strategy: r.strategy, composite_score: r.composite_score })),
    },
  });
  if (!pick) {
    await ctx.reply('❌ Auto-picker returned no result.', { parse_mode: 'Markdown' });
    return;
  }

  const reasonText = describeReason(pick.reason, pick.picked.name, ranked);
  await ctx.reply(`🤖 *Auto-picker chose:* \`${pick.picked.name}\`\n\n${reasonText}`, {
    parse_mode: 'Markdown',
  });
  await dispatchStrategy(ctx, pick.picked, geo, 'auto');
}

function describeReason(
  reason: 'explore_undersampled' | 'exploit_top' | 'explore_random' | 'no_history',
  picked: string,
  ranked: { strategy: string; composite_score: number; runs: number }[],
): string {
  const days = config().agent.scoring?.discovery_ranking?.window_days_default ?? 30;
  switch (reason) {
    case 'explore_undersampled':
      return `_Reason:_ explore — \`${picked}\` has fewer than the minimum sample size of runs in the last ${days} days. Need more data before it can be ranked confidently.`;
    case 'exploit_top': {
      const top = ranked[0];
      return `_Reason:_ exploit — \`${picked}\` is the top-ranked strategy${top ? ` (composite ${top.composite_score.toFixed(1)})` : ''}.`;
    }
    case 'explore_random': {
      const exploit = config().agent.scoring.bandit.exploit_ratio ?? 0.8;
      return `_Reason:_ ε-greedy random exploration (${Math.round((1 - exploit) * 100)}% of picks). All strategies are sampled; occasional random pick avoids local maxima.`;
    }
    case 'no_history':
      return `_Reason:_ no ranking history yet — picked first candidate as deterministic fallback.`;
  }
}

async function resolveStrategyByName(
  name: string,
  maxOverride?: number,
): Promise<DiscoveryStrategy | null> {
  if (name === BUILTIN_HYBRID_ALL) {
    const availableSources = PROVIDER_REGISTRY.filter((r) => isSelectable(r.source, r.provider)).map(
      (r) => r.source,
    );
    if (availableSources.length === 0) return null;
    return resolveHybridAllStrategy(availableSources, maxOverride ?? 10);
  }
  const s = getStrategy(name);
  if (!s) return null;
  if (maxOverride !== undefined) {
    return { ...s, composition: s.composition.map((c) => ({ ...c, max_results: maxOverride })) };
  }
  return s;
}

async function dispatchStrategy(
  ctx: Ctx,
  strategy: DiscoveryStrategy,
  geo: string,
  mode: 'hybrid' | 'strategy' | 'auto',
): Promise<void> {
  const strategy_run_id = randomUUID();
  const dispatched: { source: DiscoverySource; jobId: string; max: number }[] = [];
  const skipped: { source: DiscoverySource; reason: string }[] = [];

  for (const comp of strategy.composition) {
    const registry = PROVIDER_REGISTRY.find((r) => r.source === comp.source);
    if (!registry) {
      skipped.push({ source: comp.source, reason: 'unknown source' });
      continue;
    }
    if (!isSelectable(comp.source, registry.provider)) {
      skipped.push({
        source: comp.source,
        reason: isRealSourceBlockedInLocal(comp.source, env().AGENT_ENV) ? 'real provider blocked in local' : 'not configured',
      });
      continue;
    }
    const jobId = await enqueue('discovery', {
      source: comp.source,
      geo,
      max_results: comp.max_results,
      strategy_run_id,
      strategy_name: strategy.name,
    });
    dispatched.push({ source: comp.source, jobId, max: comp.max_results });
  }

  log.info(
    { strategy_run_id, strategy: strategy.name, mode, dispatched_count: dispatched.length },
    'Strategy run dispatched',
  );

  if (dispatched.length === 0) {
    await ctx.reply(
      `⚠️ *No providers in strategy \`${strategy.name}\` were available.*\n\n` +
        `Skipped: ${skipped.map((s) => `\`${s.source}\``).join(', ')}\n\n` +
        `Configure API keys or set \`AI_PROVIDER_MODE=mock\`.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const icon = mode === 'auto' ? '🤖' : mode === 'hybrid' ? '🔀' : '🎯';
  const lines = [
    `${icon} *Strategy \`${strategy.name}\` dispatched*`,
    ``,
    `Run ID: \`${strategy_run_id}\``,
    `Geo: \`${geo}\``,
    ``,
    `*Dispatched (${dispatched.length}):*`,
    ...dispatched.map((d) => `  • \`${d.source}\` (max ${d.max}) → job \`${d.jobId}\``),
  ];
  if (skipped.length > 0) {
    lines.push(``, `*Skipped:*`);
    for (const s of skipped) lines.push(`  • \`${s.source}\` — ${s.reason}`);
  }
  lines.push(
    ``,
    `_Per-provider in this batch:_ \`/discovery-rank batch ${strategy_run_id.slice(0, 8)}\``,
    `_Strategies overall:_ \`/strategies rank\``,
  );

  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}

function parseTokens(text: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|(\S+)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    tokens.push(match[1] ?? match[2] ?? '');
  }
  return tokens;
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/discover [source] [geo] [max] [category]`   — single source\n' +
    '`/discover hybrid [geo] [max]`                 — all available providers\n' +
    '`/discover strategy <name> [geo] [max]`        — named recipe\n' +
    '`/discover auto [geo] [max]`                   — picker decides\n\n' +
    'Sources: `mock`, `gmaps`\n' +
    'Geo: `<city>` or `<city>/<area>` (use quotes for spaces)\n' +
    'Max: 1–50 (default 10)\n' +
    'Category: `gmaps` only — pins the search term for this run, overriding the\n' +
    'nightly rotation. Unquoted, so `…10 cake shop` works. Omit to use the rotation.\n\n' +
    '_See available strategies with_ `/strategies list`\n' +
    '_See current recommendation with_ `/strategies recommend`'
  );
}
