/**
 * Brand-scope query helpers.
 *
 * `withBrand` is the canonical way to add a `{ brand }` clause to a find-style
 * filter. `attachBrandGuard` registers an ADVISORY `pre(/^find/)` hook that, in
 * dev mode only, WARNs when a query carries no `brand` clause — a tripwire for
 * un-scoped reads.
 *
 * As of O2 the guard IS attached on every brand-guarded model (26 of them, one
 * `attachBrandGuard(...)` call per model file under `src/db/models/`: Lead,
 * Account, Message, Conversation, ConversationScore, DailyCostRollup,
 * VariantStats, DiscoveryRun, OpenerVariant, AiCallLog, CallLog,
 * PendingDecision, DiscoveryCandidate, OutreachSequence, Proposal, EvalRun,
 * ConversationTrace, ContentPost, ParkedInbound, Contact, DeliveryAttempt,
 * DocsViewReceipt, VoiceAttemptBudget, ChannelSendCounter, LeadTask). The two field-only docs models —
 * DocsEmbedding / DocsSyncRun — declare the `brand` field but get NO
 * guard (per-brand docs-RAG is deferred to). The guard stays purely advisory:
 * it WARNs, it does NOT auto-scope the query, and it does NOT cover `.aggregate()`
 * pipelines (query middleware never runs on aggregations — those need a
 * hand-written `$match: { brand }`).
 *
 * What O3 still defers is ONLY the `withBrand()` call-site retrofit — making each
 * brand-scoped read actually pass a `brand` clause so the advisory WARN goes
 * quiet. The guard attachment itself already shipped.
 *
 * The guard NEVER throws and NEVER mutates the query — an advisory tool must not
 * be able to break a real query or the test suite.
 */

import type { Schema, Query } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';

const log = createLogger('brand-scope');

/**
 * Merge a `{ brand }` clause into a find-style filter. Returns a NEW object;
 * the supplied brand wins over any pre-existing `brand` key in `filter`.
 */
export function withBrand(
  brand: string,
  filter: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...filter, brand };
}

/**
 * Dev signal, read on every fire (NOT memoized at attach() time) through the
 * SAME `env()` seam every other module reads AGENT_ENV/AI_PROVIDER_MODE
 * through (this module's own top-level `createLogger()` call already
 * forces env() to validate at import time, so there is no bare-context risk
 * left to dodge; reading raw `process.env` here instead just left this guard
 * out of sync with any test/runtime code that flips behavior via
 * `clearEnvCache()` + a fresh env() read rather than mutating process.env in
 * place). Tests flip the guard on/off by mutating these two vars AND calling
 * `clearEnvCache()` between assertions — see tests/unit/brand-scope.test.mjs.
 */
function isDevMode(): boolean {
  const e = env();
  return e.AGENT_ENV === 'local' || e.AI_PROVIDER_MODE === 'mock';
}

/**
 * Register an advisory `pre(/^find/)` hook on `schema` that WARNs (via
 * `createLogger('brand-scope')`, message includes `modelName`) when the query
 * filter carries no `brand` key AND dev mode is active. Silent when a `brand`
 * clause is present, and silent entirely outside dev mode. Never throws, never
 * mutates the query — the whole hook body is swallowed on error.
 *
 * NOTE: query middleware does NOT run on aggregation pipelines, so this guard
 * does NOT cover `.aggregate()` — those need a hand-written `$match: { brand }`.
 */
export function attachBrandGuard(schema: Schema, modelName: string): void {
  schema.pre(/^find/, function (this: Query<unknown, unknown>) {
    try {
      if (!isDevMode()) return;
      const filter = this.getFilter();
      if (filter && Object.prototype.hasOwnProperty.call(filter, 'brand')) return;
      log.warn(
        { model: modelName },
        `Brand-less ${modelName} query — brand-scoped reads should go through withBrand()`,
      );
    } catch {
      // Advisory only: never let the guard break a real query or the test suite.
    }
  });
}
