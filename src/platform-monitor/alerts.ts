/**
 * Platform alerts — fire a Telegram message (via the existing notify() helper)
 * whenever monitored state changes in a way the operator must know about, and
 * apply the one automatic side effect the spec mandates: pause WhatsApp
 * outbound when a number goes RED.
 *
 * Severity → prefix:
 *   info     ℹ️   (tier change, recovery)
 *   warn     ⚠️   (template REJECTED/PAUSED/DISABLED, quality YELLOW, flagged)
 *   critical 🚨   (quality RED [+pause], account restriction / violation)
 *
 * Change detection compares a prior snapshot to the new one and only alerts on
 * an actual transition — callers (events worker + reconcile) pass both.
 *
 * "Pause outbound" is implemented by flipping the WhatsApp Account(s) to
 * `paused` with a monitor-owned reason, which account-selector already excludes
 * from selection (so the channel-selector degrades to email). Resume is a
 * deliberate operator action (`/platform resume`), never automatic.
 */

import { Account } from '../db/models/account.js';
import type { PlatformStateDoc } from '../db/models/platform-state.js';
import { notify } from '../telegram/bot.js';
import { escapeMarkdownLegacy } from '../telegram/markdown.js';
import { bullmqConnection } from '../jobs/connection.js';
import { env } from '../utils/env.js';
import type { Redis } from 'ioredis';
import { defaultBrand } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { createLogger } from '../utils/logger.js';
import { platformMonitorConfig } from './config.js';

// --- test seams ---
type NotifyFn = (chatId: string, body: string, opts?: { silent?: boolean }) => Promise<boolean>;
let _notifyOverride: NotifyFn | null = null;
export function __setAlertsNotify(fn: NotifyFn | null): void { _notifyOverride = fn; }

let _redisOverride: Redis | null = null;
export function __setAlertsRedis(client: Redis | null): void { _redisOverride = client; }
function getAlertRedis(): Redis { return _redisOverride ?? bullmqConnection(); }
// -----------------

const log = createLogger('platform-monitor:alerts');

const PAUSE_REASON_PREFIX = 'platform_monitor:';

export type AlertSeverity = 'info' | 'warn' | 'critical';

const PREFIX: Record<AlertSeverity, string> = {
  info: 'ℹ️ *Platform*',
  warn: '⚠️ *Platform warning*',
  critical: '🚨 *Platform CRITICAL*',
};

async function consumeAutoResubmitBudget(): Promise<boolean> {
  const cap = platformMonitorConfig().templateResubmitAutoBudget;
  if (cap <= 0) return false;
  const hour = new Date().toISOString().slice(0, 13); // 'YYYY-MM-DDTHH' — UTC
  const key = `${env().REDIS_KEY_PREFIX}auto_resubmit_budget:${hour}`;
  const redis = getAlertRedis();
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, 3600);
    return count <= cap;
  } catch (err) {
    // Fail open — losing the rate limit momentarily beats silently dropping all
    // auto-resubmits during a Redis flap.
    log.warn({ err: (err as Error).message }, 'auto-resubmit budget Redis error — failing open');
    return true;
  }
}

