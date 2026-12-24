/**
 * zod schemas for every YAML config file, plus the shared validation
 * plumbing `loader.ts` (and `scheduler.ts` for backup.yaml) drives them
 * through.
 *
 * Two independent checks run per file, deliberately decoupled:
 *
 *   - SHAPE/RANGE: every schema uses `.passthrough()` at every object level
 *     (never `.strict()`/default-strip) so a field this schema doesn't yet
 *     model is carried through UNCHANGED into the validated result — a gap in
 *     this file can never silently drop live config data. Known fields are
 *     still fully type/range-checked; a violation is FATAL (`validateConfig`
 *     throws `ConfigValidationError`).
 *   - UNKNOWN KEYS: `findUnknownConfigKeys` walks the raw parsed object next
 *     to the same schema and reports any key (top-level or nested) that
 *     isn't part of the modeled shape. This is WARN-only, never fatal — a
 *     typo'd or forward-compat key should never crash boot.
 *
 * Overlay-shaped inputs (env overlay, brand overlay's `agent`/`approval_matrix`)
 * reuse the full-config schemas via `overlayOf()` — same field
 * types/ranges, just every key optional, so an overlay only needs to specify
 * the keys it actually overrides.
 */

import { z } from 'zod';
import { createLogger } from '../utils/logger.js';

const log = createLogger('config-schema');

// ============================================================================
// Validation error + shared plumbing (mirrors registry.ts's
// RegistryValidationError — throw here, process.exit lives only in index.ts)
// ============================================================================

/**
 * Thrown when a config file fails schema validation (wrong type / out-of-range
 * value / missing required file). Carries the offending file, the config
 * "layer" (base / overlay:<env> / brand-overlay:<brand> / whitelist:<env> /
 * accounts / approval_matrix / calendar / backup), and the zod issues so the
 * message names file + key-path + layer per the brief's error convention.
 */
export class ConfigValidationError extends Error {
  readonly file: string;
  readonly layer: string;
  readonly issues?: z.ZodIssue[];

  constructor(file: string, layer: string, message: string, issues?: z.ZodIssue[]) {
    const detail = issues?.length
      ? issues
          .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
          .join('; ')
      : undefined;
    super(detail ? `${message}: ${detail} (${file}) [layer: ${layer}]` : `${message} (${file}) [layer: ${layer}]`);
    this.name = 'ConfigValidationError';
    this.file = file;
    this.layer = layer;
    this.issues = issues;
  }
}

/** Unwrap optional/nullable/default/transformed schemas to the underlying type. */
function unwrap(schema: z.ZodType): z.ZodType {
  let s = schema;
  for (;;) {
    if (s instanceof z.ZodOptional || s instanceof z.ZodNullable || s instanceof z.ZodDefault) {
      s = s.unwrap() as z.ZodType;
    } else if (s instanceof z.ZodPipe) {
      s = s.in as z.ZodType;
    } else {
      return s;
    }
  }
}

/**
 * The overlay form of a config schema: every object key becomes optional, at
 * every level. Entries of a record (an approval stage, a message template)
 * stay as strict as in the base schema, so an overlay that names an entry must
 * give it in full. zod's own `z.deepPartial()` relaxes those entries as well,
 * which would let an approval stage without a `mode` through.
 */
function overlayOf(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(
      Object.entries(schema.shape as Record<string, z.ZodType>).map(([key, field]) => [key, overlayOf(field).optional()]),
    );
    return schema.extend(shape);
  }
  if (schema instanceof z.ZodArray) return z.array(overlayOf(schema.element as z.ZodType));
  if (schema instanceof z.ZodOptional) return overlayOf(schema.unwrap() as z.ZodType).optional();
  if (schema instanceof z.ZodNullable) return overlayOf(schema.unwrap() as z.ZodType).nullable();
  return schema;
}

/**
 * Recursively collect dotted key-paths present in `data` but not modeled by
 * `schema` (top-level and nested — descends into ZodObject shapes, ZodRecord
 * values, and ZodArray items). Pure — callers decide what to do with the
 * result (`validateConfig` logs a warning per path).
 */
export function findUnknownConfigKeys(data: unknown, schema: z.ZodType, prefix = ''): string[] {
  const out: string[] = [];
  walkUnknownKeys(data, schema, prefix, out);
  return out;
}

