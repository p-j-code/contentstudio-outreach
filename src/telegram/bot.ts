import { Telegraf } from "telegraf";
import type { InlineKeyboardMarkup } from "telegraf/types";
import { env } from "../utils/env.js";
import { brandTag } from "./brand-tag.js";
import { isAllowedOperatorChat, operatorChatIdForBrand } from './operator-scope.js';
import { createLogger } from "../utils/logger.js";
import { founderState } from "../state/founder-state.js";
import { enqueue } from "../jobs/queue.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerHelpCommand } from "./commands/help.js";
import { registerPauseCommand } from "./commands/pause.js";
import { registerDigestCommand } from "./commands/digest.js";
import { registerDocsCommand } from "./commands/docs.js";
import { registerCancelCommand } from "./commands/cancel.js";
import { registerDraftCommand } from "./commands/draft.js";
import { registerParkedCommand } from "./commands/parked.js";
import { registerKbCommand } from "./commands/kb.js";
import { registerDiscoverCommand } from "./commands/discover.js";
import { registerDiscoveryRankCommand } from "./commands/discovery-rank.js";
import { registerStrategiesCommand } from "./commands/strategies.js";
import { registerOutreachCommand } from "./commands/outreach.js";
import { registerSendTimeCommand } from "./commands/sendtime.js";
import { registerTracesCommand } from "./commands/traces.js";
import { registerLeadCommand } from "./commands/lead.js";
import { registerContactCommand } from "./commands/contact.js";
import { registerScoreCommand } from "./commands/score.js";
import { registerBanditCommand } from "./commands/bandit.js";
import { registerEvalCommand } from "./commands/eval.js";
import { registerApprovalCommand } from "./commands/approval.js";
import { registerDecisionsCommand } from "./commands/decisions.js";
import { registerCostCommand } from "./commands/cost.js";
import { registerPlatformCommand } from "./commands/platform.js";
import { registerCallsCommand, registerCallCommand } from "./commands/calls.js";
import { registerSourcesCommand } from "./commands/sources.js";
import { registerProposeCommand } from "./commands/propose.js";
import { registerPaylinkCommand } from "./commands/paylink.js";
import { registerSentimentCommand } from "./commands/sentiment.js";
import { registerEnrichCommand } from "./commands/enrich.js";
import { registerAuditCommand } from "./commands/audit.js";
import { registerShadowCommand } from "./commands/shadow.js";
import {
  registerAnswerCommand,
  registerDoneCommand,
  registerHoldCommand,
  registerLogCommand,
  registerManualCommand,
  registerMyTasksCommand,
  registerNeverCommand,
  registerSendNowCommand,
  registerSnoozeCommand,
} from "./commands/manual.js";
import { COMMAND_REGISTRY } from "./commands/registry.js";
import { registerApprovalHandlers } from "./handlers/approval-handler.js";
import { registerBookingHandlers } from "./handlers/booking-handler.js";
import { registerReviewButtonHandlers } from "./handlers/review-button-handler.js";
import { registerCsvUploadHandler } from "./handlers/lead-csv-upload-handler.js";
import { registerManualHandlers } from "./handlers/manual-handler.js";
import { registerEditMiddleware } from "./handlers/edit-middleware.js";

const log = createLogger("telegram");

let botInstance: Telegraf | null = null;

