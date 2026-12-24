import 'dotenv/config';
import { z } from 'zod';

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),

  // Logical environment within the agent — selects overlay + whitelist
  AGENT_ENV: z.enum(['local', 'staging', 'beta', 'canary', 'prod']).default('local'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  PORT: z.coerce.number().default(4500),

  // REGISTRY_DIR — a SECOND, external mount (distinct from the bundled config/)
  // holding the shared cross-repo brand/account registry.
  // OPTIONAL so a bare/local single-brand env still boots; fail-loud on bad
  // *content* is enforced at the loader (registry.ts), not by env validation.
  // Absent / non-existent / empty ⇒ empty registry (single-brand unchanged).
  REGISTRY_DIR: z.string().optional(),

  MONGODB_URI: z.string().min(1),
  MONGODB_DB_NAME: z.string().default('contentstudio_outreach'),

  REDIS_URL: z.string().min(1),
  REDIS_KEY_PREFIX: z.string().default('contentstudio:agent:'),

  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_ALLOWED_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    ),
  TELEGRAM_DEFAULT_CHAT_ID: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_DEFAULT_MODEL: z.string().default('claude-sonnet-4-5-20250929'),
  ANTHROPIC_CLASSIFIER_MODEL: z.string().default('claude-haiku-4-5-20251001'),
  GOOGLE_AI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),
  OPENAI_API_KEY: z.string().optional(),

  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().optional(),
  WHATSAPP_OFFICIAL_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_EXTRA_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  WHATSAPP_APP_SECRET: z.string().optional(),

  RESEND_API_KEY: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  // Sample addresses. Set both to a domain you have verified with Resend.
  EMAIL_FROM_COLD: z.string().email().default('hello@outreach.acme-mail.example'),
  EMAIL_FROM_WARM: z.string().email().default('founder@outreach.acme-mail.example'),
  UNSUBSCRIBE_SECRET: z.string().optional(),
  EMAIL_INBOUND_SECRET: z.string().optional(),

  // Google Places (New) API — gmaps discovery provider. Required in canary/prod.
  GOOGLE_PLACES_API_KEY: z.string().optional(),

  // Opt-in: allow .csv uploads to trigger /lead import even without a caption.
  // Default behavior requires the caption "/lead import" — safer.
  ENABLE_BARE_CSV_UPLOADS: z.string().optional(),

  IG_BRAND_ACCESS_TOKEN: z.string().optional(),
  IG_BRAND_ACCOUNT_ID: z.string().optional(),
  IG_FOUNDER_ACCESS_TOKEN: z.string().optional(),
  IG_FOUNDER_ACCOUNT_ID: z.string().optional(),
  IG_SPECIALIST_ACCESS_TOKEN: z.string().optional(),
  IG_SPECIALIST_ACCOUNT_ID: z.string().optional(),
  // Instagram Graph API webhook receiver (mirrors WHATSAPP_* equivalents).
  // VERIFY_TOKEN is echoed during Meta's GET handshake; APP_SECRET signs POSTs.
  // Without APP_SECRET set, the webhook refuses to process POSTs entirely —
  // defense against an attacker who guesses the URL.
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  INSTAGRAM_APP_SECRET: z.string().optional(),

  // Social poster "content-posted" webhook (O4 attribution-bridge ingest). HMAC-SHA256
  // signs POSTs off the raw body; without it the content-posted router refuses to
  // process (fail-closed 200-drop + canary/prod alert — enforced AT THE ROUTER,
  // not here, so a bare/local env still boots). Optional — mirror WHATSAPP_APP_SECRET.
  // PROVISIONAL: the signing convention may change when the cross-repo
  // contract freezes.
  CONTENT_POSTED_WEBHOOK_SECRET: z.string().optional(),

  GOOGLE_CALENDAR_CLIENT_ID: z.string().optional(),
  GOOGLE_CALENDAR_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CALENDAR_REFRESH_TOKEN: z.string().optional(),

  // Voice channel — India-native telephony (Exotel/Ozonetel default)
  // + a voice-agent orchestrator (Vapi/Bland/Retell or self-hosted STT->LLM->TTS).
  // All optional — absence (or AI_PROVIDER_MODE=mock) keeps VoiceAdapter.send() on
  // the deterministic mock branch; no superRefine requirement yet.
  // wires the real dial and is expected to add the canary/prod fail-loud gate once
  // real dialing needs one (mirrors the WHATSAPP_* rollout precedent).
  VOICE_TELEPHONY_PROVIDER: z.string().optional(),
  VOICE_TELEPHONY_API_KEY: z.string().optional(),
  VOICE_TELEPHONY_API_SECRET: z.string().optional(),
  VOICE_TELEPHONY_CALLER_ID: z.string().optional(),
  VOICE_AGENT_PROVIDER: z.string().optional(),
  VOICE_AGENT_API_KEY: z.string().optional(),

  // Real-dial telephony + voice-agent wiring. All
  // optional; the required-when-enabled gate lives in src/index.ts (fires only
  // once `outreach.voice.enabled:true`), NOT a blanket superRefine here — voice
  // is disabled everywhere today, so referencing these must never break boot.
  // VOICE_TELEPHONY_SUBDOMAIN defaults to Exotel's api.exotel.com host.
  VOICE_TELEPHONY_ACCOUNT_SID: z.string().optional(),
  VOICE_TELEPHONY_SUBDOMAIN: z.string().default('api.exotel.com'),
  VOICE_TELEPHONY_WEBHOOK_BASE_URL: z.string().optional(),
  VOICE_TELEPHONY_WEBHOOK_SECRET: z.string().optional(),
  VOICE_AGENT_PHONE_NUMBER: z.string().optional(),
  VOICE_AGENT_ASSISTANT_ID: z.string().optional(),
  VOICE_AGENT_WEBHOOK_SECRET: z.string().optional(),

  // Shared token gating GET /api/dashboard/* (the read-only visibility
  // dashboard). Optional/fail-closed: unset means every dashboard request is
  // rejected with 401 (see src/dashboard/api.ts), never silently open.
  DASHBOARD_TOKEN: z.string().optional(),

  DOCS_PORTAL_BASE_URL: z.string().default('https://docs.acme.example'),
  DOCS_PORTAL_WEBHOOK_SECRET: z.string().optional(),

  PRODUCT_API_BASE_URL: z.string().optional(),
  PRODUCT_API_KEY: z.string().optional(),

  // --- Local testing flags ---
  // 'mock' (the default) uses canned responses instead of real AI calls. Set
  // 'live' to call a provider.
  AI_PROVIDER_MODE: z.enum(['live', 'mock']).default('mock'),
  // When true (the default), channel adapters log "would send" and send nothing.
  // Only the exact text 'false' turns it off.
  DRY_RUN: z
    .string()
    .default('true')
    .transform((v) => v.trim().toLowerCase() !== 'false'),
  // Opt in to the manual-outreach sweep under AGENT_ENV=local, and ONLY that
  // sweep. `local` deliberately registers no crons (see scheduleRecurringJobs),
  // which is right for backups and paid discovery runs but leaves the manual
  // layer inert: due tasks never remind, expired takeovers never hand back, and
  // agent-owned tasks never run — so a follow-up you schedule on a MacBook is a
  // note to yourself, not a reminder. This flag is deliberately narrow: it does
  // NOT lift the local guard for anything that spends money or sends mail.
  ENABLE_LOCAL_MANUAL_SWEEP: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true'),

  // Real TTS provider (ElevenLabs) for WhatsApp voice notes. Optional —
  // absence makes voice-note synthesis unavailable with a clear skip reason
  // (never a throw); AI_PROVIDER_MODE=mock never needs it at all. See
  // src/conversation/voice-note-generator.ts.
  TTS_API_KEY: z.string().optional(),

  // SMS channel (Exotel, DLT-registered). Reuses
  // VOICE_TELEPHONY_API_KEY/API_SECRET/ACCOUNT_SID/SUBDOMAIN (the SAME Exotel
  // account voice dials through) rather than duplicating credentials — only the
  // DLT compliance ids are new. All optional, mirrors the VOICE_TELEPHONY_*
  // pattern: absence (or AI_PROVIDER_MODE=mock) keeps SmsAdapter.send() on the
  // deterministic mock branch, never required to compile or unit-test.
  SMS_DLT_SENDER_ID: z.string().optional(),
  SMS_DLT_TEMPLATE_ID: z.string().optional(),
  SMS_DLT_ENTITY_ID: z.string().optional(),

  // Razorpay Payment Links API — mirrors the VOICE_TELEPHONY_*
  // pattern exactly: all optional, no superRefine requirement yet. Absence (or
  // AI_PROVIDER_MODE=mock) keeps createPaymentLink() on the deterministic mock
  // branch — never required to compile or unit-test. RAZORPAY_WEBHOOK_SECRET is
  // scaffolded now for a future phase's payment-webhook receiver (won
  // reconciliation) — unused by this phase's code.
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),

  // Test-only escape hatches — MUST NOT be set in canary/prod. The startup
  // guard in index.ts asserts these are absent in those envs.
  DISABLE_QUEUE: z.string().optional(),
  DISABLE_TELEGRAM_SEND: z.string().optional(),

  // shared secret gating POST /webhook/test-inbound outside
  // local/staging. Optional/fail-closed — absent in beta/canary/prod means the
  // route is not even mounted (src/index.ts); local/staging behavior (open,
  // no secret required) is unchanged either way. When set, the router requires
  // an exact `x-test-inbound-secret` header match (timingSafeEqual).
  TEST_INBOUND_SECRET: z.string().optional(),

  // shared secret gating GET /admin/queues in AGENT_ENV=canary — the
  // route stays open (no auth) in local/staging/beta as before, but canary is a
  // real-leads env that the social poster's hub-bot polls over the network, so it needs the
  // same fail-closed shared-secret gate as TEST_INBOUND_SECRET above. Checked
  // against an exact `x-contentstudio-admin-token` header match (timingSafeEqual) in
  // src/webhooks/admin-queues.ts. Unset in canary means every request is
  // refused (401), not silently open. See docs/integration.md.
  ADMIN_QUEUES_SECRET: z.string().optional(),
}).superRefine((data, ctx) => {
  // EMAIL_INBOUND_SECRET: required in all non-local envs — without it, inbound
  // email replies are silently 200-dropped in staging/beta (compliance gap).
  if (data.AGENT_ENV !== 'local' && !data.EMAIL_INBOUND_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `EMAIL_INBOUND_SECRET is required in ${data.AGENT_ENV}. Set it in .env or the environment.`,
      path: ['EMAIL_INBOUND_SECRET'],
    });
  }
  // UNSUBSCRIBE_SECRET: required in all non-local envs — without it,
  // generateUnsubscribeToken() falls back to the hardcoded 'dev-secret',
  // making unsub tokens forgeable for any guessable leadId in staging/beta
  // (which ARE real-send envs for email, not just canary/prod).
  if (data.AGENT_ENV !== 'local' && !data.UNSUBSCRIBE_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `UNSUBSCRIBE_SECRET is required in ${data.AGENT_ENV}. Set it in .env or the environment.`,
      path: ['UNSUBSCRIBE_SECRET'],
    });
  }
  // RESEND_WEBHOOK_SECRET: required in all non-local envs — without it, Resend
  // bounce/complaint events are silently dropped, leads are not suppressed.
  if (data.AGENT_ENV !== 'local' && !data.RESEND_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `RESEND_WEBHOOK_SECRET is required in ${data.AGENT_ENV}. Set it in .env or the environment.`,
      path: ['RESEND_WEBHOOK_SECRET'],
    });
  }
  // CONTENT_POSTED_WEBHOOK_SECRET: required in all non-local envs — the content-posted
  // route (attribution bridge from the social poster) is mounted and fail-closed, so without the secret it
  // HMAC-rejects EVERY delivery and attribution silently breaks (parity with the other
  // inbound webhook secrets above).
  if (data.AGENT_ENV !== 'local' && !data.CONTENT_POSTED_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `CONTENT_POSTED_WEBHOOK_SECRET is required in ${data.AGENT_ENV}. Set it in .env or the environment.`,
      path: ['CONTENT_POSTED_WEBHOOK_SECRET'],
    });
  }
  // Money-touching webhook: a live deployment without the verification secret
  // would acknowledge paid events without reconciling them.  Require it before
  // canary/prod can boot; local/staging remain usable for mock development.
  if (['canary', 'prod'].includes(data.AGENT_ENV) && !data.RAZORPAY_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `RAZORPAY_WEBHOOK_SECRET is required in ${data.AGENT_ENV}. Set it in .env or the environment.`,
      path: ['RAZORPAY_WEBHOOK_SECRET'],
    });
  }
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error('Environment validation failed:');
    // eslint-disable-next-line no-console
    console.error(parsed.error.format());
    process.exit(1);
  }
  cached = parsed.data;
  return cached;
}