function walkUnknownKeys(data: unknown, schema: z.ZodType, prefix: string, out: string[]): void {
  if (data === null || typeof data !== 'object') return;
  const s = unwrap(schema);

  if (s instanceof z.ZodObject && !Array.isArray(data)) {
    const shape = s.shape as Record<string, z.ZodType>;
    for (const [key, val] of Object.entries(data as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in shape)) {
        out.push(path);
        continue;
      }
      walkUnknownKeys(val, shape[key]!, path, out);
    }
    return;
  }

  if (s instanceof z.ZodRecord && !Array.isArray(data)) {
    const valueSchema = s.valueType as z.ZodType;
    for (const [key, val] of Object.entries(data as Record<string, unknown>)) {
      walkUnknownKeys(val, valueSchema, prefix ? `${prefix}.${key}` : key, out);
    }
    return;
  }

  if (s instanceof z.ZodArray && Array.isArray(data)) {
    const itemSchema = s.element as z.ZodType;
    data.forEach((item, i) => walkUnknownKeys(item, itemSchema, `${prefix}[${i}]`, out));
    return;
  }
  // Unions (e.g. WhatsApp template-vs-variants) and leaf types: no further
  // structural check — zod's own shape/type validation already covers them.
}

function warnUnknownKeys(data: unknown, schema: z.ZodType, filename: string, layer: string): void {
  for (const path of findUnknownConfigKeys(data, schema)) {
    log.warn(
      { file: filename, layer, key_path: path },
      `Unknown config key "${path}" in ${filename} [layer: ${layer}] — ignored, not fatal`,
    );
  }
}

/**
 * Validate `data` against `schema`. Throws `ConfigValidationError` (naming
 * `filename` + `layer` + every offending key-path) on a type/range violation.
 * On success, warns (non-fatal) about any unmodeled key and returns the
 * passthrough-preserved, validated value cast to `T` (the pre-existing
 * hand-written interface in `types.ts` — the schema only needs to agree
 * structurally, not be the type's literal source).
 */
export function validateConfig<T>(data: unknown, schema: z.ZodType, filename: string, layer: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ConfigValidationError(filename, layer, 'Config file failed schema validation', result.error.issues);
  }
  warnUnknownKeys(data, schema, filename, layer);
  return result.data as T;
}

/**
 * Cross-file check: agent.yaml's `scheduling.timezone` (every
 * BUSINESS cron) and backup.yaml's `backup.schedule.timezone` (backup/restore-
 * drill crons only) are independent keys that default to the same value
 * (Asia/Kolkata) but CAN diverge. Neither file's own schema can see the other,
 * so this runs wherever both are already loaded (scheduler.ts). WARN-only —
 * an intentional split (e.g. backups on UTC, business hours on IST) is a
 * legitimate config, not an error; `acknowledge_timezone_divergence: true`
 * silences it once the operator has confirmed the split is deliberate.
 */
export function warnIfSchedulingTimezoneDiverges(opts: {
  schedulingTimezone: string;
  backupTimezone: string;
  acknowledged?: boolean;
}): void {
  if (opts.schedulingTimezone === opts.backupTimezone || opts.acknowledged) return;
  log.warn(
    { scheduling_timezone: opts.schedulingTimezone, backup_timezone: opts.backupTimezone },
    `agent.yaml's scheduling.timezone ("${opts.schedulingTimezone}") diverges from backup.yaml's ` +
      `backup.schedule.timezone ("${opts.backupTimezone}") — business crons and backup/restore-drill ` +
      `crons will run on different clocks. Set agent.yaml's scheduling.acknowledge_timezone_divergence: ` +
      `true to silence this warning if intentional.`,
  );
}

/**
 * Supervised-canary rule for voice channel-selector scale-up
 * 171): `outreach.voice.selector_enabled:true` in AGENT_ENV=canary REQUIRES
 * `outreach.voice.max_selector_calls_per_day` <= 5 — mirrors the rollout
 * contract (autonomy is earned via human-reviewed transcripts, not assumed).
 * Unset counts as a violation too (forces an explicit, conservative choice
 * rather than an implicit unbounded one). FATAL — throws ConfigValidationError,
 * caught the same way every other config load failure is at boot (index.ts).
 * No-op outside canary or with selector_enabled unset/false.
 */
export function assertVoiceSelectorCanaryCap(
  selectorEnabled: boolean | undefined,
  maxCallsPerDay: number | undefined,
  agentEnv: string,
): void {
  if (agentEnv !== 'canary' || selectorEnabled !== true) return;
  if (maxCallsPerDay === undefined || maxCallsPerDay > 5) {
    throw new ConfigValidationError(
      'agent.yaml',
      `overlay:${agentEnv}`,
      `Supervised-canary rule violated: outreach.voice.selector_enabled:true in canary requires ` +
        `outreach.voice.max_selector_calls_per_day <= 5 (got ${maxCallsPerDay ?? 'unset'}). Raise the cap ` +
        `only after 20 human-reviewed transcripts pass review (mirrors the voice rollout rule).`,
    );
  }
}

