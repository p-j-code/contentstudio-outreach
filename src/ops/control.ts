/**
 * Operational control — the kill switch, shadow mode, parked inbounds and
 * runtime status. This is the group that matters most when something is going
 * wrong at 2am, so it is deliberately the plainest code in the console.
 *
 * Everything delegates to the SAME primitives Telegram's /pause, /resume,
 * /shadow, /status and /parked already use (halt-flag.ts, parking.ts), so the
 * two surfaces can never disagree about whether the agent is halted. Telegram
 * is untouched.
 *
 * BRAND SEMANTICS, because this is the easiest thing to get wrong here:
 * halt-flag stores a GLOBAL key and a PER-BRAND key. The global one stops every
 * brand and is the real kill switch; a per-brand halt stops only that brand.
 * `isHalted(brand)` returns true if EITHER is set, which means clearing a brand
 * pause does NOT necessarily resume sending — the global may still be armed.
 * The status payload reports both separately so the UI can say which.
 */

import { Types } from 'mongoose';
import {
  getHaltReasons,
  isHalted,
  setHalt,
  type HaltReason,
} from '../engagement/halt-flag.js';
import {
  countParkedInbounds,
  dismissParkedInbound,
  listParkedInbounds,
  resumeParkedInbound,
} from '../conversation/parking.js';
import { Message } from '../db/models/message.js';
import { Account } from '../db/models/account.js';
import { withBrand } from '../db/brand-scope.js';
import { config } from '../config/loader.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:control');

export interface OpsStatus {
  env: string;
  brand: string;
  dry_run: boolean;
  /** True when ANY halt is active for this brand (global OR brand-specific). */
  halted: boolean;
  /** Reasons active for this brand, unioned with global — matches isHalted(). */
  halt_reasons: HaltReason[];
  /** Reasons armed GLOBALLY, i.e. affecting every brand. */
  global_halt_reasons: HaltReason[];
  shadow_mode: boolean;
  auto_send: boolean;
  parked_inbounds: number;
  awaiting_approval: number;
  accounts: {
    account_key: string;
    channel: string;
    status: string;
    daily_cap: number | null;
    sent_today: number | null;
  }[];
}

/** Everything the operator needs to answer "is the agent running right now?". */
export async function getStatus(brand: string): Promise<OpsResult<OpsStatus>> {
  const e = env();
  const [halted, reasons, globalReasons, parked, awaiting, accounts] = await Promise.all([
    isHalted(brand),
    getHaltReasons(brand),
    getHaltReasons(),
    countParkedInbounds(brand),
    Message.countDocuments(
      withBrand(brand, {
        direction: 'outbound',
        'approval.status': { $in: ['pending', 'edited', 'dispatch_failed'] },
      }),
    ),
    Account.find(withBrand(brand, {})).select('account_key channel status daily_cap sent_today').lean(),
  ]);

  const cfg = config().forBrand(brand).agent;

  return opsOk({
    env: e.AGENT_ENV,
    brand,
    dry_run: e.DRY_RUN === true,
    halted,
    halt_reasons: reasons,
    global_halt_reasons: globalReasons,
    shadow_mode: cfg.shadow_mode === true,
    auto_send: cfg.outreach?.auto_send === true,
    parked_inbounds: parked,
    awaiting_approval: awaiting,
    accounts: accounts.map((a) => ({
      account_key: a.account_key,
      channel: a.channel,
      status: a.status,
      daily_cap: (a as { daily_cap?: number }).daily_cap ?? null,
      sent_today: (a as { sent_today?: number }).sent_today ?? null,
    })),
  });
}

/**
 * Arm or clear a halt.
 *
 * `scope: 'global'` is the real kill switch — it stops every brand and is what
 * Telegram's /pause writes. `scope: 'brand'` stops only the named brand. The
 * distinction is exposed rather than hidden because "I paused it and it kept
 * sending" (brand pause with a different brand still live, or vice versa) is
 * exactly the confusion a single button would create.
 */
