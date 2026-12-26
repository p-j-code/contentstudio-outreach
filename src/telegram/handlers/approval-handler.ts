import type { Context, Telegraf } from 'telegraf';
import { Markup } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import { Types, type HydratedDocument } from 'mongoose';
import { Message, type MessageDoc } from '../../db/models/message.js';
import { Proposal } from '../../db/models/proposal.js';
import { Lead } from '../../db/models/lead.js';
import { dispatchApprovedDraft } from '../../conversation/orchestrator.js';
import { recordVariantRejection } from '../../learning/bandit.js';
import {
  regenerateForRedraft,
  regenerateForPersona,
  resolveTelegramPersonas,
  type TelegramPersona,
} from '../../conversation/draft-regenerator.js';
import { buildApprovalCard } from '../cards/approval-card.js';
import { defaultBrand } from '../../config/brand.js';
import {
  setEditSession,
  getEditSession,
  hasEditSession,
  setPendingEditConfirm,
  consumePendingEditConfirm,
  EDIT_SESSION_TTL_SECONDS,
} from '../sessions/edit-session.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { commandBrandsForChat, isChatAuthorizedForBrand } from '../operator-scope.js';
import { withBrand } from '../../db/brand-scope.js';

const log = createLogger('approval-handler');

async function rejectUnauthorizedCallback(
  ctx: Context,
  brand: string | undefined,
): Promise<boolean> {
  // Hermetic handler tests use a minimal ctx without a chat. Real Telegram
  // callback updates always carry one, so only that explicit test shape bypasses.
  if (ctx.chat === undefined || isChatAuthorizedForBrand(ctx.chat.id, brand ?? defaultBrand())) return false;
  log.warn({ chat_id: ctx.chat.id, brand }, 'Rejected cross-brand approval callback');
  await ctx.reply('❌ This chat is not authorized for that brand.');
  return true;
}

// Double-tap guard: a synchronous check-then-claim on draftId, held for
// the full duration of the 'send' case. Two near-simultaneous Send taps both
// resume (after their own answerCbQuery/findById awaits) at roughly the same
// point, but the has()/add() pair below never straddles an await — whichever
// tap reaches it first wins the claim, and the other no-ops instead of racing
// dispatchApprovedDraft a second time (previously caught downstream by the
// worker's CAS as a fake DLQ-visible failure for a harmless duplicate tap).
const inFlightSendClaims = new Set<string>();

// Test seam: lets tests intercept/count calls to dispatchApprovedDraft without
// mocking the whole orchestrator module (mirrors outreach.ts's
// __setExecuteStepForTest). Production always resolves to the real import.
let dispatchFn: typeof dispatchApprovedDraft = dispatchApprovedDraft;
export function __setDispatchApprovedDraftForTest(fn: typeof dispatchApprovedDraft | null): void {
  dispatchFn = fn ?? dispatchApprovedDraft;
}

// Byte-identical to the 'send' case's original guidance — reused verbatim by
// the redraft/persona/persona-pick guards below ("reply with the
// same edit-in-progress guidance the existing 'send' case gives").
const EDIT_IN_PROGRESS_MESSAGE =
  `⚠️ Edit in progress — send the edited text first, or use \`/cancel\` to abort the edit before sending.`;

/** True when this draft carries pre-synthesized voice-note audio — its
 *  audio can't be resynced to a regenerated script, so redraft/persona/edit
 *  all refuse on it. Mirrors the inline check the 'edit' case used to own. */
function isVoiceNoteDraft(draft: { outreach_metadata?: unknown }): boolean {
  return Boolean((draft as { outreach_metadata?: { voice_note?: unknown } }).outreach_metadata?.voice_note);
}

/** Refusal reply for a voice-note draft, phrased per action (mirrors the
 *  'edit' case's wording, adapted — regenerating text would desync it from
 *  the audio clip already synthesized and shown to the operator). */
