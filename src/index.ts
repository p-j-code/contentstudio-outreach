import express from 'express';
import { env, isDefaultChatIdOrphaned } from './utils/env.js';
import { createLogger } from './utils/logger.js';
import { connectMongo, disconnectMongo } from './db/mongo.js';
import { config, ConfigValidationError } from './config/loader.js';
import { loadRegistry, watchRegistry, RegistryValidationError } from './config/registry.js';
import { enforcePreflight } from './config/preflight.js';
import { startBot } from './telegram/bot.js';
import { startHealthMonitor, stopHealthMonitor } from './monitoring/health-checks.js';
import { startAllWorkers, stopAllWorkers } from './jobs/workers/index.js';
import { closeRedis } from './jobs/connection.js';
import { closeQueues } from './jobs/queue.js';
import {
  beginRuntimeShutdown,
  evaluateRuntimeReadiness,
  setRuntimeReady,
} from './monitoring/runtime-health.js';
import { loadKb, kbStats, precomputeKbEmbeddings } from './conversation/kb-matcher.js';
import { testInboundRouter } from './webhooks/test-inbound.js';
import { adminQueuesRouter } from './webhooks/admin-queues.js';
import { createResendEventsRouter } from './webhooks/resend-events.js';
import { createEmailInboundRouter } from './webhooks/email-inbound.js';
import { createEmailUnsubRouter } from './webhooks/email-unsub.js';
import { createWhatsAppWebhookRouter } from './webhooks/whatsapp.js';
import { createInstagramWebhookRouter } from './webhooks/instagram.js';
import { createVoiceWebhookRouter } from './webhooks/voice.js';
import { createSmsWebhookRouter } from './webhooks/sms.js';
import { createContentPostedRouter } from './webhooks/content-posted.js';
import { createRazorpayWebhookRouter } from './webhooks/razorpay.js';
import { createDocsViewWebhookRouter } from './webhooks/docs-view.js';
import { createDashboardRouter } from './dashboard/api.js';
import { createDashboardPageRouter } from './dashboard/page.js';
import { createOpsApiRouter } from './ops/api.js';
import { createOpsPageRouter } from './ops/page.js';
import { scheduleRecurringJobs, reconcileRepeatableJobs } from './jobs/scheduler.js';
import { syncAccountsFromYaml, graduateOverdueWarmingAccounts } from './engagement/account-selector.js';
import { alertOnVapiPromptDrift } from './conversation/voice-agent-prompt.js';

const log = createLogger('main');

