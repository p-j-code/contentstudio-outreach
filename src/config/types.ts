/**
 * Type definitions for all YAML configuration files.
 * Mirror the structure defined in the.
 */

// Widened to `string` to drop closed-enum exhaustiveness so a
// non-Acme persona/channel persists instead of throwing. A per-brand allow-list
// is deferred — a typo'd value now persists silently and simply never matches during
// selection rather than being rejected at the type boundary.
export type Persona = string;
export type Tier = 'A' | 'B' | 'C';
export type ChannelType = string;
export type ApprovalMode = 'auto' | 'review' | 'hard_never_auto';

/** One approved WhatsApp template as declared in
 *  `outreach.whatsapp.templates` (per angle, or per letter within an angle). */
export interface WhatsAppTemplateSpecConfig {
  name: string;                   // approved template name in WBM
  language: string;               // BCP-47 code, e.g. 'en'
  body_params: string[];          // ordered lead-attr keys for {{1}}, {{2}}, ...
}

/** One DLT-registered SMS template as declared in `outreach.sms.dlt_templates`
 * . All fields optional — each falls back to the matching
 *  SMS_DLT_* env var, so `{}` registers a key that dispatches under the env
 *  trio's ids. See the `dlt_templates` doc comment below for the refuse-gate
 *  contract. */
export interface SmsDltTemplateConfig {
  sender_id?: string;             // DLT-approved sender/header id (Exotel `From`)
  template_id?: string;           // DLT content-template id (Exotel `DltTemplateId`)
  entity_id?: string;             // DLT principal-entity id (Exotel `DltEntityId`)
}

// agent.yaml
/** One `outreach.channel_caps.<channel>` entry. Both periods are optional so a
 *  weekly-only ceiling (`{ weekly: 10 }`) is expressible; a value <= 0 reads as
 *  uncapped for that period. */
export interface ChannelCapEntry {
  /** Max sends on this channel per IST day, across ALL accounts on it. */
  daily?: number;
  /** Max sends on this channel per IST week (Monday-start). The lever for
   *  "1–2 a week" pacing, which `daily` alone cannot express — 2/day is still
   *  14/week on a cold account. */
  weekly?: number;
}

