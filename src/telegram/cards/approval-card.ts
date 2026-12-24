import { Markup } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import { escapeMarkdownLegacy, sanitizeFenceBody } from '../escape.js';
import { brandTag } from '../brand-tag.js';

export interface ApprovalCardData {
  /** Brand this draft belongs to. Rendered as the card's brand
   *  tag so the operator can tell at a glance which brand they're approving. */
  brand: string;
  /** ID linking back to the queued draft in Mongo */
  draft_id: string;
  /** Stage from the approval matrix */
  stage: string;
  /** Lead summary line */
  lead_summary: string;
  /** Lead deal weight (0-100) */
  deal_weight: number;
  /** Channel + account this would send from */
  channel_label: string;
  /** Variant served (if KB-matched) or "AI-generated" */
  variant_label: string;
  /** The drafted message body */
  body: string;
  /** Approval load score (computed via.5 formula) */
  approval_load?: number;
  /** Docs grounded in (for AI-generated content) */
  grounded_in?: string[];
  /** Legal blocks included */
  legal_blocks?: string[];
  /** Risk flags (e.g. "₹ figure mentioned", "competitor named") */
  risk_flags?: string[];
  /** Real calendar slots offered as one-tap buttons —
   *  currently only demo_request drafts routed to meeting_booking_attempt.
   *  Each button's callback_data is `book:slot:<draft_id>:<index>`. */
  slot_buttons?: Array<{ text: string; callback_data: string }>;
  /** WhatsApp voice-note touch. When set, the card renders a voice-note
   *  indicator and treats the Draft body as the SPOKEN script; the synthesized
   *  audio itself is sent to the operator as a separate Telegram audio preview
   *  (the "audio preview") just before this card. */
  voice_note?: { mime_type: string; provider: string; intro_clip_included?: boolean };
}

/**
 * Build a Telegram-formatted approval card body + inline keyboard.
 * Use with: ctx.reply(text, { reply_markup: keyboard, parse_mode: 'Markdown' })
 */
export function buildApprovalCard(data: ApprovalCardData): {
  text: string;
  keyboard: InlineKeyboardMarkup;
} {
  const dealEmoji = data.deal_weight >= 80 ? '🔥' : data.deal_weight >= 50 ? '⭐' : '•';
  const loadEmoji = (data.approval_load ?? 0) > 100 ? '⚠️' : '';

  const lines: string[] = [];
  lines.push(brandTag(data.brand));
  lines.push(`📩 *Approve: ${humanizeStage(data.stage)}*`);
  lines.push('');
  lines.push(`${dealEmoji} ${escapeMarkdownLegacy(data.lead_summary)}`);
  lines.push(`Deal weight: \`${data.deal_weight}\``);
  lines.push(`Channel: \`${data.channel_label}\``);
  lines.push(`Variant: \`${data.variant_label}\``);
  if (data.approval_load !== undefined) {
    lines.push(`Approval load: \`${data.approval_load}\` ${loadEmoji}`);
  }
  if (data.voice_note) {
    const introTag = data.voice_note.intro_clip_included ? ' · Alex intro included' : '';
    lines.push(
      `🎙️ *Voice note* — audio preview sent above (\`${data.voice_note.mime_type}\` · ${data.voice_note.provider}${introTag})`,
    );
  }
  lines.push('');
  lines.push(data.voice_note ? '*Spoken script:*' : '*Draft:*');
  lines.push('```');
  lines.push(sanitizeFenceBody(data.body));
  lines.push('```');

  if (data.grounded_in && data.grounded_in.length > 0) {
    lines.push('');
    lines.push('*Grounded in:*');
    data.grounded_in.forEach((d) => lines.push(`  • ${escapeMarkdownLegacy(d)}`));
  }

  if (data.legal_blocks && data.legal_blocks.length > 0) {
    lines.push('');
    lines.push('*Legal blocks:*');
    data.legal_blocks.forEach((b) => lines.push(`  ✓ ${escapeMarkdownLegacy(b)}`));
  }

  if (data.risk_flags && data.risk_flags.length > 0) {
    lines.push('');
    lines.push('*Risk flags:*');
    data.risk_flags.forEach((f) => lines.push(`  ⚠ ${escapeMarkdownLegacy(f)}`));
  }

  const slotRows: ReturnType<typeof Markup.button.callback>[][] = [];
  if (data.slot_buttons && data.slot_buttons.length > 0) {
    lines.push('');
    lines.push('*📅 Tap a slot to confirm the demo:*');
    for (const btn of data.slot_buttons) {
      slotRows.push([Markup.button.callback(btn.text, btn.callback_data)]);
    }
  }

  const keyboard = Markup.inlineKeyboard([
    ...slotRows,
    [
      Markup.button.callback('✅ Send', `approve:send:${data.draft_id}`),
      Markup.button.callback('✏️ Edit', `approve:edit:${data.draft_id}`),
      Markup.button.callback('🗑️ Reject', `approve:reject:${data.draft_id}`),
    ],
    [
      Markup.button.callback('🔄 New draft', `approve:redraft:${data.draft_id}`),
      Markup.button.callback('👤 Switch persona', `approve:persona:${data.draft_id}`),
    ],
    [Markup.button.callback('🔍 Show full lead', `approve:show_lead:${data.draft_id}`)],
  ]).reply_markup;

  return { text: lines.join('\n'), keyboard };
}

function humanizeStage(stage: string): string {
  return stage
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
