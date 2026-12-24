/**
 * Docs sync worker.
 *
 * Periodically pulls product-docs from origin/main, diffs against the previous
 * synced commit, and enqueues embedding jobs for each changed file.
 *
 * Triggered:
 *   - scheduled (BullMQ cron, default every 6h)
 *   - manual (Telegram /docs sync)
 *   - startup (if auto_pull_on_startup: true in agent.yaml)
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { DocsSyncRun } from '../../db/models/docs-sync-run.js';
import { enqueue } from '../queue.js';
import { createLogger } from '../../utils/logger.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { sendToOperator, sendToOperatorCritical } from '../../telegram/bot.js';

const log = createLogger('docs-sync');
const execAsync = promisify(exec);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..', '..');

interface SyncOptions {
  trigger: 'scheduled' | 'manual' | 'startup' | 'webhook';
  notify_on_success?: boolean;
}

export async function syncDocs(opts: SyncOptions): Promise<{ ok: boolean; commit_after?: string; changed_files?: number }> {
  const cfg = (config().agent as unknown as { external_docs?: ExternalDocsConfig }).external_docs?.product_docs;
  if (!cfg || !cfg.enabled) {
    log.info('External docs sync disabled in config');
    return { ok: false };
  }

  const repoPath = join(PROJECT_ROOT, cfg.path);
  if (!existsSync(repoPath)) {
    log.error({ repoPath }, 'product-docs directory not found — run scripts/init-product-docs.sh first');
    return { ok: false };
  }

  const recentFailures = await DocsSyncRun.find({ source: 'product_docs', succeeded: false })
    .sort({ started_at: -1 })
    .limit(3);
  const consecutiveFailures = countConsecutiveFailures(recentFailures);

  const startedAt = new Date();
  const run = await DocsSyncRun.create({
    // Brand this source belongs to. One source → one brand via
    // external_docs[source].brand; absent → defaultBrand() (never null).
    brand: cfg.brand ?? defaultBrand(),
    source: 'product_docs',
    trigger: opts.trigger,
    started_at: startedAt,
    succeeded: false,
    consecutive_failures_before_this: consecutiveFailures,
  });

  try {
    // 1. Read current HEAD
    const { stdout: beforeSha } = await execAsync('git rev-parse HEAD', { cwd: repoPath });
    const commit_before = beforeSha.trim();

    // 2. Fetch + reset hard
    log.info({ branch: cfg.branch }, 'Fetching origin');
    await execAsync(`git fetch origin ${cfg.branch}`, { cwd: repoPath, timeout: 60_000 });
    await execAsync(`git reset --hard origin/${cfg.branch}`, { cwd: repoPath, timeout: 30_000 });

    // 3. Read new HEAD
    const { stdout: afterSha } = await execAsync('git rev-parse HEAD', { cwd: repoPath });
    const commit_after = afterSha.trim();

    if (commit_before === commit_after) {
      log.info({ commit: commit_after }, 'No new commits — sync skipped');
      run.set({
        finished_at: new Date(),
        duration_seconds: secsSince(startedAt),
        succeeded: true,
        commit_before,
        commit_after,
        files_added: [],
        files_modified: [],
        files_deleted: [],
        embedding_jobs_enqueued: 0,
      });
      await run.save();
      return { ok: true, commit_after, changed_files: 0 };
    }

    // 4. Diff changed files
    const { stdout: diffOut } = await execAsync(
      `git diff --name-status ${commit_before} ${commit_after}`,
      { cwd: repoPath, maxBuffer: 5 * 1024 * 1024 }
    );
    const { added, modified, deleted } = parseDiff(diffOut, cfg);

    log.info(
      { added: added.length, modified: modified.length, deleted: deleted.length },
      'Diff computed'
    );

    // 5. Enqueue embedding jobs
    let enqueued = 0;
    for (const f of [...added, ...modified]) {
      await enqueue('embedding', {
        target: 'doc_chunk',
        target_id: `product_docs:${f}`,
        text: f, // worker reads file content from disk
      });
      enqueued++;
    }
    for (const f of deleted) {
      // Special signal: target text starts with `DELETE:` → worker removes embeddings for this path
      await enqueue('embedding', {
        target: 'doc_chunk',
        target_id: `product_docs:${f}`,
        text: `DELETE:${f}`,
      });
      enqueued++;
    }

    run.set({
      finished_at: new Date(),
      duration_seconds: secsSince(startedAt),
      succeeded: true,
      commit_before,
      commit_after,
      files_added: added,
      files_modified: modified,
      files_deleted: deleted,
      embedding_jobs_enqueued: enqueued,
    });
    await run.save();

    if (opts.notify_on_success) {
      // Operator-facing, brand-scoped (this docs source maps to one brand)
      // → through the seam, which tags + routes to that brand's chat.
      const sent = await sendToOperator(
        cfg.brand ?? defaultBrand(),
        `📚 *product-docs synced*\n\n` +
          `${commit_before.slice(0, 7)} → ${commit_after.slice(0, 7)}\n` +
          `+${added.length} files added\n` +
          `~${modified.length} files modified\n` +
          `-${deleted.length} files deleted\n` +
          `${enqueued} embedding jobs enqueued`,
        { silent: true }
      );
      if (!sent) log.warn('Docs-sync success notification not delivered — non-fatal');
    }

    log.info({ commit_after, changed_files: enqueued }, 'Docs sync completed');
    return { ok: true, commit_after, changed_files: enqueued };
  } catch (err) {
    const e = err as Error;
    log.error({ err: e.message }, 'Docs sync failed');

    run.set({
      finished_at: new Date(),
      duration_seconds: secsSince(startedAt),
      succeeded: false,
      error_message: e.message,
      error_stack: e.stack ?? '',
    });
    await run.save();

    // Alert on 3+ consecutive failures. Critical (retry-with-backoff, loud
    // log on exhaustion) — a stale docs-RAG silently degrades every AI answer
    // that leans on it, not a cosmetic notification.
    if (consecutiveFailures + 1 >= 3) {
      await sendToOperatorCritical(
        cfg.brand ?? defaultBrand(),
        `🚨 *product-docs sync failing*\n\n${consecutiveFailures + 1} consecutive failures.\nError: \`${e.message.slice(0, 200)}\`\n\nAgent will continue using cached docs.`
      );
    }

    return { ok: false };
  }
}

// ===== Helpers =====

interface ExternalDocsConfig {
  product_docs?: {
    /** Brand this source belongs to. One source → one brand. */
    brand?: string;
    enabled: boolean;
    path: string;
    git_url: string;
    branch: string;
    sync_cron: string;
    auto_pull_on_startup: boolean;
    include_globs?: string[];
    exclude_globs?: string[];
  };
}