// ============================================================================
// Shared numeric helpers
// ============================================================================
const nonNeg = () => z.number().nonnegative();
const ratio01 = () => z.number().min(0).max(1);
const pct100 = () => z.number().min(0).max(100);

/** One `outreach.channel_caps.<channel>` entry. Both periods optional so
 *  `{ weekly: 10 }` (a weekly-only ceiling) is valid; <= 0 reads as uncapped. */
const channelCapEntry = z
  .object({ daily: nonNeg().optional(), weekly: nonNeg().optional() })
  .passthrough();

// ============================================================================
// agent.yaml — AgentConfig
// ============================================================================

const DiscoverySourceEnum = z.enum(['gmaps', 'referral', 'manual', 'mock']);

const WhatsAppTemplateSpecSchema = z
  .object({
    name: z.string(),
    language: z.string(),
    body_params: z.array(z.string()),
  })
  .passthrough();

export const AgentConfigSchema = z
  .object({
    identity: z
      .object({
        brand_name: z.string(),
        brand_slug: z.string(),
        founder_name: z.string(),
        default_persona: z.string(),
        signature_brand: z.string(),
        signature_founder: z.string(),
      })
      .passthrough(),

    icp: z
      .object({
        geo_priority: z.array(z.string()),
        signals_positive: z.array(z.string()),
        signals_negative: z.array(z.string()),
      })
      .passthrough(),

    volume: z
      .object({
        daily_lead_intake_cap: nonNeg(),
        weekly_intake_cap: nonNeg(),
      })
      .passthrough(),

    scoring: z
      .object({
        variant_score: z
          .object({
            weights: z
              .object({
                open_rate: ratio01(),
                reply_rate: ratio01(),
                positive_sentiment_rate: ratio01(),
                demo_booked_rate: ratio01(),
                close_rate: ratio01(),
              })
              .passthrough(),
            min_sample_size: nonNeg(),
            retirement_loss_margin: ratio01(),
            retirement_after_samples: nonNeg(),
          })
          .passthrough(),
        bandit: z
          .object({
            exploit_ratio: ratio01(),
            explore_ratio: ratio01(),
          })
          .passthrough(),
        deal_weight: z.record(z.string(), z.number()),
        discovery_ranking: z
          .object({
            weights: z
              .object({
                cost: ratio01(),
                quality: ratio01(),
                volume: ratio01(),
                engagement: ratio01(),
                conversion: ratio01(),
              })
              .passthrough(),
            window_days_default: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        sequence_ranking: z
          .object({
            weights: z
              .object({
                reply: ratio01(),
                advance: ratio01(),
                demo: ratio01(),
                won: ratio01(),
                efficiency: ratio01(),
              })
              .passthrough(),
          })
          .passthrough()
          .optional(),
        conversation_quality: z
          .object({
            weights: z
              .object({
                outcome_score: ratio01().optional(),
                engagement_score: ratio01().optional(),
                sentiment_arc: ratio01().optional(),
                progress_velocity: ratio01().optional(),
                cost_efficiency: ratio01().optional(),
                message_quality: ratio01().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),

    kb: z
      .object({
        semantic_match_threshold: ratio01(),
        ai_fallback_threshold: ratio01(),
        promote_to_kb_after_uses: nonNeg(),
        semantic_match: z
          .object({ enabled: z.boolean().optional(), precompute_on_startup: z.boolean().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),

    ai: z
      .object({
        primary_provider: z.enum(['anthropic', 'openai', 'google']),
        models: z.record(z.string(), z.string()),
        fallback_chain: z.array(z.string()),
        cost_ceiling_inr_per_day: nonNeg(),
        alert_at_pct: pct100(),
        pricing: z
          .object({
            usd_to_inr: nonNeg().optional(),
            models: z
              .record(
                z.string(),
                z
                  .object({
                    input: nonNeg().optional(),
                    output: nonNeg().optional(),
                    cache_read: nonNeg().optional(),
                    cache_write: nonNeg().optional(),
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough()
          .optional(),
        fallback_models: z
          .object({ anthropic: z.string().optional(), openai: z.string().optional(), google: z.string().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),

    pricing_tiers: z.record(z.string(), nonNeg()).optional(),

    monitoring: z
      .object({
        health_checks: z.array(
          z
            .object({
              url: z.string(),
              interval_min: nonNeg(),
              expires_on: z.string().optional(),
            })
            .passthrough(),
        ),
      })
      .passthrough(),

    telegram: z
      .object({
        operator_chat_id: z.string().optional(),
        personas: z
          .array(
            z
              .object({
                key: z.string().regex(/^[a-z0-9_]+$/, 'must match ^[a-z0-9_]+$ (used in Telegram callback_data)'),
                label: z.string(),
                instruction: z.string(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .optional(),

    founder_state: z
      .object({
        deep_work_windows: z.record(z.string(), z.array(z.string())).optional(),
      })
      .passthrough()
      .optional(),

    concurrency: z
      .object({
        inbound_messages: nonNeg(),
        outbound_sends: nonNeg(),
        discovery: nonNeg(),
        enrichment: nonNeg(),
        embedding: nonNeg(),
        analytics: nonNeg(),
        telegram: nonNeg(),
        docs_events: nonNeg(),
      })
      .passthrough(),

    discovery: z
      .object({
        gmaps: z
          .object({ category_rotation: z.array(z.string()).optional() })
          .passthrough()
          .optional(),
        bank: z.object({ enabled: z.boolean().optional(), ttl_days: nonNeg().optional() }).passthrough().optional(),
        identity_resolution: z
          .object({ enabled: z.boolean().optional(), min_similarity: ratio01().optional() })
          .passthrough()
          .optional(),
        cost_cap_inr_per_run: z.number().optional(),
        nightly: z
          .object({
            enabled: z.boolean().optional(),
            source: DiscoverySourceEnum.optional(),
            max_results_per_geo: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        budget_allocation: z
          .object({
            enabled: z.boolean().optional(),
            floor_pct: ratio01().optional(),
            revenue_weighted: z.boolean().optional(),
            window_days: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),

    discovery_strategies: z
      .record(
        z.string(),
        z
          .object({
            description: z.string().optional(),
            composition: z.array(
              z
                .object({
                  source: DiscoverySourceEnum,
                  max_results: nonNeg(),
                  weight: z.number().optional(),
                })
                .passthrough(),
            ),
          })
          .passthrough(),
      )
      .optional(),

    engagement_review: z
      .object({
        enabled: z.boolean().optional(),
        auto_approve_sources: z.array(DiscoverySourceEnum).optional(),
        review_tiers: z.array(z.enum(['A', 'B', 'C', 'rejected'])).optional(),
        notify_on_pending: z.boolean().optional(),
      })
      .passthrough()
      .optional(),

    enrichment: z
      .object({
        web_research: z.object({ enabled: z.boolean().optional(), staleness_days: nonNeg().optional() }).passthrough().optional(),
        website_profile: z.object({ enabled: z.boolean().optional(), staleness_days: nonNeg().optional() }).passthrough().optional(),
        gmaps_details: z.object({ enabled: z.boolean().optional(), staleness_days: nonNeg().optional() }).passthrough().optional(),
        llm_signal_extraction: z.object({ enabled: z.boolean().optional(), staleness_days: nonNeg().optional() }).passthrough().optional(),
        per_lead_budget_inr: nonNeg().optional(),
        daily_spend_ceiling_inr: z.number().optional(),
        channel_validation: z.object({ enabled: z.boolean().optional(), check_website: z.boolean().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),

    outreach_readiness: z
      .object({
        enabled: z.boolean().optional(),
        allowed_tiers: z.array(z.string()).optional(),
        require_contactable: z.boolean().optional(),
        require_research: z.boolean().optional(),
        require_pains: z.boolean().optional(),
        research_exempt_if_unresearchable: z.boolean().optional(),
      })
      .passthrough()
      .optional(),

    outreach: z
      .object({
        enabled: z.boolean().optional(),
        auto_send: z.boolean().optional(),
        park_after_touches: nonNeg().optional(),
        live_adapters: z.array(z.enum(['whatsapp', 'instagram', 'email'])).optional(),
        // Per-CHANNEL send ceilings (src/engagement/channel-caps.ts). Unlike
        // `live_adapters` this DOES accept voice + sms: it is a safety ceiling,
        // not a rollout switch, and voice/sms both reach reserveSendCounter().
        // An omitted channel — or a cap <= 0 — means uncapped, so this block is
        // inert until a number is written.
        channel_caps: z
          .object({
            email: channelCapEntry.optional(),
            whatsapp: channelCapEntry.optional(),
            instagram: channelCapEntry.optional(),
            voice: channelCapEntry.optional(),
            sms: channelCapEntry.optional(),
          })
          .passthrough()
          .optional(),
        // Outbound pacing for the first-touch seed (src/jobs/workers/outreach.ts).
        // Without it the 09:30 seed enqueues every job at once — a burst
        // signature on any platform that watches send timing.
        pacing: z
          .object({
            spread_minutes: nonNeg().optional(),
            min_gap_seconds: nonNeg().optional(),
            jitter_seconds: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        // Learned send-time placement. Ranges are validated here (not just
        // clamped in src/config/send-timing.ts) so a typo like `start: 25` is a
        // loud config error rather than a silently-clamped window.
        send_timing: z
          .object({
            enabled: z.boolean().optional(),
            tz: z.string().optional(),
            allowed_hours: z
              .object({
                start: z.number().int().min(0).max(23).optional(),
                end: z.number().int().min(0).max(24).optional(),
              })
              .passthrough()
              .optional(),
            allowed_weekdays: z.array(z.number().int().min(0).max(6)).optional(),
            min_observations: nonNeg().optional(),
            prior_strength: nonNeg().optional(),
            max_slots: z.number().int().min(1).max(24).optional(),
            horizon_hours: z.number().int().min(1).max(336).optional(),
            window_days: z.number().int().min(1).max(3650).optional(),
            attribution_hours: z.number().int().min(1).max(2160).optional(),
          })
          .passthrough()
          .optional(),
        sequences: z
          .record(
            z.string(),
            z
              .object({
                description: z.string().optional(),
                steps: z.array(
                  z
                    .object({
                      channel_priority: z.array(z.enum(['whatsapp', 'instagram', 'email'])),
                      days_after_prev: nonNeg().optional(),
                      angle: z.string().optional(),
                      allow_repeat_channel: z.boolean().optional(),
                      language: z.enum(['en', 'hi', 'hinglish']).optional(),
                      // routes this step through the WhatsApp
                      // voice-note draft path instead of the text opener path.
                      // Default 'text' (unset) — existing sequences unaffected.
                      step_type: z.enum(['text', 'voice_note']).optional(),
                    })
                    .passthrough(),
                ),
              })
              .passthrough(),
          )
          .optional(),
        whatsapp: z
          .object({
            enabled: z.boolean().optional(),
            api_version: z.string().optional(),
            require_opt_in: z.boolean().optional(),
            shadow_in_nonprod: z.boolean().optional(),
            prefer_for_validated_leads: z.boolean().optional(),
            templates: z
              .record(z.string(), z.union([WhatsAppTemplateSpecSchema, z.record(z.string(), WhatsAppTemplateSpecSchema)]))
              .optional(),
            voice_note: z
              .object({
                enabled: z.boolean().optional(),
                intro_clip_path: z.string().optional(),
                tts_voice_id: z.string().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        instagram: z
          .object({
            enabled: z.boolean().optional(),
            api_version: z.string().optional(),
            shadow_in_nonprod: z.boolean().optional(),
            rate_limit_per_hour: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        email: z
          .object({
            enabled: z.boolean().optional(),
            shadow_in_nonprod: z.boolean().optional(),
            // Signature block rendered into every outbound email. Every field
            // optional — an unset one is omitted, never rendered empty.
            signature: z
              .object({
                name: z.string().optional(),
                title: z.string().optional(),
                company: z.string().optional(),
                location: z.string().optional(),
                website: z.string().optional(),
                demo_url: z.string().optional(),
                reply_to_hint: z.string().optional(),
              })
              .passthrough()
              .optional(),
            soft_bounce_suppress_threshold: nonNeg().optional(),
            warm_from_split_enabled: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
        voice: z
          .object({
            enabled: z.boolean().optional(),
            shadow_in_nonprod: z.boolean().optional(),
            per_lead_attempt_cap: z
              .object({ max_attempts: nonNeg().optional(), window_hours: nonNeg().optional() })
              .passthrough()
              .optional(),
            dnd_registry: z
              .object({ seeded_numbers: z.array(z.union([z.string(), z.number()])).optional() })
              .passthrough()
              .optional(),
            // Channel-selector integration — see types.ts's voice block
            // for the field-by-field contract.
            selector_enabled: z.boolean().optional(),
            max_selector_calls_per_day: nonNeg().optional(),
            selector_policy: z
              .object({
                min_deal_weight: nonNeg().optional(),
                requires_prior_non_response: z.boolean().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        sms: z
          .object({
            shadow_in_nonprod: z.boolean().optional(),
            // DLT template registry — keys are logical template
            // keys; entry fields all optional (field-by-field SMS_DLT_* env
            // fallback). See types.ts's SmsDltTemplateConfig.
            dlt_templates: z
              .record(
                z.string(),
                z
                  .object({
                    sender_id: z.string().optional(),
                    template_id: z.string().optional(),
                    entity_id: z.string().optional(),
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),

    learning: z
      .object({
        few_shot_retrieval: z
          .object({ enabled: z.boolean().optional(), min_traces: nonNeg().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),

    platform_monitor: z
      .object({
        enabled: z.boolean().optional(),
        reconcile_interval: z.string().optional(),
        pause_quality_threshold: z.enum(['RED', 'YELLOW']).optional(),
        tier_cap_buffer_pct: pct100().optional(),
        alert_chat_id: z.string().optional(),
        shadow_in_nonprod: z.boolean().optional(),
        template_resubmit_mode: z.enum(['off', 'operator_confirm', 'auto_draft_approve', 'auto']).optional(),
        template_resubmit_max_attempts: nonNeg().optional(),
        template_resubmit_auto_budget: nonNeg().optional(),
      })
      .passthrough()
      .optional(),

    dead_letter: z
      .object({
        enabled: z.boolean(),
        alert_after_n_in_dlq: nonNeg(),
        retention_days: nonNeg(),
      })
      .passthrough(),

    dispatch_reconciliation: z
      .object({
        stuck_approved_threshold_minutes: nonNeg().optional(),
        max_reenqueues_per_draft: nonNeg().optional(),
        stalled_sequence_grace_minutes: nonNeg().optional(),
        max_reenqueues_per_sequence: nonNeg().optional(),
      })
      .passthrough()
      .optional(),

    shadow_mode: z.boolean().optional(),
    // Explicitly the field the acceptance test exercises — negative/non-numeric
    // must be FATAL at boot (not a silent NaN/negative cap downstream).
    daily_send_cap: nonNeg().optional(),

    scheduling: z
      .object({
        timezone: z.string().optional(),
        acknowledge_timezone_divergence: z.boolean().optional(),
      })
      .passthrough()
      .optional(),

    // The operator's half of the loop (src/manual/). Everything here is
    // optional with a code-side default, so an agent.yaml that predates the
    // block behaves exactly as it did: escalation and the channel ladder are
    // opt-in, and absent config means "never send anything for me".
    manual_outreach: z
      .object({
        escalation: z
          .object({
            enabled: z.boolean().optional(),
            warn_after_hours: nonNeg().optional(),
            auto_send_after_hours: nonNeg().optional(),
            max_holds: nonNeg().optional(),
            hold_hours: nonNeg().optional(),
            /** Channels the agent may dispatch on unattended. A channel absent here
             *  can still be drafted and reminded — it just never sends itself. */
            auto_channels: z.array(z.string()).optional(),
            /** Pipeline stages where an unattended send is never acceptable. */
            guarded_stages: z.array(z.string()).optional(),
            max_per_sweep: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        channel_ladder: z
          .object({
            enabled: z.boolean().optional(),
            confirm_first_switch: z.boolean().optional(),
            /** Give up after this many channels have been tried and gone quiet. */
            max_switches: nonNeg().optional(),
            /** Stages the ladder is allowed to operate on at all. */
            stages: z.array(z.string()).optional(),
            max_per_sweep: nonNeg().optional(),
            rungs: z
              .array(
                z.object({
                  channel: z.string(),
                  /** Days of silence on the CURRENT channel before this rung is
                   *  proposed. */
                  after_silent_days: nonNeg(),
                }),
              )
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),

    docs_portal: z
      .object({
        signals_to_deal_weight: z.record(z.string(), z.number()).optional(),
      })
      .passthrough()
      .optional(),

    external_docs: z
      .record(
        z.string(),
        z
          .object({
            brand: z.string().optional(),
            enabled: z.boolean(),
            path: z.string(),
            git_url: z.string(),
            branch: z.string(),
            sync_cron: z.string(),
            auto_pull_on_startup: z.boolean(),
            on_change_action: z.enum(['re_embed_changed', 're_embed_all', 'noop']),
            include_globs: z.array(z.string()).optional(),
            exclude_globs: z.array(z.string()).optional(),
            embedding: z
              .object({
                provider: z.enum(['openai', 'google', 'local']),
                model: z.string(),
                chunk_size_chars: nonNeg(),
                chunk_overlap_chars: nonNeg(),
              })
              .passthrough()
              .optional(),
            auth: z
              .object({ method: z.enum(['pat', 'ssh_key', 'public']), token_env_var: z.string().optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

/** Overlay-shaped (env or brand) — same field types/ranges, every key optional. */
export const AgentConfigOverlaySchema = overlayOf(AgentConfigSchema);

// ============================================================================
// approval_matrix.yaml — ApprovalMatrix
// ============================================================================

const ApprovalStageEntrySchema = z
  .object({
    mode: z.enum(['auto', 'review', 'hard_never_auto']),
    timeout_hours: nonNeg().optional(),
    on_timeout: z.enum(['skip', 'auto', 'escalate']).optional(),
  })
  .passthrough();

/**
 * every stage literal in config/approval_matrix.yaml, mirroring the
 * `ApprovalStage` union in types.ts. Was `z.record(z.string(), ...)` (any key
 * valid) — closing this to a real enum is the fix: a stage in the YAML that
 * ISN'T in this list (or a typo) now fails config validation FATALLY at boot,
 * instead of silently parsing as a valid-but-unrecognized approval stage.
 * Keep this list byte-identical to types.ts's ApprovalStage union.
 */
const APPROVAL_STAGES = [
  'first_touch_cold',
  'first_touch_warm_referral',
  'reply_engagement',
  'pricing_question',
  'objection_unknown',
  'objection_known_in_kb',
  'demo_link_share',
  'meeting_booking_attempt',
  'meeting_confirmation',
  'post_demo_followup_24h',
  'post_demo_followup_3d',
  'silent_lead_nudge',
  'founder_persona_message',
  'dev_commitment_to_customer',
  'proposal_share',
  'payment_link_share',
  'no_show_rebook',
  'discount_offer',
  'onboarding_milestone',
  'at_risk_save_play',
  'upgrade_nudge',
] as const;
const ApprovalStageEnum = z.enum(APPROVAL_STAGES);

export const ApprovalMatrixSchema = z
  .object({
    // partialRecord: a key outside the enum is an error, a missing stage is not.
    approval_matrix: z.partialRecord(ApprovalStageEnum, ApprovalStageEntrySchema),
    global_overrides: z
      .object({
        low_confidence_threshold: ratio01(),
        high_value_lead_threshold: nonNeg(),
        kill_switch: z.boolean(),
        max_auto_discount_pct: pct100(),
      })
      .passthrough(),
    learning_promotions: z
      .object({
        auto_flip_to_auto_after: z
          .object({
            enabled: z.boolean().optional(),
            consecutive_approvals: nonNeg(),
            approval_rate_min: ratio01(),
            sample_window_days: nonNeg(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export const ApprovalMatrixOverlaySchema = overlayOf(ApprovalMatrixSchema);

// ============================================================================
// Brand overlay (config/overlays/agent.<brand>.brand.overlay.yaml) — BrandOverlay
// ============================================================================

export const BrandOverlaySchema = z
  .object({
    agent: AgentConfigOverlaySchema.optional(),
    approval_matrix: ApprovalMatrixOverlaySchema.optional(),
  })
  .passthrough();

// ============================================================================
// accounts.yaml — AccountsConfig
// ============================================================================

const AccountConfigSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    role: z.array(z.string()),
    daily_cap: nonNeg().optional(),
    daily_cap_dm: nonNeg().optional(),
    daily_cap_comments: nonNeg().optional(),
    persona: z.string(),
    phone_number_id: z.string().optional(),
    handle: z.string().optional(),
    address: z.string().optional(),
    api_mode: z.enum(['graph_api', 'manual_send']).optional(),
    working_hours: z.object({ start: z.string(), end: z.string(), tz: z.string() }).passthrough().optional(),
    sequence_timing_days: z.array(nonNeg()).optional(),
    warmup_curve: z.record(z.string(), nonNeg()).optional(),
  })
  .passthrough();

export const AccountsConfigSchema = z
  .object({
    accounts: z.record(z.string(), AccountConfigSchema),
    routing_rule: z.string(),
  })
  .passthrough();

// ============================================================================
// calendar.yaml — CalendarConfig
// ============================================================================

const CalendarBookableWindowSchema = z
  .object({
    window: z.string(),
    priority: z.enum(['primary', 'urgent_only']),
    min_deal_weight: nonNeg().optional(),
    max_per_week: nonNeg().optional(),
    meeting_types_allowed: z.array(z.string()).optional(),
    lead_facing_label: z.string().optional(),
  })
  .passthrough();

const CalendarMeetingTypeSchema = z
  .object({
    duration_min: nonNeg(),
    channel: z.string(),
    flexibility: z.string().optional(),
    min_advance_notice_business_days: nonNeg().optional(),
    min_deal_weight: nonNeg().optional(),
    location_required: z.boolean().optional(),
    offer_only_in_geos: z.array(z.string()).optional(),
    default_for_lead_pressing_for_speed: z.boolean().optional(),
    default_for_new_demo_requests: z.boolean().optional(),
    offer_when_deal_weight: z.string().optional(),
  })
  .passthrough();

export const CalendarConfigSchema = z
  .object({
    calendar: z
      .object({
        read_calendars: z.array(z.string()),
        primary_source: z.string(),
        write_to: z.string(),
        default_meeting_organizer: z.string(),
        timezone: z.string(),
        min_advance_notice_business_days: nonNeg(),
        max_advance_days: nonNeg(),
        bookable_hours: z.record(z.string(), z.array(CalendarBookableWindowSchema)),
        buffer_before_min: nonNeg(),
        buffer_after_min: nonNeg(),
        meeting_types: z.record(z.string(), CalendarMeetingTypeSchema),
        max_meetings_per_day: z.record(z.string(), nonNeg()),
        max_meetings_per_week: nonNeg(),
        block_focus_tagged_events: z.boolean(),
        pacing: z
          .object({
            suggest_phone_if_lead_pushes_for_this_week: z.boolean().optional(),
            fallback_to_phone_if_no_weekend_slots: z.boolean().optional(),
            proactively_mention_5d_notice_when_first_proposing: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

// ============================================================================
// whitelist/contacts.<env>.yaml — ContactWhitelist
// ============================================================================

// Entries may parse as either string or number — an unquoted "+910000010001"
// loses the leading '+' via YAML's core-schema int coercion (see loader.ts's
// entryStr/phoneKey helpers, which already coerce via String() defensively).
const WhitelistEntrySchema = z.union([z.string(), z.number()]);

export const ContactWhitelistSchema = z
  .object({
    // .nullish() (not just .optional()): a YAML mapping key with every entry
    // commented out (e.g. config/whitelist/contacts.beta.yaml's placeholder
    // sections) parses to `null`, not `[]` — real shipped fixture, must stay
    // valid. Every read site already treats null/undefined identically via
    // `?? []` (see phoneListAllows / hasWildcard call sites above).
    whatsapp_numbers: z.array(WhitelistEntrySchema).nullish(),
    instagram_handles: z.array(WhitelistEntrySchema).nullish(),
    email_addresses: z.array(WhitelistEntrySchema).nullish(),
    voice_numbers: z.array(WhitelistEntrySchema).nullish(),
    sms_numbers: z.array(WhitelistEntrySchema).nullish(),
    allow_any_internal_domain: z.boolean().optional(),
  })
  .passthrough();

// ============================================================================
// backup.yaml — BackupConfig (read ad-hoc by scheduler.ts, not loader.ts —
// see loadBackupConfig's non-fatal wrapping there: a bad/missing backup.yaml
// keeps its documented graceful-degradation-to-defaults behavior unchanged).
// ============================================================================

export const BackupConfigSchema = z
  .object({
    backup: z
      .object({
        schedule: z
          .object({
            nightly_cron: z.string().optional(),
            weekly_restore_drill_cron: z.string().optional(),
            timezone: z.string().optional(),
          })
          .passthrough()
          .optional(),
        local: z
          .object({
            bay2_root: z.string().optional(),
            retention: z
              .object({ daily: nonNeg().optional(), weekly: nonNeg().optional(), monthly: nonNeg().optional() })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        offsite: z
          .object({
            provider: z.string().optional(),
            bucket: z.string().optional(),
            rclone_remote_name: z.string().optional(),
            retention: z.object({ daily: nonNeg().optional(), monthly: nonNeg().optional() }).passthrough().optional(),
          })
          .passthrough()
          .optional(),
        encryption: z
          .object({ enabled: z.boolean().optional(), gpg_recipient: z.string().optional() })
          .passthrough()
          .optional(),
        alerting: z
          .object({
            success_chat_silent: z.boolean().optional(),
            failure_chat_loud: z.boolean().optional(),
            auto_shadow_after_restore_drill_failures: nonNeg().optional(),
          })
          .passthrough()
          .optional(),
        validation: z
          .object({
            spot_check_records: z.number().int().positive().optional(),
            must_pass: z.array(z.string().min(1)).min(1).optional(),
            cleanup_drill_db: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
        external_hdd: z
          .object({
            enabled: z.boolean().optional(),
            mount_path: z.string().optional(),
            weekly_cron: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
