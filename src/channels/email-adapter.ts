import { createHmac } from 'node:crypto';
import { Resend } from 'resend';
import type { ChannelAdapter, OutboundMessage, SendResult, InboundMessage } from '../engagement/types.js';
import { env } from '../utils/env.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { isChannelHeldInShadow } from '../engagement/whitelist-guard.js';
import { logShadowSend } from '../engagement/dry-run.js';
import { createLogger } from '../utils/logger.js';
import { Conversation } from '../db/models/conversation.js';
import { buildThreadingHeaders, mintMessageId, toHeaderMessageId } from '../ops/email-envelope.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('email-adapter');

let resendInstance: Resend | null = null;

function getResend(): Resend {
  if (!resendInstance) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      if (env().AGENT_ENV !== 'local') {
        throw new Error(
          'RESEND_API_KEY is required in non-local environments. Set it in your .env or overlay.',
        );
      }
      // local dev: placeholder so smoke tests don't require a real key
      resendInstance = new Resend('re_placeholder');
    } else {
      resendInstance = new Resend(apiKey);
    }
  }
  return resendInstance;
}

export function generateUnsubscribeToken(leadId: string): string {
  const secret = process.env.UNSUBSCRIBE_SECRET;
  if (!secret) {
    // Reachable only when AGENT_ENV=local — env.ts's superRefine requires
    // UNSUBSCRIBE_SECRET in every other env, so env() parsing already fails at
    // boot before this branch could ever run there.
    log.warn('UNSUBSCRIBE_SECRET not set — using dev-secret (only safe in local)');
    return createHmac('sha256', 'dev-secret').update(leadId).digest('hex');
  }
  return createHmac('sha256', secret).update(leadId).digest('hex');
}

function buildUnsubUrl(leadId: string): string {
  const token = generateUnsubscribeToken(leadId);
  return `https://outreach.acme.example/unsub?lead=${encodeURIComponent(leadId)}&token=${token}`;
}

