/**
 * O4-3 — the attribution matcher (closes the O4 bridge).
 *
 * An inbound DM can carry a breadcrumb back to the piece of content that
 * originated the lead: a CTA token embedded in the message body, or (on
 * Instagram) a reply/mention referencing one of our posts/stories. This module
 * turns that breadcrumb into a stamp on the Lead:
 *
 *     inbound  →  ContentPost (brand-scoped lookup)  →  lead.{content_id, pillar}
 *
 * It is wired fire-and-forget from orchestrator.handleInbound (mirrors the
 * sentiment side-effect) so it NEVER blocks or breaks the reply pipeline
 *. It runs on every inbound but is cheap and early-returns once a lead
 * is stamped (NFR-5 idempotency across turns). The lookup is always brand-scoped
 * to the lead's brand (a brand-A lead can never attribute to a brand-B
 * post).
 *
 * PROVISIONAL on Q4 (the CTA-token grammar) and D3 (the IG payload / content
 * contract). Both extractors are deliberately kept as ONE pluggable function
 * each — `extractCtaToken` and `extractIgPostRef` (D3/IG) — so a frozen
 * grammar / contract is a single-function edit. The brand-scoped lookups below
 * ({brand,cta_token} / {brand,platform,platform_post_id}) are grammar-independent
 * and do not change when an extractor is re-frozen.
 */

import type { HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import type { InboundMessage } from '../engagement/types.js';
import { Lead, type LeadDoc } from '../db/models/lead.js';
import { ContentPost } from '../db/models/content-post.js';
import { withBrand } from '../db/brand-scope.js';
import { defaultBrand } from '../config/brand.js';

const log = createLogger('attribution');

type LeadHydrated = HydratedDocument<LeadDoc>;

// ============================================================
// Extractor 1 — CTA token  [PROVISIONAL Q4 grammar — one place]
// ============================================================
/**
 * PROVISIONAL Q4 grammar. A CTA token is the tracking code embedded in a post's
 * call-to-action / click-to-message link; click-to-WhatsApp & IG CTA flows
 * pre-fill it into the first inbound body (e.g. "Hi! I saw your reel ref:tok_c1").
 *
 * Grammar (single regex): a `ref` marker (`ref:` / `ref=`, case-insensitive,
 * optional `[...]` bracketing) followed by a `[A-Za-z0-9_-]+` token. The first
 * capture group is the token; `null` when there is no token.
 *
 * To swap in a frozen content-factory grammar, edit ONLY this function (and CTA_TOKEN_RE) —
 * the `{brand,cta_token}` lookup downstream is grammar-independent.
 */
const CTA_TOKEN_RE = /\bref\s*[:=]\s*([A-Za-z0-9_-]+)/i;

export function extractCtaToken(body: string): string | null {
  if (typeof body !== 'string' || body.length === 0) return null;
  const match = CTA_TOKEN_RE.exec(body);
  return match?.[1] ?? null;
}

// ============================================================
// Extractor 2 — IG post/story ref  [PROVISIONAL D3 / IG payload — one place]
// ============================================================
/** Narrow `unknown` to an indexable object without an unchecked cast that could
 *  throw. Keeps all of `msg.raw`'s navigation total (no member access on a
 *  non-object). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * PROVISIONAL (IG payload +). `msg.raw` for an IG inbound is the event the
 * webhook stashes verbatim — `{ ...IgMessagingEvent, _our_account, _mid }`
 * (`src/webhooks/instagram.ts:356`). The id of the post/story being referenced
 * lives at one of:
 *   - `message.reply_to.story.id`  — the lead replied to one of OUR stories
 *     (`instagram.ts:113/388`). The story's media id == ContentPost.platform_post_id.
 *   - an attachment of type `share` / `ig_reel` / `story_mention` whose payload
 *     carries an `id` (`instagram.ts:108`).
 *
 * Navigated entirely through `unknown` (typeof/`in`-style narrowing via isRecord
 * + per-field typeof checks) so a malformed payload returns `null` instead of
 * throwing. Returns the referenced id, or `null` when none is present.
 *
 * To adapt to a frozen D3/IG shape, edit ONLY this function — the
 * `{brand,platform,platform_post_id}` lookup downstream is unaffected.
 */
export function extractIgPostRef(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  const message = raw['message'];
  if (!isRecord(message)) return null;

  // (a) Reply to one of our stories — the story media id is the post ref.
  const replyTo = message['reply_to'];
  if (isRecord(replyTo)) {
    const story = replyTo['story'];
    if (isRecord(story)) {
      const id = story['id'];
      if (typeof id === 'string' && id.length > 0) return id;
    }
  }

  // (b) Share / reel / story-mention attachment whose payload carries an id.
  const attachments = message['attachments'];
  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (!isRecord(att)) continue;
      const type = att['type'];
      if (type !== 'share' && type !== 'ig_reel' && type !== 'story_mention') continue;
      const payload = att['payload'];
      if (!isRecord(payload)) continue;
      const id = payload['id'];
      if (typeof id === 'string' && id.length > 0) return id;
    }
  }

  return null;
}

