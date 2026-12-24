/**
 * SMS channel adapter — DLT-registered transactional SMS via
 * Exotel. Mirrors voice-adapter.ts's mock-first / real-Exotel-branch split:
 * this ships the deterministic mock branch (used whenever
 * AI_PROVIDER_MODE=mock or the Exotel/DLT env isn't fully configured) plus a
 * best-effort real-send branch, gated the same way.
 *
 * SMS is a TEXT channel (not a call) — unlike voice-adapter.ts, a send does
 * NOT persist its own log row; the Message document (created by the caller,
 * e.g. demo-reminder-runner.ts) is the single record, exactly like the
 * WhatsApp/Email adapters. Reached ONLY through guardSend()/executeDispatch()
 * (src/conversation/orchestrator.ts) — never call send() directly.
 *
 * Credentials: reuses VOICE_TELEPHONY_ACCOUNT_SID/API_KEY/API_SECRET/SUBDOMAIN
 * (the same Exotel account voice dials through) — no separate SMS credentials.
 * Only the DLT compliance ids (SMS_DLT_SENDER_ID/TEMPLATE_ID/ENTITY_ID) are new.
 */

import type {
  ChannelAdapter,
  ChannelKind,
  InboundMessage,
  OutboundMessage,
  SendResult,
} from '../engagement/types.js';
import type { SmsDltTemplateConfig } from '../config/types.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { sendToOperatorCritical } from '../telegram/bot.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { exotelStatusCallbackBaseUrl } from './voice-adapter.js';

const log = createLogger('sms-adapter');

// Test seam (mirrors voice-adapter.ts's __setVoiceFetch) — lets the real-send
// unit test drive send() with a fake fetch and no real network.
let smsFetch: typeof fetch = fetch;
export function __setSmsFetch(f: typeof fetch): void {
  smsFetch = f;
}

/** Abort the Exotel SMS fetch after this long so a hung/unreachable endpoint
 *  never stalls the caller (mirrors WA/voice's SEND_TIMEOUT_MS). */
const SEND_TIMEOUT_MS = 15000;

/** Env vars the real-send branch needs beyond the two keys the mock/real gate
 *  (isMockSms) already checks. Validated INSIDE sendReal — never in the gate —
 *  so AI_PROVIDER_MODE=mock stays deterministic with a partial config. */
const REAL_SMS_REQUIRED_ENV = [
  'VOICE_TELEPHONY_ACCOUNT_SID',
  'VOICE_TELEPHONY_API_KEY',
  'VOICE_TELEPHONY_API_SECRET',
  'SMS_DLT_SENDER_ID',
  'SMS_DLT_TEMPLATE_ID',
  'SMS_DLT_ENTITY_ID',
  'VOICE_TELEPHONY_WEBHOOK_BASE_URL',
  'VOICE_TELEPHONY_WEBHOOK_SECRET',
] as const;

/** Digits-only (E.164 without the leading '+') — Exotel wants bare digits. */
function digitsOnly(raw: string): string {
  return raw.replace(/[^\d]/g, '');
}

// Tiny deterministic string hash (same shape as account-selector.ts's
// hashSeed / voice-adapter.ts's deterministicIndex) — the same (to, body)
// always yields the same mock provider_message_id.
function deterministicIndex(seed: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % mod;
}

/** Mock only when explicitly requested. Missing live credentials are a failed
 *  send, never a fabricated provider acceptance. */
function isMockSms(): boolean {
  return env().AI_PROVIDER_MODE === 'mock';
}

export class SmsAdapter implements ChannelAdapter {
  readonly kind: ChannelKind = 'sms';
  // Per-instance accountId is meaningless at the adapter level (mirrors
  // Email/WhatsApp/Voice adapters) — the real account is resolved per send.
  accountId = 'sms-default';

  private inboundHandler: ((msg: InboundMessage) => Promise<void>) | null = null;

  async send(msg: OutboundMessage): Promise<SendResult> {
    if (isMockSms()) {
      return this.sendMock(msg);
    }
    return this.sendReal(msg);
  }

  private async sendMock(msg: OutboundMessage): Promise<SendResult> {
    const idx = deterministicIndex(`${msg.to}:${msg.body}`, 1_000_000);
    const providerId = `mock_sms_${idx}`;
    log.info(
      { to: msg.to, lead_id: msg.metadata.lead_id, mock: true },
      'SMS simulated (mock mode) — no real send',
    );
    return { ok: true, provider_message_id: providerId };
  }

