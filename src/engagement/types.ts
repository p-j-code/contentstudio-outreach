/**
 * All channel adapters (WhatsApp, Instagram, Email) implement this interface.
 * Keeps the engagement layer uniform.
 */

// Widened to `string` (was 'whatsapp'|'instagram'|'email').
// Drops compile-time exhaustiveness so unrecognized account channels pass through
// best-effort instead of being type-rejected. See src/engagement/account-selector.ts.
export type ChannelKind = string;

export interface OutboundMessage {
  to: string; // phone number / IG handle / email address
  body: string;
  template_id?: string; // for WhatsApp templates (the approved template name)
  template_language?: string; // BCP-47 / WhatsApp code (e.g. 'en', 'hi'); defaults 'en'
  template_params?: string[]; // positional body params ({{1}}, {{2}}, ...)
  /** SMS DLT template registry key. Names the
   *  `outreach.sms.dlt_templates` entry whose TRAI/DLT ids this send dispatches
   *  under. REQUIRED for every non-local real SMS send — sms-adapter.ts's
   *  sendReal REFUSES (+ one critical operator alert) when it's missing or
   *  unregistered. Mock/local sends and non-SMS adapters ignore this field.
   *  Rides on the draft as Message.outreach_metadata.sms_template_key;
   *  executeDispatch threads it here. */
  sms_template_key?: string;
  /** WhatsApp voice-note / audio media. When set, the WhatsApp adapter
   *  uploads these bytes to Meta's `/media` endpoint to obtain a `media_id`,
   *  then sends a `type:'audio'` message referencing it — through the SAME
   *  send()/canSend/guardSend path as text and template sends (no parallel,
   *  ungated path). A voice note has no `template_id`, so it is treated as a
   *  free-form send: canSend()'s opt-in + the 24h-window gates apply exactly
   *  as they do for free-form text. Non-WhatsApp adapters ignore this field. */
  audio?: {
    bytes: Buffer;
    mime_type: string; // e.g. 'audio/mpeg' (mp3), 'audio/ogg' (opus voice note)
  };
  account_id: string; // which configured account sends this
  metadata: {
    lead_id: string;
    draft_id: string;
    variant_id?: string;
    intent_id?: string;
    asset_tracking_ids?: string[]; // for UTM-style asset tracking
    /** Brand of the originating draft. Lets guardSend()
     *  resolve shadow_mode / pause per brand so brands can sit at different
     *  rollout stages. Optional + defaulted to defaultBrand() in the guard —
     *  single-brand senders never set it and behave identically. */
    brand?: string;
    /** The draft's Conversation _id. Lets the email adapter look up
     *  Conversation.total_inbound to decide EMAIL_FROM_WARM vs EMAIL_FROM_COLD
     *  when outreach.email.warm_from_split_enabled is on. Optional — absent
     *  whenever the caller has no conversation context (e.g. a test send). */
    conversation_id?: string;
    /** Email envelope inputs threaded from the draft's stored
     *  `outreach_metadata.email` (see src/ops/email-envelope.ts). `subject`
     *  overrides the adapter's intent-derived default — it is what an operator
     *  typed in the ops console, or the `Re: ` subject inherited from the
     *  message being replied to. `in_reply_to`/`references` become the RFC 5322
     *  threading headers so a sequence lands as ONE thread in the prospect's
     *  client instead of N unrelated cold emails. All optional: absent means
     *  "derive the subject, send as a thread root" — the pre-existing behavior.
     *  Non-email adapters ignore this field. */
    email?: {
      subject?: string;
      in_reply_to?: string;
      references?: string[];
    };
    /** Voice channel: the selector-chosen `VOICE:<script>/<letter>`
     *  bandit arm label for a touch-runner-initiated call. voice-runner threads
     *  it here so the voice adapter persists the REAL selected arm on the CallLog
     *  (instead of the static `VOICE:mock_opener/A` placeholder) and 171's
     *  creditVoiceCallOutcome credits a genuine arm. Other adapters ignore it. */
    variant_label?: string;
    /** Voice-only, internal proof that placeCallForLead passed the atomic
     * per-lead cap gate. The adapter refuses a real provider call without one.
     * Mock sends never carry or consume this authorization. */
    voice_attempt_authorization?:
      | { kind: 'reservation'; token: string }
      | { kind: 'cap_disabled' };
  };
}

