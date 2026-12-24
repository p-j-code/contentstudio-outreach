/**
 * /platform — on-demand WhatsApp platform-state dashboard for the operator.
 *
 *   /platform            — print current platform_state (templates, numbers, WABA)
 *   /platform status     — same as no-args
 *   /platform reconcile  — force a reconcile against Meta now, print the summary
 *   /platform resume     — resume WhatsApp outbound the monitor auto-paused
 *
 * Read-only against Mongo (no AI calls), except `reconcile` (polls Meta) and
 * `resume` (flips Account status back). Mirrors the read-only command pattern
 * in commands/cost.ts.
 */

import type { Telegraf } from 'telegraf';
import { getTemplateState, listState } from '../../platform-monitor/store.js';
import { runReconcile } from '../../platform-monitor/reconcile.js';
import { resumeWhatsAppOutbound } from '../../platform-monitor/alerts.js';
import { platformMonitorConfig } from '../../platform-monitor/config.js';
import {
  extractBodyText,
  proposeImprovedTemplate,
  runProposeAndMaybeSubmit,
  submitTemplate,
  type PendingProposalStash,
  type TemplateProposal,
} from '../../platform-monitor/template-lifecycle.js';
import { escapeMarkdownLegacy } from '../markdown.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:platform');

function fmtAge(d: Date | null | undefined): string {
  if (!d) return '?';
  const ms = Date.now() - new Date(d).getTime();
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return `${Math.max(0, Math.floor(ms / 60_000))}m ago`;
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function qualityIcon(q?: string | null): string {
  switch ((q ?? '').toUpperCase()) {
    case 'GREEN':
      return '🟢';
    case 'YELLOW':
      return '🟡';
    case 'RED':
      return '🔴';
    default:
      return '⚪️';
  }
}

function statusIcon(s?: string | null): string {
  return (s ?? '').toUpperCase() === 'APPROVED' ? '✅' : '⛔️';
}

async function renderDashboard(): Promise<string> {
  const cfg = platformMonitorConfig();
  const docs = await listState();
  if (docs.length === 0) {
    return [
      '*WhatsApp platform state*',
      cfg.enabled ? '_No records yet — run_ `/platform reconcile`_._' : '_Monitor disabled (platform\\_monitor.enabled=false)._',
    ].join('\n');
  }

  const templates = docs.filter((d) => d.entity_type === 'template');
  const numbers = docs.filter((d) => d.entity_type === 'phone_number');
  const wabas = docs.filter((d) => d.entity_type === 'waba');

  const lines: string[] = ['*WhatsApp platform state*'];
  lines.push(`pause≤${cfg.pauseQualityThreshold} · tier buffer ${cfg.tierCapBufferPct}% · monitor ${cfg.enabled ? 'on' : 'off'}`);

  if (numbers.length) {
    lines.push('', '*Numbers*');
    for (const n of numbers) {
      const restr = (n.restrictions ?? []).map((r) => (r as { type?: string }).type).filter(Boolean);
      lines.push(
        `${qualityIcon(n.quality_rating)} \`${escapeMarkdownLegacy(n.entity_key)}\` ` +
          `${n.quality_rating ?? '—'} · tier ${n.messaging_limit_tier ?? '—'} · ${n.number_status ?? '—'}` +
          (n.flagged ? ' · ⚑FLAGGED' : '') +
          (restr.length ? ` · restr: ${restr.join(',')}` : '') +
          ` · ${fmtAge(n.state_updated_at)}`,
      );
    }
  }

  if (wabas.length) {
    lines.push('', '*Account (WABA)*');
    for (const w of wabas) {
      const restr = (w.restrictions ?? []).map((r) => (r as { type?: string }).type).filter(Boolean);
      lines.push(
        `\`${escapeMarkdownLegacy(w.entity_key)}\` review: ${w.account_review_status ?? '—'}` +
          (restr.length ? ` · ⚠️ ${restr.join(',')}` : '') +
          ` · ${fmtAge(w.state_updated_at)}`,
      );
    }
  }

  if (templates.length) {
    lines.push('', `*Templates* (${templates.length})`);
    // Show non-approved first (the ones that matter), then a count of approved.
    const bad = templates.filter((t) => (t.status ?? '').toUpperCase() !== 'APPROVED');
    const okCount = templates.length - bad.length;
    for (const t of bad.slice(0, 20)) {
      lines.push(
        `${statusIcon(t.status)} \`${escapeMarkdownLegacy(t.name ?? t.entity_key)}\` (${t.language ?? '—'}) ` +
          `${t.status ?? 'UNKNOWN'}${t.reason ? ` — ${escapeMarkdownLegacy(t.reason)}` : ''}`,
      );
    }
    lines.push(`✅ ${okCount} approved`);
  }

  return lines.join('\n');
}

async function renderTemplatesNeedingAttention(): Promise<string> {
  const docs = (await listState('template')).filter(
    (t) => (t.status ?? '').toUpperCase() !== 'APPROVED' && !t.superseded_by,
  );
  if (docs.length === 0) return '*Templates* — all approved (nothing to fix). 🎉';

  const cfg = platformMonitorConfig();
  const lines = ['*Templates needing attention*', `resubmit mode: ${cfg.templateResubmitMode} · max attempts: ${cfg.templateResubmitMaxAttempts}`, ''];
  for (const t of docs.slice(0, 25)) {
    const attempts = t.resubmit_attempts ?? 0;
    lines.push(
      `⛔️ \`${escapeMarkdownLegacy(t.name ?? t.entity_key)}\` (${t.language ?? '—'}) — *${t.status ?? 'UNKNOWN'}*` +
        (t.reason ? `\n   reason: ${escapeMarkdownLegacy(t.reason)}` : '') +
        (attempts ? `\n   resubmits: ${attempts}` : '') +
        (t.pending_proposal ? `\n   ✏️ proposal ready → \`/platform submit ${t.name}\`` : `\n   fix → \`/platform fix ${t.name}\``),
    );
  }
  return lines.join('\n');
}

function renderProposal(p: TemplateProposal, action: string, originalName: string): string {
  const lines = [
    `*Proposed fix* for \`${escapeMarkdownLegacy(originalName)}\` → \`${escapeMarkdownLegacy(p.new_name)}\``,
    `category: ${p.category} · recommendation: *${p.appeal.recommendation}*`,
    p.appeal.why ? `_${escapeMarkdownLegacy(p.appeal.why)}_` : '',
    '',
    `*New body:*\n${escapeMarkdownLegacy(extractBodyText(p.components))}`,
    p.change_summary ? `\n*Change:* ${escapeMarkdownLegacy(p.change_summary)}` : '',
  ];
  if (action === 'submitted') lines.push('\n✅ Auto-submitted (mode `auto`).');
  else lines.push(`\nSubmit it: \`/platform submit ${originalName}\``);
  return lines.filter(Boolean).join('\n');
}

export function registerPlatformCommand(tg: Telegraf): void {
  tg.command('platform', async (ctx) => {
    const text = ('text' in ctx.message ? ctx.message.text : '') || '';
    const arg = text.split(/\s+/).slice(1)[0]?.toLowerCase() ?? '';

    try {
      if (arg === 'reconcile') {
        await ctx.reply('Reconciling against Meta…');
        const summary = await runReconcile();
        const msg = summary.skipped
          ? `Reconcile skipped: ${summary.skipped}`
          : `Reconcile done — templates ${summary.templates}, numbers ${summary.numbers}, waba ${summary.waba}, divergences ${summary.divergences}.`;
        await ctx.reply(msg);
        return;
      }
      if (arg === 'resume') {
        const n = await resumeWhatsAppOutbound();
        await ctx.reply(n > 0 ? `Resumed ${n} WhatsApp account(s).` : 'No monitor-paused WhatsApp accounts to resume.');
        return;
      }
      if (arg === 'templates') {
        await ctx.reply(await renderTemplatesNeedingAttention(), { parse_mode: 'Markdown' });
        return;
      }
      if (arg === 'fix') {
        const rest = text.split(/\s+/).slice(2);
        const name = rest[0];
        const language = rest[1] ?? 'en';
        if (!name) {
          await ctx.reply('Usage: `/platform fix <template_name> [language]`', { parse_mode: 'Markdown' });
          return;
        }
        const mode = platformMonitorConfig().templateResubmitMode;
        if (mode === 'off') {
          await ctx.reply('Template resubmit is off (`platform_monitor.template_resubmit_mode: off`).', { parse_mode: 'Markdown' });
          return;
        }
        await ctx.reply(`Drafting an improved version of \`${name}\`…`, { parse_mode: 'Markdown' });
        // Surface the proposal regardless of mode so the operator sees the diff.
        const proposed = await proposeImprovedTemplate(name, language);
        if (!proposed.ok || !proposed.proposal) {
          await ctx.reply(proposed.blocked ? `Attempt cap reached for \`${name}\` — consider an appeal in WhatsApp Manager.` : `Couldn't draft a fix: ${proposed.error}`, { parse_mode: 'Markdown' });
          return;
        }
        // Thread the already-computed proposal — no second AI call.
        const run = await runProposeAndMaybeSubmit(name, language, proposed.proposal);
        await ctx.reply(renderProposal(proposed.proposal, run.action, name), { parse_mode: 'Markdown' });
        return;
      }
      if (arg === 'submit') {
        const rest = text.split(/\s+/).slice(2);
        const name = rest[0];
        const language = rest[1] ?? 'en';
        if (!name) {
          await ctx.reply('Usage: `/platform submit <template_name> [language]`', { parse_mode: 'Markdown' });
          return;
        }
        const doc = await getTemplateState(name, language);
        const pending = doc?.pending_proposal as PendingProposalStash | undefined;
        if (!pending) {
          await ctx.reply(`No pending proposal for \`${name}\`. Run \`/platform fix ${name}\` first.`, { parse_mode: 'Markdown' });
          return;
        }
        const proposal: TemplateProposal = {
          original_name: name,
          base_name: name.replace(/_v\d+$/i, ''),
          new_name: pending.new_name,
          language,
          category: pending.category,
          components: pending.components,
          example_values: pending.example_values ?? [],
          rationale: pending.rationale ?? '',
          change_summary: pending.change_summary ?? '',
          appeal: pending.appeal_recommendation ?? { recommendation: 'resubmit', why: '' },
        };
        const result = await submitTemplate(proposal);
        if (result.skipped) {
          await ctx.reply(`Submit skipped (${result.skipped}). Live submission only runs in prod (or with shadow off).`);
        } else if (result.ok) {
          await ctx.reply(`✅ Submitted \`${proposal.new_name}\` (status ${result.status ?? 'PENDING'}). The monitor will track approval.`, { parse_mode: 'Markdown' });
        } else {
          await ctx.reply(`Submit failed: ${result.error}`);
        }
        return;
      }
      // default: status
      const dash = await renderDashboard();
      await ctx.reply(dash, { parse_mode: 'Markdown' });
    } catch (err) {
      log.error({ err: (err as Error).message }, '/platform failed');
      await ctx.reply(`/platform error: ${(err as Error).message}`);
    }
  });
  log.info('/platform command registered');
}
