/**
 * Email envelope — the RFC-822 metadata an ops UI needs to render a real email
 * chain, and that a recipient's mail client needs to thread our replies.
 *
 * WHY THIS EXISTS
 * ---------------
 * Before this module the system stored a bare `Message.body` string and nothing
 * else about the mail:
 *   - the SUBJECT was derived at send time from a 6-entry map in email-adapter
 *     (`intentToSubject`) and then thrown away, so no reader could ever know
 *     what subject line actually landed in the prospect's inbox;
 *   - no `Message-ID` / `In-Reply-To` / `References` were ever set, so every
 *     send opened a BRAND NEW thread in the recipient's client — a five-touch
 *     sequence looked like five unrelated cold emails rather than one
 *     conversation, which is both a UX and a deliverability liability;
 *   - inbound mail arrived carrying `subject`, `body_html` and the RFC-2822
 *     `message_id` (see webhooks/email-inbound.ts, which forwards them in the
 *     job payload's `raw`) and `handleInbound` dropped all three on the floor.
 *
 * WHERE IT IS STORED
 * ------------------
 * On `Message.outreach_metadata.email` — the already-`Mixed` bag. This is the
 * sanctioned way to add per-message data in this codebase (see touch-runner's
 * `cold_outbound` key and the `approval_timeout_sweep` precedent): message.ts
 * fans out to every write path, so it stays untouched.
 *
 * THREADING SEMANTICS (RFC 5322)
 * -------------------------------------
 * Every outbound mail gets a Message-ID we mint ourselves (the provider's id is
 * NOT the RFC Message-ID and cannot be used for threading). A reply carries:
 *   In-Reply-To: <the message-id of the message being answered>
 *   References:  <the full ancestor chain, oldest first, then the parent>
 * Clients thread on References first and fall back to In-Reply-To.
 *
 * BACK-FILL: threading is forward-only. Mail already sent had no Message-ID, so
 * it can never be retro-threaded in anyone's inbox. The ops UI still renders the
 * full internal history, because that is reconstructed from Message rows rather
 * than from headers.
 */

import { randomUUID } from 'node:crypto';

/** Cap mirroring common MTA limits; References grows without bound otherwise. */
const MAX_REFERENCES = 20;

/**
 * Persisted email envelope. Every field optional — this rides on a Mixed bag
 * that pre-existing documents do not have, so every reader must tolerate its
 * total absence rather than assume a shape.
 */
export interface EmailEnvelope {
  /** The subject line as it actually went out / came in. */
  subject?: string;
  /** Rendered HTML part (outbound: what we sent; inbound: what they sent). */
  html?: string;
  /** Plain-text alternative. */
  text?: string;
  /** RFC-2822 Message-ID of THIS message, angle brackets stripped. */
  message_id?: string;
  /** Message-ID this message replies to, angle brackets stripped. */
  in_reply_to?: string;
  /** Ancestor Message-IDs, oldest first, angle brackets stripped. */
  references?: string[];
  /** Envelope sender (outbound: our From; inbound: their From). */
  from?: string;
  /** Envelope recipient. */
  to?: string;
}

/** Strip the surrounding angle brackets a raw header value carries. */
export function normalizeMessageId(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^<+|>+$/g, '').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Wrap a bare id back into header form. */
export function toHeaderMessageId(id: string): string {
  return `<${id.replace(/^<+|>+$/g, '')}>`;
}

/**
 * Parse a `References:` header (whitespace-separated angle-bracketed ids) into
 * bare ids. Tolerates the comma-separated form some clients emit.
 */
export function parseReferences(raw: string | undefined | null): string[] {
  if (typeof raw !== 'string') return [];
  const matches = raw.match(/<[^<>]+>/g);
  if (matches) {
    return matches.map((m) => normalizeMessageId(m)).filter((v): v is string => Boolean(v));
  }
  return raw
    .split(/[\s,]+/)
    .map((part) => normalizeMessageId(part))
    .filter((v): v is string => Boolean(v));
}

/**
 * Mint a Message-ID for an outbound mail. The domain half must be a domain we
 * plausibly own or receiving MTAs treat the header as forged — so it is derived
 * from the sending address rather than invented.
 */
export function mintMessageId(fromAddress: string): string {
  const at = fromAddress.lastIndexOf('@');
  const domain = at >= 0 ? fromAddress.slice(at + 1).trim() : '';
  const safeDomain = /^[a-zA-Z0-9.-]+$/.test(domain) && domain.length > 0 ? domain : 'outreach.acme-mail.example';
  return `${randomUUID()}@${safeDomain}`;
}

/**
 * Build the threading headers for a reply, given the envelope of the message
 * being replied to. Returns an empty object when there is no parent (a cold
 * first touch), which is correct: a thread root carries neither header.
 */
