/**
 * /propose <lead_id> [tier] — generate a grounded, price-guarded pricing
 * proposal for a lead and route it to approval ([tier]
 * added).
 *
 * The optional [tier] arg forces generateProposal's forceTier, pinning the
 * proposal to an operator-picked tier (e.g. closing out an accepted
 * expansion nudge) instead of the deal_weight/icp_score recommendation —
 * everything downstream (createProposalDraft, price-guard, review-only
 * approval) is the SAME path as the untiered call, no parallel pipeline.
 *
 * Mirrors score.ts's registerXCommand pattern. Nothing here auto-sends: the
 * draft this creates is ALWAYS approval.mode:'review' (proposal_share has no
 * auto-send path — see proposal-generator.ts's createProposalDraft).
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { defaultBrand } from '../../config/brand.js';
import {
  generateProposal,
  createProposalDraft,
  type ProposalLeadLike,
  type GenerateProposalSuccess,
} from '../../close/proposal-generator.js';
import { PROPOSAL_TIERS, type ProposalTier } from '../../conversation/proposal-schema.js';
import { lookupOrCreateConversation, detectChannelFromLead } from '../../conversation/orchestrator.js';
import { selectAccount } from '../../engagement/account-selector.js';
import { buildApprovalCard } from '../cards/approval-card.js';
import { bot, operatorChatId } from '../bot.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:propose');

export function registerProposeCommand(tg: Telegraf): void {
  tg.command('propose', async (ctx) => {
    const text = ctx.message.text.replace('/propose', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0 || !Types.ObjectId.isValid(tokens[0]!)) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const leadId = tokens[0]!;

    // Optional [tier] arg — an operator-picked tier, e.g. to
    // close out an accepted expansion nudge. Forwarded as forceTier so
    // generateProposal skips its deal_weight/icp_score recommendation and
    // goes straight through the SAME createProposalDraft/price-guard/
    // review-only path — no parallel proposal pipeline.
    let forceTier: ProposalTier | undefined;
    if (tokens.length >= 2) {
      const tierArg = tokens[1]!.toLowerCase();
      if (!(PROPOSAL_TIERS as readonly string[]).includes(tierArg)) {
        return ctx.reply(
          `❌ Unknown tier \`${tokens[1]}\` — must be one of: ${PROPOSAL_TIERS.join(', ')}`,
          { parse_mode: 'Markdown' },
        );
      }
      forceTier = tierArg as ProposalTier;
    }

    const lead = await Lead.findById(leadId);
    if (!lead) {
      return ctx.reply(`❌ Lead \`${leadId}\` not found`, { parse_mode: 'Markdown' });
    }

    const brand = lead.brand ?? defaultBrand();
    const leadLike: ProposalLeadLike = {
      _id: lead._id,
      business_name: lead.business_name,
      brand,
      deal_weight: lead.deal_weight ?? 0,
      icp_score: lead.icp_score ?? 0,
      pipeline_stage: lead.pipeline_stage as string,
      signals: {
        estimated_store_count: (lead.signals as { estimated_store_count?: number } | undefined)
          ?.estimated_store_count,
        detected_pains: (lead.signals as { detected_pains?: string[] } | undefined)?.detected_pains,
        detected_signals_positive: (
          lead.signals as { detected_signals_positive?: string[] } | undefined
        )?.detected_signals_positive,
      },
    };

    await ctx.reply(`⏳ Generating proposal for *${escapeMarkdownLegacy(lead.business_name)}*…`, {
      parse_mode: 'Markdown',
    });

    const generated = await generateProposal(leadLike, { brand, ...(forceTier && { forceTier }) });

    if (!generated.ok) {
      log.warn({ lead_id: leadId, reason: generated.reason }, 'Proposal generation failed');
      return ctx.reply(
        `❌ Proposal generation failed for \`${leadId}\`: \`${generated.reason}\`${
          generated.detail ? `\n${escapeMarkdownLegacy(generated.detail.slice(0, 300))}` : ''
        }\n\nNo draft was created.`,
        { parse_mode: 'Markdown' },
      );
    }

    const channel = detectChannelFromLead(lead);
    const conversation = await lookupOrCreateConversation(lead._id as Types.ObjectId, channel, brand);

    const selection = await selectAccount({ lead_id: lead._id as Types.ObjectId, channel, brand });
    if (!selection) {
      log.error({ lead_id: leadId }, 'No account available for proposal draft');
      return ctx.reply(
        `❌ No usable account found for lead \`${leadId}\` on channel \`${channel}\` — proposal not drafted.`,
        { parse_mode: 'Markdown' },
      );
    }

    const { proposal_id, message_id } = await createProposalDraft({
      lead: leadLike,
      conversation_id: conversation._id as Types.ObjectId,
      account_id: selection.account._id as Types.ObjectId,
      channel,
      generated,
      brand,
    });

    // Show the generated proposal to the operator BEFORE the approval card,
    // so a price-guard flag is visible immediately (never silently sent).
    await ctx.reply(formatProposalSummary(brand, lead.business_name, generated, proposal_id), {
      parse_mode: 'Markdown',
    });

    const chat = operatorChatId(brand);
    if (!chat) {
      log.warn({ brand }, 'No operator chat configured — approval card not sent');
      return;
    }

    const card = buildApprovalCard({
      brand,
      draft_id: message_id,
      stage: 'proposal_share',
      lead_summary: `${lead.business_name} (${lead.pipeline_stage})`, // allowlist: escaped inside buildApprovalCard()
      deal_weight: lead.deal_weight ?? 0,
      channel_label: `${channel} · ${selection.account.account_key} (${selection.account.persona})`,
      variant_label: 'AI:proposal_share',
      body: generated.body,
      ...(generated.price_mismatches.length > 0 && { risk_flags: generated.price_mismatches }),
    });

    await bot().telegram.sendMessage(chat, card.text, {
      parse_mode: 'Markdown',
      reply_markup: card.keyboard,
    });

    log.info(
      { lead_id: leadId, proposal_id, message_id, tier: generated.tier },
      'Proposal generated and routed to approval',
    );
  });
}

function formatProposalSummary(
  brand: string,
  businessName: string,
  generated: GenerateProposalSuccess,
  proposal_id: string,
): string {
  const lines: string[] = [];
  lines.push(brandTag(brand));
  lines.push(`📄 *Proposal generated* — \`${proposal_id.slice(-8)}\``);
  lines.push('');
  lines.push(`${escapeMarkdownLegacy(businessName)} → *${generated.tier}* tier`);
  lines.push(`Total: ₹${generated.proposal.total_price_inr}/mo`);
  lines.push(`Valid: ${generated.proposal.validity_days} days`);
  if (generated.price_mismatches.length > 0) {
    lines.push('');
    lines.push('⚠️ *Price-guard flagged this proposal:*');
    for (const m of generated.price_mismatches) {
      lines.push(`  • ${escapeMarkdownLegacy(m)}`);
    }
    lines.push('_Review carefully before approving — nothing sends without your tap._');
  }
  return lines.join('\n');
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/propose <lead_id>` — generate a price-guarded proposal (recommended tier) and route it to approval\n' +
    `\`/propose <lead_id> <tier>\` — pin the proposal to a specific tier (${PROPOSAL_TIERS.join(', ')}) instead of the recommendation`
  );
}
