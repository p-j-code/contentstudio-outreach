/**
 * /paylink <proposal_id> — generate a Razorpay payment link for an APPROVED
 * proposal and route it to approval.
 *
 * Mirrors propose.ts's command shape exactly: createPaymentLinkDraft()
 * (src/close/payment-link.ts) only creates the pending, review-gated Message —
 * it does NOT emit a Telegram card — so this command builds + sends the
 * approval card itself, the same one-tap Send/Edit/Reject card every other
 * channel uses. There is no auto-send path for payment_link_share by
 * construction (createPaymentLinkDraft hardcodes approval.mode:'review').
 *
 * Requires proposal.status === 'approved' — the CAS flip that gets a
 * proposal there happens when the operator approves the proposal_share draft
 * (see approval-handler.ts's flipLinkedProposalApproved()).
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Proposal } from '../../db/models/proposal.js';
import { Lead } from '../../db/models/lead.js';
import { Message } from '../../db/models/message.js';
import { defaultBrand } from '../../config/brand.js';
import {
  createPaymentLinkDraft,
  PAYMENT_LINK_SHARE_STAGE,
  PAYMENT_LINK_SHARE_VARIANT_LABEL,
} from '../../close/payment-link.js';
import { lookupOrCreateConversation, detectChannelFromLead } from '../../conversation/orchestrator.js';
import { selectAccount } from '../../engagement/account-selector.js';
import { buildApprovalCard } from '../cards/approval-card.js';
import { bot, operatorChatId } from '../bot.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';

const log = createLogger('cmd:paylink');

export function registerPaylinkCommand(tg: Telegraf): void {
  tg.command('paylink', async (ctx) => {
    const text = ctx.message.text.replace('/paylink', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0 || !Types.ObjectId.isValid(tokens[0]!)) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const proposalId = tokens[0]!;
    const proposal = await Proposal.findById(proposalId);
    if (!proposal) {
      return ctx.reply(`❌ Proposal \`${proposalId}\` not found`, { parse_mode: 'Markdown' });
    }

    if (proposal.status !== 'approved') {
      return ctx.reply(
        `❌ Proposal \`${proposalId}\` is \`${proposal.status}\` — a payment link can only be created for an ` +
          `*approved* proposal. Approve the proposal_share draft first (tap ✅ Send on its approval card).`,
        { parse_mode: 'Markdown' },
      );
    }

    const lead = await Lead.findById(proposal.lead_id);
    if (!lead) {
      return ctx.reply(`❌ Lead not found for proposal \`${proposalId}\``, { parse_mode: 'Markdown' });
    }

    const brand = proposal.brand ?? lead.brand ?? defaultBrand();
    const channel = detectChannelFromLead(lead);

    const selection = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel, brand });
    if (!selection) {
      log.error({ proposal_id: proposalId }, 'No account available for payment-link draft');
      return ctx.reply(
        `❌ No usable account found for lead \`${String(lead._id)}\` on channel \`${channel}\` — payment link not drafted.`,
        { parse_mode: 'Markdown' },
      );
    }

    const conversation = proposal.conversation_id
      ? { _id: proposal.conversation_id }
      : await lookupOrCreateConversation(lead._id as Types.ObjectId, channel, brand);

    await ctx.reply(`⏳ Creating payment link for *${escapeMarkdownLegacy(lead.business_name)}*…`, {
      parse_mode: 'Markdown',
    });

    const result = await createPaymentLinkDraft({
      proposal,
      conversation_id: conversation._id as Types.ObjectId,
      account_id: selection.account._id as Types.ObjectId,
      channel,
      brand,
    });

    if (!result.ok) {
      log.warn({ proposal_id: proposalId, reason: result.reason }, 'Payment-link draft creation failed');
      return ctx.reply(
        `❌ Payment-link creation failed for \`${proposalId}\`: \`${result.reason}\`${
          result.error ? `\n${escapeMarkdownLegacy(result.error.slice(0, 300))}` : ''
        }\n\nNo draft was created.`,
        { parse_mode: 'Markdown' },
      );
    }

    // createPaymentLinkDraft only persists the Message — read its body back
    // for the card (mirrors propose.ts's generated.body, which that command
    // gets directly from generateProposal's return value instead).
    const draft = await Message.findById(result.message_id);
    const body = draft?.body ?? `Pay via: ${result.short_url}`;

    // Only reachable in AGENT_ENV=local — createPaymentLinkDraft refuses a mock
    // link outright anywhere it could really transmit. Labelled anyway so a dev
    // is never confused about whether the URL in the card is chargeable.
    if (result.mock) {
      await ctx.reply(
        `🧪 *MOCK payment link* — Razorpay is not configured, so \`${escapeMarkdownLegacy(result.short_url)}\` ` +
          `is a dead URL that collects nothing. Safe here because \`AGENT_ENV=local\`; any other env refuses ` +
          `to draft it at all.`,
        { parse_mode: 'Markdown' },
      );
    }

    const chat = operatorChatId(brand);
    if (!chat) {
      log.warn({ brand }, 'No operator chat configured — approval card not sent');
      return;
    }

    const card = buildApprovalCard({
      brand,
      draft_id: result.message_id,
      stage: PAYMENT_LINK_SHARE_STAGE,
      lead_summary: `${lead.business_name} (${lead.pipeline_stage})`, // allowlist: escaped inside buildApprovalCard()
      deal_weight: lead.deal_weight ?? 0,
      channel_label: `${channel} · ${selection.account.account_key} (${selection.account.persona})`,
      variant_label: PAYMENT_LINK_SHARE_VARIANT_LABEL,
      body,
    });

    await bot().telegram.sendMessage(chat, card.text, {
      parse_mode: 'Markdown',
      reply_markup: card.keyboard,
    });

    log.info(
      { proposal_id: proposalId, message_id: result.message_id, payment_link_id: result.payment_link_id },
      'Payment link generated and routed to approval',
    );
  });
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/paylink <proposal_id>` — create a Razorpay payment link for an *approved* proposal and route it to ' +
    'approval (always review — never auto-sends)'
  );
}