export function buildThreadingHeaders(
  parent: EmailEnvelope | undefined,
): { 'In-Reply-To'?: string; References?: string } {
  const parentId = normalizeMessageId(parent?.message_id);
  if (!parentId) return {};

  const chain = [...(parent?.references ?? []), parentId]
    .map((id) => normalizeMessageId(id))
    .filter((v): v is string => Boolean(v));

  // De-duplicate while preserving order, then keep the OLDEST root plus the most
  // recent ancestors — RFC 5322.4's recommended trimming strategy, which
  // keeps the thread root (what clients group on) even when the chain is long.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const id of chain) {
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }
  const trimmed =
    deduped.length > MAX_REFERENCES
      ? [deduped[0]!, ...deduped.slice(deduped.length - (MAX_REFERENCES - 1))]
      : deduped;

  return {
    'In-Reply-To': toHeaderMessageId(parentId),
    References: trimmed.map(toHeaderMessageId).join(' '),
  };
}

/**
 * The reference chain a NEW message should persist, given its parent. This is
 * the parent's own chain plus the parent itself — i.e. what the outgoing
 * `References` header contains, stored so the NEXT reply can extend it without
 * re-reading headers.
 */
export function nextReferences(parent: EmailEnvelope | undefined): string[] {
  const parentId = normalizeMessageId(parent?.message_id);
  if (!parentId) return [];
  const chain = [...(parent?.references ?? []), parentId]
    .map((id) => normalizeMessageId(id))
    .filter((v): v is string => Boolean(v));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of chain) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > MAX_REFERENCES ? [out[0]!, ...out.slice(out.length - (MAX_REFERENCES - 1))] : out;
}

/**
 * A reply keeps the parent's subject with a single `Re: ` prefix — stacking
 * `Re: Re: Re:` is the classic tell of a machine-generated thread.
 */
export function replySubject(parentSubject: string | undefined): string | undefined {
  const base = parentSubject?.trim();
  if (!base) return undefined;
  return /^re:\s*/i.test(base) ? base : `Re: ${base}`;
}

/**
 * Extract the envelope from an inbound email webhook's raw payload.
 *
 * webhooks/email-inbound.ts already parses `{from, to, message_id, subject,
 * body_html, ...}` and forwards the whole body as the job's `raw` — this reads
 * it back so handleInbound can persist what was previously discarded. Returns
 * undefined for non-email channels or an unrecognisable payload, so the caller
 * can spread it unconditionally.
 */
export function envelopeFromInboundRaw(raw: unknown): EmailEnvelope | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;

  const envelope: EmailEnvelope = {};
  if (typeof p.subject === 'string' && p.subject.trim()) envelope.subject = p.subject.trim();
  if (typeof p.body_html === 'string' && p.body_html.trim()) envelope.html = p.body_html;
  if (typeof p.body_text === 'string' && p.body_text.trim()) envelope.text = p.body_text;
  if (typeof p.from === 'string') envelope.from = p.from;
  if (typeof p.to === 'string') envelope.to = p.to;

  const messageId = normalizeMessageId(typeof p.message_id === 'string' ? p.message_id : undefined);
  if (messageId) envelope.message_id = messageId;

  const inReplyTo = normalizeMessageId(typeof p.in_reply_to === 'string' ? p.in_reply_to : undefined);
  if (inReplyTo) envelope.in_reply_to = inReplyTo;

  const references = parseReferences(typeof p.references === 'string' ? p.references : undefined);
  if (references.length) envelope.references = references;

  return Object.keys(envelope).length > 0 ? envelope : undefined;
}

/** Read the envelope off a Message's Mixed metadata bag, tolerating absence. */
export function readEnvelope(outreachMetadata: unknown): EmailEnvelope | undefined {
  if (!outreachMetadata || typeof outreachMetadata !== 'object') return undefined;
  const bag = (outreachMetadata as { email?: unknown }).email;
  if (!bag || typeof bag !== 'object') return undefined;
  const raw = bag as Record<string, unknown>;
  const envelope: EmailEnvelope = {};
  if (typeof raw.subject === 'string') envelope.subject = raw.subject;
  if (typeof raw.html === 'string') envelope.html = raw.html;
  if (typeof raw.text === 'string') envelope.text = raw.text;
  if (typeof raw.message_id === 'string') envelope.message_id = raw.message_id;
  if (typeof raw.in_reply_to === 'string') envelope.in_reply_to = raw.in_reply_to;
  if (Array.isArray(raw.references)) {
    envelope.references = raw.references.filter((v): v is string => typeof v === 'string');
  }
  if (typeof raw.from === 'string') envelope.from = raw.from;
  if (typeof raw.to === 'string') envelope.to = raw.to;
  return envelope;
}