export function bot(): Telegraf {
  if (botInstance) return botInstance;

  const e = env();
  const tg = new Telegraf(e.TELEGRAM_BOT_TOKEN);

  // ── Markdown-resilient ctx.reply (must be the FIRST middleware) ──────────
  //
  // Every command replies with parse_mode:'Markdown' (legacy), where one
  // unpaired * _ ` or [ anywhere in the body 400s the ENTIRE message — the
  // operator sees nothing at all and the failure is only visible in the logs.
  //
  // OBSERVED: `/status` returned silence. The handler ran fine and built its
  // reply, then Telegram rejected it with "can't parse entities ... byte offset
  // 93" because founder-state.ts renders `_Source: ${escapeMarkdownLegacy(source)}_`
  // and every source value contains an underscore (telegram_activity,
  // manual_override, time_of_day). escapeMarkdownLegacy emits `\_`, but LEGACY
  // Markdown does not honour backslash escapes — that is a MarkdownV2 feature —
  // so the underscore still opened an italic run that never closed.
  //
  // Wrapping ctx.reply here fixes all 34 commands at one point instead of at
  // every call site, and it also covers values that only become malformed at
  // runtime (a lead's business name containing an underscore, an error string
  // with a stray backtick) which no amount of static review can catch.
  //
  // notify() carries the same fallback for the alert path; this is the command
  // path, which notify() never touches.
  tg.use(async (ctx, next) => {
    const original = ctx.reply.bind(ctx);
    ctx.reply = (async (text: string, extra?: Record<string, unknown>) => {
      try {
        return await original(text, extra as never);
      } catch (err) {
        if (!isMarkdownParseError(err)) throw err;
        log.warn(
          { err: (err as Error).message, preview: String(text).slice(0, 120) },
          'Telegram rejected a command reply as Markdown — resending as plain text. FIX THE SOURCE STRING.',
        );
        const { parse_mode: _dropped, ...rest } = (extra ?? {}) as Record<string, unknown>;
        return await original(stripMarkdown(String(text)), rest as never);
      }
    }) as typeof ctx.reply;
    return next();
  });

  // Whitelist middleware — ignore non-allowed chats
  if (e.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) {
    log.warn(
      "TELEGRAM_ALLOWED_CHAT_IDS empty — only per-brand configured operator chats will be accepted",
    );
  }

  tg.use(async (ctx, next) => {
    const chatId = String(ctx.chat?.id ?? "");
    // Reject non-DM chats before the ID check. In a group any member can
    // trigger commands or approval buttons; this bot is DM-only by design.
    if (ctx.chat?.type !== 'private') {
      log.warn(
        { chatId, chatType: ctx.chat?.type, from: ctx.from?.username },
        "Ignored update from non-private chat",
      );
      return;
    }
    // Resolve this per update rather than snapshotting at boot: registry/brand
    // overlay hot reloads can add a dedicated operator chat at runtime.
    if (!isAllowedOperatorChat(chatId)) {
      log.warn(
        { chatId, from: ctx.from?.username },
        "Ignored message from non-allowed chat",
      );
      return;
    }
    // Record activity for passive state computation
    founderState().recordTelegramActivity();
    await next();
  });

  // Edit-capture middleware — must register BEFORE commands so it can
  // intercept non-command text when an edit session is active.
  registerEditMiddleware(tg);

  // Commands
  registerStatusCommand(tg);
  registerHelpCommand(tg);
  registerPauseCommand(tg);
  registerDigestCommand(tg);
  registerDocsCommand(tg);
  registerCancelCommand(tg);
  registerDraftCommand(tg);
  registerParkedCommand(tg);
  registerKbCommand(tg);
  registerDiscoverCommand(tg);
  registerDiscoveryRankCommand(tg);
  registerStrategiesCommand(tg);
  registerOutreachCommand(tg);
  registerSendTimeCommand(tg);
  registerTracesCommand(tg);
  registerLeadCommand(tg);
  registerContactCommand(tg);
  registerScoreCommand(tg);
  registerBanditCommand(tg);
  registerEvalCommand(tg);
  registerApprovalCommand(tg);
  registerDecisionsCommand(tg);
  registerCostCommand(tg);
  registerPlatformCommand(tg);
  registerCallsCommand(tg);
  registerCallCommand(tg);
  registerSourcesCommand(tg);
  registerProposeCommand(tg);
  registerPaylinkCommand(tg);
  registerSentimentCommand(tg);
  registerEnrichCommand(tg);
  registerAuditCommand(tg);
  registerShadowCommand(tg);

  // Manual outreach — the operator's half of the loop (src/manual/).
  registerMyTasksCommand(tg);
  registerDoneCommand(tg);
  registerSnoozeCommand(tg);
  registerAnswerCommand(tg);
  registerLogCommand(tg);
  registerManualCommand(tg);
  // The escalation warning's three buttons, as commands (src/manual/escalation.ts).
  registerSendNowCommand(tg);
  registerHoldCommand(tg);
  registerNeverCommand(tg);

  // Inline button handlers (approval cards + review queue)
  registerApprovalHandlers(tg);
  registerBookingHandlers(tg);
  registerReviewButtonHandlers(tg);
  registerManualHandlers(tg);
  // Document upload handler for /lead import
  registerCsvUploadHandler(tg);

  tg.catch((err, ctx) => {
    log.error({ err, update: ctx.update }, "Telegram handler error");
  });

  botInstance = tg;
  return tg;
}