function voiceNoteRefusalMessage(action: 'redraft' | 'persona'): string {
  const actionLabel = action === 'redraft' ? 'redrafted' : 'switch persona on';
  return (
    `🎙️ This is a *voice note* — its audio was synthesized at generation and can't be ${actionLabel} ` +
    `(regenerating the script would desync it from the already-synthesized audio clip). Use 🗑️ Reject to discard and regenerate.`
  );
}

/** Blocks (with the shared edit-in-progress reply) when the tapping user has
 *  an active edit session — a Redraft/Persona tap during one must not proceed
 *  (and must never fall into capturing the operator's next text message as a
 *  redraft/persona parameter, since this flow never sets an edit session). */
async function blockedByActiveEditSession(ctx: Context): Promise<boolean> {
  if (!ctx.from?.id) return false;
  if (!(await hasEditSession(ctx.from.id))) return false;
  await ctx.reply(EDIT_IN_PROGRESS_MESSAGE, { parse_mode: 'Markdown' });
  return true;
}

/** Rebuilds the approval card (same draft_id, same field shape buildApprovalCard
 *  always produces) from the draft's CURRENT persisted state and edits the
 *  Telegram message the callback fired from IN PLACE — no new message, no
 *  stale duplicate keyboard. `stage` is cosmetic display text only (the true
 *  original approval stage isn't persisted on Message — mirrors edit-middleware's
 *  same 'edited_draft' placeholder-stage precedent). `keyboardOverride` lets the
 *  persona picker swap in its own button set instead of the standard one. */
async function rebuildCardInPlace(
  ctx: Context,
  draft: HydratedDocument<MessageDoc>,
  stage: string,
  keyboardOverride?: InlineKeyboardMarkup,
): Promise<void> {
  const brand = draft.brand ?? defaultBrand();
  const lead = await Lead.findOne(withBrand(brand, { _id: draft.lead_id })).catch(() => null);
  const card = buildApprovalCard({
    brand: draft.brand ?? lead?.brand ?? defaultBrand(),
    draft_id: String(draft._id),
    stage,
    lead_summary: lead ? `${lead.business_name} (${lead.pipeline_stage})` : `Lead ${String(draft.lead_id)}`, // allowlist: escaped inside buildApprovalCard()
    deal_weight: lead?.deal_weight ?? 0,
    channel_label: String(draft.channel),
    variant_label: draft.variant_label ?? '',
    body: draft.body,
  });
  await ctx.editMessageText(card.text, {
    parse_mode: 'Markdown',
    reply_markup: keyboardOverride ?? card.keyboard,
  });
}

function buildPersonaPickerKeyboard(draftId: string, personas: TelegramPersona[]): InlineKeyboardMarkup {
  const rows = personas.map((p) => [Markup.button.callback(p.label, `approve:persona_pick:${p.key}:${draftId}`)]);
  rows.push([Markup.button.callback('‹ Back', `approve:persona_cancel:${draftId}`)]);
  return Markup.inlineKeyboard(rows).reply_markup;
}

/**
 * CAS the linked Proposal draft->approved when its proposal_share Message is
 * operator-approved (Send tapped) and successfully dispatched. Resolved via
 * the message_id backlink createProposalDraft() (proposal-generator.ts)
 * stamps on the Proposal at creation. CAS'd on status:'draft' in the query
 * filter — a draft with no linked Proposal, or one already approved/sent, is
 * a safe no-op; a second Send tap or an already_sent replay can never
 * re-flip an already-approved proposal.
 */
export async function flipLinkedProposalApproved(
  draftId: string,
  brand: string = defaultBrand(),
): Promise<void> {
  if (!Types.ObjectId.isValid(draftId)) return;
  try {
    const updated = await Proposal.findOneAndUpdate(
      withBrand(brand, { message_id: new Types.ObjectId(draftId), status: 'draft' }),
      { $set: { status: 'approved' } },
    );
    if (updated) {
      log.info(
        { draft_id: draftId, proposal_id: String(updated._id) },
        'Proposal flipped draft->approved (proposal_share approved + dispatched)',
      );
    }
  } catch (err) {
    log.warn(
      { draft_id: draftId, err: (err as Error).message },
      'Proposal CAS flip failed — non-fatal, draft still dispatches',
    );
  }
}

