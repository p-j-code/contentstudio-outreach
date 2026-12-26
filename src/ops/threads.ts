/**
 * Thread reader — turns Message rows into the conversation view the ops console
 * renders. Read-only: nothing here mutates.
 *
 * IDENTITY MODEL (the part that is easy to get wrong)
 * ---------------------------------------------------
 * A Conversation is unique per `(contact_id, channel)`, NOT per lead — see the
 * partial unique index in db/models/conversation.ts. One bakery (Lead)
 * can therefore have SEVERAL email threads: the owner, the buyer, the person who
 * actually answers. `listThreadsForLead` returns them all, each labelled with its
 * contact, rather than melting them into one misleading stream.
 *
 * ORDERING / THREADING
 * --------------------
 * Messages sort by `sent_at ?? createdAt` — an outbound draft has no `sent_at`
 * until it is dispatched, so falling back to `createdAt` keeps a pending draft
 * pinned in the right place instead of at the epoch.
 *
 * Where RFC-822 headers exist (`outreach_metadata.email.in_reply_to`) we also
 * expose the parent link so the UI can show reply structure. Messages written
 * before the envelope existed have no headers and render chronologically — the
 * UI labels that honestly rather than inventing a tree.
 */

import { Types } from 'mongoose';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { Lead } from '../db/models/lead.js';
import { Contact } from '../db/models/contact.js';
import { DeliveryAttempt } from '../db/models/delivery-attempt.js';
import { withBrand } from '../db/brand-scope.js';
import { readEnvelope } from './email-envelope.js';
import { opsFail, opsOk, type OpsResult } from './types.js';

/** Hard ceiling so one pathological thread cannot exhaust the process. */
const MAX_THREAD_MESSAGES = 500;

export interface OpsThreadSummary {
  conversation_id: string;
  channel: string;
  contact: { id: string | null; name: string | null; role: string | null; address: string | null };
  total_inbound: number;
  total_outbound: number;
  total_turns: number;
  last_activity_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  avg_sentiment: string | null;
  closed: boolean;
  /** Subject of the most recent message that had one — the thread's title. */
  subject: string | null;
  /** Count of drafts on this thread awaiting an operator decision. */
  pending_drafts: number;
}

export interface OpsThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  channel: string;
  body: string;
  /** Email only — the rendered HTML part, when we captured one. */
  html: string | null;
  subject: string | null;
  from: string | null;
  to: string | null;
  created_at: string;
  /** Optimistic-concurrency token the editor echoes back on edit/send/regenerate.
   *  Without it those routes cannot detect that Telegram changed the draft since
   *  this thread was rendered, and would silently act on stale text. */
  updated_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  approval_status: string | null;
  approval_mode: string | null;
  /** Present when the operator edited this draft — the pre-edit text. */
  original_draft: string | null;
  variant_label: string | null;
  source: string | null;
  ai_model: string | null;
  ai_cost_inr: number | null;
  sentiment: { label: string | null; confidence: number | null } | null;
  hallucination_flags: number;
  hallucination_detail: { unsupported_claims: string[]; price_mismatches: string[]; unfilled_blanks: string[] } | null;
  provider_message_id: string | null;
  rfc_message_id: string | null;
  in_reply_to: string | null;
  /** id of the message in THIS thread that `in_reply_to` resolves to, if any. */
  parent_id: string | null;
  sent_manually: boolean;
  /** Latest delivery attempt state, for diagnosing a stuck or failed send. */
  delivery: { state: string; error: string | null } | null;
  /** True when this row is an un-sent draft awaiting an operator decision. */
  is_draft: boolean;
}

type LeanConversation = {
  _id: Types.ObjectId;
  channel: string;
  contact_id?: Types.ObjectId;
  total_inbound?: number;
  total_outbound?: number;
  total_turns?: number;
  last_activity_at?: Date;
  last_inbound_at?: Date;
  last_outbound_at?: Date;
  avg_sentiment?: string;
  closed?: boolean;
  createdAt?: Date;
};

const DRAFT_STATUSES = new Set(['pending', 'approved', 'edited', 'queued', 'dispatch_failed', 'sending']);

function iso(value: unknown): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/**
 * All threads for a lead on a channel (or every channel when `channel` is
 * omitted). Sorted most-recently-active first, which is how an operator triages.
 */
