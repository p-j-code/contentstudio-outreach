/**
 * Sibling-contact context for the planner.
 *
 * When we reply to one person at a business, the planner benefits from knowing
 * we're already talking to colleagues — so it doesn't re-pitch something a
 * coworker already heard, and can reference prior context ("aapke colleague
 * Rakesh ne pricing puchha tha"). This builds short, AI-free summaries of
 * conversations with OTHER contacts at the same Lead.
 *
 * Cheap by construction: Mongo reads only (no AI call), capped at a few
 * siblings, snippet-truncated. Runs only on the planner path (already the
 * expensive turn), and is best-effort — any failure yields [] and the planner
 * proceeds without it.
 *
 * Interim model note: conversations are still keyed (lead_id, channel) with a
 * contact_id annotation, so this finds cross-channel siblings reliably (Rakesh's
 * email conv vs Ramesh's IG conv). Same-channel siblings become distinguishable
 * once the unique index flips to (contact_id, channel) in the next step.
 */

import { Types } from 'mongoose';
import { Conversation } from '../db/models/conversation.js';
import { Contact } from '../db/models/contact.js';
import { Message } from '../db/models/message.js';
import { createLogger } from '../utils/logger.js';
import type { SiblingContextEntry } from './planner.js';

const log = createLogger('sibling-context');

const DEFAULT_MAX_SIBLINGS = 3;
const SNIPPET_MAX = 100;

export async function getSiblingContext(
  leadId: Types.ObjectId,
  currentContactId: Types.ObjectId | undefined,
  opts: { maxSiblings?: number } = {},
): Promise<SiblingContextEntry[]> {
  const max = opts.maxSiblings ?? DEFAULT_MAX_SIBLINGS;
  try {
    // Other contacts' conversations at this business, most recently active first.
    const exclude: unknown[] = [null];
    if (currentContactId) exclude.push(currentContactId);
    const convs = await Conversation.find({
      lead_id: leadId,
      contact_id: { $nin: exclude as never },
    })
      .sort({ last_activity_at: -1 })
      .limit(max)
      .lean();

    if (convs.length === 0) return [];

    const entries: SiblingContextEntry[] = [];
    for (const conv of convs) {
      const contact = conv.contact_id
        ? await Contact.findById(conv.contact_id).select('name role').lean()
        : null;

      const lastMsg = await Message.findOne({ conversation_id: conv._id })
        .sort({ createdAt: -1 })
        .select('body')
        .lean();

      const entry: SiblingContextEntry = {
        channel: conv.channel as SiblingContextEntry['channel'],
        turns: (conv.total_turns as number) ?? 0,
      };
      if (contact?.name) entry.name = contact.name;
      if (contact?.role) entry.role = contact.role;
      const lastActivity = conv.last_activity_at as Date | undefined;
      if (lastActivity) entry.last_active_date = new Date(lastActivity).toISOString().slice(0, 10);
      const sentiment = conv.avg_sentiment as string | undefined;
      if (sentiment && sentiment !== 'unknown') entry.sentiment = sentiment;
      const body = (lastMsg as { body?: string } | null)?.body;
      if (body) entry.last_snippet = body.slice(0, SNIPPET_MAX);

      entries.push(entry);
    }
    return entries;
  } catch (err) {
    log.warn({ lead_id: String(leadId), err: (err as Error).message }, 'Sibling context build failed — proceeding without');
    return [];
  }
}