export interface AgentConfig {
  identity: {
    brand_name: string;
    /** Brand slug (lowercase `^[a-z0-9-]+$`). Runtime default source for the
     *  `brand` field on brand-scoped models. Resolved via
     *  `defaultBrand()` in src/config/brand.ts. */
    brand_slug: string;
    founder_name: string;
    default_persona: Persona;
    signature_brand: string;
    signature_founder: string;
  };
  icp: {
    geo_priority: string[];
    signals_positive: string[];
    signals_negative: string[];
  };
  volume: {
    daily_lead_intake_cap: number;
    weekly_intake_cap: number;
  };
  scoring: {
    variant_score: {
      weights: {
        open_rate: number;
        reply_rate: number;
        positive_sentiment_rate: number;
        demo_booked_rate: number;
        close_rate: number;
      };
      min_sample_size: number;
      retirement_loss_margin: number;
      retirement_after_samples: number;
    };
    bandit: {
      exploit_ratio: number;
      explore_ratio: number;
    };
    deal_weight: Record<string, number>;
    /** Weights for the discovery provider leaderboard (see src/discovery/ranker.ts).
     *  Optional — defaults applied in code if absent. Weights are auto-normalized
     *  to sum=1 so absolute magnitudes don't matter. */
    discovery_ranking?: {
      weights: {
        cost: number;
        quality: number;
        volume: number;
        engagement: number;
        conversion: number;
      };
      /** Default window in days when /discovery-rank is called without args. */
      window_days_default?: number;
    };
    /** Outbound sequence-strategy ranking weights (outreach). */
    sequence_ranking?: {
      weights: { reply: number; advance: number; demo: number; won: number; efficiency: number };
    };
    /** Weights for the conversation-quality composite.
     *  All 6 keys optional — omit any to use the code default.
     *  Override keys must be a strict subset of the 6 dimension names;
     *  unknown keys throw at score-time (typo guard). */
    conversation_quality?: {
      weights?: {
        outcome_score?: number;
        engagement_score?: number;
        sentiment_arc?: number;
        progress_velocity?: number;
        cost_efficiency?: number;
        message_quality?: number;
      };
    };
  };
  kb: {
    semantic_match_threshold: number;
    ai_fallback_threshold: number;
    promote_to_kb_after_uses: number;
    /** Layer 3 semantic match toggle — see src/conversation/orchestrator.ts's
     *  isSemanticMatchEnabled(). Optional; absent → enabled (default true). */
    semantic_match?: {
      enabled?: boolean;
      precompute_on_startup?: boolean;
    };
  };
  ai: {
    primary_provider: 'anthropic' | 'openai' | 'google';
    models: Record<string, string>;
    fallback_chain: string[];
    cost_ceiling_inr_per_day: number;
    alert_at_pct: number;
    /** Optional cost model. When omitted, code defaults reproduce the
     *  previous hardcoded rates exactly. Rates are USD per 1M tokens. */
    pricing?: {
      usd_to_inr?: number;
      models?: Record<
        string,
        { input?: number; output?: number; cache_read?: number; cache_write?: number }
      >;
    };
    /** Optional provider→model map for the fallback chain. Lets a
     *  cross-provider failover use a valid model id instead of the primary's. */
    fallback_models?: Partial<Record<'anthropic' | 'openai' | 'google', string>>;
  };
  /** Canonical monthly price (INR) per named pricing tier — the source of truth
   *  for price-guard. A draft quoting a ₹ figure that doesn't match the
   *  tier configured here (or any monthly ₹/mo figure not matching a tier) is
   *  flagged and forced to human review. Optional — absent → price-guard no-ops.
   *  Tiers without a fixed price (e.g. Enterprise custom) are intentionally omitted. */
  pricing_tiers?: Record<string, number>;
  monitoring: {
    health_checks: Array<{
      url: string;
      interval_min: number;
      expires_on?: string;
    }>;
  };
  /** Optional — absent entirely for a single-brand deployment with no per-brand
   *  operator chat override (the common case). */
  telegram?: {
    /** Optional per-brand operator chat id. When set in a
     *  brand overlay (`agent.telegram.operator_chat_id`), `sendToOperator` routes
     *  that brand's operator notifications to this chat instead of the shared
     *  `TELEGRAM_DEFAULT_CHAT_ID`. Unset for every brand by default → shared chat
     *  (single-brand identical). This one field is the whole per-brand-chat switch. */
    operator_chat_id?: string;
    /** tone-variant personas offered by an approval card's "Switch
     *  persona" action (src/conversation/draft-regenerator.ts). Optional — when
     *  absent (or empty) the code falls back to DEFAULT_TELEGRAM_PERSONAS (3
     *  static entries: formal/warm/), so an un-configured deployment still
     *  gets the feature. Brand-overlay-aware via `forBrand(brand)`. */
    personas?: Array<{
      /** Callback-safe identifier — `^[a-z0-9_]+$`, embedded in Telegram
       *  callback_data (`approve:persona_pick:<key>:<draft_id>`). */
      key: string;
      /** Button label shown on the persona-picker keyboard. */
      label: string;
      /** Instruction passed to the AI regeneration call as the tone overlay. */
      instruction: string;
    }>;
  };
  /** Alex's live state machine. Optional — absent means the
   *  calendar-derived `deep_work` signal is unreachable from time alone (the
   *  `in_meeting` signal is independently gated by Google Calendar creds —
   *  see google-calendar.ts's `isConfigured()`). */
  founder_state?: {
    /** Recurring IST wall-clock blocks where `FounderStateMachine.compute()`
     *  returns `deep_work` absent a higher-priority signal (manual override,
     *  a busy calendar event). Day buckets and "HH:MM-HH:MM" window format
     *  mirror calendar.yaml's `bookable_hours` (see `dayKeyFor`/`parseWindow`
     *  in google-calendar.ts, reused here rather than re-implemented). */
    deep_work_windows?: Record<'mon-fri' | 'sat' | 'sun', string[]>;
  };
  concurrency: {
    inbound_messages: number;
    outbound_sends: number;
    discovery: number;
    enrichment: number;
    embedding: number;
    analytics: number;
    telegram: number;
    docs_events: number;
  };
  /** Per-source discovery tuning. All fields optional — sensible defaults
   *  in the provider code if a section is absent. */
  discovery?: {
    gmaps?: {
      /** Search terms the Places text query rotates through, one per night per
       *  geo. The nightly cron enqueues a BullMQ *repeatable* job whose payload
       *  is frozen at first .add(), so it can never vary `categories` per run —
       *  without this rotation every night reissues the identical query and
       *  Google returns the identical (already-deduped) places. Rotation happens
       *  at run time in src/discovery/gmaps-provider.ts; an explicit
       *  `query.categories` from a caller still wins. Empty/omitted → the
       *  provider's hardcoded Indian-bakery fallback list. */
      category_rotation?: string[];
    };
    /** Candidate bank — store surplus results, drain before paying for another call. */
    bank?: {
      enabled?: boolean;
      ttl_days?: number;
    };
    /** Cross-source fuzzy identity resolution. */
    identity_resolution?: {
      enabled?: boolean;
      min_similarity?: number;
    };
    /** Hard per-run cost cap (INR) — paid providers (gmaps) abort early
     *  once cumulative spend for a single discover() call reaches this.
     *  Partial results are persisted, never thrown. Default 50; <= 0 disables. */
    cost_cap_inr_per_run?: number;
    /** Nightly discovery cron (go-live) — one job per ICP geo, scoped to
     *  `icp.geo_priority` (skipping `*-others` catch-all buckets). Skipped
     *  entirely in AGENT_ENV=local, mirroring every other scheduled job. */
    nightly?: {
      enabled?: boolean;
      source?: 'gmaps' | 'referral' | 'manual' | 'mock';
      max_results_per_geo?: number;
    };
    /** Revenue-weighted nightly-budget allocator. When
     *  enabled, the nightly discovery cron splits its per-geo runs across
     *  available sources weighted by the discovery ranker's composite_score
     *  (optionally revenue-tilted), with a per-source floor so no source with
     *  history is starved to zero. When disabled (default) or when the ranker
     *  has no history yet (cold start), every geo run uses the single fixed
     *  `nightly.source` exactly as before. See src/discovery/budget-allocator.ts. */
    budget_allocation?: {
      /** Master switch. Default false — nightly discovery keeps the single fixed
       *  source until an operator opts in (this changes real staging+/prod spend). */
      enabled?: boolean;
      /** Per-source minimum share of the nightly budget for any source with
       *  historical run data (0–1). Default 0.10. <= 0 disables the floor. */
      floor_pct?: number;
      /** Tilt weights toward proven revenue efficiency (cost_per_won, then
       *  cost_per_demo) where finite data exists. Default false → composite-only. */
      revenue_weighted?: boolean;
      /** Look-back window (days) for the ranker read that feeds the allocator.
       *  Default 30. */
      window_days?: number;
    };
  };
  /** Named recipes for combining providers. Each strategy spawns one
   *  DiscoveryRun per component when invoked. See src/discovery/strategies.ts. */
  discovery_strategies?: Record<
    string,
    {
      description?: string;
      composition: Array<{
        source: 'gmaps' | 'referral' | 'manual' | 'mock';
        max_results: number;
        weight?: number;
      }>;
    }
  >;
  /** Lead-level review gate. Independent of message-level draft approval
   *  (which gates individual sends via Telegram approval cards). This gate
   *  controls whether a lead is even eligible for proactive outreach when
   *  the first-touch worker is built. See src/lead-management/review-gate.ts. */
  engagement_review?: {
    enabled?: boolean;
    /** Sources that auto-approve at lead creation (manual entry = implicit
     *  approval). Default: ['manual']. */
    auto_approve_sources?: Array<
      'gmaps' | 'manual' | 'referral' | 'mock'
    >;
    /** Tiers that require operator approval before engagement. Tiers outside
     *  this list auto-approve once ICP scoring assigns them. Default: ['A', 'B']. */
    review_tiers?: Array<'A' | 'B' | 'C' | 'rejected'>;
    /** If true, fire a Telegram notification when new pending-review leads
     *  arrive from a discovery run. Default: true. */
    notify_on_pending?: boolean;
  };
  /** Enrichment-stage tuning (deep research, validation, per-lead budget). */
  enrichment?: {
    web_research?: { enabled?: boolean; staleness_days?: number };
    /** Website profile enricher tuning. */
    website_profile?: {
      enabled?: boolean;
      staleness_days?: number;
    };
    /** Places details enricher tuning. */
    gmaps_details?: {
      enabled?: boolean;
      staleness_days?: number;
    };
    /** LLM signal extractor tuning. */
    llm_signal_extraction?: {
      enabled?: boolean;
      staleness_days?: number;
    };
    per_lead_budget_inr?: number;
    /** Daily GLOBAL (cross-brand, cross-lead) ceiling on paid enrichment-provider
     *  spend (Google Places), INR. 0/negative disables. Distinct from
     *  both per_lead_budget_inr and ai.cost_ceiling_inr_per_day. */
    daily_spend_ceiling_inr?: number;
    channel_validation?: { enabled?: boolean; check_website?: boolean };
  };
  /** Outreach-readiness gate. */
  outreach_readiness?: {
    enabled?: boolean;
    allowed_tiers?: string[];
    require_contactable?: boolean;
    require_research?: boolean;
    require_pains?: boolean;
    /** Waive require_research for contactable leads with nothing to research
     *  (no website + no IG) — e.g. WhatsApp-only bakers. Default false. */
    research_exempt_if_unresearchable?: boolean;
  };
  /** Outbound outreach engine (first-touch + cadence + sequences). */
  outreach?: {
    enabled?: boolean;
    auto_send?: boolean;             // false = require operator approval per touch
    park_after_touches?: number;     // default 4
    live_adapters?: Array<'whatsapp' | 'instagram' | 'email'>;
    /** Per-CHANNEL send ceilings, enforced in src/engagement/channel-caps.ts on
     *  the reserveSendCounter() path (so it covers text dispatch AND voice).
     *
     *  This is the ONLY cap that can say "2 on WhatsApp but 40 on email":
     *  `agent.daily_send_cap` is one number across every channel, and
     *  accounts.yaml's `daily_cap` is per account, so two WA accounts capped at
     *  2 each still permit 4 WA sends a day. Meta bans the ACCOUNT, so the
     *  ceiling that matters is per channel.
     *
     *  Includes voice + sms, which `live_adapters` deliberately cannot name —
     *  that enum is a rollout switch, this is a safety ceiling.
     *
     *  Counts COLD/PROACTIVE sends only. Replies, booking confirmations,
     *  payment links, proposals and demo reminders are exempt — the cap bounds
     *  unsolicited volume, not conversations someone else started. Those are
     *  still bounded by the per-account cap and `daily_send_cap`.
     *
     *  An omitted channel, or a cap <= 0, is uncapped (checkIntakeCaps'
     *  convention) and costs zero DB work. */
    channel_caps?: {
      email?: ChannelCapEntry;
      whatsapp?: ChannelCapEntry;
      instagram?: ChannelCapEntry;
      voice?: ChannelCapEntry;
      sms?: ChannelCapEntry;
    };
    /** First-touch seed pacing. `seedFirstTouches` otherwise enqueues every job
     *  at once when the 09:30 IST cron fires — a burst signature on any platform
     *  that watches send timing. Delays are DETERMINISTIC per lead id (FNV-1a,
     *  not Math.random) so a re-run of the same seed produces the same schedule,
     *  matching the gmaps category rotation's reasoning. */
    pacing?: {
      /** Window the batch is spread across, from the seed instant. 0 = disabled
       *  (enqueue everything immediately — pre-pacing behaviour). */
      spread_minutes?: number;
      /** Floor on the gap between consecutive sends. Compressed automatically
       *  when the batch is too large to fit the spread at this gap. */
      min_gap_seconds?: number;
      /** Per-job random-looking offset on top of the gap, so touches don't land
       *  on a metronome. Clamped so it never reorders the batch. */
      jitter_seconds?: number;
    };
    /** Learned send-time placement (src/outreach/send-time-optimizer.ts). When
     *  on AND the mined grid has at least `min_observations` sends behind it,
     *  the seed places each touch on the hours-of-week that historically drew
     *  the most replies instead of spreading it blindly across `pacing`'s fixed
     *  window. Every other case — off, thin grid, no eligible slot — falls back
     *  to `pacing` unchanged, so this can never schedule worse than the fixed
     *  window on no evidence. Grid is recomputed nightly by the
     *  `send_time_mining` analytics job; inspect it with `/sendtime`. */
    send_timing?: {
      enabled?: boolean;
      /** Timezone the weekday/hour grid is expressed in. Defaults to
       *  `scheduling.timezone`, then Asia/Kolkata. */
      tz?: string;
      /** HARD outer bound on placement — a small-sample fluke ranking 03:00
       *  best can never place a touch there. `end` is exclusive. */
      allowed_hours?: { start?: number; end?: number };
      /** 0=Sunday..6=Saturday. Empty/absent = every day allowed. */
      allowed_weekdays?: number[];
      /** Total mined sends required before learned timing may steer at all. */
      min_observations?: number;
      /** Shrinkage weight in sends: how much evidence a bucket needs before its
       *  own rate outweighs the channel-wide rate. */
      prior_strength?: number;
      /** How many distinct hour slots one batch may be spread across. */
      max_slots?: number;
      /** Bound on how far ahead a touch may be pushed when the day's good hours
       *  have already passed. */
      horizon_hours?: number;
      /** Rolling lookback the nightly miner recomputes the grid over. */
      window_days?: number;
      /** How long after a send an inbound still counts as that send's reply. */
      attribution_hours?: number;
    };
    sequences?: Record<
      string,
      {
        description?: string;
        steps: Array<{
          channel_priority: Array<'whatsapp' | 'instagram' | 'email'>;
          days_after_prev?: number;
          angle?: string;
          allow_repeat_channel?: boolean;
          language?: 'en' | 'hi' | 'hinglish';
          /** 'voice_note' routes this step through
           *  createVoiceNoteTouchAndRoute (a WhatsApp voice-note draft) instead
           *  of the text opener path. Default 'text' — omitting it entirely
           *  keeps existing sequences byte-identical. */
          step_type?: 'text' | 'voice_note';
        }>;
      }
    >;
    /** WhatsApp Cloud API send config + approved template registry. */
    whatsapp?: {
      enabled?: boolean;                  // gate the channel even if env is set
      api_version?: string;               // default 'v21.0'
      require_opt_in?: boolean;           // default true — refuse cold sends without opt-in
      shadow_in_nonprod?: boolean;        // default true — don't really call Meta in non-prod
      /** WA-first sequencing: prefer WhatsApp over email for a
       *  phone-validated lead (channels.whatsapp.number + phone_valid===true).
       *  Default true (WA is the channel the phone numbers discovery gives us).
       *  Set false to fall back to plain priority/reply-rate channel selection. */
      prefer_for_validated_leads?: boolean;
      /** Approved-template registry keyed by strategy angle (must match a
       *  sequence step's `angle`). Each angle maps EITHER to a single template
       *  spec (the original shape — an implicit lone 'A' variant) OR to a
       *  letter-keyed map of >=1 variants (bandit-selected template arms).
       *  Both shapes are supported for backward compatibility. */
      templates?: Record<
        string, // strategy angle key (must match a sequence step's `angle`)
        WhatsAppTemplateSpecConfig | Record<string, WhatsAppTemplateSpecConfig>
      >;
      /** WhatsApp voice notes. Content generation lives
       *  in `src/conversation/voice-note-generator.ts`; this block only carries
       *  the config-referenced (not hardcoded) static asset + real-provider
       *  voice id. */
      voice_note?: {
        enabled?: boolean;        // default false — flip once TTS_API_KEY + intro clip are provisioned
        /** Path to the pre-recorded Alex intro clip, prepended to every
         *  synthesized script. Relative paths resolve against the workspace
         *  root. Absent, or the file missing on disk (e.g. mock/dev), falls
         *  back to a deterministic placeholder — no real audio file required. */
        intro_clip_path?: string;
        /** Real-TTS-provider (ElevenLabs) voice id. Falls back to a default
         *  sample voice if unset. */
        tts_voice_id?: string;
      };
    };
    /** Instagram DM (Graph API) send config.
     *
     *  No templates — IG has no approved-template path. The channel is reply-only
     *  and re-engagement-only: sends are only legal inside the 24-hour window
     *  opened by the lead messaging us first. The adapter enforces this via
     *  `canSend()` and the channel-selector enforces it via `isInInstagramWindow`.
     *
     *  `rate_limit_per_hour` is a self-throttle below Meta's 200/hr cap. Leave
     *  headroom (e.g. 180) so a burst of approvals doesn't trip the 4/2018028
     *  "application request limit reached" error from Meta.
     */
    instagram?: {
      enabled?: boolean;                  // gate the channel even if env is set
      api_version?: string;               // default 'v21.0'
      shadow_in_nonprod?: boolean;        // default true — don't really call Meta in non-prod
      rate_limit_per_hour?: number;       // default 180, hard ceiling 200 (Meta's cap)
    };
    /** Email (Resend) send config. the `shadow_in_nonprod` flag is the
     *  EXPLICIT "email may autonomously send in this non-prod env" lever that
     *  guardSend's per-channel shadow gate reads. Only the canary overlay sets it
     *  false (email-only autonomous send); unset/true everywhere else keeps email
     *  held in shadow whenever the per-channel gate is active. */
    email?: {
      enabled?: boolean;                  // gate the channel even if env is set
      shadow_in_nonprod?: boolean;        // default true — held in shadow unless explicitly false (canary)
      /** Signature block rendered into every outbound email, HTML and plain
       *  text. Deliberately identity-only — no logo image, no banner, no
       *  tracking pixel: on cold B2B traffic a designed shell reads as a
       *  campaign and image-heavy mail is a spam signal on an unwarmed domain.
       *  Every field optional; an unset one is omitted rather than rendered
       *  empty. `location` doubles as the footer's physical address, whose
       *  absence is itself a negative deliverability signal. */
      signature?: {
        name?: string;
        title?: string;
        company?: string;
        location?: string;
        website?: string;
        demo_url?: string;
        reply_to_hint?: string;
      };
      /** soft-bounce suppression threshold, config-keyed (was the hardcoded
       *  SOFT_BOUNCE_SUPPRESS_THRESHOLD const in src/webhooks/resend-events.ts).
       *  Default 3 when unset. */
      soft_bounce_suppress_threshold?: number;
      /** EMAIL_FROM_WARM/EMAIL_FROM_COLD from-address split gate. Default
       *  false (cold-address-only, current behavior) until explicitly enabled in
       *  an overlay — see src/channels/email-adapter.ts. */
      warm_from_split_enabled?: boolean;
    };
    /** Voice channel (Exotel telephony + Vapi voice-agent). Only
     *  the enable gate lives here for now — src/index.ts reads
     *  `outreach.voice.enabled` to decide whether to require the real telephony
     *  and voice-agent env vars at boot. Voice's cohort/rollout, call-hours, and
     *  cap config land in later phases (66/68). Disabled everywhere until phase
     *  66's compliance gates ship. */
    voice?: {
      enabled?: boolean;                  // default false — do NOT flip before
      /** Autonomous-real-dial lever, same contract as
       *  email/whatsapp/instagram's `shadow_in_nonprod` above: a channel only
       *  really dials in a non-prod env when this is EXPLICITLY `false`.
       *  Unset/true (default) → guardSend's `isChannelHeldInShadow()` holds
       *  voice in shadow (simulated call, no dial) in every non-prod env. Only
       *  the canary overlay may ever set this false, AND only once the
       *  compliance gates (DND/consent/caps/kill-switch) + a human transcript
       *  review pass — see config/overlays/agent.canary.overlay.yaml. */
      shadow_in_nonprod?: boolean;
      /** Per-lead attempt cap — a small aggregate over CallLog, distinct
       *  from the per-ACCOUNT daily cap (Account.daily_cap). Caps how many REAL dials
       *  one lead can receive inside a rolling window so we never hammer a person.
       *  Defaults: 1 attempt / 24h when unset. `max_attempts: 0` disables the cap. */
      per_lead_attempt_cap?: {
        max_attempts?: number;            // default 1
        window_hours?: number;            // default 24
      };
      /** DND-registry scrub seam. India's NDNC registry has NO public
       *  real-time API, so this is a deterministic, config-seeded stand-in: any
       *  number here is treated as DND and NEVER dialed. The real registry-scrub
       *  provider plugs in behind isDndRegistered() (voice-compliance.ts). */
      dnd_registry?: {
        seeded_numbers?: string[];        // digits-only or E.164; normalized on compare
      };
      /** Channel-selector integration. Off everywhere by
       *  default — `selectOutreachChannel()` (outreach/channel-selector.ts) only ever
       *  considers `voice` as a candidate channel when this is explicitly `true`,
       *  regardless of what `channel_priority`/`liveAdapters` a caller passes in
       *  (defense-in-depth, not just an absent-from-priority accident). */
      selector_enabled?: boolean;         // default false
      /** Supervised-canary rollout cap: when `selector_enabled:true` AND
       *  AGENT_ENV=canary, this MUST be <= 5 — enforced FATAL at config validation
       *  (assertVoiceSelectorCanaryCap in schemas.ts), mirroring the rollout
       *  contract, until 20 human-reviewed transcripts pass review.
       *  Unset in canary with selector_enabled:true is ALSO a violation (forces an
       *  explicit, conservative choice rather than an implicit unbounded one). No
       *  effect outside canary — other envs enforce nothing here (voice.enabled +
       *  shadow_in_nonprod already gate real dials everywhere else). */
      max_selector_calls_per_day?: number;
      /** Eligibility policy the channel-selector's voice branch applies on top of
       *  phone validation. Both optional; unset defaults documented per
       *  field below — a lead that clears the defaults is eligible with NO policy
       *  configured, matching every other channel's "no config = permissive" posture. */
      selector_policy?: {
        /** Minimum Lead.deal_weight required to consider voice. Default 0 (no floor)
         *  when unset. */
        min_deal_weight?: number;
        /** Require at least one prior SENT touch on another channel that has not
         *  yet been replied to, before voice is offered — reserves the (expensive,
         *  more intrusive) voice channel for leads other channels haven't converted
         *  yet. Default true when unset. */
        requires_prior_non_response?: boolean;
      };
    };
    /** SMS channel (DLT-registered transactional SMS via Exotel,
     *  src/channels/sms-adapter.ts). It uses the same shadow lever
     *  voice/email/whatsapp already use into guardSend for sms. */
    sms?: {
      /** Autonomous-real-send lever, same contract as voice/email/whatsapp's
       *  `shadow_in_nonprod` above: sms only really sends in a non-prod env
       *  when this is EXPLICITLY `false`. Unset/true (default) → guardSend's
       *  `isChannelHeldInShadow()` holds sms in shadow (queued for manual
       *  send, no real dispatch) in every non-prod env. */
      shadow_in_nonprod?: boolean;
      /** DLT template registry — a TRAI/DLT regulatory refuse-gate.
       *  Keys are logical template keys (an outbound draft names one via
       *  Message.outreach_metadata.sms_template_key → OutboundMessage.sms_template_key);
       *  sms-adapter.ts's sendReal REFUSES any non-local real send whose key is
       *  missing or unregistered here, with a critical operator alert. Entry
       *  fields are all optional and fall back FIELD-BY-FIELD to the global
       *  SMS_DLT_SENDER_ID/TEMPLATE_ID/ENTITY_ID env trio (env.ts), so an
       *  empty entry (`demo_reminder: {}` in base agent.yaml) means
       *  "registered — dispatch under the env trio's ids", byte-identical to
       *  the pre-registry behavior. The env trio also remains the real-mode
       *  gate key (isMockSms) — this registry overrides ids per template, it
       *  does not replace the env trio. */
      dlt_templates?: Record<string, SmsDltTemplateConfig>;
    };
  };
  /** Outcome-based learning knobs. Groundwork
   *  only — see src/learning/few-shot-retrieval.ts. Optional; absent behaves
   *  as `{ enabled: false, min_traces: 50 }`. */
  learning?: {
    few_shot_retrieval?: {
      /** Master switch. Default false — retrieval no-ops even if min_traces
       *  is met. */
      enabled?: boolean;
      /** Minimum qualifying `won` post-mortem traces required before
       *  retrieval runs, even when enabled is true. Default 50. */
      min_traces?: number;
    };
  };
  /** Platform-state monitor (WhatsApp Cloud API health: template approval,
   *  number quality, account restrictions, messaging-tier limits).
   *
   *  Keeps Meta's asynchronously-changing state locally current via webhook
   *  push + hourly reconcile pull, and makes every WhatsApp send ask local
   *  state for permission first (canSend), degrading to the next channel on
   *  deny instead of failing mid-conversation. See src/platform-monitor/. */
  platform_monitor?: {
    enabled?: boolean;                    // default false — additive, off until wired
    /** Reconcile cron (BullMQ pattern). Default '0 * * * *' (hourly). */
    reconcile_interval?: string;
    /** Quality rating at/below which outbound WhatsApp is paused. Default 'RED'.
     *  'YELLOW' would also pause on YELLOW (stricter). */
    pause_quality_threshold?: 'RED' | 'YELLOW';
    /** Stop sending when within this % of the messaging-tier limit. Default 90. */
    tier_cap_buffer_pct?: number;
    /** Telegram chat id for alerts. Falls back to TELEGRAM_DEFAULT_CHAT_ID. */
    alert_chat_id?: string;
    /** Honor outreach.* shadow semantics: in non-prod, no real Meta polling
     *  (reconcile no-ops). Default true. */
    shadow_in_nonprod?: boolean;
    /** Rejected/paused template auto-improvement + resubmission.
     *   'off'                — never propose; just alert (only the monitor's observe path runs)
     *   'operator_confirm'   — AI drafts a fix, store it; operator submits via `/platform submit` (default)
     *   'auto_draft_approve' — AI drafts a fix on rejection and pings the operator to approve
     *   'auto'               — AI drafts AND submits automatically (use with caution — Meta
     *                          penalizes repeated/blind resubmissions) */
    template_resubmit_mode?: 'off' | 'operator_confirm' | 'auto_draft_approve' | 'auto';
    /** Stop auto-proposing after this many resubmissions for one template (then
     *  recommend an appeal / manual fix). Default 3. */
    template_resubmit_max_attempts?: number;
    /** Max auto-resubmits per UTC hour across all templates (token-bucket). Default 5. */
    template_resubmit_auto_budget?: number;
  };
  dead_letter: {
    enabled: boolean;
    alert_after_n_in_dlq: number;
    retention_days: number;
  };
  /** maintenance worker's stuck_approved_sweep thresholds. */
  dispatch_reconciliation?: {
    /** A Message stuck in approval.status='approved' longer than this is
     *  considered abandoned and re-enqueued. Default 30. */
    stuck_approved_threshold_minutes?: number;
    /** Cap on re-enqueue attempts per draft so a permanently-blocked draft
     *  can't loop the sweep forever. Default 3. */
    max_reenqueues_per_draft?: number;
    /** Minutes past a sequence step's computed due time before its delayed
     *  BullMQ next_touch job is presumed lost and re-enqueued. Must stay
     *  comfortably above BullMQ's delivery jitter or the sweep races a job that
     *  is merely still pending. Default 60. */
    stalled_sequence_grace_minutes?: number;
    /** Cap on re-enqueue attempts per stalled sequence, so an unrecoverable one
     *  alerts once and stops rather than looping forever. Default 3. */
    max_reenqueues_per_sequence?: number;
  };
  /** When true, orchestrator runs full pipeline but channel adapters do NOT dispatch.
   *  Drafts go to Telegram for manual copy-paste. Critical safety net for canary. */
  shadow_mode?: boolean;
  /** Hard cap on outbound sends per day. Overrides volume.daily_lead_intake_cap on the strict side. */
  daily_send_cap?: number;
  /** Timezone for every BUSINESS cron scheduler.ts registers (scoring, cost
   *  rollup, no-show/onboarding/lifecycle sweeps, discovery, account warming,
   *  DLQ check, stuck-approved sweep, platform reconcile, weekly digest, etc.)
   *  — independent of backup.yaml's `backup.schedule.timezone`, which governs
   *  ONLY the nightly backup + weekly restore drill crons.
   *  Absent defaults to Asia/Kolkata (IST), the same default backup.yaml has
   *  always used, so omitting this key is a no-op behavior change. */
  scheduling?: {
    timezone?: string;
    /** Set true to silence the boot-time warning when this timezone
     *  intentionally differs from backup.yaml's backup.schedule.timezone. */
    acknowledge_timezone_divergence?: boolean;
  };