export async function startBot(): Promise<void> {
  const tg = bot();

  if (process.env.DISABLE_TELEGRAM_SEND === '1') {
    log.info('Telegram is switched off (DISABLE_TELEGRAM_SEND=1); the bot was not started');
    return;
  }

  // Register command autocomplete menu shown when user types '/' in chat.
  // Sourced from COMMAND_REGISTRY (registry.ts) — only entries with a
  // menuDescription appear in the menu (the curated subset); every other
  // registered command still works, just isn't autocompleted. Order follows
  // COMMAND_REGISTRY's order, which Telegram preserves in the menu.
  try {
    await tg.telegram.setMyCommands(
      COMMAND_REGISTRY.filter((c) => c.menuDescription).map((c) => ({
        command: c.command,
        description: c.menuDescription!,
      })),
    );
    log.info('Telegram command menu registered');
  } catch (err) {
    // Non-fatal — commands still work even if the menu fails to register.
    log.warn({ err: (err as Error).message }, 'setMyCommands failed (non-fatal)');
  }

  // Do NOT await tg.launch() — in long-polling mode it returns a Promise
  // that only resolves when polling STOPS. Awaiting blocks main() forever,
  // so workers + Express never start. Fire-and-forget; surface errors via .catch.
  tg.launch({ dropPendingUpdates: true }).catch((err) => {
    log.error({ err }, "Telegram bot launch failed");
  });

  log.info("Telegram bot launched");

  // Graceful shutdown
  process.once("SIGINT", () => tg.stop("SIGINT"));
  process.once("SIGTERM", () => tg.stop("SIGTERM"));
}

export async function notify(
  chatId: string,
  message: string,
  opts?: { silent?: boolean },
): Promise<boolean> {
  // Tests (and any caller that explicitly opts out) must not hit the live
  // Telegram API. The integration bootstrap sets DISABLE_TELEGRAM_SEND=1; this
  // does not affect local dev or production, where the flag is unset.
  if (process.env.DISABLE_TELEGRAM_SEND === '1') {
    log.debug({ chatId }, 'Telegram send disabled (DISABLE_TELEGRAM_SEND=1) — skipping');
    return false;
  }
  const tg = bot();
  try {
    await tg.telegram.sendMessage(chatId, message, {
      parse_mode: "Markdown",
      disable_notification: opts?.silent ?? false,
    });
    return true;
  } catch (err) {
    // Telegram legacy Markdown treats * _ ` [ as entity delimiters, so ONE
    // unpaired character anywhere in the body 400s the whole send. Observed in
    // production: both backup restore-drill alerts end "...auto-enter
    // shadow_mode." — a single unpaired underscore — so the agent armed
    // forced_shadow (halting ALL outbound dispatch) and the operator was never
    // told, because the only notification channel silently 400'd.
    //
    // Retry as PLAIN TEXT rather than dropping. A correct alert with ugly
    // formatting beats a perfectly formatted alert nobody receives — and this
    // is the one code path whose failure hides every other failure.
    // platform-monitor/alerts.ts had this fallback locally; it belongs here so
    // every caller of notify() is covered, not just that one module.
    if (isMarkdownParseError(err)) {
      log.warn(
        { chatId, err: (err as Error).message },
        'Telegram rejected the Markdown — retrying as plain text. FIX THE SOURCE STRING: an unpaired * _ ` or [ is in the message body.',
      );
      try {
        await tg.telegram.sendMessage(chatId, stripMarkdown(message), {
          disable_notification: opts?.silent ?? false,
        });
        return true;
      } catch (plainErr) {
        log.error({ err: plainErr, chatId }, 'Plain-text retry also failed');
        return false;
      }
    }
    log.error({ err, chatId }, "Failed to send Telegram notification");
    return false;
  }
}

/** True for Telegram's 400 on malformed entity markup — the only failure worth
 *  retrying unformatted. A 403 (blocked), 429 (rate limit) or network error
 *  would fail identically as plain text, so those still return false. */
function isMarkdownParseError(err: unknown): boolean {
  const msg = (err as { message?: string } | undefined)?.message ?? '';
  return /can't parse entities|can't find end of the entity/i.test(msg);
}

/** Remove legacy-Markdown delimiters so the text can never re-trigger a parse
 *  error. Mirrors platform-monitor/alerts.ts's existing replace. */
