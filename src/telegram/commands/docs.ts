/**
 * /docs <subcommand> — manage external docs integration.
 *
 *   /docs status          — last sync time, current commit, file count
 *   /docs sync            — force immediate pull + re-embed
 *   /docs files           — list ingested files (paginated)
 *   /docs find <query>    — search embeddings (stub for now)
 */

import type { Telegraf } from 'telegraf';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocsSyncRun } from '../../db/models/docs-sync-run.js';
import { DocsEmbedding } from '../../db/models/docs-embedding.js';
import { syncDocs } from '../../jobs/workers/docs-sync.js';
import { retrieveDocsContext, getCacheStats } from '../../learning/docs-rag.js';
import { defaultBrand } from '../../config/brand.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cmd:docs');
const execAsync = promisify(exec);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..', '..');
const PRODUCT_DOCS_PATH = join(PROJECT_ROOT, 'product-docs');

export function registerDocsCommand(tg: Telegraf): void {
  tg.command('docs', async (ctx) => {
    const text = ctx.message.text.replace('/docs', '').trim();
    const [subcommand, ...rest] = text.split(/\s+/);

    if (!subcommand || subcommand === 'status') {
      return ctx.reply(await statusReport(), { parse_mode: 'Markdown' });
    }

    if (subcommand === 'sync') {
      await ctx.reply('🔄 Triggering manual sync...', { parse_mode: 'Markdown' });
      try {
        const result = await syncDocs({ trigger: 'manual', notify_on_success: false });
        if (result.ok) {
          return ctx.reply(
            `✅ Sync complete.\nCommit: \`${result.commit_after?.slice(0, 7)}\`\nChanged files: ${result.changed_files ?? 0}`,
            { parse_mode: 'Markdown' }
          );
        } else {
          return ctx.reply('❌ Sync failed. Check logs.', { parse_mode: 'Markdown' });
        }
      } catch (err) {
        log.error({ err }, 'Manual docs sync failed');
        return ctx.reply(`❌ Sync threw: \`${(err as Error).message.slice(0, 200)}\``, { parse_mode: 'Markdown' });
      }
    }

    if (subcommand === 'files') {
      if (rest[0] !== undefined && !/^\d+$/.test(rest[0])) {
        return ctx.reply('Usage: `/docs files [page]` — page must be a non-negative integer', {
          parse_mode: 'Markdown',
        });
      }
      const page = rest[0] === undefined ? 0 : parseInt(rest[0], 10);
      const limit = 20;
      const files = await DocsEmbedding.distinct('file_path', { source: 'product_docs' });
      files.sort();
      const slice = files.slice(page * limit, (page + 1) * limit);
      const text =
        `*Files ingested (${files.length} total)* — page ${page + 1}/${Math.ceil(files.length / limit)}\n\n` +
        slice.map((f) => `• \`${f}\``).join('\n') +
        (files.length > (page + 1) * limit ? `\n\n_/docs files ${page + 1} for next page_` : '');
      return ctx.reply(text, { parse_mode: 'Markdown' });
    }

    if (subcommand === 'find') {
      const query = rest.join(' ');
      if (!query) return ctx.reply('Usage: `/docs find <query>`', { parse_mode: 'Markdown' });

      try {
        // Operator search defaults to the agent's brand. A brand-aware /docs view
        // is a later ops concern; single-brand today → defaultBrand().
        const results = await retrieveDocsContext(query, { brand: defaultBrand(), topK: 5 });
        if (results.length === 0) {
          return ctx.reply(
            `🔍 No matches for \`${query}\`\n\n_Either embeddings haven't been generated yet (run \`/docs sync\`) or no chunks crossed the relevance threshold._`,
            { parse_mode: 'Markdown' }
          );
        }

        const cache = getCacheStats(defaultBrand());
        const lines = results.map((r, i) => {
          const preview = r.text.replace(/\s+/g, ' ').slice(0, 200);
          return (
            `*${i + 1}.* \`${r.file_path}\` (chunk ${r.chunk_index}, sim ${r.similarity.toFixed(3)})\n` +
            `_${preview}${r.text.length > 200 ? '...' : ''}_`
          );
        });

        return ctx.reply(
          `🔍 Top ${results.length} matches for \`${query}\` (across ${cache.count} chunks)\n\n` + lines.join('\n\n'),
          { parse_mode: 'Markdown' }
        );
      } catch (err) {
        log.error({ err: (err as Error).message }, '/docs find failed');
        return ctx.reply(`❌ Search failed: \`${(err as Error).message.slice(0, 200)}\``, { parse_mode: 'Markdown' });
      }
    }

    return ctx.reply(
      '*Unknown /docs subcommand*\n\n' +
        '`/docs status` — current state\n' +
        '`/docs sync` — force pull + re-embed\n' +
        '`/docs files [page]` — list ingested files\n' +
        '`/docs find <query>` — search embeddings',
      { parse_mode: 'Markdown' }
    );
  });
}

async function statusReport(): Promise<string> {
  const lastSync = await DocsSyncRun.findOne({ source: 'product_docs' }).sort({ started_at: -1 });
  const lastSuccess = await DocsSyncRun.findOne({ source: 'product_docs', succeeded: true }).sort({
    started_at: -1,
  });
  const fileCount = await DocsEmbedding.distinct('file_path', { source: 'product_docs' });
  const chunkCount = await DocsEmbedding.countDocuments({ source: 'product_docs' });

  // Current git HEAD if repo present
  let currentCommit = 'n/a (repo not cloned)';
  let currentBranch = 'n/a';
  try {
    const { stdout: sha } = await execAsync('git rev-parse HEAD', { cwd: PRODUCT_DOCS_PATH });
    const { stdout: branch } = await execAsync('git rev-parse --abbrev-ref HEAD', { cwd: PRODUCT_DOCS_PATH });
    currentCommit = sha.trim().slice(0, 7);
    currentBranch = branch.trim();
  } catch {
    // Repo not initialized
  }

  return (
    `📚 *product-docs status*\n\n` +
    `Current commit: \`${currentCommit}\`\n` +
    `Branch: \`${currentBranch}\`\n` +
    `Files ingested: ${fileCount.length}\n` +
    `Embedded chunks: ${chunkCount}\n\n` +
    `Last sync: ${lastSync ? `${lastSync.started_at.toISOString()} (${lastSync.succeeded ? '✅' : '❌'})` : 'never'}\n` +
    `Last success: ${lastSuccess ? lastSuccess.started_at.toISOString() : 'never'}\n` +
    `Last commit synced: ${lastSuccess?.commit_after?.slice(0, 7) ?? 'n/a'}\n\n` +
    `Use \`/docs sync\` to force pull.`
  );
}