  /**
   * Sends a real DLT-registered transactional SMS via Exotel's `Sms/send.json`
   * (BEST-EFFORT SHAPE — see buildExotelSmsRequest doc comment). Error
   * discipline mirrors voice-adapter.ts's sendReal: an EXPECTED provider error
   * response returns `{ok:false, error}` and never throws; only a
   * network/timeout failure (fetch throws) propagates so the caller's
   * counter/claim rollback runs.
   */
  private async sendReal(msg: OutboundMessage): Promise<SendResult> {
    const e = env();
    const missing = REAL_SMS_REQUIRED_ENV.filter((k) => !e[k]);
    if (missing.length > 0) {
      log.warn({ missing }, 'SMS real-send config incomplete — not sending');
      return { ok: false, error: `sms_config_missing:${missing.join(',')}` };
    }

    // DLT template registry gate — a TRAI/DLT regulatory
    // refuse-gate, same seriousness as voice-compliance.ts's DND/consent gates.
    // Every non-local REAL send must name a template_key registered in
    // outreach.sms.dlt_templates; a missing/unregistered key is REFUSED before
    // any provider call, with exactly one critical operator alert (the
    // pre-169 behavior — a silent log.warn on missing env — hid a compliance
    // misconfiguration from the operator entirely). AGENT_ENV=local is exempt
    // so local dev tinkering stays ungated (local never reaches a real
    // carrier without prod-grade env); the mock branch never reaches here.
    const templateKey = msg.sms_template_key;
    const entry = dltTemplateEntry(msg.metadata.brand, templateKey);
    if (e.AGENT_ENV !== 'local' && !entry) {
      return this.refuseDltUnregistered(msg, templateKey);
    }
    const dlt = resolveDltIds(entry);

    const req = buildExotelSmsRequest(msg, dlt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await smsFetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as ExotelSmsResponse;
      if (!res.ok || json.RestException) {
        const errMsg = json.RestException?.Message ?? `http_${res.status}`;
        log.warn({ to: msg.to, httpStatus: res.status, errMsg }, 'Exotel SMS send failed');
        return { ok: false, error: errMsg };
      }
      const sid = json.SMSMessage?.Sid;
      // Traceability: the exact DLT ids this send dispatched under
      // are auditable from this line + the request body built above.
      log.info(
        {
          to: msg.to,
          provider_message_id: sid,
          sms_template_key: templateKey ?? null,
          dlt_sender_id: dlt.sender_id,
          dlt_template_id: dlt.template_id,
          dlt_entity_id: dlt.entity_id,
        },
        'Exotel SMS sent',
      );
      return { ok: true, provider_message_id: sid };
    } catch (err) {
      const isAbort = (err as Error).name === 'AbortError';
      log.error(
        { to: msg.to, err: (err as Error).message, isAbort },
        'Exotel SMS send threw',
      );
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Refuse a non-local real send whose template_key is missing or not in the
   *  DLT registry. Fires exactly ONE critical operator alert per refusal —
   *  sendToOperatorCritical retries delivery internally with backoff and logs
   *  its own loud marker if Telegram is down, so no manual delivery-check
   *  boilerplate here. Never throws (a refusal must not trigger the caller's
   *  network-error retry path). */
  private async refuseDltUnregistered(
    msg: OutboundMessage,
    templateKey: string | undefined,
  ): Promise<SendResult> {
    const e = env();
    const brand = msg.metadata.brand ?? defaultBrand();
    log.error(
      {
        to: msg.to,
        lead_id: msg.metadata.lead_id,
        sms_template_key: templateKey ?? null,
        agent_env: e.AGENT_ENV,
        brand,
      },
      'SMS DLT gate: real send REFUSED — sms_template_key missing or not registered in outreach.sms.dlt_templates',
    );
    await sendToOperatorCritical(
      brand,
      `🛑 *SMS DLT gate — send refused*\n\nEnv: \`${e.AGENT_ENV}\`\nTo: \`${msg.to}\`\nLead: \`${msg.metadata.lead_id}\`\nTemplate key: \`${templateKey ?? '(none)'}\`\n\nEvery non-local SMS must dispatch under a DLT template registered in \`outreach.sms.dlt_templates\` (TRAI/DLT compliance). Register the template's ids in \`config/agent.yaml\` (or the env overlay) if this send is legitimate.`,
    );
    return {
      ok: false,
      error: templateKey ? `dlt_template_unregistered:${templateKey}` : 'dlt_template_key_missing',
    };
  }

  async canSend(to: string): Promise<{ ok: boolean; reason?: string }> {
    // guardSend() already enforced whitelist + dry-run + shadow at the caller
    // level — this is just the adapter-specific recipient sanity check.
    const digits = to.replace(/[^\d]/g, '');
    if (digits.length < 8 || digits.length > 15) {
      return { ok: false, reason: 'invalid_phone' };
    }
    return { ok: true };
  }

  onInbound(handler: (msg: InboundMessage) => Promise<void>): void {
    this.inboundHandler = handler;
    log.info('SMS inbound handler registered (inbound SMS replies would deliver here — no inbound-SMS route exists yet)');
  }

  /** Seam for a future inbound-SMS (reply) route, mirroring voice-adapter's
   *  deliverInbound. NOTE: delivery RECEIPTS deliberately do NOT flow through
   *  here — src/webhooks/sms.ts writes them straight onto the
   *  outbound Message row (outreach_metadata.sms_delivery), exactly like the
   *  WhatsApp status webhook and the voice CallLog updates. */
  async deliverInbound(msg: InboundMessage): Promise<void> {
    if (!this.inboundHandler) {
      log.warn('Inbound SMS event received but no handler registered yet');
      return;
    }
    await this.inboundHandler(msg);
  }
}

// ============================================================
// DLT template registry
// ============================================================
/** Look up a template_key in the brand-resolved `outreach.sms.dlt_templates`
 *  registry. `undefined` (no key, or key not registered) is what sendReal's
 *  non-local refuse-gate keys on. */
function dltTemplateEntry(
  brand: string | undefined,
  templateKey: string | undefined,
): SmsDltTemplateConfig | undefined {
  if (!templateKey) return undefined;
  const registry = config().forBrand(brand ?? defaultBrand()).agent.outreach?.sms?.dlt_templates;
  return registry?.[templateKey];
}

/** The DLT ids a real send dispatches under. */
export interface ResolvedDltIds {
  sender_id?: string;
  template_id?: string;
  entity_id?: string;
}

/** Registry entry ids override the global SMS_DLT_* env trio FIELD-BY-FIELD —
 *  an empty entry (`demo_reminder: {}` in base agent.yaml) means "registered,
 *  dispatch under the env trio's ids", byte-identical to the pre-registry
 *  behavior. With no entry at all (local-only path — non-local refuses first)
 *  the env trio alone applies, exactly as before. */
function resolveDltIds(entry: SmsDltTemplateConfig | undefined): ResolvedDltIds {
  const e = env();
  return {
    sender_id: entry?.sender_id ?? e.SMS_DLT_SENDER_ID,
    template_id: entry?.template_id ?? e.SMS_DLT_TEMPLATE_ID,
    entity_id: entry?.entity_id ?? e.SMS_DLT_ENTITY_ID,
  };
}

// ============================================================
// Exotel SMS request builder (BEST-EFFORT SHAPE)
// ============================================================
/**
 * Builds the Exotel `Sms/send.json` DLT-registered send request (phase
 * 73).
 *
 * ⚠️ BEST-EFFORT, NOT live-verified against a real Exotel sandbox (no
 * credentials yet) — same caveat as voice-adapter.ts's buildExotelDialRequest.
 * Every provider-specific field name lives in THIS ONE pure function so it can
 * be corrected against real docs/creds later without touching the rest of the
 * adapter.
 *
 * Pure + fetch-free → unit-testable by asserting the returned url/headers/body.
 */
export function buildExotelSmsRequest(
  msg: OutboundMessage,
  dlt?: ResolvedDltIds,
): { url: string; headers: Record<string, string>; body: string } {
  const e = env();
  const subdomain = e.VOICE_TELEPHONY_SUBDOMAIN; // defaulted to api.exotel.com in env.ts
  const sid = e.VOICE_TELEPHONY_ACCOUNT_SID ?? '';
  const url = `https://${subdomain}/v1/Accounts/${sid}/Sms/send.json`;

  // HTTP Basic: base64(API_KEY:API_SECRET) — same Exotel account voice dials through.
  const auth = Buffer.from(
    `${e.VOICE_TELEPHONY_API_KEY ?? ''}:${e.VOICE_TELEPHONY_API_SECRET ?? ''}`,
  ).toString('base64');

  // DLT ids come from the resolved registry entry (entry-over-env,
  // see resolveDltIds); the bare-env default keeps this function's one-arg
  // call shape (unit tests, pre-registry callers) byte-identical.
  const ids = dlt ?? resolveDltIds(undefined);
  const brand = msg.metadata.brand ?? defaultBrand();
  const statusCallbackBase = exotelStatusCallbackBaseUrl(
    e.VOICE_TELEPHONY_WEBHOOK_BASE_URL ?? '',
    e.VOICE_TELEPHONY_WEBHOOK_SECRET ?? '',
  );
  const statusCallback =
    `${statusCallbackBase}/webhook/sms/exotel-status?brand=${encodeURIComponent(brand)}`;

  const params = new URLSearchParams();
  params.set('From', ids.sender_id ?? '');
  params.set('To', digitsOnly(msg.to));
  params.set('Body', msg.body);
  // DLT compliance ids — required by TRAI for every registered-template send.
  params.set('DltEntityId', ids.entity_id ?? '');
  params.set('DltTemplateId', ids.template_id ?? '');
  // Per-send DLR correlation. Basic auth is embedded in the callback URL by
  // the shared voice/SMS helper; brand is only the tenant lookup key and is
  // validated again by the receiver.
  params.set('StatusCallback', statusCallback);

  return {
    url,
    headers: {
      authorization: `Basic ${auth}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  };
}

// Minimal Exotel Sms/send.json response shape (only what we read).
interface ExotelSmsResponse {
  SMSMessage?: { Sid?: string; Status?: string };
  RestException?: { Code?: number; Message?: string; Status?: number };
}

// Singleton
let instance: SmsAdapter | null = null;
export function getSmsAdapter(): SmsAdapter {
  if (!instance) instance = new SmsAdapter();
  return instance;
}
