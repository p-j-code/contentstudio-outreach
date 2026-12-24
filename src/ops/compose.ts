/**
 * Operator-composed outbound mail — "write a new email" and "reply to this
 * message" from the ops console.
 *
 * WHAT THIS DOES AND DOES NOT DO
 * -----------------------------
 * It creates a `Message` draft exactly the way the sequence engine does
 * (touch-runner.ts's Message.create is the template) and then STOPS. It never
 * sends. The caller sends by calling `approveAndDispatch`, which is the same
 * spine the Telegram approval button uses — so a hand-written email is subject
 * to identical suppression, whitelist, cap and shadow-mode enforcement as an
 * agent-generated one. There is deliberately no "compose and send" shortcut
 * that would skip that path.
 *
 * The draft is created as `source: 'manual'` with `approval.status: 'pending'`
 * regardless of the `auto_send` config: an operator composing text has already
 * made the authoring decision, but the send is still an explicit second action,
 * so a mis-click in the composer cannot put mail on the wire.
 *
 * THREADING. A reply inherits the parent's subject (`Re: …`, never stacked) and
 * extends its reference chain, so the prospect's client groups it with the mail
 * they actually replied to. A fresh compose is a thread root and carries
 * neither header.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { Conversation } from '../db/models/conversation.js';
import { Contact } from '../db/models/contact.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';
import { ensurePrimaryContactId } from '../conversation/contact-resolver.js';
import { selectAccount } from '../engagement/account-selector.js';
import { createLogger } from '../utils/logger.js';
import { nextReferences, readEnvelope, replySubject, type EmailEnvelope } from './email-envelope.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:compose');

const MAX_BODY_LENGTH = 20_000;
const MAX_SUBJECT_LENGTH = 300;

export interface ComposeRequest {
  brand: string;
  lead_id: string;
  /** Defaults to 'email' — the channel this console leads with. */
  channel?: string;
  body: string;
  /** Subject for a fresh compose. Ignored (and inherited) when replying. */
  subject?: string;
  /**
   * Message being replied to. When set, the new draft joins that message's
   * thread and lands in that message's Conversation, rather than the lead's
   * primary one — which matters when a business has several contacts.
   */
  in_reply_to_message_id?: string;
}

/**
 * Resolve the envelope of the message being replied to, and the conversation it
 * belongs to. Returns null when this is a fresh compose.
 */
async function resolveReplyParent(
  brand: string,
  messageId: string,
): Promise<
  | { ok: true; envelope: EmailEnvelope | undefined; conversationId: Types.ObjectId; leadId: Types.ObjectId }
  | { ok: false; reason: string }
> {
  if (!Types.ObjectId.isValid(messageId)) return { ok: false, reason: 'in_reply_to_message_id is not a valid ObjectId' };
  const parent = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(messageId) })).lean();
  if (!parent) return { ok: false, reason: 'message being replied to was not found' };
  return {
    ok: true,
    envelope: readEnvelope((parent as { outreach_metadata?: unknown }).outreach_metadata),
    conversationId: (parent as { conversation_id: Types.ObjectId }).conversation_id,
    leadId: (parent as { lead_id: Types.ObjectId }).lead_id,
  };
}

export async function composeDraft(
  req: ComposeRequest,
  actor: OpsActor,
): Promise<
  OpsResult<{
    draft_id: string;
    conversation_id: string;
    subject: string | null;
    body: string;
    threaded: boolean;
    updated_at: string;
  }>