/** Reset the cached env so subsequent env() calls re-read process.env.
 *  ONLY for tests. Production code should never call this — it defeats the
 *  fail-fast validation guarantee that env values are stable for the process. */
export function clearEnvCache(): void {
  cached = null;
}

/**
 * Pure boot-time check: `TELEGRAM_DEFAULT_CHAT_ID` is the fallback
 * destination for every alert that doesn't resolve a per-brand chat
 * (backups, digest, discovery cost alerts, …), but `bot.ts`'s whitelist
 * middleware silently drops any inbound update from a chat NOT in
 * `TELEGRAM_ALLOWED_CHAT_IDS`. If the default chat isn't itself on that
 * list, alerts still go OUT to it, but a reply or an approval-card tap from
 * that chat is silently rejected — an operator can receive alerts they can
 * never act on. Returns `false` (no orphan) when the allowlist is empty —
 * that's the already-loud "reject every chat" case bot.ts warns about
 * separately, not this check's concern.
 */
export function isDefaultChatIdOrphaned(e: Pick<Env, 'TELEGRAM_DEFAULT_CHAT_ID' | 'TELEGRAM_ALLOWED_CHAT_IDS'>): boolean {
  if (!e.TELEGRAM_DEFAULT_CHAT_ID || e.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) return false;
  return !e.TELEGRAM_ALLOWED_CHAT_IDS.includes(e.TELEGRAM_DEFAULT_CHAT_ID);
}