async function main(): Promise<void> {
  const e = env();
  log.info({ env: e.NODE_ENV, port: e.PORT }, 'ContentStudio Outreach Agent starting');

  // Load config (validates YAML via zod, applies overlay for AGENT_ENV). A bad/
  // missing required file (base config, the active env's overlay/whitelist,
  // accounts/approval_matrix/calendar) throws a typed ConfigValidationError —
  // same throw/exit separation as the registry load below: loader.ts throws,
  // this is the only place that logs the offending file + process.exit(1)s.
  let cfg: ReturnType<typeof config>;
  try {
    cfg = config();
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      log.fatal(
        { file: err.file, layer: err.layer, issues: err.issues },
        `Config validation failed: ${err.message}. Fix the offending file and restart. Aborting.`,
      );
    } else {
      log.fatal({ err }, 'Config load failed. Aborting.');
    }
    process.exit(1);
  }

  // Loud startup banner — makes env mistakes immediately obvious
  log.info(
    {
      AGENT_ENV: e.AGENT_ENV,
      AI_PROVIDER_MODE: e.AI_PROVIDER_MODE,
      DRY_RUN: e.DRY_RUN,
      shadow_mode: cfg.agent.shadow_mode ?? false,
      whitelist_active: e.AGENT_ENV !== 'prod',
      daily_lead_cap: cfg.agent.volume.daily_lead_intake_cap,
      ai_cost_ceiling_inr: cfg.agent.ai.cost_ceiling_inr_per_day,
    },
    '🛡️  Active runtime profile'
  );

  // Sanity guard — refuse to start in 'prod' mode without explicit confirmation
  if (e.AGENT_ENV === 'prod' && process.env.I_KNOW_THIS_IS_PROD !== 'yes') {
    log.error('AGENT_ENV=prod requires I_KNOW_THIS_IS_PROD=yes to start. Aborting.');
    process.exit(1);
  }

  // TELEGRAM_DEFAULT_CHAT_ID orphan check — non-fatal (this is a
  // misconfiguration, not a compliance gate): alerts routed to the default
  // chat still go out even when it's missing from TELEGRAM_ALLOWED_CHAT_IDS,
  // but the operator's replies/approval taps from that chat get silently
  // dropped by bot.ts's whitelist middleware. Warn loudly at boot so this is
  // caught before it looks like a stuck/ignored alert.
  if (isDefaultChatIdOrphaned(e)) {
    log.warn(
      { default: e.TELEGRAM_DEFAULT_CHAT_ID, allowed: e.TELEGRAM_ALLOWED_CHAT_IDS },
      'TELEGRAM_DEFAULT_CHAT_ID is not present in TELEGRAM_ALLOWED_CHAT_IDS — alerts will still send there, but replies/taps from that chat will be silently rejected. Add it to TELEGRAM_ALLOWED_CHAT_IDS.',
    );
  }

  // Canary/prod fail-fast: required secrets + banned debug flags.
  if (['canary', 'prod'].includes(e.AGENT_ENV)) {
    if (!process.env.RESEND_API_KEY) {
      log.fatal({ AGENT_ENV: e.AGENT_ENV }, 'RESEND_API_KEY is required in canary/prod. Set it in .env or the environment. Aborting.');
      process.exit(1);
    }
    if (!process.env.EMAIL_INBOUND_SECRET) {
      // Also enforced by env.ts superRefine for all non-local envs.
      log.fatal({ AGENT_ENV: e.AGENT_ENV }, 'EMAIL_INBOUND_SECRET is required in canary/prod. Set it in .env or the environment. Aborting.');
      process.exit(1);
    }
    // UNSUBSCRIBE_SECRET required in canary/prod — signs the /unsub token; without
    // it the unsubscribe route either rejects all clicks or accepts forged tokens.
    // Also enforced by env.ts superRefine for all non-local envs (staging/beta too) —
    // this canary/prod check is a redundant second gate, kept for parity with the
    // EMAIL_INBOUND_SECRET/RESEND_WEBHOOK_SECRET checks below.
    if (!process.env.UNSUBSCRIBE_SECRET) {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'UNSUBSCRIBE_SECRET is required in canary/prod. Set it in .env or the environment. Aborting.',
      );
      process.exit(1);
    }
    // RESEND_WEBHOOK_SECRET required in canary/prod — Svix signature verification
    // in resend-events.ts depends on it; without it bounce/complaint events are
    // accepted unauthenticated (or no-op'd, depending on the route's fallback).
    // Also enforced by env.ts superRefine for all non-local envs.
    if (!process.env.RESEND_WEBHOOK_SECRET) {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'RESEND_WEBHOOK_SECRET is required in canary/prod. Set it in .env or the environment. Aborting.',
      );
      process.exit(1);
    }
    // GOOGLE_PLACES_API_KEY required in canary/prod — gmaps is the primary discovery
    // source; an absent key yields silent missing_api_key failures per run rather
    // than a clear startup error.
    if (!process.env.GOOGLE_PLACES_API_KEY) {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'GOOGLE_PLACES_API_KEY is required in canary/prod. Set it in .env or the environment. Aborting.',
      );
      process.exit(1);
    }
    // DISABLE_QUEUE must NOT be set in canary/prod — it silently no-ops every
    // enqueue, making leads disappear without a trace. `=== '1'` matches the
    // EXACT truthiness rule every consumption site honors (queue.ts,
    // jobs/workers/index.ts) — this boot guard previously used a bare
    // truthy check, so e.g. `DISABLE_QUEUE=true` aborted boot here but did NOT
    // actually disable the queue where it's read, a split-brain that could
    // leave the queue silently enabled in local/staging while looking "set".
    if (process.env.DISABLE_QUEUE === '1') {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'DISABLE_QUEUE must not be set in canary/prod — it silently drops all enqueues. Unset it before starting. Aborting.',
      );
      process.exit(1);
    }
    // DISABLE_TELEGRAM_SEND must NOT be set in canary/prod — it silently drops
    // all operator alerts, including cost ceiling and approval notifications.
    // `=== '1'` matches the exact rule bot.ts's consumption sites honor.
    if (process.env.DISABLE_TELEGRAM_SEND === '1') {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'DISABLE_TELEGRAM_SEND must not be set in canary/prod — it drops all Telegram alerts. Unset it before starting. Aborting.',
      );
      process.exit(1);
    }
    // TELEGRAM_ALLOWED_CHAT_IDS must be non-empty in canary/prod — an empty
    // allowlist now makes the bot reject all chats, which would silence every
    // operator alert and make approval/review callbacks unreachable.
    if (e.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) {
      log.fatal(
        { AGENT_ENV: e.AGENT_ENV },
        'TELEGRAM_ALLOWED_CHAT_IDS is required in canary/prod. Set it to a comma-separated list of allowed chat IDs. Aborting.',
      );
      process.exit(1);
    }
  }

  // IG/WA app secrets — required in non-local envs when the channel is live.
  // Without the secret the webhook handler 200-drops all events (intentional
  // fail-safe), but that means missed inbound messages in staging/beta.
  // Both channels are currently disabled in agent.yaml — this block is a no-op
  // until the channel is turned on.
  if (e.AGENT_ENV !== 'local') {
    if (cfg.agent.outreach?.instagram?.enabled) {
      if (!process.env.INSTAGRAM_APP_SECRET) {
        log.fatal(
          { AGENT_ENV: e.AGENT_ENV },
          'INSTAGRAM_APP_SECRET is required when instagram channel is enabled. Set it in .env or the environment. Aborting.',
        );
        process.exit(1);
      }
    }
    if (cfg.agent.outreach?.whatsapp?.enabled) {
      if (!process.env.WHATSAPP_APP_SECRET) {
        log.fatal(
          { AGENT_ENV: e.AGENT_ENV },
          'WHATSAPP_APP_SECRET is required when whatsapp channel is enabled. Set it in .env or the environment. Aborting.',
        );
        process.exit(1);
      }
    }
    // Voice channel (Exotel + Vapi) — required-when-enabled gate.
    // No-op today: outreach.voice.enabled is false everywhere (config/agent.yaml)
    // and only flips true once the compliance gates land. Mirrors the
    // WhatsApp/Instagram blocks above: real dialing must fail LOUD at boot if any
    // credential is missing, rather than silently no-op'ing a dial later. Lists
    // every missing var in ONE fatal (not one exit per field).
    if (cfg.agent.outreach?.voice?.enabled) {
      const requiredVoiceEnv = [
        'VOICE_TELEPHONY_PROVIDER',
        'VOICE_TELEPHONY_API_KEY',
        'VOICE_TELEPHONY_API_SECRET',
        'VOICE_TELEPHONY_CALLER_ID',
        'VOICE_TELEPHONY_ACCOUNT_SID',
        'VOICE_TELEPHONY_WEBHOOK_BASE_URL',
        'VOICE_TELEPHONY_WEBHOOK_SECRET',
        'VOICE_AGENT_PROVIDER',
        'VOICE_AGENT_API_KEY',
        'VOICE_AGENT_PHONE_NUMBER',
        'VOICE_AGENT_ASSISTANT_ID',
        'VOICE_AGENT_WEBHOOK_SECRET',
      ];
      const missingVoiceEnv = requiredVoiceEnv.filter((k) => !process.env[k]);
      if (missingVoiceEnv.length > 0) {
        log.fatal(
          { AGENT_ENV: e.AGENT_ENV, missing: missingVoiceEnv },
          `Voice channel is enabled but required env vars are missing: ${missingVoiceEnv.join(', ')}. Set them in .env or the environment. Aborting.`,
        );
        process.exit(1);
      }
    }
  }

  // Silent-degradation preflight (src/config/preflight.ts). The guards above all
  // cover MISSING SECRETS — loud, obvious, one var each. This covers the other
  // class: settings that boot green, pass /health, and then quietly do nothing or
  // the wrong thing (mock AI poisoning real leads, a placeholder GPG recipient
  // that halts every send two weeks later, placeholder calendar ids that make
  // demo booking impossible, discovery keys whose absence yields zero leads
  // forever). It reports EVERY issue in one pass — go-live should not be a
  // five-boot game of whack-a-mole — then exits if any is fatal.
  //
  // Placed here deliberately: after the secret guards (a missing secret is the
  // simpler, more urgent error and should surface first) and before any queue,
  // worker or bot starts.
  enforcePreflight();

  // Vapi assistant prompt drift-check — fire-and-forget, never
  // blocks/delays boot: no-ops cleanly when Vapi creds are absent (the shipped
  // default everywhere today), and only ALERTS (never mutates the live
  // assistant) on a confirmed mismatch. See voice-agent-prompt.ts's
  // alertOnVapiPromptDrift for the full discipline.
  void alertOnVapiPromptDrift().catch((err) =>
    log.warn({ err: (err as Error).message }, 'alertOnVapiPromptDrift threw — non-fatal'),
  );

  // Load the shared brand/account registry. This is a SECOND,
  // external mount (REGISTRY_DIR) distinct from the bundled config/. It runs
  // PRE-MONGO and pre-bot because it gates brand routing — a malformed registry
  // must crash the boot LOUDLY here rather than silently degrade to `undefined`
  // later. THROW/EXIT SEPARATION: registry.ts throws a typed
  // RegistryValidationError; this boot wrapper logs the offending file + path and
  // is the ONLY place that process.exit(1)s. Absent/empty REGISTRY_DIR ⇒ empty
  // registry ⇒ single-brand boot unchanged.
  try {
    const reg = loadRegistry();
    log.info({ brands: reg.brands.length, accounts: reg.accounts.length }, 'Registry loaded');
  } catch (err) {
    if (err instanceof RegistryValidationError) {
      log.fatal(
        { file: err.file, issues: err.issues },
        `Registry validation failed: ${err.message}. Fix the offending file and restart. Aborting.`,
      );
    } else {
      log.fatal({ err }, 'Registry load failed. Aborting.');
    }
    process.exit(1);
  }

  // Watch config files for hot-reload
  cfg.watch();
  // Watch the shared registry too — a malformed hot edit keeps the previous valid
  // registry (NON-fatal), mirroring config's keep-previous reload (unlike the boot
  // load above, which is fail-loud).
  watchRegistry();

  // Connect Mongo
  await connectMongo();

  // Sync accounts from accounts.yaml → Mongo (preserves runtime state on existing records)
  const accountSync = await syncAccountsFromYaml();
  log.info(accountSync, 'Accounts synced');

  // Graduate any accounts that have aged out of warming_up status
  const grad = await graduateOverdueWarmingAccounts();
  if (grad.graduated.length > 0) {
    log.info({ graduated: grad.graduated }, 'Accounts graduated from warming → active');
  }

  // Load KB intents from YAML files
  loadKb();
  log.info(kbStats(), 'KB ready');

  // Hydrate the approval-override cache so resolveApprovalMode sees
  // any auto-flipped stages immediately. Best-effort.
  const { refreshOverrideCache } = await import('./conversation/approval-overrides.js');
  await refreshOverrideCache();

  // Pre-compute trigger embeddings for semantic KB matching (Layer 3 of orchestrator).
  // Fire-and-forget — semantic match is skipped until this completes, falling back to planner.
  // Cost is trivial: ~$0.001 for the whole KB at OpenAI prices; ₹0 in mock mode.
  // kb.semantic_match.precompute_on_startup — absent/true preserves the
  // prior unconditional-precompute behavior; explicit false skips it (semantic
  // match then only warms lazily via /kb reload or the Telegram command).
  if (cfg.agent.kb.semantic_match?.precompute_on_startup !== false) {
    precomputeKbEmbeddings().catch((err) => {
      log.warn({ err: err.message }, 'KB embedding precompute failed — semantic match disabled');
    });
  } else {
    log.info('kb.semantic_match.precompute_on_startup=false — skipping startup embedding precompute');
  }

  // Pull product-docs on boot when configured. Fire-and-forget —
  // mirrors the KB embedding precompute above: a stale/failed pull never
  // blocks server startup, and syncDocs() itself alerts the operator on
  // failure (sendToOperatorCritical after consecutive_failures crosses
  // threshold).
  if (cfg.agent.external_docs?.product_docs?.enabled && cfg.agent.external_docs.product_docs.auto_pull_on_startup) {
    const { syncDocs } = await import('./jobs/workers/docs-sync.js');
    syncDocs({ trigger: 'startup', notify_on_success: false }).catch((err) => {
      log.warn({ err: (err as Error).message }, 'Startup product-docs sync failed');
    });
  } else {
    log.info('external_docs.product_docs.auto_pull_on_startup=false (or source disabled) — skipping startup docs sync');
  }

  // Start Telegram bot
  await startBot();

  // Start BullMQ workers
  startAllWorkers();

  // Boot-time repeatable-job reconciliation — clears every
  // stale repeatable BEFORE re-registering, so a renamed/removed cron or a
  // frozen allocator payload never survives a restart. Must run before
  // scheduleRecurringJobs() below. Skipped automatically in AGENT_ENV=local.
  await reconcileRepeatableJobs();

  // Register recurring jobs (nightly backup, weekly restore drill).
  // Skipped automatically in AGENT_ENV=local.
  await scheduleRecurringJobs();

  // Start health monitor
  startHealthMonitor();

  // Express server for webhooks (WhatsApp, docs portal, etc.)
  const app = express();
  // `verify` callback stashes the raw body on the request — needed for
  // HMAC-SHA256 signature verification (WhatsApp webhook). Without this,
  // express.json() consumes the stream and the signature can't be recomputed.
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // `/health` is an existing cross-repo seam polled by the social poster. Preserve its
  // `{ok, ts}` fields while making `ok` and the HTTP status truthful. `/ready`
  // is the explicit orchestration alias; `/live` only proves this process can
  // answer HTTP and is intentionally independent of Mongo/Redis.
  const readinessHandler = (_req: express.Request, res: express.Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    void evaluateRuntimeReadiness()
      .then((report) => res.status(report.ok ? 200 : 503).json(report))
      .catch((err: Error) => {
        log.error({ err: err.message }, 'Runtime readiness probe threw');
        res.status(503).json({ ok: false, status: 'not_ready', ts: new Date().toISOString() });
      });
  };
  app.get('/health', readinessHandler);
  app.get('/ready', readinessHandler);
  app.get('/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, status: 'live', ts: new Date().toISOString() });
  });

  // Shared contract (docs/integration.md): the social poster's hub-bot polls this route via
  // OUTREACH_BASE_URL as its only control surface. Mounted outside prod; canary
  // additionally requires the x-contentstudio-admin-token shared secret (see
  // webhooks/admin-queues.ts) — local/staging/beta stay open, unchanged.
  if (e.AGENT_ENV !== 'prod') {
    app.use('/admin/queues', adminQueuesRouter());
    log.info(
      { canaryAuthGated: e.AGENT_ENV === 'canary' },
      'Admin queue stats endpoint mounted at GET /admin/queues (non-prod only)',
    );
  }

  // Test inbound webhook — disabled in prod by the router itself.
  // Outside local/staging (beta/canary) this simulate-inbound endpoint is
  // only MOUNTED when TEST_INBOUND_SECRET is configured — an unconfigured
  // secret means the route is absent (404), not silently open. local/staging
  // behavior is unchanged (always mounted, no secret required).
  const localOrStaging = e.AGENT_ENV === 'local' || e.AGENT_ENV === 'staging';
  if (e.AGENT_ENV !== 'prod' && (localOrStaging || e.TEST_INBOUND_SECRET)) {
    app.use('/webhook/test-inbound', testInboundRouter());
    log.info(
      { secretGated: !localOrStaging },
      'Test inbound webhook mounted at POST /webhook/test-inbound (non-prod only)',
    );
  } else if (e.AGENT_ENV !== 'prod') {
    log.info('Test inbound webhook NOT mounted — TEST_INBOUND_SECRET not configured outside local/staging');
  }

  // Email channel webhooks (Resend delivery events + Google Workspace inbound routing)
  app.use('/webhook/resend-events', createResendEventsRouter());
  app.use('/webhook/email-inbound', createEmailInboundRouter());
  log.info('Email webhooks mounted: POST /webhook/resend-events, POST /webhook/email-inbound');

  // Unsubscribe handler — linked from every outbound email footer
  app.use('/unsub', createEmailUnsubRouter());
  log.info('Email unsubscribe handler mounted: GET (confirm) + POST (mutate) /unsub');

  // WhatsApp Cloud API webhook — GET handshake + POST events (HMAC-verified).
  app.use('/webhook/whatsapp', createWhatsAppWebhookRouter());
  log.info('WhatsApp webhook mounted: GET+POST /webhook/whatsapp');

  // Instagram Graph API webhook — GET handshake + POST events (HMAC-verified).
  // Different payload shape from WA (entry[].messaging[] not entry[].changes[].value).
  // The webhook persists IGSID on first inbound — the only identifier the
  // Graph API accepts for outbound DMs. Without an inbound first, sends fail.
  app.use('/webhook/instagram', createInstagramWebhookRouter());
  log.info('Instagram webhook mounted: GET+POST /webhook/instagram');

  // Voice call webhooks — Exotel status callback (form-urlencoded,
  // ?secret-gated) + Vapi call/transcript events (JSON, x-vapi-secret-gated).
  // Both always return 200 and update the matching CallLog row synchronously.
  // Inert until real dialing is configured (unset env vars keep send() on mock).
  app.use('/webhook/voice', createVoiceWebhookRouter());
  log.info('Voice webhooks mounted: POST /webhook/voice/exotel-status, POST /webhook/voice/vapi-events');

  // SMS delivery-receipt webhook — Exotel DLR callback
  // (form-urlencoded, ?secret-gated with the SAME shared secret as voice since
  // SMS rides the same Exotel account). Always returns 200; writes delivery
  // status + real cost onto the matching outbound Message row synchronously
  // (outreach_metadata.sms_delivery, mirroring WhatsApp's wa_delivery). Inert
  // until real SMS sending is configured — mock sends never emit a real Sid.
  app.use('/webhook/sms', createSmsWebhookRouter());
  log.info('SMS webhook mounted: POST /webhook/sms/exotel-status');

  // Social poster content-posted webhook (O4 attribution-bridge ingest) — POST events,
  // HMAC-SHA256 verified off the SAME global express.json({verify}) raw-body
  // capture mounted above (no second body capture). Mounted in all envs
  // (a real inbound contract, like whatsapp/instagram); fail-closed at the router
  // when CONTENT_POSTED_WEBHOOK_SECRET is unset.
  app.use('/webhook/content-posted', createContentPostedRouter());
  log.info('content-posted webhook mounted: POST /webhook/content-posted');

  // Razorpay webhook — POST paid events (payment_link.paid /
  // payment.captured), HMAC-SHA256 verified off the SAME global express.json({verify})
  // raw-body capture (no second body capture). Idempotently advances the lead to
  // 'won' + records revenue via the advanceLeadToWon CAS. Mounted in all envs (a
  // real inbound money contract); fail-closed 200-drop when RAZORPAY_WEBHOOK_SECRET
  // is unset. Inert until Razorpay keys/secret are provisioned (canary/prod).
  app.use('/webhook/razorpay', createRazorpayWebhookRouter());
  log.info('Razorpay webhook mounted: POST /webhook/razorpay');

  // Read-only visibility dashboard API. Mongo-only, zero AI
  // calls, gated by an HttpOnly session cookie or auth header (fail-closed —
  // see dashboard/api.ts). Mounted in every env; auth protects it, not env gating.
  app.use('/api/dashboard', createDashboardRouter());
  log.info('Dashboard API mounted: GET /api/dashboard/* (requires dashboard session/header)');

  // Read-only visibility dashboard HTML page. Self-contained
  // (inline CSS/JS, no framework); fetches the /api/dashboard/* endpoints above.
  // A legacy ?token bootstrap is exchanged once for a clean-URL HttpOnly session.
  app.use('/dashboard', createDashboardPageRouter());
  log.info('Dashboard page mounted: GET /dashboard (requires dashboard session/header)');

  // Ops console — the operator's WRITE surface: approval queue, per-lead
  // conversation threads with complete email chains, and edit-and-send. Shares
  // the dashboard's fail-closed auth and brand allowlist; mutations additionally
  // require a non-simple header + same-origin (see ops/api.ts) because the
  // session cookie is attached automatically by the browser.
  //
  // Every send it initiates goes through dispatchApprovedDraft → executeDispatch
  // → guardSend, the same spine as a Telegram approval. Telegram is unchanged
  // and remains fully functional; the two are peer surfaces over one pipeline.
  app.use('/api/ops', createOpsApiRouter());
  log.info('Ops API mounted: /api/ops/* (requires dashboard session/header)');

  app.use('/ops', createOpsPageRouter());
  log.info('Ops console mounted: GET /ops (requires dashboard session/header)');

  // Docs-portal engagement webhook — POST engagement
  // events, HMAC-SHA256 verified off the SAME global express.json({verify})
  // raw-body capture (no second body capture). Mounted in all envs (a real
  // inbound contract, like whatsapp/instagram/content-posted); fail-closed
  // 200-drop when DOCS_PORTAL_WEBHOOK_SECRET is unset. Inert until the docs
  // portal is provisioned to send it.
  app.use('/webhook/docs-view', createDocsViewWebhookRouter());
  log.info('Docs-portal webhook mounted: POST /webhook/docs-view');

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const listening = app.listen(e.PORT, () => {
      listening.off('error', reject);
      log.info({ port: e.PORT }, 'HTTP server listening');
      resolve(listening);
    });
    listening.once('error', reject);
  });
  setRuntimeReady(true);

  // Graceful shutdown
  let shutdownStarted = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    beginRuntimeShutdown();
    log.info({ signal }, 'Shutting down');
    stopHealthMonitor();
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await stopAllWorkers();
      // Producer Queue instances own resources separate from Worker instances;
      // close them before quitting the shared ioredis connection.
      await closeQueues();
      await disconnectMongo();
      await closeRedis();
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'Graceful shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  log.info('ContentStudio Outreach Agent ready ✓');
}

main().catch((err) => {
  log.error({ err }, 'Fatal error during startup');
  process.exit(1);
});
