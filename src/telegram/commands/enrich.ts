/**
 * /enrich <lead_id> — manually enqueue the existing enrichment job for one lead.
 *
 * Useful for filling in older leads that predate enrichment, or re-enriching
 * after IG/website data has changed. Thin wrapper over enqueueEnrichment()
 * (src/jobs/queue.ts) — the SAME jobId-deduplicated enqueue helper the
 * discovery/manual-add paths use. Never calls an enrichment provider function
 * directly and never bypasses the enrichment worker.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { Lead } from '../../db/models/lead.js';
import { enqueueEnrichment } from '../../jobs/queue.js';
import { createLogger } from '../../utils/logger.js';
import { escapeMarkdownLegacy } from '../escape.js';
import { brandTag } from '../brand-tag.js';

const log = createLogger('cmd:enrich');

export function registerEnrichCommand(tg: Telegraf): void {
  tg.command('enrich', async (ctx) => {
    const text = ctx.message.text.replace('/enrich', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const id = tokens[0];

    if (!id) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }
    if (!Types.ObjectId.isValid(id)) {
      return ctx.reply(`❌ Invalid lead ID: \`${id}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    const lead = await Lead.findById(id).select('business_name brand').lean();
    if (!lead) {
      return ctx.reply(`❌ No lead with id \`${id}\``, { parse_mode: 'Markdown' });
    }

    const { job_id: jobId, added } = await enqueueEnrichment(id);
    log.info({ lead_id: id, jobId, added }, 'Enrichment manually enqueued via /enrich');

    const businessName = escapeMarkdownLegacy(String(lead.business_name));
    // report the truth. `added:false`
    // means this deduped against a job already waiting/active/delayed for this
    // lead — no new work was queued, so never claim "queued".
    return ctx.reply(
      added
        ? `${brandTag(String(lead.brand ?? '?'))}\n` +
            `🔬 *Enrichment queued* for \`${businessName}\`\n\n` +
            `Job \`${jobId}\`\n` +
            `_Runs through the standard enrichment worker — view results with_ \`/lead show ${id}\``
        : `${brandTag(String(lead.brand ?? '?'))}\n` +
            `🔬 *Enrichment already in flight* for \`${businessName}\`\n\n` +
            `Existing job \`${jobId}\` is still waiting/active — not queued again.`,
      { parse_mode: 'Markdown' },
    );
  });
}

function usage(): string {
  return '*Usage*\n\n`/enrich <lead_id>` — manually queue enrichment for one lead';
}