  /**
   * The operator's half of the outbound loop (src/manual/).
   *
   * Every key is optional and every default lives in code
   * (`src/manual/manual-config.ts`), deliberately: the two ladders described
   * here can send a message and change a channel on your behalf, and a config
   * file that has not been updated must never be read as consent to do either.
   * Absent config = escalation disabled, ladder disabled.
   */
  manual_outreach?: {
    /** What happens to a reachout you owe and haven't done. */
    escalation?: {
      enabled?: boolean;
      /** Hours past due before the first "The agent will send this at X" warning. */
      warn_after_hours?: number;
      /** Hours past due at which the agent actually sends. Must exceed
       *  `warn_after_hours` — you are always warned before anything goes out. */
      auto_send_after_hours?: number;
      /** How many times you may tap Hold before the ladder stops offering. */
      max_holds?: number;
      /** How far one Hold pushes the deadline out. */
      hold_hours?: number;
      /** Channels the agent may dispatch on unattended. A channel not listed can
       *  still be drafted and reminded — it simply never sends itself, which is
       *  the correct treatment for anything you deliver in person. */
      auto_channels?: string[];
      /** Pipeline stages where an unattended send is never acceptable, however
       *  stale the task gets. Price talk and strained relationships. */
      guarded_stages?: string[];
      /** Cap on sends per sweep — a backlog must not turn into a burst. */
      max_per_sweep?: number;
    };
    /** Switching channel when a lead goes quiet on the current one. */
    channel_ladder?: {
      enabled?: boolean;
      /** Ask before the FIRST switch on each lead; proceed unattended after
       *  that lead's ladder has been blessed once. */
      confirm_first_switch?: boolean;
      max_switches?: number;
      /** Pipeline stages the ladder may operate on. */
      stages?: string[];
      max_per_sweep?: number;
      /** Ordered rungs. `after_silent_days` is measured on the CURRENT channel,
       *  not since the lead was created. */
      rungs?: { channel: string; after_silent_days: number }[];
    };
  };
  /** Docs-portal engagement → deal-weight signal map (the
   *  `docs_portal.yaml` `signals_to_deal_weight` table). Keys are the event
   *  names `/webhook/docs-view` receives; values are deal_weight point deltas
   *  applied via `deal-weight.ts`'s `applyDealWeightSignal()`. An event name
   *  not present here is a no-op (unmapped, not an error). */
  docs_portal?: {
    signals_to_deal_weight?: Record<string, number>;
  };
  /** External docs integration (product-docs etc) */
  external_docs?: {
    [source: string]: {
      /** Brand this source belongs to. One source maps to
       *  exactly one brand; absent → defaultBrand(). */
      brand?: string;
      enabled: boolean;
      path: string;
      git_url: string;
      branch: string;
      sync_cron: string;
      auto_pull_on_startup: boolean;
      on_change_action: 're_embed_changed' | 're_embed_all' | 'noop';
      include_globs?: string[];
      exclude_globs?: string[];
      embedding?: {
        provider: 'openai' | 'google' | 'local';
        model: string;
        chunk_size_chars: number;
        chunk_overlap_chars: number;
      };
      auth?: {
        method: 'pat' | 'ssh_key' | 'public';
        token_env_var?: string;
      };
    };
  };
}