function parseDiff(
  raw: string,
  cfg: NonNullable<ExternalDocsConfig['product_docs']>
): { added: string[]; modified: string[]; deleted: string[] } {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0];
    const file = parts[1];
    if (!status || !file) continue;
    if (!matchesIncludes(file, cfg.include_globs, cfg.exclude_globs)) continue;

    if (status === 'A') added.push(file);
    else if (status === 'M') modified.push(file);
    else if (status === 'D') deleted.push(file);
    else if (status.startsWith('R')) {
      // Rename — treat as delete old + add new
      const oldFile = parts[1];
      const newFile = parts[2];
      if (oldFile) deleted.push(oldFile);
      if (newFile && matchesIncludes(newFile, cfg.include_globs, cfg.exclude_globs)) added.push(newFile);
    }
  }
  return { added, modified, deleted };
}

function matchesIncludes(file: string, includes?: string[], excludes?: string[]): boolean {
  if (excludes && excludes.some((g) => globMatch(file, g))) return false;
  if (!includes || includes.length === 0) return true;
  return includes.some((g) => globMatch(file, g));
}

/** Very small glob matcher — handles `**`, `*`, file extensions. */
function globMatch(path: string, glob: string): boolean {
  const re = new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '@@DOUBLESTAR@@')
        .replace(/\*/g, '[^/]*')
        .replace(/@@DOUBLESTAR@@/g, '.*') +
      '$'
  );
  return re.test(path);
}

function secsSince(d: Date): number {
  return Math.floor((Date.now() - d.getTime()) / 1000);
}

function countConsecutiveFailures(recent: { succeeded: boolean }[]): number {
  let n = 0;
  for (const r of recent) {
    if (!r.succeeded) n++;
    else break;
  }
  return n;
}

// Suppress unused-import warning for `relative` (kept for future use in file-path normalization)
void relative;