/**
 * Handles inline-keyboard callbacks from approval cards.
 * Callback data format: `approve:<action>:<draft_id>`
 *
 * Actions: send, edit, reject, redraft, persona, show_lead
 */
export function registerApprovalHandlers(tg: Telegraf): void {
  tg.action(/^approve:(send|edit|reject|redraft|persona|show_lead):(.+)$/, async (ctx) => {
    const action = ctx.match[1] as string;
    const draftId = ctx.match[2] as string;
    log.info({ action, draftId, from: ctx.from?.username }, 'Approval callback received');

    await ctx.answerCbQuery(`${action}: processing...`);

    const draft = await Message.findOne({
      _id: draftId,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    }).catch(() => null);
    if (!draft) {
      await ctx.reply(`❌ Draft \`${draftId}\` not found (may have expired)`, { parse_mode: 'Markdown' });
      return;
    }
    if (await rejectUnauthorizedCallback(ctx, draft.brand)) return;

    switch (action) {
      case 'send': {
        // Duplicate-tap no-op: the first tap already claimed this draftId and
        // is still resolving. Do NOT touch dispatchApprovedDraft at all for
        // the second tap — see inFlightSendClaims above.
        if (inFlightSendClaims.has(draftId)) {
          log.info({ draft_id: draftId }, 'Duplicate Send tap ignored — dispatch already in flight');
          break;
        }
        inFlightSendClaims.add(draftId);
        try {
          // Clear the keyboard FIRST — before the edit-session check and
          // before dispatchApprovedDraft runs. Previously this only happened
          // AFTER dispatch resolved, leaving a window where a fast double-tap
          // could fire two real dispatch attempts. Best-effort: Telegram may
          // reject editing an already-stale/cleared message.
          await ctx.editMessageReplyMarkup(undefined).catch((err) => {
            log.debug(
              { draft_id: draftId, err: (err as Error).message },
              'editMessageReplyMarkup no-op (already cleared or message stale)',
            );
          });

          // Guard: if this user has an active edit session, the draft body may be about to change.
          // Block send while the edit capture is in-flight to prevent stale-body dispatch.
          if (await blockedByActiveEditSession(ctx)) {
            break;
          }
          const brand = draft.brand ?? defaultBrand();
          const result = await dispatchFn(draftId, { brand });
          if (result.ok) {
            // No-op for any draft that isn't a proposal_share (no linked
            // Proposal row matches its message_id) — see flipLinkedProposalApproved.
            await flipLinkedProposalApproved(draftId, brand);
          }
          if (result.ok && result.queued) {
            await ctx.reply(
              `✅ Approved \`${draftId}\` — queued for dispatch (job \`${result.job_id}\`)`,
              { parse_mode: 'Markdown' },
            );
          } else if (result.ok) {
            await ctx.reply(`✅ Sent \`${draftId}\``, { parse_mode: 'Markdown' });
          } else if (
            result.reason === 'dry_run' ||
            result.reason === 'shadow_mode' ||
            result.reason === 'whitelist_block'
          ) {
            await ctx.reply(
              `✅ Approved \`${draftId}\` (guard: ${result.reason} — not actually dispatched, expected in non-prod)`,
              { parse_mode: 'Markdown' },
            );
          } else {
            await ctx.reply(`⚠️ Dispatch failed: \`${result.reason ?? 'unknown'}\``, {
              parse_mode: 'Markdown',
            });
          }
        } finally {
          inFlightSendClaims.delete(draftId);
        }
        break;
      }

      case 'reject': {
        const rejected = await Message.findOneAndUpdate(
          {
            _id: draft._id,
            brand: draft.brand ?? defaultBrand(),
            'approval.status': { $in: ['pending', 'approved', 'queued', 'edited', 'dispatch_failed'] },
          },
          { $set: { 'approval.status': 'rejected', 'approval.approver_action_at': new Date() } },
          { returnDocument: 'after' },
        );
        if (!rejected) {
          await ctx.reply(`ℹ️ Draft \`${draftId}\` was already actioned.`, { parse_mode: 'Markdown' });
          break;
        }
        await ctx.editMessageReplyMarkup(undefined);
        await ctx.reply(`🗑️ Rejected \`${draftId}\``, { parse_mode: 'Markdown' });
        // Bandit negative signal — background/best-effort per
        // the anti-pattern rule (never block the reply pipeline on bandit writes).
        void recordVariantRejection(rejected.variant_label, rejected.brand).catch((err) =>
          log.warn({ draft_id: draftId, err: (err as Error).message }, 'Bandit rejection credit failed — non-fatal'),
        );
        break;
      }

      case 'edit': {
        if (!ctx.from?.id) {
          await ctx.reply('❌ Cannot identify user — edit failed.');
          break;
        }
        // a voice-note draft carries pre-synthesized audio (the exact clip
        // the operator previewed). Editing only the script TEXT would desync it —
        // the old audio would still be what sends. Block inline edit and steer to
        // Reject-and-regenerate rather than silently shipping a mismatched clip.
        if (isVoiceNoteDraft(draft)) {
          await ctx.reply(
            `🎙️ This is a *voice note* — its audio was synthesized at generation and can't be edited inline ` +
              `(editing the script would send the old clip). Use 🗑️ Reject to discard and regenerate.`,
            { parse_mode: 'Markdown' },
          );
          break;
        }
        // Second-tap guard: a prior active session for a DIFFERENT draft must
        // not be silently discarded. Warn, and require an explicit confirm —
        // either re-tap Edit on THIS draft again (consumes the pending
        // confirmation below), or /cancel the original session first.
        const existingSession = await getEditSession(ctx.from.id);
        if (existingSession && existingSession.draft_id !== draftId) {
          const confirmed = await consumePendingEditConfirm(ctx.from.id, draftId);
          if (!confirmed) {
            await setPendingEditConfirm(ctx.from.id, draftId);
            await ctx.reply(
              `⚠️ You already have an edit in progress for draft \`${existingSession.draft_id}\`.\n\n` +
                `Tap ✏️ Edit again on *this* draft to switch to it (discarding the other edit), ` +
                `or send \`/cancel\` to abort the original edit first.`,
              { parse_mode: 'Markdown' },
            );
            break;
          }
          log.info(
            { operator: ctx.from.id, old_draft_id: existingSession.draft_id, draft_id: draftId },
            'Edit session switch confirmed on second tap — discarding prior session',
          );
        }
        await setEditSession(ctx.from.id, {
          draft_id: draftId,
          started_at: Date.now(),
          original_message_id: ctx.callbackQuery?.message?.message_id,
          original_chat_id: typeof ctx.chat?.id === 'number' ? ctx.chat.id : undefined,
        });
        const ttlMin = Math.floor(EDIT_SESSION_TTL_SECONDS / 60);
        await ctx.reply(
          `✏️ Edit mode active for draft \`${draftId}\`\n\n` +
            `Reply with your edited message text.\n` +
            `Use \`/cancel\` to abort. Session expires in ${ttlMin} min.`,
          { parse_mode: 'Markdown' }
        );
        break;
      }

      case 'redraft': {
        // Mirrors the 'edit' case's voice-note guard — pre-synthesized audio
        // can't be resynced to a regenerated script.
        if (isVoiceNoteDraft(draft)) {
          await ctx.reply(voiceNoteRefusalMessage('redraft'), { parse_mode: 'Markdown' });
          break;
        }
        // Mirrors the 'send' case's edit-collision guard — a Redraft tap must
        // not race an in-flight manual edit of the same draft.
        if (await blockedByActiveEditSession(ctx)) {
          break;
        }
        try {
          const lead = await Lead.findOne(withBrand(draft.brand ?? defaultBrand(), { _id: draft.lead_id }))
            .select('owner_name business_name')
            .lean();
          const regenerated = await regenerateForRedraft(draft, lead);
          draft.body = regenerated.body;
          draft.variant_label = regenerated.variant_label;
          draft.ai_cost_inr = (draft.ai_cost_inr ?? 0) + regenerated.ai_cost_inr;
          if (regenerated.ai_model) draft.ai_model = regenerated.ai_model;
          await draft.save();
          await rebuildCardInPlace(ctx, draft, 'redrafted');
          log.info(
            { draft_id: draftId, operator: ctx.from?.id, variant_label: draft.variant_label },
            'Redraft regenerated the draft in place',
          );
        } catch (err) {
          log.error({ err: (err as Error).message, draft_id: draftId }, 'Redraft failed');
          await ctx.reply(`⚠️ Redraft failed: \`${(err as Error).message}\``, { parse_mode: 'Markdown' });
        }
        break;
      }

      case 'persona': {
        // Mirrors the 'edit' case's voice-note guard.
        if (isVoiceNoteDraft(draft)) {
          await ctx.reply(voiceNoteRefusalMessage('persona'), { parse_mode: 'Markdown' });
          break;
        }
        // Mirrors the 'send' case's edit-collision guard.
        if (await blockedByActiveEditSession(ctx)) {
          break;
        }
        try {
          const personas = resolveTelegramPersonas(draft.brand ?? defaultBrand());
          await rebuildCardInPlace(ctx, draft, 'choose_persona', buildPersonaPickerKeyboard(draftId, personas));
          log.info({ draft_id: draftId, operator: ctx.from?.id }, 'Persona picker shown');
        } catch (err) {
          log.error({ err: (err as Error).message, draft_id: draftId }, 'Persona picker render failed');
          await ctx.reply(`⚠️ Could not show persona options: \`${(err as Error).message}\``, { parse_mode: 'Markdown' });
        }
        break;
      }

      case 'show_lead': {
        // Pull lead and conversation summary
        try {
          const lead = await Lead.findOne(
            withBrand(draft.brand ?? defaultBrand(), { _id: draft.lead_id }),
          );
          if (!lead) {
            await ctx.reply(`❌ Lead not found for draft \`${draftId}\``, { parse_mode: 'Markdown' });
            break;
          }
          const lines: string[] = [];
          lines.push(`*Full lead context*`);
          lines.push('');
          lines.push(`Business: \`${escapeMarkdownLegacy(String(lead.business_name))}\``);
          lines.push(`Source: \`${lead.source}\``);
          lines.push(`Tier: \`${lead.tier}\` (ICP ${lead.icp_score ?? 0})`);
          lines.push(`Pipeline stage: \`${lead.pipeline_stage}\``);
          lines.push(`Deal weight: \`${lead.deal_weight}\``);
          if (lead.geo?.city) lines.push(`Location: \`${escapeMarkdownLegacy(String(lead.geo.city))}${lead.geo.area ? ', ' + escapeMarkdownLegacy(String(lead.geo.area)) : ''}\``);
          if (lead.channels?.whatsapp?.number) lines.push(`WhatsApp: \`${lead.channels.whatsapp.number}\``);
          if (lead.channels?.instagram?.handle) lines.push(`Instagram: \`@${lead.channels.instagram.handle}\``);
          if (lead.channels?.email?.address) lines.push(`Email: \`${lead.channels.email.address}\``);
          const pains = (lead.signals as { detected_pains?: string[] })?.detected_pains;
          if (pains && pains.length > 0) lines.push(`Pains: ${pains.map((p) => `\`${escapeMarkdownLegacy(p)}\``).join(', ')}`);
          await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
        } catch (err) {
          log.error({ err: (err as Error).message }, 'show_lead failed');
          await ctx.reply(`❌ Error loading lead`, { parse_mode: 'Markdown' });
        }
        break;
      }
    }
  });

  // Second step of the Persona flow: the operator picked a specific persona
  // off the picker keyboard the 'persona' case above rendered. Callback data:
  // `approve:persona_pick:<persona_key>:<draft_id>` — a separate tg.action
  // (mirrors booking-handler.ts's `book:slot:<draft_id>:<idx>` pattern) since
  // the main regex above only matches the fixed send|edit|reject|redraft|
  // persona|show_lead action vocabulary.
  tg.action(/^approve:persona_pick:([a-z0-9_]+):([a-f0-9]{24})$/, async (ctx) => {
    const personaKey = ctx.match[1] as string;
    const draftId = ctx.match[2] as string;
    log.info({ personaKey, draftId, from: ctx.from?.username }, 'Persona-pick callback received');

    await ctx.answerCbQuery(`persona: ${personaKey}...`);

    const draft = await Message.findOne({
      _id: draftId,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    }).catch(() => null);
    if (!draft) {
      await ctx.reply(`❌ Draft \`${draftId}\` not found (may have expired)`, { parse_mode: 'Markdown' });
      return;
    }
    if (await rejectUnauthorizedCallback(ctx, draft.brand)) return;

    // Re-check both guards — a voice-note swap or a race with a freshly
    // started edit session between the two taps must still be caught here.
    if (isVoiceNoteDraft(draft)) {
      await ctx.reply(voiceNoteRefusalMessage('persona'), { parse_mode: 'Markdown' });
      return;
    }
    if (await blockedByActiveEditSession(ctx)) {
      return;
    }

    const persona = resolveTelegramPersonas(draft.brand ?? defaultBrand()).find((p) => p.key === personaKey);
    if (!persona) {
      await ctx.reply(`❌ Unknown persona \`${personaKey}\` (config may have changed)`, { parse_mode: 'Markdown' });
      return;
    }

    try {
      const regenerated = await regenerateForPersona(draft, persona);
      draft.body = regenerated.body;
      draft.variant_label = regenerated.variant_label;
      draft.ai_cost_inr = (draft.ai_cost_inr ?? 0) + regenerated.ai_cost_inr;
      if (regenerated.ai_model) draft.ai_model = regenerated.ai_model;
      await draft.save();
      await rebuildCardInPlace(ctx, draft, 'persona_switch');
      log.info(
        { draft_id: draftId, persona: personaKey, operator: ctx.from?.id, variant_label: draft.variant_label },
        'Persona regenerated the draft in place',
      );
    } catch (err) {
      log.error({ err: (err as Error).message, draft_id: draftId, persona: personaKey }, 'Persona regeneration failed');
      await ctx.reply(`⚠️ Persona regeneration failed: \`${(err as Error).message}\``, { parse_mode: 'Markdown' });
    }
  });

  // '‹ Back' on the persona picker — restores the standard approval-card
  // keyboard without regenerating anything.
  tg.action(/^approve:persona_cancel:([a-f0-9]{24})$/, async (ctx) => {
    const draftId = ctx.match[1] as string;
    log.info({ draftId, from: ctx.from?.username }, 'Persona-cancel callback received');
    await ctx.answerCbQuery();

    const draft = await Message.findOne({
      _id: draftId,
      brand: { $in: commandBrandsForChat(ctx.chat?.id) },
    }).catch(() => null);
    if (!draft) {
      await ctx.reply(`❌ Draft \`${draftId}\` not found (may have expired)`, { parse_mode: 'Markdown' });
      return;
    }
    if (await rejectUnauthorizedCallback(ctx, draft.brand)) return;
    try {
      await rebuildCardInPlace(ctx, draft, 'pending_approval');
    } catch (err) {
      log.error({ err: (err as Error).message, draft_id: draftId }, 'Persona-cancel render failed');
    }
  });
}
