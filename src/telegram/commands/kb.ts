/**
 * /kb — inspect and manage knowledge base intents.
 *
 * Subcommands:
 *   /kb list [search]         — list all intents, optionally filtered by search string
 *   /kb show <intent_key>     — full intent details (triggers, variants, predicted followups)
 *   /kb reload                — reload KB from disk after manual YAML edits
 *
 * KB intents are stored in config/kb/intents/*.yaml. To add or edit an intent,
 * edit the YAML directly (per the team convention this is version-controlled
 * and reviewed) then call /kb reload to pick up changes without restarting.
 */

import type { Telegraf } from 'telegraf';
import { getAllIntents, getIntent, reloadKb, precomputeKbEmbeddings } from '../../conversation/kb-matcher.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:kb');

export function registerKbCommand(tg: Telegraf): void {
  tg.command('kb', async (ctx) => {
    const text = ctx.message.text.replace('/kb', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      return ctx.reply(usageText(), { parse_mode: 'Markdown' });
    }

    const cmd = tokens[0]!;
    const rest = tokens.slice(1).join(' ');

    switch (cmd) {
      case 'list':
        return ctx.reply(listIntents(rest), { parse_mode: 'Markdown' });

      case 'show':
        if (!rest) {
          return ctx.reply('❌ Usage: `/kb show <intent_key>`', { parse_mode: 'Markdown' });
        }
        return ctx.reply(showIntent(rest), { parse_mode: 'Markdown' });

      case 'reload': {
        const stats = reloadKb();
        log.info({ stats }, 'KB reloaded via /kb command');
        // Fire-and-forget embedding precompute — semantic match works without
        // it but is more useful with embeddings refreshed.
        precomputeKbEmbeddings().catch((err) =>
          log.warn({ err: err.message }, 'Embedding precompute after reload failed')
        );
        return ctx.reply(
          `🔄 KB reloaded\n\n` +
            `Loaded: \`${stats.loaded}\`\n` +
            `Intents: \`${stats.intents}\`\n` +
            `Embeddings precomputing async...`,
          { parse_mode: 'Markdown' }
        );
      }

      default:
        return ctx.reply(
          `Unknown subcommand \`${cmd}\`.\n\n${usageText()}`,
          { parse_mode: 'Markdown' }
        );
    }
  });
}

// ============================================================
// list
// ============================================================
function listIntents(search: string): string {
  const all = getAllIntents();
  if (all.length === 0) {
    return '_KB is empty. Add intents in config/kb/intents/_';
  }

  const needle = search.toLowerCase();
  const filtered = needle
    ? all.filter((i) => {
        if (i.intent_key.toLowerCase().includes(needle)) return true;
        if ((i.triggers ?? []).some((t) => String(t).toLowerCase().includes(needle))) return true;
        return false;
      })
    : all;

  if (filtered.length === 0) {
    return `_No intents matching \`${search}\`._`;
  }

  const lines: string[] = [];
  lines.push(`📚 *KB intents* ${needle ? `matching \`${search}\`` : ''}(${filtered.length})`);
  lines.push('');
  for (const intent of filtered) {
    const triggers = (intent.triggers ?? []).slice(0, 3);
    const triggerSummary = triggers.length > 0
      ? triggers.map((t) => `\`${String(t).slice(0, 30)}\``).join(', ')
      : '_(no triggers — non-inbound intent)_';
    const variantCount = (intent.variants ?? []).length;
    lines.push(`• \`${intent.intent_key}\` — ${variantCount} variant(s)`);
    lines.push(`  Triggers: ${triggerSummary}${(intent.triggers?.length ?? 0) > 3 ? `, +${intent.triggers!.length - 3} more` : ''}`);
  }
  lines.push('');
  lines.push(`Use \`/kb show <intent_key>\` for full details.`);
  return lines.join('\n');
}

// ============================================================
// show
// ============================================================
function showIntent(intent_key: string): string {
  const intent = getIntent(intent_key);
  if (!intent) {
    return `❌ Intent \`${intent_key}\` not found.\n\nUse \`/kb list\` to see all intents.`;
  }

  const lines: string[] = [];
  lines.push(`📚 *Intent: \`${intent.intent_key}\`*`);
  lines.push('');

  // Description if present
  const desc = (intent as { description?: string }).description;
  if (desc) {
    lines.push(`_${desc}_`);
    lines.push('');
  }

  // Triggers
  lines.push(`*Triggers* (${intent.triggers?.length ?? 0})`);
  for (const t of (intent.triggers ?? []).slice(0, 10)) {
    lines.push(`  • \`${String(t)}\``);
  }
  if ((intent.triggers?.length ?? 0) > 10) {
    lines.push(`  _... ${intent.triggers!.length - 10} more_`);
  }

  // Variants
  lines.push('');
  lines.push(`*Variants* (${intent.variants?.length ?? 0})`);
  for (const v of intent.variants ?? []) {
    const label = (v as { variant_letter?: string }).variant_letter ?? '?';
    const template = (v as { copy_template?: string }).copy_template ?? '';
    lines.push(`  [${label}] ${template.slice(0, 120)}${template.length > 120 ? '...' : ''}`);
  }

  // Predicted followups (if any)
  const followups = (intent as { predicted_followups?: Array<{ intent: string }> }).predicted_followups;
  if (followups && followups.length > 0) {
    lines.push('');
    lines.push(`*Predicted followups* (${followups.length})`);
    for (const f of followups.slice(0, 5)) {
      lines.push(`  → \`${f.intent}\``);
    }
  }

  // Embedding status
  const hasEmbed = !!(intent as { trigger_embeddings?: unknown }).trigger_embeddings;
  lines.push('');
  lines.push(`Embeddings: ${hasEmbed ? '✓ ready' : '✗ not computed'}`);

  return lines.join('\n');
}

// ============================================================
// helpers
// ============================================================
function usageText(): string {
  return (
    '*Usage*\n\n' +
    '`/kb list [search]` — list all intents (optionally filter)\n' +
    '`/kb show <intent_key>` — full intent details\n' +
    '`/kb reload` — reload from YAML after edits'
  );
}