// accounts.yaml
export interface AccountConfig {
  id: string;
  type: ChannelType;
  role: string[];
  daily_cap?: number;
  daily_cap_dm?: number;
  daily_cap_comments?: number;
  persona: Persona;
  phone_number_id?: string;
  handle?: string;
  address?: string;
  api_mode?: 'graph_api' | 'manual_send';
  working_hours?: { start: string; end: string; tz: string };
  sequence_timing_days?: number[];
  warmup_curve?: Record<string, number>;
}

export interface AccountsConfig {
  accounts: Record<string, AccountConfig>;
  routing_rule: string;
}

// approval_matrix.yaml
// expanded to cover EVERY stage literal actually present in
// config/approval_matrix.yaml (drift-checked against schemas.ts's
// APPROVAL_STAGES — the zod enum backing approval_matrix's record keys, which
// fails loudly at boot if the YAML ever adds a stage missing from either list).
export type ApprovalStage =
  | 'first_touch_cold'
  | 'first_touch_warm_referral'
  | 'reply_engagement'
  | 'pricing_question'
  | 'objection_unknown'
  | 'objection_known_in_kb'
  | 'demo_link_share'
  | 'meeting_booking_attempt'
  | 'meeting_confirmation'
  | 'post_demo_followup_24h'
  | 'post_demo_followup_3d'
  | 'silent_lead_nudge'
  | 'founder_persona_message'
  | 'dev_commitment_to_customer'
  | 'proposal_share'
  | 'payment_link_share'
  | 'no_show_rebook'
  | 'discount_offer'
  | 'onboarding_milestone'
  | 'at_risk_save_play'
  | 'upgrade_nudge';

