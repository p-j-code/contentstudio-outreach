import { bullmqConnection } from '../jobs/connection.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('halt-flag');

export type HaltReason = 'paused' | 'forced_shadow';

/**
 * Minimal Redis surface halt-flag needs. `bullmqConnection()` (ioredis) satisfies
 * it structurally; the unit suite injects an in-memory stand-in via
 * `__setHaltConnectionForTest` (no Redis in `test:unit`).
 */
export interface HaltConnection {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

/** Test-injected connection — bypasses bullmqConnection() when set. */
let _testConn: HaltConnection | null = null;
function conn(): HaltConnection {
  return _testConn ?? bullmqConnection();
}

/**
 * Halt key.
 *
 * - GLOBAL (brand omitted): `${prefix}halt:${reason}` — the all-brands kill
 *   switch. Byte-identical to the earlier key, so existing halts and the
 *   `/pause`,`/status`,backup callers keep working unchanged.
 * - PER-BRAND (brand given): `${prefix}halt:${brand}:${reason}` — halts only
 *   that brand, so brand A can be paused while brand B keeps sending.
 */
function haltKey(reason: HaltReason, brand?: string): string {
  // env().REDIS_KEY_PREFIX defaults to 'contentstudio:agent:' — use it for namespacing.
  const prefix = env().REDIS_KEY_PREFIX;
  return brand ? `${prefix}halt:${brand}:${reason}` : `${prefix}halt:${reason}`;
}

/**
 * Set or clear a halt reason. Independent reasons can coexist; clearing one does
 * not affect the other. With `brand` omitted this writes the GLOBAL key
 * (back-compat — all brands); with `brand` set it writes only that brand's key.
 */
export async function setHalt(reason: HaltReason, active: boolean, brand?: string): Promise<void> {
  const r = conn();
  const key = haltKey(reason, brand);
  if (active) {
    await r.set(key, '1');
    log.warn({ reason, brand: brand ?? '(global)' }, 'Halt reason SET — outbound dispatch blocked');
  } else {
    await r.del(key);
    log.info(
      { reason, brand: brand ?? '(global)' },
      'Halt reason CLEARED — dispatch unblocked (if no other reasons active)',
    );
  }
}

/**
 * Returns true if ANY halt reason is active for the given brand.
 *
 * The GLOBAL halt (brand-less keys) always counts — it's the all-brands kill
 * switch and blocks everyone. When `brand` is supplied, that brand's own keys
 * are ALSO checked, so a brand-specific pause blocks only that brand. Omitting
 * `brand` checks the global keys only (legacy behaviour).
 *
 * Hot path (every dispatch): two Redis GETs global-only, four with a brand.
 */
export async function isHalted(brand?: string): Promise<boolean> {
  const r = conn();
  const keys = [haltKey('paused'), haltKey('forced_shadow')];
  if (brand) keys.push(haltKey('paused', brand), haltKey('forced_shadow', brand));
  const vals = await Promise.all(keys.map((k) => r.get(k)));
  return vals.some((v) => v === '1');
}

/**
 * semantic alias for the operator kill-switch: the GLOBAL persisted halt
 * (any reason, all brands). `/pause` arms it (setHalt('paused', true)); guardSend
 * gate 2 already honors it on every dispatch, so this stops sends immediately.
 * Exposed as a named accessor so autonomous-send surfaces (approval auto-flip,
 * the canary email path) can read the kill-switch by intent rather than
 * re-deriving it. Global (brand-less) by design — the kill switch stops everyone.
 */
export async function isKillSwitchActive(): Promise<boolean> {
  return isHalted();
}

/**
 * Returns the active halt reasons for status display. With `brand` supplied,
 * unions the global reasons with that brand's reasons (mirrors `isHalted`);
 * omitted, returns the global reasons only (back-compat).
 */
export async function getHaltReasons(brand?: string): Promise<HaltReason[]> {
  const r = conn();
  const [paused, forcedShadow] = await Promise.all([
    r.get(haltKey('paused')),
    r.get(haltKey('forced_shadow')),
  ]);
  let brandPaused: string | null = null;
  let brandForcedShadow: string | null = null;
  if (brand) {
    [brandPaused, brandForcedShadow] = await Promise.all([
      r.get(haltKey('paused', brand)),
      r.get(haltKey('forced_shadow', brand)),
    ]);
  }
  const reasons: HaltReason[] = [];
  if (paused === '1' || brandPaused === '1') reasons.push('paused');
  if (forcedShadow === '1' || brandForcedShadow === '1') reasons.push('forced_shadow');
  return reasons;
}

/**
 * Test seam: inject an in-memory connection so the unit suite can
 * exercise brand-keyed setHalt/isHalted without a live Redis. Pass `null` to
 * restore the real bullmqConnection(). Never call in production code.
 */
export function __setHaltConnectionForTest(c: HaltConnection | null): void {
  _testConn = c;
}