function stripMarkdown(s: string): string {
  return s.replace(/[*`_[\\]/g, '');
}

// ============================================================
// The ONE operator-notification routing seam.
//
// Every brand-scoped operator surface (sendToOperator + the approval card)
// resolves its destination chat through `operatorChatId(brand)` and labels itself
// with `brandTag(brand)`. That makes per-brand chat routing a SINGLE config change
// (set one overlay field) rather than a rewrite, and guarantees a uniform brand
// label everywhere. Display/route only — brand is already resolved upstream
//; nothing here re-derives or re-scopes it.
// ============================================================

/**
 * Resolve the operator chat for a brand — THE single chat-routing seam. Precedence:
 * per-brand override → shared `TELEGRAM_DEFAULT_CHAT_ID` → first allowed chat.
 * Default (no overlay field) returns the shared chat, i.e. identical to today.
 */
export function operatorChatId(brand: string): string | undefined {
  return operatorChatIdForBrand(brand);
}

/**
 * Route an operator notification for a brand through the ONE seam: resolve the
 * brand's chat (operatorChatId) and prepend the uniform `brandTag`, then hand off
 * to notify(). Returns notify()'s boolean (false when no chat is configured, the
 * send is disabled, or it fails) so callers with retry logic can react.
 */
export async function sendToOperator(
  brand: string,
  message: string,
  opts?: { silent?: boolean },
): Promise<boolean> {
  const chatId = operatorChatId(brand);
  if (!chatId) {
    log.warn({ brand }, "No operator chat configured — notification dropped");
    return false;
  }
  return notify(chatId, `${brandTag(brand)}\n${message}`, opts);
}

/**
 * Send an operator message carrying an inline keyboard.
 *
 * `notify()` deliberately takes no `reply_markup` — it is the plain-text alert
 * path used by dozens of callers. Actionable CARDS (the approval card, and now
 * agent questions) need buttons, and they send directly for the same reason the
 * approval card does: the whole point is that the operator acts on it from the
 * notification, so deferring it behind founder-state would defeat it.
 *
 * Mirrors notify()'s Markdown-failure fallback: one unpaired `_` in a business
 * name must not swallow the entire card. On a parse error we resend as plain
 * text, keeping the buttons — ugly formatting beats an undeliverable prompt.
 */
export async function sendOperatorCard(
  brand: string,
  message: string,
  keyboard: InlineKeyboardMarkup,
  opts?: { silent?: boolean },
): Promise<boolean> {
  if (process.env.DISABLE_TELEGRAM_SEND === '1') {
    log.debug({ brand }, 'Telegram send disabled (DISABLE_TELEGRAM_SEND=1) — operator card skipped');
    return false;
  }
  const chatId = operatorChatId(brand);
  if (!chatId) {
    log.warn({ brand }, 'No operator chat configured — card dropped');
    return false;
  }
  const text = `${brandTag(brand)}\n${message}`;
  try {
    await bot().telegram.sendMessage(chatId, text, {
      parse_mode: 'Markdown',
      reply_markup: keyboard,
      disable_notification: opts?.silent ?? false,
    });
    return true;
  } catch (err) {
    if (isMarkdownParseError(err)) {
      log.warn({ brand }, 'Operator card Markdown rejected — resending as plain text');
      try {
        await bot().telegram.sendMessage(chatId, text, {
          reply_markup: keyboard,
          disable_notification: opts?.silent ?? false,
        });
        return true;
      } catch (retryErr) {
        log.error({ brand, err: (retryErr as Error).message }, 'Operator card send failed');
        return false;
      }
    }
    log.error({ brand, err: (err as Error).message }, 'Operator card send failed');
    return false;
  }
}

// ── Critical operator alerts ──────────────────────────────
// For alerts where the Telegram message IS the recovery path (planner-failure
// escalation, shadow-mode manual-send card, dispatch-failed, backup failure,
// site-down): a single silently-swallowed notify() means the operator never
// learns something needs them. Retry with backoff, and when delivery still
// fails, log a loud grep-able marker instead of nothing.

const CRITICAL_ALERT_ATTEMPTS = 3;
const CRITICAL_ALERT_BACKOFF_MS = 500;

/** Test seam — inject a fake send fn to exercise the retry loop without
 *  Telegram. Pass null to restore. Never call in production code. */
let criticalSendFn: typeof sendToOperator = sendToOperator;
export function __setCriticalSendFnForTest(f: typeof sendToOperator | null): void {
  criticalSendFn = f ?? sendToOperator;
}

export async function sendToOperatorCritical(
  brand: string,
  message: string,
  opts?: { silent?: boolean },
): Promise<boolean> {
  // Fast, quiet no-op under the test/integration bootstrap — unless a test
  // injected its own send fn expressly to exercise the retry loop.
  if (process.env.DISABLE_TELEGRAM_SEND === '1' && criticalSendFn === sendToOperator) {
    log.debug({ brand }, 'Telegram send disabled (DISABLE_TELEGRAM_SEND=1) — critical alert skipped');
    return false;
  }
  for (let attempt = 1; attempt <= CRITICAL_ALERT_ATTEMPTS; attempt++) {
    if (await criticalSendFn(brand, message, opts)) return true;
    if (attempt < CRITICAL_ALERT_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, CRITICAL_ALERT_BACKOFF_MS * attempt));
    }
  }
  log.error(
    { brand, attempts: CRITICAL_ALERT_ATTEMPTS, preview: message.slice(0, 120) },
    '[ALERT DELIVERY FAILED] critical operator alert dropped after retries — check Telegram connectivity / operator chat config',
  );
  return false;
}

// ── Founder-state-aware deferral for NON-critical alerts ───
// A genuine critical (backup failure, site-down, planner-failure-wide) must
// interrupt Alex regardless of what he's doing — those call sendToOperatorCritical
// directly and NEVER go through here. This helper is for the narrower class of
// per-lead escalations (a touch's dispatch retries exhausted, a planner call
// failing for one inbound) where the lead isn't going anywhere in the next hour:
// holding them until Alex's configured deep_work window ends avoids interrupting
// focus time for something that can wait, while still delivering through the
// SAME retrying/loud-on-failure sendToOperatorCritical once it fires.

/**
 * Route a non-critical operator escalation through founder-state awareness:
 * delivered immediately unless Alex is currently inside a deep_work window (an
 * active manual `/status focus` override OR a configured `founder_state.
 * deep_work_windows` block — founderState().compute() unifies both under
 * `state.expires_at`), in which case delivery is deferred to the 'maintenance'
 * queue and flushed once the window ends. If enqueueing the deferral itself
 * fails, falls back to sending immediately rather than losing the alert.
 */
export async function notifyOperatorRespectingFounderState(
  brand: string,
  message: string,
  opts?: { silent?: boolean },
): Promise<{ delivered: boolean; deferred: boolean }> {
  const state = await founderState().compute();
  if (state.value === 'deep_work' && state.expires_at) {
    const delayMs = Math.max(0, new Date(state.expires_at).getTime() - Date.now());
    try {
      await enqueue(
        'maintenance',
        {
          kind: 'deferred_operator_alert',
          brand,
          message,
          ...(opts?.silent !== undefined ? { silent: opts.silent } : {}),
        },
        { delay_ms: delayMs },
      );
      log.info({ brand, delay_ms: delayMs }, 'Operator alert deferred — founder in deep_work window');
      return { delivered: false, deferred: true };
    } catch (err) {
      log.warn(
        { brand, err: (err as Error).message },
        'Failed to enqueue deferred operator alert — sending immediately instead',
      );
      // fall through to immediate send below
    }
  }
  const sent = await sendToOperatorCritical(brand, message, opts);
  return { delivered: sent, deferred: false };
}

/**
 * send a synthesized WhatsApp voice note to the operator as a Telegram
 * audio preview (played inline before its approval card), so they can hear the
 * exact clip they're approving. Uses sendAudio (accepts mp3/m4a/etc.; sendVoice
 * would demand ogg/opus). Best-effort and non-fatal: honors DISABLE_TELEGRAM_SEND
 * (tests / integration bootstrap), returns false rather than throwing when the
 * send is disabled, no chat is configured, or the Telegram API errors — a failed
 * preview must never block the approval card or the touch.
 */
export async function sendVoiceNotePreviewToOperator(
  brand: string,
  audio: Buffer,
  mimeType: string,
  caption?: string,
): Promise<boolean> {
  if (process.env.DISABLE_TELEGRAM_SEND === '1') {
    log.debug({ brand }, 'Telegram send disabled (DISABLE_TELEGRAM_SEND=1) — skipping voice-note preview');
    return false;
  }
  const chatId = operatorChatId(brand);
  if (!chatId) {
    log.warn({ brand }, 'No operator chat configured — voice-note preview dropped');
    return false;
  }
  try {
    await bot().telegram.sendAudio(
      chatId,
      { source: audio, filename: `voice-note.${mimeType.includes('ogg') ? 'ogg' : 'mp3'}` },
      caption ? { caption: `${brandTag(brand)}\n${caption}`, parse_mode: 'Markdown' } : {},
    );
    return true;
  } catch (err) {
    log.error({ err, brand }, 'Failed to send voice-note preview to operator');
    return false;
  }
}