/** RFC 8058 one-click unsubscribe headers — POST target is the same /unsub route. */
export function unsubscribeHeaders(unsubUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

const INTENT_SUBJECTS: Record<string, string> = {
  pricing_question: 'Regarding our pricing for your bakery',
  demo_request: "Let's show you Acme in action",
  greeting: 'Hello from Acme',
  follow_up: 'Following up from Acme',
  objection_price: 'About Acme pricing — let me clarify',
  objection_trust: 'Building trust with Acme',
};

function intentToSubject(intentId?: string): string {
  if (intentId && INTENT_SUBJECTS[intentId]) return INTENT_SUBJECTS[intentId];
  return 'Regarding your bakery';
}

function htmlEscape(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Sender identity for the signature block. All optional — an unset field is
 *  simply omitted, so a half-filled config degrades to less signature rather
 *  than to "undefined" appearing in a customer's inbox. */
interface EmailSignature {
  name?: string;
  title?: string;
  company?: string;
  location?: string;
  website?: string;
  demo_url?: string;
  reply_to_hint?: string;
}

function signatureConfig(brand: string): EmailSignature {
  return (config().forBrand(brand).agent.outreach?.email?.signature ?? {}) as EmailSignature;
}

/**
 * DESIGN NOTE — deliberately restrained, and that is not laziness.
 *
 * For COLD B2B outreach a heavily designed HTML shell converts worse than a
 * message that looks typed: it reads as a campaign rather than a person, and
 * image-heavy multipart mail is a well-known spam signal on an unwarmed domain.
 * The copy here is conversational Hinglish signed "Acme team"; wrapping it
 * in a marketing banner fights the copy.
 *
 * So this adds IDENTITY, not decoration:
 *   - a real signature block (who is writing, from what company, where)
 *   - a physical address in the footer — expected by filters and by CAN-SPAM
 *     style norms, and its absence is itself a negative signal
 *   - one text link to the demo, no images, no tracking pixel, no tables
 *
 * If you later want a designed template, put it behind a config flag and A/B it
 * against this — do not assume prettier is better on cold traffic.
 */
function buildHtml(body: string, unsubUrl: string, sig: EmailSignature): string {
  const sigLines: string[] = [];
  if (sig.name) {
    sigLines.push(
      `<div style="font-weight:600;color:#222">${htmlEscape(sig.name)}</div>`,
    );
  }
  const roleLine = [sig.title, sig.company].filter(Boolean).join(', ');
  if (roleLine) sigLines.push(`<div>${htmlEscape(roleLine)}</div>`);
  if (sig.location) sigLines.push(`<div>${htmlEscape(sig.location)}</div>`);

  const links: string[] = [];
  if (sig.website) {
    links.push(
      `<a href="${htmlEscape(sig.website)}" style="color:#7a5c2e;text-decoration:none">${htmlEscape(
        sig.website.replace(/^https?:\/\//, ''),
      )}</a>`,
    );
  }
  if (sig.demo_url) {
    links.push(
      `<a href="${htmlEscape(sig.demo_url)}" style="color:#7a5c2e;text-decoration:none">3-min demo</a>`,
    );
  }
  if (links.length) sigLines.push(`<div style="margin-top:4px">${links.join(' &nbsp;·&nbsp; ')}</div>`);

  const signatureBlock = sigLines.length
    ? `<div style="margin-top:28px;padding-top:14px;border-top:2px solid #7a5c2e;font-size:13px;line-height:1.5;color:#555">
${sigLines.join('\n')}
</div>`
    : '';

  const addressLine = sig.location ? `${htmlEscape(sig.company ?? '')} · ${htmlEscape(sig.location)}<br/>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px 20px;color:#333;font-size:15px">
<div style="white-space:pre-wrap;line-height:1.65">${htmlEscape(body)}</div>
${signatureBlock}
<hr style="margin-top:32px;border:none;border-top:1px solid #eee"/>
<p style="font-size:11px;color:#999;margin-top:12px;line-height:1.5">
  ${addressLine}You received this because we believe Acme can help your bakery grow.<br/>
  <a href="${unsubUrl}" style="color:#999">Unsubscribe</a>
</p>
</div>
</body>
</html>`;
}

/**
 * Plain-text alternative. Resend sends multipart/alternative when both `html`
 * and `text` are supplied, and its ABSENCE is a real deliverability signal —
 * an HTML-only message is one of the cheapest spam heuristics there is. This
 * used to send `html` alone.
 *
 * Not a stripped copy of the HTML: the body is already plain text, so this is
 * the honest version of the same message.
 */
function buildText(body: string, unsubUrl: string, sig: EmailSignature): string {
  const parts = [body.trimEnd()];
  const sigLines = [
    sig.name,
    [sig.title, sig.company].filter(Boolean).join(', ') || undefined,
    sig.location,
    sig.website,
    sig.demo_url ? `3-min demo: ${sig.demo_url}` : undefined,
  ].filter(Boolean);
  if (sigLines.length) parts.push('--', sigLines.join('\n'));
  parts.push('', `Unsubscribe: ${unsubUrl}`);
  return parts.join('\n');
}

/** outreach.email.warm_from_split_enabled (default false). Also gates
 *  whether a send tags itself with `brand` (see the `tags` field in send()
 *  below) — with the split off, sends carry no tags, byte-identical to
 *  pre-phase behavior. */
function isWarmFromSplitEnabled(brand: string): boolean {
  return config().forBrand(brand).agent.outreach?.email?.warm_from_split_enabled ?? false;
}

/**
 * EMAIL_FROM_WARM/EMAIL_FROM_COLD split, gated by
 * outreach.email.warm_from_split_enabled (default false — cold-only, today's
 * behavior, no Conversation lookup at all). When enabled, a lead that has
 * already replied at least once in the sending conversation
 * (Conversation.total_inbound > 0) gets EMAIL_FROM_WARM; every other send
 * (including no conversation_id, e.g. a cold first touch) stays on
 * EMAIL_FROM_COLD.
 */
export async function resolveFromAddress(brand: string, conversationId: string | undefined): Promise<string> {
  const e = env();
  if (!isWarmFromSplitEnabled(brand) || !conversationId) return e.EMAIL_FROM_COLD;

  const conversation = await Conversation.findOne(withBrand(brand, { _id: conversationId }))
    .select('total_inbound')
    .lean();
  const isWarm = (conversation?.total_inbound ?? 0) > 0;
  return isWarm ? e.EMAIL_FROM_WARM : e.EMAIL_FROM_COLD;
}

type InboundHandler = (msg: InboundMessage) => Promise<void>;
let moduleInboundHandler: InboundHandler | null = null;

export function setInboundHandler(handler: InboundHandler): void {
  moduleInboundHandler = handler;
}

export function getInboundHandler(): InboundHandler | null {
  return moduleInboundHandler;
}

export class EmailAdapter implements ChannelAdapter {
  readonly kind = 'email' as const;
  // accountId not meaningful at the channel level for email — kept to satisfy interface.
  // Actual sender address is selected per-message via EMAIL_FROM_COLD/WARM.
  readonly accountId = 'email-default';

  async send(msg: OutboundMessage): Promise<SendResult> {
    const e = env();

    if (e.DRY_RUN) {
      log.info(
        { dry_run: true, to: msg.to, body_preview: msg.body.slice(0, 80) },
        'Email dry-run — not sent',
      );
      return { ok: true };
    }

    // resolve shadow through the SINGLE source guardSend uses,
    // `isChannelHeldInShadow(brand, 'email')`, instead of the old env-global
    // `config().agent.shadow_mode` self-decision. Canary keeps email autonomous
    // (shadow_in_nonprod:false → not held), a brand overlay that shadows email
    // holds it here too, and the result is an explicit shadow outcome (no
    // fabricated 'sent'). guardSend's gate-4 normally catches shadow first.
    const brand = msg.metadata.brand ?? defaultBrand();
    if (isChannelHeldInShadow(brand, 'email')) {
      log.info(
        { shadow: true, to: msg.to, brand, body_preview: msg.body.slice(0, 80) },
        'Email held in shadow — not sent',
      );
      return logShadowSend('email', { to: msg.to });
    }

    const from = await resolveFromAddress(brand, msg.metadata.conversation_id);

    // An operator-authored subject (typed in the ops console, or the `Re: `
    // subject inherited from the mail being answered) always wins over the
    // intent-derived default. Absent ⇒ the pre-existing derived-subject path.
    const subject = msg.metadata.email?.subject?.trim() || intentToSubject(msg.metadata.intent_id);
    const unsubUrl = buildUnsubUrl(msg.metadata.lead_id);
    const sig = signatureConfig(brand);
    const html = buildHtml(msg.body, unsubUrl, sig);
    // multipart/alternative — see buildText's note on why HTML-only is a
    // deliverability liability.
    const text = buildText(msg.body, unsubUrl, sig);

    // RFC 5322 threading. We mint our OWN Message-ID because Resend's `data.id`
    // is an internal handle, not a threading identifier — using it would produce
    // headers no mail client can resolve. Sending this pair is what makes a
    // multi-touch sequence collapse into a single thread in the prospect's
    // inbox instead of N unrelated cold emails.
    const rfcMessageId = mintMessageId(from);
    const threadingHeaders = buildThreadingHeaders({
      message_id: msg.metadata.email?.in_reply_to,
      references: msg.metadata.email?.references ?? [],
    });

    try {
      const resend = getResend();
      const { data, error } = await resend.emails.send(
        {
          from,
          to: [msg.to],
          subject,
          html,
          text,
          // only tag `brand` when the warm/cold split is enabled — this is
          // what resend-events.ts's extractEventBrand() reads back to
          // brand-scope the bounce lookup. With the split off (default), the
          // send payload carries no tags field at all, byte-identical to
          // pre-phase behavior.
          ...(isWarmFromSplitEnabled(brand) && { tags: [{ name: 'brand', value: brand }] }),
          headers: {
            ...unsubscribeHeaders(unsubUrl),
            'Message-ID': toHeaderMessageId(rfcMessageId),
            ...threadingHeaders,
          },
        },
        { idempotencyKey: msg.metadata.draft_id },
      );

      if (error) {
        log.error({ to: msg.to, error: error.message, name: error.name }, 'Resend API error');
        const status = (error as { statusCode?: number }).statusCode;
        return {
          ok: false,
          error: error.message,
          ...(status === 429 && { rate_limited: true }),
          ...(typeof status === 'number' && status >= 500 && { retryable: true }),
        };
      }

      log.info(
        { to: msg.to, provider_message_id: data?.id, rfc_message_id: rfcMessageId, threaded: Boolean(threadingHeaders['In-Reply-To']) },
        'Email sent via Resend',
      );
      return { ok: true, provider_message_id: data?.id, rfc_message_id: rfcMessageId, subject };
    } catch (err) {
      const message = (err as Error).message;
      log.error({ to: msg.to, error: message }, 'Resend send threw exception');
      throw err;
    }
  }

  async canSend(to: string): Promise<{ ok: boolean; reason?: string }> {
    if (!to.includes('@') || to.indexOf('@') === to.length - 1) {
      return { ok: false, reason: 'invalid_email_format' };
    }
    // guardSend() already enforced whitelist + dry-run at the orchestrator level — passthrough.
    return { ok: true };
  }

  onInbound(handler: (msg: InboundMessage) => Promise<void>): void {
    moduleInboundHandler = handler;
  }
}