export async function setHaltState(
  brand: string,
  actor: OpsActor,
  opts: { reason: HaltReason; active: boolean; scope: 'global' | 'brand' },
): Promise<OpsResult<OpsStatus>> {
  if (opts.reason !== 'paused' && opts.reason !== 'forced_shadow') {
    return opsFail('invalid', 'reason must be "paused" or "forced_shadow"');
  }

  await setHalt(opts.reason, opts.active, opts.scope === 'brand' ? brand : undefined);

  log.warn(
    { actor: actor.label, reason: opts.reason, active: opts.active, scope: opts.scope, brand },
    opts.active ? 'Halt ARMED from ops console' : 'Halt CLEARED from ops console',
  );

  return getStatus(brand);
}

export interface ParkedRow {
  id: string;
  lead_id: string | null;
  business_name: string | null;
  channel: string | null;
  body_preview: string;
  error: string | null;
  parked_at: string | null;
  status: string;
  resume_attempts: number;
}

/** Inbounds the agent banked but never answered — each one is a stuck reply. */
export async function listParked(
  brand: string,
  opts: { limit?: number; skip?: number } = {},
): Promise<OpsResult<{ parked: ParkedRow[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const [rows, total] = await Promise.all([
    listParkedInbounds(brand, limit, Math.max(0, opts.skip ?? 0)),
    countParkedInbounds(brand),
  ]);

  return opsOk({
    total,
    parked: rows.map((p) => {
      const r = p as unknown as Record<string, unknown>;
      return {
        id: String(r['_id']),
        lead_id: r['lead_id'] ? String(r['lead_id']) : null,
        business_name: typeof r['business_name'] === 'string' ? r['business_name'] : null,
        channel: typeof r['channel'] === 'string' ? r['channel'] : null,
        body_preview: typeof r['body_preview'] === 'string' ? r['body_preview'] : '',
        error: typeof r['error'] === 'string' ? r['error'] : null,
        parked_at: r['parked_at'] instanceof Date ? (r['parked_at'] as Date).toISOString() : null,
        status: typeof r['status'] === 'string' ? r['status'] : 'parked',
        resume_attempts: typeof r['resume_attempts'] === 'number' ? r['resume_attempts'] : 0,
      };
    }),
  });
}

/**
 * Re-drive a parked inbound through the planner.
 *
 * This RE-RUNS the turn — it costs an AI call and can produce a new draft, so
 * it is a mutation with real spend, not a refresh. `resumeParkedInbound` claims
 * the row under a lease first, so two operators (or an operator and Telegram)
 * tapping at once cannot double-plan the same inbound.
 */
export async function resumeParked(
  brand: string,
  parkedId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string | null; status: string }>> {
  if (!Types.ObjectId.isValid(parkedId)) return opsFail('invalid', 'parked id is not a valid ObjectId');

  const result = await resumeParkedInbound(parkedId, brand);
  if (result.ok) {
    log.info({ parked_id: parkedId, actor: actor.label }, 'Parked inbound resumed from ops console');
    return opsOk({ lead_id: result.lead_id ?? null, status: 'resumed' });
  }

  // These are distinct outcomes an operator must be able to tell apart: an
  // already-handled item is fine, a lost claim means "someone beat you to it",
  // a genuine failure needs escalation.
  switch (result.reason) {
    case 'not_found':
      return opsFail('not_found', 'parked inbound not found');
    case 'already_resolved':
      return opsOk({ lead_id: null, status: 'already_resolved' });
    case 'claim_lost':
      return opsFail('conflict', 'another operator is already resuming this inbound');
    default:
      return opsFail('internal', `resume failed: ${result.reason ?? 'unknown'}`);
  }
}

/** Give up on a parked inbound without re-driving it. */
export async function dismissParked(
  brand: string,
  parkedId: string,
  actor: OpsActor,
): Promise<OpsResult<{ lead_id: string | null; status: string }>> {
  if (!Types.ObjectId.isValid(parkedId)) return opsFail('invalid', 'parked id is not a valid ObjectId');

  const result = await dismissParkedInbound(parkedId, brand, actor.label);
  if (result.ok) {
    log.info({ parked_id: parkedId, actor: actor.label }, 'Parked inbound dismissed from ops console');
    return opsOk({ lead_id: result.lead_id ?? null, status: 'dismissed' });
  }
  if (result.reason === 'not_found') return opsFail('not_found', 'parked inbound not found');
  return opsFail('conflict', `could not dismiss: ${result.reason ?? 'unknown'}`);
}
