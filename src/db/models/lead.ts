import { Schema, model, type InferSchemaType, type Model } from "mongoose";
import { defaultBrand } from "../../config/brand.js";
import { attachBrandGuard } from "../brand-scope.js";

const LeadSchema = new Schema(
  {
    // Keep in sync with DiscoverySource in src/discovery/types.ts
    // and JobPayloads['discovery'].source in src/jobs/queue.ts.
    source: {
      type: String,
      enum: ["gmaps", "manual", "referral", "mock"],
      required: true,
    },
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    business_name: { type: String, required: true, index: true },
    owner_name: String,
    geo: {
      city: String,
      area: String,
      state: String,
      /** Verified coordinates from Places Details (New),
       *  lead_profile_from_gmaps_details. Only ever set for gmaps-sourced
       *  leads with a source_metadata.place_id. */
      lat: Number,
      lng: Number,
    },
    channels: {
      whatsapp: {
        number: String,
        verified: Boolean,
        opted_in: Boolean,
        /** Set by orchestrator.ts's maybeCaptureWhatsAppOptIn() the moment
         *  opted_in first flips true (either the contact-resolver's
         *  identity-resolution default for a brand-new inbound-first lead, or
         *  the first reply from a pre-existing, not-yet-opted-in lead).
         *  Additive/optional — undefined is a valid unset state for existing
         *  docs and requires no migration. */
        opted_in_at: Date,
      },
      instagram: {
        handle: String,
        followers: Number,
        last_post_date: Date,
        /** IG Scoped User ID — recipient identifier for the Graph API DM endpoint.
         *  Set by `src/webhooks/instagram.ts` on the first inbound message from
         *  this lead; required for any outbound DM. The @handle alone is NOT
         *  sufficient to send. Unique per (lead, our IG business account) pair. */
        igsid: String,
      },
      email: {
        address: String,
        verified: { type: Boolean, default: true },
        unsubscribed: { type: Boolean, default: false },
        unsubscribedAt: Date,
        bounceType: String, // 'hard_bounce' | 'soft_bounce' | 'complaint' — informational, not an enum
        soft_bounce_count: { type: Number, default: 0 },
      },
      website: String,
    },
    signals: {
      has_website: Boolean,
      ig_active: Boolean,
      celebration_focus: Boolean,
      festival_campaigns: Boolean,
      estimated_store_count: Number,
      // Negative hints — set by discovery, refined by enrichment.
      wholesale_only_hint: Boolean,
      online_only_hint: Boolean,
      non_bakery_primary_hint: Boolean,
      /** ≥1 working contact channel — set by channel_validator. */
      contactable: Boolean,
      /** No email found (lead has none, AI extraction found none, website lookup
       *  fallback found none) — set by web_research. */
      email_unavailable: Boolean,
      /** Planner `lead_state_update.detected_pains`, merged in by
       *  orchestrator.ts's `applyLeadStateUpdate` (idempotent set). Was
       *  read/written for turns but never declared here — an undeclared path
       *  on this strict, fully-typed subdocument schema, so Mongoose silently
       *  stripped every write on `.save()`. Feeds the RAG
       *  query and the planner's `detected_pains_so_far` context. */
      detected_pains: [String],
      /** Planner `lead_state_update.detected_signals_positive` /
       *  `_negative` (planner-schema.ts), merged in by orchestrator.ts's
       *  `applyLeadStateUpdate` — mirrors the `detected_pains`
       *  merge just above it in that function. Additive/optional, no default
       *  required. Read by expansion-nudge.ts's
       *  `runBusinessGrowthSignalDetectionForLead` (via the expansion-ready
       *  sweep) and close/proposal-generator.ts, which both already read
       *  these fields optimistically before this phase declared them here. */
      detected_signals_positive: [String],
      detected_signals_negative: [String],
      /** lead_profile_from_gmaps_details (Places Details rating fields). */
      google_rating: Number,
      google_rating_count: Number,
      /** llm_signal_extractor (Gemini Flash pass over gathered raw text). */
      custom_cake_specialist: Boolean,
      bread_focus_vs_cake: {
        type: String,
        enum: ["bread_focus", "cake_focus", "mixed"],
      },
      target_demographic: String,
    },
    icp_score: { type: Number, min: 0, max: 100, default: 0 },
    tier: {
      type: String,
      enum: ["A", "B", "C", "rejected"],
      default: "C",
      index: true,
    },
    /** Every DiscoverySource this lead has been seen on. Initial source goes
     *  in `source` (the first sighting). When a duplicate is touched via a
     *  different provider, we push to this array. ICP scorer uses
     *  `discovery_sources.length >= 2` as a multi-source confidence boost. */
    discovery_sources: { type: [String], default: [] },
    /** Source of the *first* sighting — locked at creation, never overwritten.
     *  This is what `/discovery-rank` credits when a lead converts. */
    first_discovered_via: { type: String, index: true },
    /** Strategy that spawned the run that first discovered this lead. Null if
     *  the lead was created by a single-source ad-hoc /discover (no strategy
     *  context). Denormalized so /strategies rank doesn't have to join through
     *  DiscoveryRun for every lead. */
    first_discovered_strategy: { type: String, index: true },
    /** FK to the DiscoveryRun that created this lead (no Mongoose ref because
     *  the model is in a separate file and we don't need population). */
    first_discovery_run_id: { type: Schema.Types.ObjectId, index: true },
    /** the ContentPost.content_id this lead was
     *  FIRST attributed to: an inbound DM carrying the originating post's CTA
     *  token, or an IG story/post reference. LOCKED at first match by
     *  src/conversation/attribution.ts and never overwritten on later turns
     *  (NFR-5 idempotency). The lookup that produces it is brand-scoped to this
     *  lead's `brand` (above), so the id always belongs to the lead's own brand
     *  (no cross-brand attribution). Additive/optional: no
     *  required:true, no restructuring, no new unique index. */
    first_discovered_content_id: { type: String },
    /** Content pillar denormalized from the matched ContentPost.pillar at
     *  attribution time so O5 per-pillar rollups don't have to join back through
     *  ContentPost. Bare String (mirrors ContentPost.pillar — Q5 tolerant of
     *  content factory/social poster enum drift). Stamped together with first_discovered_content_id;
     *  optional. */
    pillar: { type: String },
    /** Full provenance trail: every (source, run_id, ts) tuple this lead has
     *  been touched by, in chronological order. The first entry mirrors
     *  first_discovered_*; subsequent entries record multi-source confirmations. */
    discovered_via_attempts: {
      type: [
        {
          source: String,
          run_id: Schema.Types.ObjectId,
          ts: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    /** Free-form provider metadata (place_id, ig handle, last_seen_via_discovery,
     *  provider-specific blobs). Mongoose-Mixed because the shape varies per
     *  provider; the worker calls markModified() before save. */
    source_metadata: { type: Schema.Types.Mixed, default: {} },
    sticky_account: { type: Schema.Types.ObjectId, ref: "Account" },
    pipeline_stage: {
      type: String,
      enum: [
        "cold",
        "touched",
        "engaged",
        "demo_booked",
        "demo_done",
        "negotiating",
        "verbal_yes",
        "won",
        // Post-won lifecycle (per §20 onboarding)
        "onboarding_kickoff",
        "onboarding_in_progress",
        "activated",
        "healthy",
        "expansion_ready",
        "at_risk",
        "churned",
        // Side states
        "lost",
        "parked",
        "do_not_contact",
        /** Demo meeting time passed with no attend signal — set
         *  by no-show-detector.ts's atomic CAS off "demo_booked". A re-book slot
         *  pick (booking_slots on a review-gated Message) is offered at the same
         *  time; tapping a slot re-advances no_show -> demo_booked via the SAME
         *  advanceLeadToDemoBooked CAS a first booking uses (it only requires
         *  pipeline_stage !== 'demo_booked', which "no_show" satisfies). */
        "no_show",
      ],
      default: "cold",
      index: true,
    },
    deal_weight: { type: Number, min: 0, max: 100, default: 5 },
    /** Mechanical (zero-AI) companion to `ConversationScore.post_mortem.
     *  key_turning_points` (the single Sonnet pass at terminal-stage
     *  transition). Appended by
     *  `recalcDealWeight()` (src/conversation/deal-weight.ts) in the SAME
     *  `Lead.updateOne` write as the `deal_weight` update itself, every time a
     *  single recalc swings the weight by >=20 in either direction. `turn` is
     *  the lead's total-inbound-message count at recalc time (the only
     *  message-ordinal proxy already computed at that call site — recalc is
     *  lead-scoped, not tied to one conversation's transcript index). Additive/
     *  optional — empty for every lead that has never crossed the threshold. */
    turning_points: {
      type: [
        {
          turn: Number,
          event: String,
          delta: Number,
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    /** Currently scheduled (or most recently booked) demo meeting. Set by
     *  bookSlotForLead() (src/conversation/booking-flow.ts) — the ONE
     *  calendar-write function both booking entry points (human Telegram tap,
     *  voice agent) funnel through — immediately after a real/mock booking
     *  succeeds. Read by src/close/no-show-detector.ts to find demo_booked
     *  leads whose meeting time has passed. Additive/optional — undefined for
     *  demo_booked leads booked before this phase shipped; the detector simply
     *  skips those (no stored meeting time to compare against "now"). A fresh
     *  booking (first-time or after a no-show re-book) overwrites the whole
     *  sub-object, so no_show_flagged_at never survives a rebooking. */
    meeting: {
      start_at: Date,
      end_at: Date,
      meeting_type: String,
      /** Audit stamp only — set by the no-show detector's CAS the moment it
       *  flips demo_booked -> no_show. The pipeline_stage transition itself
       *  (not this field) is what makes a second detector run skip this lead;
       *  see no-show-detector.ts's file header. */
      no_show_flagged_at: Date,
      /** Audit stamp only — the mirror image of `no_show_flagged_at`, set by the
       *  SAME no-show sweep's CAS the moment it flips demo_booked -> demo_done
       *  because the lead DID leave a positive attend signal. As above, the
       *  pipeline_stage transition (not this field) is the idempotency guard.
       *  Before this existed, an attended lead was simply skipped by the sweep
       *  and sat at `demo_booked` forever — `demo_done` had no writer anywhere in
       *  src/, so it was an unreachable stage that the funnel and the
       *  `demo_attended` quality signal both nonetheless read. */
      attended_at: Date,
    },
    /** Closed-won revenue in INR, populated from the Razorpay paid-webhook payload
     *  — the `amount_paid`/`amount` the customer actually paid,
     *  never a figure guessed or recomputed here. Set exactly once, atomically,
     *  together with `won_at` + `pipeline_stage:'won'` by advanceLeadToWon()'s CAS
     *  in src/close/won-reconciliation.ts. Additive/optional — undefined for every
     *  not-yet-won lead, no migration. */
    revenue_inr: { type: Number },
    /** Timestamp of the closed-won transition — the Razorpay payment's paid_at
     *  (falling back to the webhook receipt time when the payload omits it), NOT
     *  the doc's updatedAt. Stamped by the SAME atomic CAS that sets
     *  `pipeline_stage:'won'` + `revenue_inr`, so a replayed webhook never rewrites
     *  it. Additive/optional. */
    won_at: { type: Date },
    /** Post-won onboarding milestone dispatch ledger.
     *  Each entry is one default_milestones[].id from
     *  config/onboarding/workflow.yaml that has actually been sent to this
     *  lead, with its send timestamp — the ONLY guard preventing
     *  workflow-runner.ts's day_0_welcome (and later milestones) from firing
     *  twice for the same lead. Additive/optional, mirrors `meeting`'s
     *  additive-only style — empty for every lead that hasn't reached
     *  onboarding_kickoff yet. */
    onboarding: {
      milestones_sent: {
        type: [
          {
            id: { type: String, required: true },
            sent_at: { type: Date, required: true },
          },
        ],
        default: [],
      },
    },
    /** Timestamp of the `onboarding_in_progress -> activated` transition
     * . Spec.5 wants a real product-usage signal
     *  (`product_api_login_events`); the agent has no such feed, so
     *  src/onboarding/health-detector.ts's `advanceLeadToActivated()` — THE
     *  single write site for this field — fires this off a proxy signal
     *  (the `kickoff_call` milestone appearing in `onboarding.milestones_sent`
     *  above) and documents that seam explicitly. Read by
     *  `advanceLeadToHealthy()`'s 30-day-since threshold and by
     *  score-conversation.ts's `churned_within_60d` signal. Additive/optional —
     *  undefined for every lead that hasn't reached `activated` yet. */
    activated_at: { type: Date },
    /** Timestamp of the `activated -> healthy` transition (
     *). Stamped atomically together with `pipeline_stage:'healthy'` by
     *  the SAME CAS (`advanceLeadToHealthy()` in health-detector.ts), mirroring
     *  `won_at`/`expected_close_date`'s single-write-site discipline.
     *  Additive/optional — undefined for every lead that hasn't reached
     *  `healthy` yet. */
    healthy_since: { type: Date },
    /** Timestamp of the `activated|healthy -> at_risk` transition (phase
     *  105). Stamped atomically together with
     *  `pipeline_stage:'at_risk'` by the SAME CAS (`advanceLeadToAtRisk()` in
     *  health-detector.ts), mirroring `activated_at`/`healthy_since`'s
     *  single-write-site discipline. Fires from either of two independent
     *  triggers (a frustration-keyword + sentiment tie-break on an inbound
     *  message, or a reply-cadence inactivity proxy — see health-detector.ts's
     *  file header) — this field doesn't distinguish which; the detection
     *  result / log line does. Additive/optional — undefined for every lead
     *  that hasn't reached `at_risk` yet. */
    at_risk_since: { type: Date },
    /** Timestamp of the `activated|healthy|at_risk -> churned` transition (
     *  "at_risk → churned: explicit cancel OR 30d no
     *  activity"). Stamped atomically together with `pipeline_stage:'churned'`
     *  by the SAME CAS (`advanceLeadToChurned()` in health-detector.ts),
     *  mirroring `activated_at`/`healthy_since`/`at_risk_since`'s
     *  single-write-site discipline. Fires from either an explicit signal
     *  (a `cancel_my_account` KB intent hit on the lead's latest inbound
     *  message, or a PhoneSuppression/EmailSuppression opt-out event tied to
     *  this lead) or sustained `at_risk` past `CHURN_SUSTAINED_AT_RISK_DAYS`
     *  with no recovery signal — this field doesn't distinguish which; the
     *  detection result / log line does. Additive/optional — undefined for
     *  every lead that hasn't reached `churned` yet. */
    churned_at: { type: Date },
    /** Timestamp of the `healthy -> expansion_ready` transition (phase
     *  107). Stamped atomically together with
     *  `pipeline_stage:'expansion_ready'` by the SAME CAS
     *  (`advanceLeadToExpansionReady()` in src/onboarding/expansion-nudge.ts),
     *  mirroring `activated_at`/`healthy_since`/`at_risk_since`/`churned_at`'s
     *  single-write-site discipline. Fires from either of two independent
     *  triggers (an inbound message KB-intent-matching the `asks_about_new_module`
     *  proxy, or the planner's `detected_signals_positive` carrying a
     *  business-growth-mentioned signal — see expansion-nudge.ts's file header)
     *  — this field doesn't distinguish which; the detection result / log line
     *  does. Additive/optional — undefined for every lead that hasn't reached
     *  `expansion_ready` yet. */
    expansion_ready_at: { type: Date },
    /** Upgrade-nudge dispatch ledger for the `expansion_ready` stage (phase
     *  108; split into claim/send). `nudge_claimed_at` is the
     *  atomic CAS guard preventing `createExpansionNudgeDraft()`
     *  (src/onboarding/expansion-nudge.ts) from drafting a second upgrade-nudge
     *  Message for the same lead — deliberately separate from
     *  `pipeline_stage`/`expansion_ready_at` so a future sweep could re-check an
     *  `expansion_ready` lead without re-triggering the CAS those two fields
     *  guard. `nudge_sent_at` is stamped SEPARATELY, only once the upgrade-nudge
     *  approval card actually reaches the operator's Telegram (not at claim/draft
     *  time) — a lead can have `nudge_claimed_at` set with `nudge_sent_at` still
     *  undefined if the card send failed (the Message draft still exists and is
     *  reachable via `/draft pending`). Both additive/optional — undefined for
     *  every lead that hasn't been nudged yet, no migration. */
    expansion: {
      nudge_claimed_at: { type: Date },
      nudge_sent_at: { type: Date },
    },
    /** Pricing/subscription tier the customer closed on (
     *  tier_overrides). Distinct from `tier` above (ICP fit A/B/C/rejected) and
     *  from Proposal.tier (lowercase 'starter'|'growth'|'scale' — Enterprise is
     *  intentionally excluded from PROPOSAL_TIERS as custom-priced/human-
     *  negotiated). Nothing currently stamps this automatically from a won
     *  Proposal — set manually (or by a future phase) when a customer closes on
     *  a named tier; workflow-runner.ts's resolveMilestonesForLead() treats an
     *  undefined value the same as 'Growth' (use_default), so every existing
     *  won lead keeps the untiered behavior with no migration needed. */
    subscription_tier: {
      type: String,
      enum: ["Starter", "Growth", "Scale", "Enterprise"],
    },
    /** Follow-up / expected-close date stamped when the lead reaches
     *  `pipeline_stage:'verbal_yes'` — the lead's stated
     *  commitment (e.g. "will confirm by Friday"), never a verified booking.
     *  Set atomically together with `pipeline_stage:'verbal_yes'` by
     *  advanceLeadToVerbalYes()'s CAS in src/close/negotiation-tracker.ts.
     *  Additive/optional — undefined for every lead that hasn't reached
     *  verbal_yes. */
    expected_close_date: { type: Date },
    enrichment_data: { type: Schema.Types.Mixed },
    notes_manual: String,
    /** Per-person/persona memory injected into the planner's USER prompt before
     *  it generates a reply (e.g. "Rakesh is the actual buyer, prefers Hindi,
     *  asks technical questions"). Set via `/lead note <id> <text>`. Distinct
     *  from `notes_manual` (operator scratch shown in /lead show) — persona_notes
     *  is specifically the text the AI is allowed to condition its voice on.
     *  NOTE: this is per-Lead (business-level) memory. True per-contact personas
     *  arrive with the Contact model. */
    persona_notes: String,
    /** WHO IS DRIVING THIS LEAD RIGHT NOW — the manual-outreach handoff switch.
     *
     *  `agent` (the default, and what every pre-existing lead reads as) is the
     *  behaviour that has always existed: the outreach engine may seed sequences,
     *  fire scheduled touches, and auto-send where the approval matrix allows.
     *
     *  `manual` means the operator has taken this lead over. The agent still
     *  THINKS — it drafts replies, scores, enriches, and can raise questions —
     *  but it never puts anything on the wire by itself: no new sequences
     *  (outreachReadiness), no scheduled touches (touch-runner's executeStep),
     *  and every draft is forced to review (resolveApprovalMode). "Draft for me,
     *  never send."
     *
     *  `paused` is the quieter sibling: same send block, but the operator is not
     *  actively working it either — a lead deliberately left alone (waiting on
     *  their side, a festival, a budget cycle). Kept distinct from `manual` so
     *  the console can tell "mine to chase" from "nobody's, on purpose", and so
     *  the task queue only chases the former.
     *
     *  Additive/optional: an absent sub-object is read as `agent` everywhere via
     *  readOutreachControl() (src/manual/ownership.ts), so no migration and no
     *  behaviour change for any existing lead. */
    outreach_control: {
      mode: { type: String, enum: ['agent', 'manual', 'paused'], index: true },
      /** OpsActor label of whoever last changed the mode ('ops:alex', 'telegram:123', 'system'). */
      owner: String,
      since: Date,
      reason: String,
      /** Optional self-expiring takeover: the auto-resume sweep hands the lead
       *  back to the agent once this passes, so "I'll handle it this week"
       *  doesn't silently become "this lead was never contacted again". */
      auto_resume_at: { type: Date, index: true },

      /** PER-CHANNEL ownership, layered UNDER `mode`.
       *
       *  `mode` is the blunt instrument: the whole lead is the agent's or it is
       *  yours. Real outreach is not that clean — "The agent can keep chasing on
       *  WhatsApp, but if anyone calls this shop it's me" is the normal shape of
       *  a relationship you care about, and expressing it used to require
       *  taking the entire lead manual and losing the agent's follow-ups too.
       *
       *  Keys are channel names (whatsapp | instagram | email | voice | sms).
       *  Values: 'agent' (the agent may send unattended, subject to the usual
       *  approval matrix), 'operator' (the agent may DRAFT and remind, but the send
       *  is yours), 'off' (this channel is not to be used at all on this lead).
       *  An ABSENT key means "no per-channel opinion" and falls through to
       *  `mode` — same fail-open reasoning as readOutreachControl(): every lead
       *  that predates this field must keep behaving exactly as it did.
       *
       *  Map rather than a fixed sub-document because the channel vocabulary is
       *  already a widened string across Message/LeadTask, and a strict schema
       *  here would silently drop a channel added elsewhere. */
      channel_policy: {
        type: Map,
        of: { type: String, enum: ['agent', 'operator', 'off'] },
      },

      /** Contact preferences learned from talking to them, not inferred.
       *
       *  These are FINDINGS (see src/manual/findings.ts) — someone said "call
       *  me after 6, never on Tuesday" and the operator wrote it down. The
       *  ladder reads `preferred_channel` before its configured order, and
       *  `do_not_call` is a hard stop on the voice/call rungs that is
       *  deliberately separate from full DNC suppression: not wanting phone
       *  calls is not the same as not wanting to hear from you. */
      preferences: {
        preferred_channel: String,
        /** Free text, as they said it — "after 6pm", "not during Navratri". A
         *  parsed window would be a lie; this is shown to the operator and
         *  handed to the planner verbatim. */
        best_time: String,
        do_not_call: Boolean,
        language: String,
        noted_at: Date,
        noted_by: String,
      },

      /** Channel-ladder state — "they've gone quiet on WhatsApp, try Instagram".
       *
       *  The ladder itself is config (agent.yaml `manual_outreach.channel_ladder`);
       *  this is the per-lead record of where that lead has got to in it. The
       *  key field is `confirmed_at`: the FIRST switch on a lead is proposed as
       *  a question the operator answers, and only once they have blessed the
       *  ladder for this lead does it hop on its own. That is the difference
       *  between a system that escalates channels and one that cold-calls
       *  someone who explicitly asked to be emailed.
       *
       *  `history` is append-only and capped by the writer — it is the audit
       *  trail for "why on earth did we DM them", and the input to not trying
       *  the same dead channel twice. */
      ladder: {
        /** Set when the operator approved channel-switching for this lead.
         *  Absent = the next switch must be asked about. */
        confirmed_at: Date,
        confirmed_by: String,
        /** Channel the ladder currently considers active. Absent = whatever the
         *  last outbound touch used. */
        current_channel: String,
        /** Operator said stop — the ladder never proposes again on this lead. */
        stopped_at: Date,
        stopped_reason: String,
        /** Open proposal guard: the task id of the switch question in flight, so
         *  a sweep running every 30 minutes cannot stack duplicates. */
        pending_task_id: { type: Schema.Types.ObjectId, ref: 'LeadTask' },
        history: {
          type: [
            {
              at: { type: Date, default: Date.now },
              from: String,
              to: String,
              reason: String,
              by: String,
              /** True when the operator confirmed this specific hop. */
              confirmed: Boolean,
            },
          ],
          default: [],
        },
      },
    },
    /** Operator context the planner is allowed to condition on — the answers to
     *  agent-raised questions, and the briefing left when a lead is handed back
     *  after a stretch of manual work ("met them at the expo, they use LedgerPro,
     *  decision is with the son").
     *
     *  Distinct from `persona_notes` (a single standing note about how to talk to
     *  this person) and from `notes_manual` (operator scratch the AI never sees):
     *  this is an append-only, timestamped trail of point-in-time facts. Read by
     *  buildPlannerContext (orchestrator.ts) alongside persona_notes, newest
     *  first and capped there so a long trail can't crowd out the transcript. */
    operator_briefings: {
      type: [
        {
          at: { type: Date, default: Date.now },
          by: String,
          text: { type: String, required: true },
          /** 'answer' (resolved an agent question) | 'handback' (context left on
           *  return to the agent) | 'note' (volunteered mid-conversation). */
          source: { type: String, default: 'note' },
        },
      ],
      default: [],
    },
    /** First time we actually DISPATCHED a cold outbound touch to this business
     *  (set at send time in touch-runner.dispatchDraft, not at draft creation —
     *  a draft the operator rejects never "touched" anyone). Lets discovery
     *  dedup / outreach seeding cheaply read "we already cold-touched this
     *  business" instead of inferring it from Message history. */
    cold_touched_at: { type: Date, index: true },
    /** How many distinct cold touches we've dispatched to this business. */
    cold_touch_count: { type: Number, default: 0 },
    archived_at: Date,
    /** Engagement-level gating. Controls whether the (future) first-touch
     *  worker and any other proactive-outreach jobs may engage this lead.
     *  Independent of `pipeline_stage` (which tracks where the lead IS) and
     *  `tier` (which tracks ICP fit). Set by ICP scorer based on tier and
     *  the engagement_review config in agent.yaml. See src/lead-management/review-gate.ts. */
    engagement: {
      review_status: {
        type: String,
        enum: ['approved', 'pending_review', 'rejected'],
        default: 'pending_review',
        index: true,
      },
      reviewed_at: Date,
      /** Operator username (telegram) or 'auto' for ICP-driven auto-approvals. */
      reviewed_by: String,
      /** Free-text rejection note from the operator. */
      reject_reason: String,
    },
    /** Soft-delete marker. Excluded from active queries via `deleted_at: null`
     *  filter (see src/lead-management/manual-add.ts). Hard-delete is intentionally
     *  not exposed — retains data for ranker/analytics. */
    deleted_at: { type: Date, index: true },
    deleted_by: String,
    /** Set by the outreach engine when the lead has no channel matching
     *  configured live_adapters, preventing infinite re-seeding cycles. */
    outreach_skip_reason: { type: String },
  },
  { timestamps: true },
);

// brand-fronted: brand-scoped pipeline/deal-weight read.
LeadSchema.index({ brand: 1, pipeline_stage: 1, deal_weight: -1 });
// Channel-identifier lookups stay brand-agnostic — O3 derives brand from these
// on inbound, so they must remain global identity indexes.
LeadSchema.index({ "channels.whatsapp.number": 1 });
LeadSchema.index({ "channels.instagram.handle": 1 });
LeadSchema.index({ "channels.instagram.igsid": 1 });
LeadSchema.index({ "channels.email.address": 1 });
// Ranker aggregation: leads grouped by first source within a time window.
LeadSchema.index({ brand: 1, first_discovered_via: 1, createdAt: -1 });
// Strategy ranker aggregation: leads grouped by first strategy.
LeadSchema.index({ brand: 1, first_discovered_strategy: 1, createdAt: -1 });
// /lead review queue: pending leads by tier, newest first.
LeadSchema.index({ brand: 1, "engagement.review_status": 1, tier: 1, createdAt: -1 });
// Hot field: retention panel's window-over-window
// at-risk/churn trend (getAtRiskChurnTrend, dashboard/api.ts) filters
// `{brand, at_risk_since|churned_at: {$gte, $lt}}` each independently; the
// expansion pipeline read (getExpansionPipeline) filters
// `{brand, 'expansion.nudge_sent_at': {$exists:true}}`. None of the existing
// compound indexes above have these as a usable prefix.
LeadSchema.index({ brand: 1, at_risk_since: 1 });
LeadSchema.index({ brand: 1, churned_at: 1 });
LeadSchema.index({ brand: 1, "expansion.nudge_sent_at": 1 });
// Manual-outreach reads: the console's "leads I've taken over" filter and the
// outreach seeder's exclusion clause both match {brand, outreach_control.mode};
// the auto-resume sweep matches {brand, outreach_control.auto_resume_at}. The
// bare inline indexes on those two fields can serve neither shape brand-first.
LeadSchema.index({ brand: 1, "outreach_control.mode": 1 });
LeadSchema.index({ brand: 1, "outreach_control.auto_resume_at": 1 });
// Channel-ladder sweep: candidate leads are ones we have actually touched, are
// still chasing, and whose ladder the operator hasn't stopped. Fronted by brand
// like every other operational read; `cold_touched_at` keeps never-contacted
// leads (which have no channel to switch AWAY from) out of the scan entirely.
LeadSchema.index({ brand: 1, pipeline_stage: 1, cold_touched_at: 1 });

attachBrandGuard(LeadSchema, "Lead");

export type LeadDoc = InferSchemaType<typeof LeadSchema>;
export const Lead: Model<LeadDoc> = model<LeadDoc>("Lead", LeadSchema);
