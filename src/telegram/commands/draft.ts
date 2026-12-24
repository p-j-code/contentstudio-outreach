/**
 * /draft — inspect, retry, list outbound drafts.
 *
 * Subcommands:
 *   /draft <id>          — show full draft context (lead, account, body, status, audit)
 *   /draft <id> retry    — re-enqueue a dispatch_failed or approved-but-not-sent draft
 *   /draft <id> reject   — manually mark a draft rejected
 *   /draft list          — last 10 drafts across all statuses
 *   /draft pending       — currently awaiting approval
 *   /draft failed        — dispatch_failed drafts (need attention)
 *   /draft queued        — currently in the dispatch queue
 *
 * Designed for ops/debug. In beta/canary, this is the primary tool for
 * "what happened to that draft I tapped Send on 10 minutes ago?"
 */

import type { Telegraf } from 'telegraf';
import { Markup } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import { Types } from 'mongoose';
import { Message, type MessageDoc } from '../../db/models/message.js';
import { Lead } from '../../db/models/lead.js';
import { Account } from '../../db/models/account.js';
import { dispatchApprovedDraft } from '../../conversation/orchestrator.js';
import { recordVariantRejection } from '../../learning/bandit.js';
import { formatSlotLabel, type BookingSlot } from '../../conversation/booking-flow.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy, sanitizeFenceBody } from '../escape.js';
import { brandTag } from '../brand-tag.js';
import { commandBrandsForChat } from '../operator-scope.js';

const log = createLogger('cmd:draft');