// ============================================================
// Match + first-match lock
// ============================================================
/**
 * Attribute an inbound back to its originating ContentPost and, on the FIRST
 * match, lock `first_discovered_content_id` + `pillar` onto the Lead.
 *
 * Contract (all branches are total — never throws on the no-match path):
 *   1. Idempotency guard (cheap): if the lead is already stamped, return at once
 *      — a later turn NEVER re-stamps.
 *   2. Brand-scoped lookup: scoped to `brand ?? lead.brand ?? defaultBrand()`.
 *      A CTA token is tried first; on Instagram with no token, the IG post ref is
 *      tried next. First match wins. Both lookups go through `withBrand(...)` —
 *      a brand-A lead can never match a brand-B post.
 *   3. Stamp via a race-safe conditional update that only sets when the field is
 *      still unset, so two near-simultaneous inbounds can't double-stamp.
 *      The matched value is mirrored onto the in-memory lead when we won the race.
 *
 * `lead.brand` is the authority and is NEVER overwritten from the matched post:
 * because the lookup is brand-scoped, the matched post's brand == lead.brand by
 * construction, so there is nothing to copy and copying would risk mis-routing.
 */
export async function attributeLead(
  lead: LeadHydrated,
  msg: InboundMessage,
  brand?: string,
): Promise<void> {
  // 1. First-match lock — already attributed → never re-stamp on a later turn.
  if (lead.first_discovered_content_id) return;

  // 2. Brand-scoped resolution. lead.brand is the authority; defaultBrand()
  //    keeps the single-brand path identical when unset.
  const scopeBrand = brand ?? lead.brand ?? defaultBrand();

  let post: { content_id: string; pillar?: string | null } | null = null;

  const token = extractCtaToken(msg.body);
  if (token) {
    post = await ContentPost.findOne(withBrand(scopeBrand, { cta_token: token }))
      .select('content_id pillar')
      .lean();
  }

  if (!post && msg.channel === 'instagram') {
    const ref = extractIgPostRef(msg.raw);
    if (ref) {
      post = await ContentPost.findOne(
        withBrand(scopeBrand, { platform: 'instagram', platform_post_id: ref }),
      )
        .select('content_id pillar')
        .lean();
    }
  }

  // No token / no match → leave the lead un-stamped, return cleanly (no throw).
  if (!post) return;

  // 3. Race-safe conditional stamp: set ONLY while still unset. Two concurrent
  //    inbounds → exactly one modifies the doc; the loser is a no-op.
  const set: Record<string, unknown> = { first_discovered_content_id: post.content_id };
  if (typeof post.pillar === 'string' && post.pillar.length > 0) set.pillar = post.pillar;

  const result = await Lead.updateOne(
    { _id: lead._id, first_discovered_content_id: null }, // null also matches a missing field
    { $set: set },
  );

  if (result.modifiedCount === 1) {
    // We won the race — mirror onto the in-memory doc for any caller that reuses
    // it. We deliberately do NOT touch lead.brand (the authority).
    lead.first_discovered_content_id = post.content_id;
    if (typeof post.pillar === 'string' && post.pillar.length > 0) lead.pillar = post.pillar;
    log.info(
      {
        lead_id: String(lead._id),
        brand: scopeBrand,
        content_id: post.content_id,
        pillar: post.pillar ?? undefined,
        via: token ? 'cta_token' : 'ig_post_ref',
      },
      'Lead attributed to originating content (first-match lock)',
    );
  } else {
    // Lost the race (another inbound stamped first) — leave the persisted value
    // as-is; first-match lock holds. Nothing to do.
    log.debug(
      { lead_id: String(lead._id) },
      'Attribution skipped — lead already stamped by a concurrent inbound',
    );
  }
}