export interface InboundMessage {
  from: string;
  body: string;
  channel: ChannelKind;
  account_id: string;
  /** The RAW receiving identifier this inbound arrived on — WhatsApp's
   *  `phone_number_id` / Instagram's account id (`recipient.id` / `entry.id`).
   *  This is the key `brandForAccount()` resolves to a brand (
   *  41). It is DISTINCT from `account_id`, which the webhooks have already
   *  resolved to an Account Mongo `_id` (and which can be empty when no Account
   *  matched). Set by the webhooks; absent/empty ⇒ `brandForAccount` falls back
   *  to `defaultBrand()` (the inbound is still processed, never dropped). */
  receiving_id?: string;
  /** The provider's native message id for this inbound delivery — WhatsApp's
   *  `wamid`, Instagram's `mid`, or the email dedup key (Message-Id / content
   *  hash fallback). Set by the webhooks (they already extract it for their
   *  own Redis dedup key) and threaded through so handleInbound() can stamp
   *  it on the created Message. This is what makes each webhook's DB dedup
   *  backstop (`Message.findOne({provider_message_id, direction:'inbound'})`)
   *  actually match — without it that query always returned zero rows. */
  provider_message_id?: string;
  /** Channel-specific raw payload for debugging */
  raw: unknown;
  received_at: Date;
}

export interface SendResult {
  ok: boolean;
  provider_message_id?: string;
  /** Email only: the RFC-2822 Message-ID this send was stamped with (angle
   *  brackets stripped). DISTINCT from `provider_message_id`, which is Resend's
   *  internal id and is NOT a threading identifier. The dispatch layer persists
   *  this on the draft so the next reply can build `In-Reply-To`/`References`
   *  against it. Absent for non-email channels, dry-run and shadow outcomes. */
  rfc_message_id?: string;
  /** Email only: the subject line actually sent, so the dispatch layer can
   *  persist what landed in the inbox rather than re-deriving it later. */
  subject?: string;
  error?: string;
  /** If true, our daily cap is exhausted for this account */
  rate_limited?: boolean;
  /** Provider explicitly returned a transient failure (for example HTTP 5xx).
   *  Safe for the BullMQ worker to retry under the draft idempotency key. */
  retryable?: boolean;
  /** the channel is held in shadow for this (brand, channel)
   *  per `isChannelHeldInShadow()` — the SINGLE shadow source, shared with
   *  guardSend. An adapter that resolves shadow this way returns
   *  `{ ok: true, shadow: true }` (NO fabricated `provider_message_id`) so the
   *  dispatch layer records an explicit shadow outcome instead of a fake
   *  `shadow_<ts>` 'sent'. In the normal send path guardSend's gate-4 catches
   *  shadow BEFORE the adapter is reached; this is the adapter-side backstop. */
  shadow?: boolean;
  /** WhatsApp only: the adapter's send-time cost estimate
   *  (inferCostInr — category unknown until the delivery webhook lands, so
   *  it assumes the priciest 'marketing' category). The caller records this
   *  on the Message's outreach_metadata.wa_delivery.cost_inr immediately so
   *  an in-flight send never shows zero/null cost; the webhook overwrites it
   *  with Meta's authoritative per-category figure once delivery confirms.
   *  Other adapters leave this undefined. */
  cost_inr?: number;
}

/** Context needed by adapter-side compliance checks. `brand`/`account_id`
 * are optional only for backwards-compatible direct callers; the dispatch
 * spine always supplies the persisted draft values. */
export interface CanSendOptions {
  isTemplate?: boolean;
  brand?: string;
  account_id?: string;
}

export interface ChannelAdapter {
  kind: ChannelKind;
  /** Account id (from accounts.yaml) this adapter is bound to */
  accountId: string;

  send(msg: OutboundMessage): Promise<SendResult>;

  /**
   * Whether we can send right now to this lead via this account
   * (respects daily caps, working hours, sticky-account rule, opt-outs).
   *
   * `opts.isTemplate` (WhatsApp only): true when this dispatch is an approved
   * TEMPLATE send (the legal cold first-contact path) rather than a free-form
   * message. The WhatsApp adapter scopes its opt-in requirement to free-form
   * sends — a cold template is allowed to a not-yet-opted-in lead, free-form is
   * not. Other adapters ignore it.
   */
  canSend(_to: string, _opts?: CanSendOptions): Promise<{ ok: boolean; reason?: string }>;

  /**
   * Subscribe to inbound messages. Called once at startup; the adapter
   * delivers messages via the callback as they arrive (webhook, polling, etc.)
   */
  onInbound(handler: (msg: InboundMessage) => Promise<void>): void;
}
