import type { Telegraf } from 'telegraf';
import { replyChunked } from '../paginate.js';
import { COMMAND_REGISTRY, SECTION_ORDER } from './registry.js';

const HELP_HEADER = '*ContentStudio Outreach Agent — Telegram Controls*';

/**
 * Renders `/help` straight from COMMAND_REGISTRY (see registry.ts) so it can
 * never drift from that list independently of `tests/unit/command-registration-drift.test.mjs`.
 */
function buildHelpText(): string {
  const bySection = new Map<string, string[]>();
  for (const entry of COMMAND_REGISTRY) {
    if (!bySection.has(entry.section)) bySection.set(entry.section, []);
    bySection.get(entry.section)!.push(entry.help);
  }

  const parts: string[] = [HELP_HEADER, ''];
  for (const section of SECTION_ORDER) {
    const bodies = bySection.get(section);
    if (!bodies || bodies.length === 0) continue;
    parts.push(`*${section}*`);
    parts.push(...bodies);
    parts.push('');
  }
  return parts.join('\n').trimEnd();
}

export function registerHelpCommand(tg: Telegraf): void {
  tg.command(['help', 'start'], async (ctx) => {
    await replyChunked(ctx, buildHelpText(), { parse_mode: 'Markdown' });
  });
}

export { buildHelpText as _buildHelpTextForTest };
