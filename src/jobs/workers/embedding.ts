/**
 * Embedding worker.
 *
 * Consumes jobs from the `embedding` queue. Each job is either:
 *   - target_id: 'product_docs:<file_path>', text: '<file_path>'         → re-embed file
 *   - target_id: 'product_docs:<file_path>', text: 'DELETE:<file_path>'  → delete embeddings
 *
 * For re-embed:
 *   1. Read file from product-docs/<file_path>
 *   2. Strip front-matter, chunk to ~1500 char windows with overlap
 *   3. Generate embeddings (batched call to embedding-client)
 *   4. Delete previous chunks for this file_path
 *   5. Insert new chunks
 *   6. Invalidate RAG cache
 */

import type { Worker, Job } from 'bullmq';
import { Worker as BullWorker } from 'bullmq';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { DocsEmbedding } from '../../db/models/docs-embedding.js';
import { embedTexts } from '../../learning/embedding-client.js';
import { chunkText } from '../../learning/chunker.js';
import { invalidateCache } from '../../learning/docs-rag.js';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import { config } from '../../config/loader.js';
import { defaultBrand } from '../../config/brand.js';
import { withBrand } from '../../db/brand-scope.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('worker:embedding');
const execAsync = promisify(exec);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..', '..');
const PRODUCT_DOCS_PATH = join(PROJECT_ROOT, 'product-docs');

interface EmbeddingJobData {
  target: 'doc_chunk';
  target_id: string; // 'product_docs:path/to/file.md'
  text: string; // file path OR 'DELETE:path/to/file.md'
}

export function createEmbeddingWorker(): Worker<EmbeddingJobData> {
  const worker = new BullWorker<EmbeddingJobData>(
    'embedding',
    async (job: Job<EmbeddingJobData>) => {
      const { target_id, text } = job.data;

      // Parse `source:file_path` from target_id
      const colonIdx = target_id.indexOf(':');
      if (colonIdx === -1) {
        log.error({ target_id }, 'Invalid target_id — expected source:file_path');
        return { ok: false, reason: 'invalid_target_id' };
      }
      const source = target_id.slice(0, colonIdx);
      const file_path = target_id.slice(colonIdx + 1);

      // Resolve the brand this source belongs to. A source maps
      // to exactly one brand via external_docs[source].brand; absent → defaultBrand().
      const brand = resolveSourceBrand(source);

      // Handle delete — brand clause so a delete only touches THIS brand's rows.
      if (text.startsWith('DELETE:')) {
        const result = await DocsEmbedding.deleteMany(withBrand(brand, { source, file_path }));
        log.info({ brand, source, file_path, deleted: result.deletedCount }, 'Deleted embeddings');
        invalidateCache(brand, source);
        return { ok: true, action: 'deleted', count: result.deletedCount };
      }

      // Read file
      const absPath = join(PRODUCT_DOCS_PATH, file_path);
      if (!existsSync(absPath)) {
        log.warn({ file_path, absPath }, 'File not found — skipping');
        return { ok: false, reason: 'file_not_found' };
      }

      const raw = readFileSync(absPath, 'utf-8');
      if (raw.trim().length === 0) {
        log.debug({ file_path }, 'Empty file — skipping');
        return { ok: true, action: 'skipped_empty' };
      }

      // Chunk
      const cfg = (config().agent as unknown as { external_docs?: ExternalDocsCfg }).external_docs?.product_docs?.embedding;
      const chunks = chunkText(raw, {
        chunk_size_chars: cfg?.chunk_size_chars ?? 1500,
        chunk_overlap_chars: cfg?.chunk_overlap_chars ?? 200,
      });

      if (chunks.length === 0) {
        log.debug({ file_path }, 'No chunks produced');
        return { ok: true, action: 'no_chunks' };
      }

      // Embed (batched single call). Brand rides on the embedding's AiCallLog row.
      const result = await embedTexts(chunks.map((c) => c.text), { brand });
      const sourceCommit = await readCurrentCommit().catch(() => null);

      // Replace previous chunks: delete then insertMany. The delete carries the
      // brand clause so a re-embed only replaces THIS brand's chunks for the file.
      await DocsEmbedding.deleteMany(withBrand(brand, { source, file_path }));
      const docs = chunks.map((c, i) => ({
        brand,
        source,
        file_path,
        chunk_index: i,
        text: c.text,
        embedding: result.vectors[i] ?? [],
        embedding_model: result.model,
        source_commit: sourceCommit ?? undefined,
        char_offset_start: c.char_offset_start,
        char_offset_end: c.char_offset_end,
        tags: extractTagsFromPath(file_path),
      }));
      await DocsEmbedding.insertMany(docs);

      log.info(
        {
          file_path,
          chunks: chunks.length,
          tokens: result.input_tokens,
          cost_inr: result.cost_inr.toFixed(4),
          mode: result.mode,
        },
        'Embedded'
      );

      invalidateCache(brand, source);
      return {
        ok: true,
        action: 'embedded',
        chunks: chunks.length,
        cost_inr: result.cost_inr,
      };
    },
    { connection: bullmqConnection(), prefix: bullmqPrefix(), concurrency: 2 }
  );

  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, target_id: job?.data.target_id, err: err.message }, 'Embedding job failed');
  });

  return worker;
}

async function readCurrentCommit(): Promise<string> {
  const { stdout } = await execAsync('git rev-parse HEAD', { cwd: PRODUCT_DOCS_PATH });
  return stdout.trim();
}

function extractTagsFromPath(file_path: string): string[] {
  // First two path segments become tags, e.g. main-menu/orders/file.md → [main-menu, orders]
  return file_path
    .split('/')
    .slice(0, -1)
    .slice(0, 2)
    .filter(Boolean);
}

/**
 * Resolve the brand a doc `source` belongs to. external_docs is
 * the single source→brand mapping: one source belongs to exactly one brand. An
 * untagged/unknown source falls back to defaultBrand() — never null. Exported so
 * the isolation test can assert the write-side brand resolution without standing
 * up the full worker.
 */
export function resolveSourceBrand(source: string): string {
  const externalDocs = (config().agent as unknown as { external_docs?: ExternalDocsCfg })
    .external_docs;
  return externalDocs?.[source]?.brand ?? defaultBrand();
}

interface ExternalDocsCfg {
  [source: string]: {
    brand?: string;
    embedding?: {
      chunk_size_chars?: number;
      chunk_overlap_chars?: number;
    };
  };
}