export async function listThreadsForLead(
  brand: string,
  leadId: string,
  channel?: string,
): Promise<OpsResult<{ threads: OpsThreadSummary[] }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const filter: Record<string, unknown> = { lead_id: new Types.ObjectId(leadId) };
  if (channel) filter['channel'] = channel;

  const conversations = (await Conversation.find(withBrand(brand, filter))
    .sort({ last_activity_at: -1, createdAt: -1 })
    .limit(100)
    .lean()) as unknown as LeanConversation[];

  if (conversations.length === 0) return opsOk({ threads: [] });

  const contactIds = conversations
    .map((c) => c.contact_id)
    .filter((id): id is Types.ObjectId => Boolean(id));
  const contacts = contactIds.length
    ? await Contact.find(withBrand(brand, { _id: { $in: contactIds } }))
        .select('name role channels')
        .lean()
    : [];
  const contactById = new Map(contacts.map((c) => [String(c._id), c]));

  const conversationIds = conversations.map((c) => c._id);

  // One grouped pass for the per-thread facts that need the Message collection,
  // rather than N queries in a loop.
  const perThread = await Message.aggregate<{
    _id: Types.ObjectId;
    pending_drafts: number;
    last_subject: string | null;
  }>([
    // Aggregations bypass the brand guard middleware entirely, so `brand` is
    // matched by hand here — the rule called out.
    { $match: { brand, conversation_id: { $in: conversationIds } } },
    { $sort: { createdAt: 1 } },
    {
      $group: {
        _id: '$conversation_id',
        pending_drafts: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$direction', 'outbound'] },
                  { $in: ['$approval.status', ['pending', 'edited', 'dispatch_failed']] },
                ],
              },
              1,
              0,
            ],
          },
        },
        last_subject: { $last: '$outreach_metadata.email.subject' },
      },
    },
  ]);
  const statsById = new Map(perThread.map((s) => [String(s._id), s]));

  const threads: OpsThreadSummary[] = conversations.map((c) => {
    const contact = c.contact_id ? contactById.get(String(c.contact_id)) : undefined;
    const stats = statsById.get(String(c._id));
    const address =
      c.channel === 'email'
        ? (contact?.channels?.email?.address ?? null)
        : c.channel === 'whatsapp'
          ? (contact?.channels?.whatsapp?.number ?? null)
          : (contact?.channels?.instagram?.handle ?? null);

    return {
      conversation_id: String(c._id),
      channel: c.channel,
      contact: {
        id: c.contact_id ? String(c.contact_id) : null,
        name: contact?.name ?? null,
        role: contact?.role ?? null,
        address,
      },
      total_inbound: c.total_inbound ?? 0,
      total_outbound: c.total_outbound ?? 0,
      total_turns: c.total_turns ?? 0,
      last_activity_at: iso(c.last_activity_at),
      last_inbound_at: iso(c.last_inbound_at),
      last_outbound_at: iso(c.last_outbound_at),
      avg_sentiment: c.avg_sentiment ?? null,
      closed: c.closed === true,
      subject: (typeof stats?.last_subject === 'string' ? stats.last_subject : null) ?? null,
      pending_drafts: stats?.pending_drafts ?? 0,
    };
  });

  return opsOk({ threads });
}

/**
 * Every message in one thread, oldest first — the full chain, including drafts
 * that have not been sent, so an operator sees exactly what the agent is about
 * to say next in the context of everything already said.
 */
export async function getThread(
  brand: string,
  conversationId: string,
  limit = MAX_THREAD_MESSAGES,
): Promise<
  OpsResult<{
    conversation: OpsThreadSummary;
    lead: { id: string; business_name: string; pipeline_stage: string | null } | null;
    messages: OpsThreadMessage[];
    truncated: boolean;
  }>