export async function sendPlatformAlert(severity: AlertSeverity, body: string): Promise<boolean> {
  const chat = platformMonitorConfig().alertChatId;
  if (!chat) {
    log.warn({ severity }, 'No alert chat configured — alert dropped (set TELEGRAM_DEFAULT_CHAT_ID or platform_monitor.alert_chat_id)');
    return false;
  }
  const callNotify = _notifyOverride ?? notify;
  const formatted = `${PREFIX[severity]}\n${body}`;
  const sent = await callNotify(chat, formatted);
  if (!sent) {
    // Markdown parse likely failed (Telegram 400 on malformed chars) — retry plain text.
    log.warn({ severity }, 'Markdown alert failed — retrying as plain text');
    const plain = formatted.replace(/[*`_[\\]/g, '');
    return callNotify(chat, plain);
  }
  return true;
}

// ============================================================
// Pause / resume outbound
// ============================================================
export async function pauseWhatsAppOutbound(reason: string): Promise<number> {
  let n = 0;
  for (const brand of enumerateBrands([defaultBrand()])) {
    const res = await Account.updateMany(
      { brand, channel: 'whatsapp', status: { $in: ['active', 'warming_up'] } },
      { $set: { status: 'paused', paused_reason: `${PAUSE_REASON_PREFIX}${reason}` } },
    );
    n += res.modifiedCount ?? 0;
  }
  if (n > 0) log.warn({ reason, paused: n }, 'WhatsApp outbound paused by platform monitor');
  return n;
}

/** Operator resume — only un-pauses accounts the monitor paused. */
export async function resumeWhatsAppOutbound(): Promise<number> {
  let n = 0;
  for (const brand of enumerateBrands([defaultBrand()])) {
    const res = await Account.updateMany(
      { brand, channel: 'whatsapp', status: 'paused', paused_reason: { $regex: `^${PAUSE_REASON_PREFIX}` } },
      { $set: { status: 'active' }, $unset: { paused_reason: '' } },
    );
    n += res.modifiedCount ?? 0;
  }
  if (n > 0) log.info({ resumed: n }, 'WhatsApp outbound resumed by operator');
  return n;
}

// ============================================================
// Change detection → alert
// ============================================================
type Doc = PlatformStateDoc | null;

function up(v: unknown): string {
  return String(v ?? '').toUpperCase();
}

function restrictionTypes(doc: Doc): Set<string> {
  const list = (doc?.restrictions ?? []) as Array<{ type?: string }>;
  return new Set(list.map((r) => up(r.type)).filter(Boolean));
}

/** Returns true if an alert was fired. */
export async function alertTemplateChange(prev: Doc, next: Doc): Promise<boolean> {
  if (!next) return false;
  const before = up(prev?.status);
  const after = up(next.status);
  if (before === after) return false;

  const label = `\`${escapeMarkdownLegacy(next.name ?? next.entity_key ?? '')}\` (${escapeMarkdownLegacy(next.language ?? '—')})`;
  const reason = next.reason ? ` — ${escapeMarkdownLegacy(next.reason)}` : '';
  if (after === 'REJECTED' || after === 'PAUSED' || after === 'DISABLED' || after === 'LIMIT_EXCEEDED') {
    await sendPlatformAlert('warn', `Template ${label} is now *${after}*${reason}.`);
    // Auto-modes kick off an improved-version draft (and, in 'auto', submit it).
    // operator_confirm waits for `/platform fix`. Fire-and-forget; never block.
    const mode = platformMonitorConfig().templateResubmitMode;
    if ((mode === 'auto' || mode === 'auto_draft_approve') && next.name) {
      const nm = next.name;
      const lang = next.language ?? 'en';
      void (async () => {
        try {
          const allowed = await consumeAutoResubmitBudget();
          if (!allowed) {
            log.warn({ name: nm }, 'auto resubmit budget exhausted for this hour — downgrading to operator_confirm');
            await sendPlatformAlert(
              'warn',
              `Auto-resubmit budget exhausted for this hour. Template \`${escapeMarkdownLegacy(nm)}\` needs manual fix → \`/platform fix ${escapeMarkdownLegacy(nm)}\``,
            );
            return;
          }
          const { runProposeAndMaybeSubmit } = await import('./template-lifecycle.js');
          await runProposeAndMaybeSubmit(nm, lang);
        } catch (err) {
          log.warn({ name: nm, err: (err as Error).message }, 'auto template resubmit failed');
        }
      })();
    }
    return true;
  }
  if (after === 'APPROVED' && before && before !== 'APPROVED') {
    await sendPlatformAlert('info', `Template ${label} approved ✅`);
    return true;
  }
  return false;
}

export async function alertNumberChange(prev: Doc, next: Doc): Promise<boolean> {
  if (!next) return false;
  let fired = false;
  const rawId = next.phone_number_id ?? next.entity_key ?? '';
  const id = escapeMarkdownLegacy(rawId);

  // Quality transition
  const q0 = up(prev?.quality_rating);
  const q1 = up(next.quality_rating);
  if (q1 && q1 !== q0) {
    if (q1 === 'RED') {
      const paused = await pauseWhatsAppOutbound(`number_${rawId}_quality_red`);
      await sendPlatformAlert(
        'critical',
        `Number \`${id}\` quality dropped to *RED*. WhatsApp outbound *paused* (${paused} account(s)). Resume with \`/platform resume\` once recovered.`,
      );
      fired = true;
    } else if (q1 === 'YELLOW') {
      await sendPlatformAlert('warn', `Number \`${id}\` quality is now *YELLOW* — watch send volume / content.`);
      fired = true;
    } else if (q1 === 'GREEN' && q0 && q0 !== 'GREEN') {
      await sendPlatformAlert('info', `Number \`${id}\` quality recovered to GREEN.`);
      fired = true;
    }
  }

  // Restrictions added
  const r0 = restrictionTypes(prev);
  const r1 = restrictionTypes(next);
  const added = [...r1].filter((t) => !r0.has(t));
  if (added.length > 0) {
    await sendPlatformAlert('critical', `Number \`${id}\` restricted: ${added.map(escapeMarkdownLegacy).join(', ')}.`);
    fired = true;
  }

  // Tier change (informational)
  const t0 = up(prev?.messaging_limit_tier);
  const t1 = up(next.messaging_limit_tier);
  if (t1 && t1 !== t0) {
    await sendPlatformAlert('info', `Number \`${id}\` messaging tier: ${escapeMarkdownLegacy(t0 || '—')} → *${escapeMarkdownLegacy(t1)}*.`);
    fired = true;
  }

  // Flagged transition
  if (next.flagged === true && prev?.flagged !== true) {
    await sendPlatformAlert('warn', `Number \`${id}\` was *FLAGGED* by Meta.`);
    fired = true;
  }
  return fired;
}

export async function alertWabaChange(prev: Doc, next: Doc): Promise<boolean> {
  if (!next) return false;
  let fired = false;

  const r0 = restrictionTypes(prev);
  const r1 = restrictionTypes(next);
  const added = [...r1].filter((t) => !r0.has(t));
  if (added.length > 0) {
    await pauseWhatsAppOutbound('waba_restriction');
    await sendPlatformAlert('critical', `WABA account restriction/violation: ${added.map(escapeMarkdownLegacy).join(', ')}. WhatsApp outbound *paused*.`);
    fired = true;
  }

  const s0 = up(prev?.account_review_status);
  const s1 = up(next.account_review_status);
  if (s1 && s1 !== s0) {
    if (s1 === 'DISABLED' || s1 === 'REJECTED') {
      await sendPlatformAlert('critical', `WABA account review status is now *${escapeMarkdownLegacy(s1)}*.`);
    } else {
      await sendPlatformAlert('info', `WABA account review status: ${escapeMarkdownLegacy(s0 || '—')} → ${escapeMarkdownLegacy(s1)}.`);
    }
    fired = true;
  }
  return fired;
}