export interface ApprovalMatrix {
  approval_matrix: Record<
    ApprovalStage,
    {
      mode: ApprovalMode;
      timeout_hours?: number;
      on_timeout?: 'skip' | 'auto' | 'escalate';
    }
  >;
  global_overrides: {
    low_confidence_threshold: number;
    high_value_lead_threshold: number;
    kill_switch: boolean;
    /** hard ceiling on any AI-implied discount that could ever
     *  auto-send. 0 = every discount requires operator approval, no exceptions. */
    max_auto_discount_pct: number;
  };
  learning_promotions: {
    auto_flip_to_auto_after: {
      /** Omitted = true. The shipped config sets false. */
      enabled?: boolean;
      consecutive_approvals: number;
      approval_rate_min: number;
      sample_window_days: number;
    };
  };
}

// calendar.yaml
// A single bookable window within a day bucket (sat / sun / mon-fri).
export interface CalendarBookableWindow {
  /** "HH:MM-HH:MM" wall-clock range interpreted in `calendar.timezone` (IST). */
  window: string;
  priority: 'primary' | 'urgent_only';
  /** Minimum lead deal-weight to open this window (weekday guard = 70). */
  min_deal_weight?: number;
  /** Cap on meetings offered from THIS window per IST week. */
  max_per_week?: number;
  /** Meeting-type keys allowed in this window; absent → all types. */
  meeting_types_allowed?: string[];
  lead_facing_label?: string;
}

