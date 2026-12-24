/**
 * Approval-override cache + precedence.
 *
 * resolveApprovalMode (orchestrator) needs a *synchronous* answer in the reply
 * hot path, so per-stage overrides are held in an in-memory Map hydrated from
 * the ApprovalOverride collection. The auto-flip job and the /approval command
 * write the model and update the cache together. Single-tenant, single-process
 * (the server), so the in-memory cache is authoritative for the running instance;
 * refreshOverrideCache() is called at startup and after each write.
 *
 * Cache is now keyed `${brand}:${stage}` so overrides for different brands on
 * the same stage are fully isolated (Bug #1 fix).
 */

import { ApprovalOverride } from '../db/models/approval-override.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('approval-overrides');

const cache = new Map<string, 'auto' | 'review'>();
let loaded = false;

function cacheKey(brand: string, stage: string): string {
  return `${brand}:${stage}`;
}

/** Load all overrides from Mongo into the in-memory cache. */
export async function refreshOverrideCache(): Promise<void> {
  try {
    const rows = await ApprovalOverride.find({}).select('brand stage mode').lean();
    cache.clear();
    for (const r of rows) {
      const brand = (r as { brand?: string }).brand ?? '';
      const stage = (r as { stage?: string }).stage;
      const mode = (r as { mode?: 'auto' | 'review' }).mode;
      if (stage && (mode === 'auto' || mode === 'review')) cache.set(cacheKey(brand, stage), mode);
    }
    loaded = true;
    log.info({ count: cache.size }, 'Approval override cache refreshed');
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Failed to refresh approval override cache');
  }
}

/** Synchronous lookup for resolveApprovalMode. undefined = no override (use matrix default). */
export function getOverrideMode(brand: string, stage: string): 'auto' | 'review' | undefined {
  return cache.get(cacheKey(brand, stage));
}

/** Current cached overrides (for /approval status). */
export function listOverridesCached(): Array<{ brand: string; stage: string; mode: 'auto' | 'review' }> {
  return [...cache.entries()].map(([key, mode]) => {
    const colon = key.indexOf(':');
    return { brand: key.slice(0, colon), stage: key.slice(colon + 1), mode };
  });
}

export function isOverrideCacheLoaded(): boolean {
  return loaded;
}

/** Upsert an override (model + cache). */
export async function setOverride(
  brand: string,
  stage: string,
  mode: 'auto' | 'review',
  meta: {
    source: 'auto_flip' | 'manual';
    set_by?: string;
    reason?: string;
    consecutive_at_flip?: number;
    approval_rate_at_flip?: number;
    sample_at_flip?: number;
  },
): Promise<void> {
  await ApprovalOverride.findOneAndUpdate(
    { brand, stage },
    { brand, stage, mode, ...meta },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  cache.set(cacheKey(brand, stage), mode);
  log.info({ brand, stage, mode, source: meta.source }, 'Approval override set');
}

/** Remove an override (model + cache). Returns true if one existed. */
export async function clearOverride(brand: string, stage: string): Promise<boolean> {
  const res = await ApprovalOverride.deleteOne({ brand, stage });
  cache.delete(cacheKey(brand, stage));
  const existed = (res?.deletedCount ?? 0) > 0;
  log.info({ brand, stage, existed }, 'Approval override cleared');
  return existed;
}

// Test seam: seed the cache without Mongo (used by pure unit tests).
// Entries are [brand, stage, mode] triples.
export function __setOverrideCacheForTest(entries: Array<[string, string, 'auto' | 'review']>): void {
  cache.clear();
  for (const [b, s, m] of entries) cache.set(cacheKey(b, s), m);
  loaded = true;
}

/**
 * Pure precedence resolver. Safety checks (kill-switch, low-confidence,
 * high-value, shadow) ALWAYS force review and beat any auto-flip override.
 * Only when none of those fire does an override take effect, else the matrix
 * base mode.
 */
export function computeApprovalMode(i: {
  baseMode: 'auto' | 'review';
  overrideMode?: 'auto' | 'review';
  killSwitch: boolean;
  shadow: boolean;
  lowConfidence: boolean;
  highValue: boolean;
  /** The operator has taken this specific lead over (or paused it) —
   *  `outreach_control.mode !== 'agent'`. Forces review for the same reason the
   *  kill switch does, but scoped to one lead instead of the whole system: the
   *  agent may keep drafting, it may not send. Optional so every existing caller
   *  and test keeps its exact behaviour when it isn't supplied. */
  manualHold?: boolean;
}): 'auto' | 'review' {
  if (i.killSwitch || i.lowConfidence || i.highValue || i.shadow || i.manualHold) return 'review';
  return i.overrideMode ?? i.baseMode;
}