export function registerDraftCommand(tg: Telegraf): void {
  tg.command('draft', async (ctx) => {
    const text = ctx.message.text.replace('/draft', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      return ctx.reply(usageText(), { parse_mode: 'Markdown' });
    }

    const first = tokens[0]!;
    const authorizedBrands = commandBrandsForChat(ctx.chat?.id);

    // List-mode subcommands
    if (['list', 'pending', 'failed', 'queued'].includes(first)) {
      return ctx.reply(await listDrafts(first, authorizedBrands), { parse_mode: 'Markdown' });
    }

    // Detail/action — first token is a draft ID
    if (!Types.ObjectId.isValid(first)) {
      return ctx.reply(`❌ Invalid draft ID: \`${first}\`\n\n${usageText()}`, { parse_mode: 'Markdown' });
    }

    const action = tokens[1] ?? 'show';

    switch (action) {
      case 'show': {
        const keyboard = await buildDraftSlotKeyboard(first, authorizedBrands);
        return ctx.reply(await draftDetail(first, authorizedBrands), {
          parse_mode: 'Markdown',
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
      }

      case 'retry': {
        const draft = await Message.findOne({
          _id: first,
          brand: { $in: authorizedBrands },
          direction: 'outbound',
        })
          .select('brand')
          .lean();
        if (!draft) {
          return ctx.reply('❌ Draft not found');
        }
        const result = await dispatchApprovedDraft(first, { brand: draft.brand });
        if (result.ok && result.queued) {
          return ctx.reply(
            `🔄 Re-queued \`${first}\` (job \`${result.job_id}\`)`,
            { parse_mode: 'Markdown' },
          );
        }
        return ctx.reply(
          `⚠️ Retry result: \`${result.reason ?? 'unknown'}\``,
          { parse_mode: 'Markdown' },
        );
      }

      case 'reject': {
        const draft = await Message.findOneAndUpdate(
          {
            _id: first,
            brand: { $in: authorizedBrands },
            direction: 'outbound',
            'approval.status': { $in: ['pending', 'approved', 'queued', 'edited', 'dispatch_failed'] },
          },
          {
            $set: {
              'approval.status': 'rejected',
              'approval.approver_action_at': new Date(),
            },
          },
          { returnDocument: 'after' },
        );
        if (!draft) {
          const existing = await Message.findOne({
            _id: first,
            brand: { $in: authorizedBrands },
            direction: 'outbound',
          })
            .select('approval.status')
            .lean();
          if (existing?.approval?.status === 'rejected') {
            return ctx.reply(`ℹ️ Draft \`${first}\` was already rejected.`, { parse_mode: 'Markdown' });
          }
          if (existing?.approval?.status === 'sent' || existing?.approval?.status === 'sending') {
            return ctx.reply(`❌ Draft \`${first}\` is already ${existing.approval.status} and cannot be rejected.`, {
              parse_mode: 'Markdown',
            });
          }
          return ctx.reply(`❌ Draft not found`, { parse_mode: 'Markdown' });
        }
        log.info({ draft_id: first }, 'Draft manually rejected via /draft command');
        // The conditional findOneAndUpdate above is the one-shot claim. Exactly
        // one concurrent command receives a document and records the penalty.
        void recordVariantRejection(draft.variant_label, draft.brand).catch((err) =>
          log.warn(
            { draft_id: first, err: (err as Error).message },
            'Bandit rejection credit failed — non-fatal',
          ),
        );
        return ctx.reply(`🗑️ Rejected \`${first}\``, { parse_mode: 'Markdown' });
      }

      default:
        return ctx.reply(
          `Unknown action \`${action}\`.\n\n${usageText()}`,
          { parse_mode: 'Markdown' },
        );
    }
  });
}

// ============================================================
// Slot picker — real calendar slots attached to a
// meeting_booking_attempt draft at creation time (orchestrator.ts
// createDraftAndRoute), rendered here on-demand so a `/draft <id>` lookup
// shows the same one-tap booking buttons as the original approval card.
// ============================================================
async function buildDraftSlotKeyboard(
  draftId: string,
  authorizedBrands: string[],
): Promise<InlineKeyboardMarkup | undefined> {
  const draft = await Message.findOne({
    _id: draftId,
    brand: { $in: authorizedBrands },
  }).lean().catch(() => null);
  if (!draft) return undefined;
  return draftSlotKeyboard(draft);
}

/** Pure — exported for unit testing without a DB round-trip. */
export function draftSlotKeyboard(
  draft: Pick<MessageDoc, 'outreach_metadata' | 'approval'> & { _id: unknown },
): InlineKeyboardMarkup | undefined {
  const slots = (draft.outreach_metadata as { booking_slots?: BookingSlot[] } | undefined)?.booking_slots;
  if (!slots || slots.length === 0) return undefined;
  const status = (draft.approval as { status?: string } | undefined)?.status;
  if (status !== 'pending' && status !== 'queued') return undefined;
  const rows = slots.map((s, i) => [
    Markup.button.callback(formatSlotLabel(s), `book:slot:${String(draft._id)}:${i}`),
  ]);
  return Markup.inlineKeyboard(rows).reply_markup;
}

// ============================================================
// Detail view
// ============================================================
async function draftDetail(draftId: string, authorizedBrands: string[]): Promise<string> {
  const draft = await Message.findOne({
    _id: draftId,
    brand: { $in: authorizedBrands },
  }).catch(() => null);
  if (!draft) return `❌ Draft \`${draftId}\` not found`;

  const brand = draft.brand;
  const lead = await Lead.findOne({ _id: draft.lead_id, brand }).catch(() => null);
  const account = await Account.findOne({ _id: draft.account_id, brand }).catch(() => null);

  const lines: string[] = [];
  lines.push(brandTag(draft.brand ?? (lead as { brand?: string } | null)?.brand ?? '?'));
  lines.push(`📩 *Draft \`${draftId.slice(-8)}\`*`);
  lines.push('');
  lines.push(`Status: \`${draft.approval?.status ?? '?'}\``);
  lines.push(`Mode: \`${draft.approval?.mode ?? '?'}\``);
  lines.push(`Source: \`${draft.source ?? '?'}\``);
  lines.push(`Direction: \`${draft.direction}\``);
  lines.push(`Channel: \`${draft.channel}\``);

  if (lead) {
    lines.push('');
    lines.push(`*Lead:* ${escapeMarkdownLegacy(String(lead.business_name))}`);
    lines.push(`  Stage: \`${lead.pipeline_stage}\``);
    lines.push(`  Deal weight: \`${lead.deal_weight}\``);
    lines.push(`  Tier: \`${lead.tier}\``);
  }

  if (account) {
    lines.push('');
    lines.push(`*Account:* \`${account.account_key}\` (${account.persona})`);
    lines.push(`  Status: \`${account.status}\``);
    const cap = account.daily_cap ?? account.daily_cap_dm ?? 0;
    lines.push(`  Today: \`${account.current_daily_count ?? 0} / ${cap}\``);
  }

  if (draft.intent_classification?.confidence !== undefined) {
    lines.push('');
    lines.push(`Confidence: \`${(draft.intent_classification.confidence ?? 0).toFixed(2)}\``);
  }
  if (draft.ai_cost_inr !== undefined && draft.ai_cost_inr !== null) {
    lines.push(`AI cost: \`₹${draft.ai_cost_inr.toFixed(4)}\``);
  }

  const bookingSlots = (draft.outreach_metadata as { booking_slots?: BookingSlot[] } | undefined)?.booking_slots;
  if (bookingSlots && bookingSlots.length > 0) {
    lines.push('');
    lines.push(`📅 *${bookingSlots.length} real calendar slot(s) attached* — tap a button below to book.`);
  }

  lines.push('');
  lines.push(`*Body:*\n\`\`\`\n${sanitizeFenceBody(draft.body.slice(0, 800))}${draft.body.length > 800 ? '...' : ''}\n\`\`\``);

  if (draft.approval?.original_draft && draft.approval.original_draft !== draft.body) {
    lines.push('');
    lines.push(`*Original draft (before edit):*\n\`\`\`\n${sanitizeFenceBody(draft.approval.original_draft.slice(0, 400))}${draft.approval.original_draft.length > 400 ? '...' : ''}\n\`\`\``);
  }

  lines.push('');
  lines.push('*Timestamps*');
  lines.push(`  Created: \`${formatTs(draft.createdAt)}\``);
  if (draft.approval?.approver_action_at) {
    lines.push(`  Approver action: \`${formatTs(draft.approval.approver_action_at)}\``);
  }
  if (draft.sent_at) lines.push(`  Sent: \`${formatTs(draft.sent_at)}\``);
  if (draft.delivered_at) lines.push(`  Delivered: \`${formatTs(draft.delivered_at)}\``);
  if (draft.read_at) lines.push(`  Read: \`${formatTs(draft.read_at)}\``);
  if (draft.replied_to_at) lines.push(`  Replied: \`${formatTs(draft.replied_to_at)}\``);

  // Actions hint
  lines.push('');
  if (draft.approval?.status === 'dispatch_failed' || draft.approval?.status === 'approved') {
    lines.push(`Actions: \`/draft ${draftId} retry\` · \`/draft ${draftId} reject\``);
  } else if (draft.approval?.status === 'pending' || draft.approval?.status === 'queued') {
    lines.push(`Actions: \`/draft ${draftId} reject\` (or use approval card buttons)`);
  }

  return lines.join('\n');
}

// ============================================================
// List views
// ============================================================
async function listDrafts(mode: string, authorizedBrands: string[]): Promise<string> {
  const filter = listFilter(mode);
  const drafts = await Message.find({
    direction: 'outbound',
    brand: { $in: authorizedBrands },
    ...filter,
  })
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();

  if (drafts.length === 0) {
    return `_No drafts matching \`${mode}\`._`;
  }

  const title =
    mode === 'list' ? 'Recent drafts' :
    mode === 'pending' ? 'Pending approval' :
    mode === 'failed' ? 'Dispatch-failed drafts' :
    mode === 'queued' ? 'Queued for dispatch' :
    'Drafts';

  const lines: string[] = [`📩 *${title}* (top ${drafts.length})`, ''];
  for (const d of drafts) {
    const id = String(d._id);
    const idShort = id.slice(-8);
    const status = d.approval?.status ?? '?';
    const preview = d.body.replace(/\s+/g, ' ').slice(0, 60);
    // Per-row brand tag — the draft list spans brands.
    lines.push(`${brandTag((d as { brand?: string }).brand ?? '?')} \`${idShort}\` [${status}] ${escapeMarkdownLegacy(preview)}${d.body.length > 60 ? '...' : ''}`);
    lines.push(`  ${formatTs(d.createdAt)} · \`/draft ${id}\``);
  }
  return lines.join('\n');
}

function listFilter(mode: string): Record<string, unknown> {
  if (mode === 'pending') return { 'approval.status': 'pending' };
  if (mode === 'failed') return { 'approval.status': 'dispatch_failed' };
  if (mode === 'queued') return { 'approval.status': 'queued' };
  return {};
}

// ============================================================
// Helpers
// ============================================================
function formatTs(d: Date | undefined | null): string {
  if (!d) return '—';
  return new Date(d).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function usageText(): string {
  return (
    '*Usage*\n\n' +
    '`/draft <id>` — show full draft\n' +
    '`/draft <id> retry` — re-enqueue\n' +
    '`/draft <id> reject` — manually reject\n' +
    '`/draft list` — recent 10\n' +
    '`/draft pending` — awaiting approval\n' +
    '`/draft failed` — `dispatch_failed`\n' +
    '`/draft queued` — in dispatch queue'
  );
}