// A meeting type in the offer ladder (phone_call / online_meeting / deep_dive / chai_camera).
export interface CalendarMeetingType {
  duration_min: number;
  channel: string;
  flexibility?: string;
  /** Per-type advance-notice override; absent → calendar-level floor. */
  min_advance_notice_business_days?: number;
  /** Per-type deal-weight floor (chai_camera = 80). */
  min_deal_weight?: number;
  location_required?: boolean;
  /** Geo allow-list — the lead's geo must match to offer this type (chai_camera). */
  offer_only_in_geos?: string[];
  default_for_lead_pressing_for_speed?: boolean;
  default_for_new_demo_requests?: boolean;
  offer_when_deal_weight?: string;
}

export interface CalendarConfig {
  calendar: {
    read_calendars: string[];
    primary_source: string;
    write_to: string;
    default_meeting_organizer: string;
    timezone: string;
    /** Hard advance-notice floor in business days (mon-fri). Per-type overrides
     *  in `meeting_types.*.min_advance_notice_business_days` can relax/tighten. */
    min_advance_notice_business_days: number;
    max_advance_days: number;
    bookable_hours: Record<string, CalendarBookableWindow[]>;
    buffer_before_min: number;
    buffer_after_min: number;
    meeting_types: Record<string, CalendarMeetingType>;
    /** Per-day-bucket meeting cap keyed by 'sat' | 'sun' | 'mon-fri'. */
    max_meetings_per_day: Record<string, number>;
    max_meetings_per_week: number;
    block_focus_tagged_events: boolean;
    pacing?: {
      suggest_phone_if_lead_pushes_for_this_week?: boolean;
      fallback_to_phone_if_no_weekend_slots?: boolean;
      proactively_mention_5d_notice_when_first_proposing?: boolean;
    };
  };
}