> {
  const brand = req.brand || defaultBrand();
  const channel = req.channel ?? 'email';

  const body = req.body?.trim() ?? '';
  if (!body) return opsFail('invalid', 'body cannot be empty');
  if (body.length > MAX_BODY_LENGTH) return opsFail('invalid', `body exceeds ${MAX_BODY_LENGTH} characters`);
  if (!Types.ObjectId.isValid(req.lead_id)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const lead = (await Lead.findOne(
    withBrand(brand, { _id: new Types.ObjectId(req.lead_id) }),
  )) as HydratedDocument<LeadDoc> | null;
  if (!lead) return opsFail('not_found', 'lead not found');

  // A lead the pipeline has marked un-contactable must not be reachable through
  // a hand-written email either — the console is not an escape hatch around
  // consent. (The dispatch spine would also refuse, but failing here gives the
  // operator an immediate, comprehensible answer instead of a silent hold.)
  const stage = (lead as { pipeline_stage?: string }).pipeline_stage;
  if (stage === 'do_not_contact') {
    return opsFail('suppressed', 'lead is marked do_not_contact');
  }
  if (channel === 'email' && (lead as { channels?: { email?: { unsubscribed?: boolean } } }).channels?.email?.unsubscribed) {
    return opsFail('suppressed', 'lead has unsubscribed from email');
  }

  // Resolve the thread this draft belongs to.
  let conversationId: Types.ObjectId;
  let parentEnvelope: EmailEnvelope | undefined;

  if (req.in_reply_to_message_id) {
    const parent = await resolveReplyParent(brand, req.in_reply_to_message_id);
    if (!parent.ok) return opsFail('invalid', parent.reason);
    if (String(parent.leadId) !== String(lead._id)) {
      return opsFail('invalid', 'message being replied to belongs to a different lead');
    }
    conversationId = parent.conversationId;
    parentEnvelope = parent.envelope;
  } else {
    // Fresh compose → the lead's primary-contact conversation, created on
    // demand with the same upsert shape the touch-runner uses.
    const primaryContactId = await ensurePrimaryContactId(lead);
    const conv = await Conversation.findOneAndUpdate(
      withBrand(brand, { contact_id: primaryContactId, channel }),
      {
        $setOnInsert: {
          lead_id: lead._id,
          contact_id: primaryContactId,
          channel,
          brand,
          started_at: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    conversationId = conv._id as Types.ObjectId;
  }

  const selection = await selectAccount({
    lead_id: lead._id as Types.ObjectId,
    channel,
    honor_sticky: true,
    brand,
  });
  if (!selection) {
    return opsFail('conflict', `no usable ${channel} account is available to send from`);
  }

  // Subject: inherited (as `Re: …`) when replying, operator-typed otherwise.
  const inheritedSubject = replySubject(parentEnvelope?.subject);
  const subject =
    (req.in_reply_to_message_id ? inheritedSubject : req.subject?.trim())?.slice(0, MAX_SUBJECT_LENGTH) || undefined;

  const envelope: EmailEnvelope = {};
  if (subject) envelope.subject = subject;
  if (parentEnvelope?.message_id) {
    envelope.in_reply_to = parentEnvelope.message_id;
    envelope.references = nextReferences(parentEnvelope);
  }

  const draft = await Message.create({
    conversation_id: conversationId,
    lead_id: lead._id,
    account_id: selection.account._id,
    channel,
    direction: 'outbound',
    brand,
    body,
    source: 'manual',
    // A hand-written email is not a bandit arm. Leaving variant_label unset
    // keeps operator copy out of the learning loop, where it would otherwise
    // credit or penalise an arm nobody selected.
    approval: {
      mode: 'review',
      status: 'pending',
      original_draft: body,
    },
    outreach_metadata: {
      // NOT cold_outbound: channel caps exist to pace autonomous prospecting,
      // and a deliberate operator reply is not that. Mirrors how replies,
      // booking confirmations and proposals are exempted.
      ops_composed: true,
      ops_actor: actor.label,
      ...(Object.keys(envelope).length > 0 && { email: envelope }),
    },
  });

  log.info(
    {
      draft_id: String(draft._id),
      lead_id: String(lead._id),
      actor: actor.label,
      channel,
      threaded: Boolean(envelope.in_reply_to),
    },
    'Draft composed from ops console',
  );

  return opsOk({
    draft_id: String(draft._id),
    conversation_id: String(conversationId),
    subject: subject ?? null,
    body,
    threaded: Boolean(envelope.in_reply_to),
    updated_at: ((draft as { updatedAt?: Date }).updatedAt ?? new Date()).toISOString(),
  });
}

/**
 * Contacts reachable on a channel for a lead — what the composer's "To" picker
 * offers. Email-first, but channel-agnostic.
 */
export async function listContactsForLead(
  brand: string,
  leadId: string,
  channel = 'email',
): Promise<OpsResult<{ contacts: { id: string; name: string | null; role: string | null; address: string | null }[] }>> {
  if (!Types.ObjectId.isValid(leadId)) return opsFail('invalid', 'lead id is not a valid ObjectId');

  const contacts = await Contact.find(withBrand(brand, { business_id: new Types.ObjectId(leadId) }))
    .select('name role channels')
    .limit(50)
    .lean();

  return opsOk({
    contacts: contacts.map((c) => ({
      id: String(c._id),
      name: c.name ?? null,
      role: c.role ?? null,
      address:
        channel === 'email'
          ? (c.channels?.email?.address ?? null)
          : channel === 'whatsapp'
            ? (c.channels?.whatsapp?.number ?? null)
            : (c.channels?.instagram?.handle ?? null),
    })),
  });
}