> {
  if (!Types.ObjectId.isValid(conversationId)) {
    return opsFail('invalid', 'conversation id is not a valid ObjectId');
  }

  const conversation = (await Conversation.findOne(
    withBrand(brand, { _id: new Types.ObjectId(conversationId) }),
  ).lean()) as unknown as (LeanConversation & { lead_id: Types.ObjectId }) | null;
  if (!conversation) return opsFail('not_found', 'conversation not found');

  const capped = Math.min(Math.max(1, limit), MAX_THREAD_MESSAGES);
  // Fetch one extra to detect truncation without a second count query.
  const rows = await Message.find(withBrand(brand, { conversation_id: conversation._id }))
    .sort({ sent_at: 1, createdAt: 1 })
    .limit(capped + 1)
    .lean();

  const truncated = rows.length > capped;
  const page = truncated ? rows.slice(0, capped) : rows;

  // Latest delivery attempt per message, so a failed/stuck send is visible in
  // the thread rather than only in the logs.
  const messageIds = page.map((m) => m._id as Types.ObjectId);
  const attempts = messageIds.length
    ? await DeliveryAttempt.find(withBrand(brand, { message_id: { $in: messageIds } }))
        .sort({ createdAt: 1 })
        .lean()
    : [];
  const attemptByMessage = new Map<string, { state?: string; error?: string }>();
  for (const a of attempts) {
    // Sorted ascending, so the last write per id wins = the most recent attempt.
    attemptByMessage.set(String((a as { message_id?: Types.ObjectId }).message_id), a as { state?: string; error?: string });
  }

  const threadList = await listThreadsForLead(brand, String(conversation.lead_id), conversation.channel);
  const summary =
    (threadList.ok ? threadList.data.threads.find((t) => t.conversation_id === String(conversation._id)) : undefined) ??
    null;

  const leadDoc = await Lead.findOne(withBrand(brand, { _id: conversation.lead_id }))
    .select('business_name pipeline_stage')
    .lean();

  // message_id → our row id, so `in_reply_to` can be resolved to a parent the
  // UI can actually link to. Built from this thread only: a cross-thread parent
  // is not something the UI can scroll to, so it stays null rather than lying.
  const idByRfcMessageId = new Map<string, string>();
  for (const row of page) {
    const envelope = readEnvelope((row as { outreach_metadata?: unknown }).outreach_metadata);
    if (envelope?.message_id) idByRfcMessageId.set(envelope.message_id, String(row._id));
  }

  const messages: OpsThreadMessage[] = page.map((row) => {
    const meta = (row as { outreach_metadata?: Record<string, unknown> }).outreach_metadata;
    const envelope = readEnvelope(meta);
    const approval = (row as { approval?: { status?: string; mode?: string; original_draft?: string } }).approval;
    const sentiment = (row as { sentiment?: { label?: string; confidence?: number } }).sentiment;
    const check = (row as {
      hallucination_check?: { unsupported_claims?: string[]; price_mismatches?: string[]; unfilled_blanks?: string[] };
    }).hallucination_check;
    const attempt = attemptByMessage.get(String(row._id));
    const status = approval?.status ?? null;

    return {
      id: String(row._id),
      direction: (row as { direction: 'inbound' | 'outbound' }).direction,
      channel: (row as { channel: string }).channel,
      body: (row as { body: string }).body,
      html: envelope?.html ?? null,
      subject: envelope?.subject ?? null,
      from: envelope?.from ?? null,
      to: envelope?.to ?? null,
      created_at: iso((row as { createdAt?: Date }).createdAt) ?? new Date(0).toISOString(),
      updated_at:
        iso((row as { updatedAt?: Date }).updatedAt) ??
        iso((row as { createdAt?: Date }).createdAt) ??
        new Date(0).toISOString(),
      sent_at: iso((row as { sent_at?: Date }).sent_at),
      delivered_at: iso((row as { delivered_at?: Date }).delivered_at),
      read_at: iso((row as { read_at?: Date }).read_at),
      approval_status: status,
      approval_mode: approval?.mode ?? null,
      original_draft: approval?.original_draft ?? null,
      variant_label: (row as { variant_label?: string }).variant_label ?? null,
      source: (row as { source?: string }).source ?? null,
      ai_model: (row as { ai_model?: string }).ai_model ?? null,
      ai_cost_inr: (row as { ai_cost_inr?: number }).ai_cost_inr ?? null,
      sentiment: sentiment?.label ? { label: sentiment.label, confidence: sentiment.confidence ?? null } : null,
      hallucination_flags: (row as { hallucination_flags?: number }).hallucination_flags ?? 0,
      hallucination_detail: check
        ? {
            unsupported_claims: check.unsupported_claims ?? [],
            price_mismatches: check.price_mismatches ?? [],
            unfilled_blanks: check.unfilled_blanks ?? [],
          }
        : null,
      provider_message_id: (row as { provider_message_id?: string }).provider_message_id ?? null,
      rfc_message_id: envelope?.message_id ?? null,
      in_reply_to: envelope?.in_reply_to ?? null,
      parent_id: envelope?.in_reply_to ? (idByRfcMessageId.get(envelope.in_reply_to) ?? null) : null,
      sent_manually: (row as { sent_manually?: boolean }).sent_manually === true,
      delivery: attempt ? { state: attempt.state ?? 'unknown', error: attempt.error ?? null } : null,
      is_draft:
        (row as { direction: string }).direction === 'outbound' && status !== null && DRAFT_STATUSES.has(status),
    };
  });

  return opsOk({
    conversation:
      summary ?? {
        conversation_id: String(conversation._id),
        channel: conversation.channel,
        contact: { id: null, name: null, role: null, address: null },
        total_inbound: conversation.total_inbound ?? 0,
        total_outbound: conversation.total_outbound ?? 0,
        total_turns: conversation.total_turns ?? 0,
        last_activity_at: iso(conversation.last_activity_at),
        last_inbound_at: iso(conversation.last_inbound_at),
        last_outbound_at: iso(conversation.last_outbound_at),
        avg_sentiment: conversation.avg_sentiment ?? null,
        closed: conversation.closed === true,
        subject: null,
        pending_drafts: 0,
      },
    lead: leadDoc
      ? {
          id: String(leadDoc._id),
          business_name: leadDoc.business_name,
          pipeline_stage: (leadDoc as { pipeline_stage?: string }).pipeline_stage ?? null,
        }
      : null,
    messages,
    truncated,
  });
}