// backup.yaml — read ad-hoc by src/jobs/scheduler.ts (loadBackupConfig), not
// by src/config/loader.ts. All fields optional to match that file's existing
// graceful-degradation-to-defaults behavior when a section is absent.
export interface BackupConfig {
  backup?: {
    schedule?: {
      nightly_cron?: string;
      weekly_restore_drill_cron?: string;
      timezone?: string;
    };
    local?: {
      bay2_root?: string;
      retention?: { daily?: number; weekly?: number; monthly?: number };
    };
    offsite?: {
      provider?: string;
      bucket?: string;
      rclone_remote_name?: string;
      retention?: { daily?: number; monthly?: number };
    };
    encryption?: {
      enabled?: boolean;
      gpg_recipient?: string;
    };
    alerting?: {
      success_chat_silent?: boolean;
      failure_chat_loud?: boolean;
      auto_shadow_after_restore_drill_failures?: number;
    };
    validation?: {
      spot_check_records?: number;
      must_pass?: string[];
      cleanup_drill_db?: boolean;
    };
    external_hdd?: {
      enabled?: boolean;
      mount_path?: string;
      weekly_cron?: string;
    };
  };
}

// ============================================================
// Per-brand runtime (per-brand config)
// ============================================================

/**
 * Per-brand config overlay — a THIN diff keyed by config domain, layered on top
 * of the already env-resolved config. Precedence is `base ∘ env ∘ brand`.
 *
 * Loaded from `config/overlays/agent.<brand>.brand.overlay.yaml` with
 * `optional = true`, so a MISSING file (the common case) means the brand
 * inherits the base config unchanged. The `.brand.` infix keeps these from
 * colliding with the per-env overlays (`agent.<env>.overlay.yaml`) — a brand
 * named e.g. `local` would otherwise clash.
 *
 * Intentionally minimal — later features extend it (cost
 * shadow/pause/whitelist). Adding a domain is purely additive: one optional
 * `Partial<…>` key here plus one `deepMerge` line in `Config.forBrand`.
 */
export interface BrandOverlay {
  agent?: Partial<AgentConfig>;
  approval_matrix?: Partial<ApprovalMatrix>;
}

/**
 * Brand-overlaid read view returned by `config().forBrand(brand)`. Exposes
 * exactly the config the synchronous hot-path helpers read, each already merged
 * with the brand overlay. With no overlay present every member is the base
 * (env-resolved) config — a single-brand deployment is identical to today.
 */
export interface BrandConfigView {
  /** The brand this view was resolved for. */
  readonly brand: string;
  readonly agent: AgentConfig;
  readonly approvalMatrix: ApprovalMatrix;
  /** Brand-overlaid shadow_mode (mirrors `Config.isShadowMode` for the base). */
  isShadowMode(): boolean;
}
