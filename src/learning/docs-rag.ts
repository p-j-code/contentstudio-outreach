/**
 * Docs RAG — retrieves top-K chunks most similar to a query, scoped to a BRAND.
 *
 * At <100K chunks, in-memory cosine search is faster than any vector DB.
 * Embeddings are loaded once (lazy) per brand and refreshed when docs sync
 * triggers an update.
 *
 * Brand-scoping (silent cross-brand grounding leak fix):
 * there is NO `.aggregate()` here, so NFR-2's `$match:{brand}` does not apply —
 * the search is a JS cosine scan over a module-level cache. The leak had two
 * independent holes, both closed here:
 *   1. The DB read now carries an explicit `withBrand(brand, …)` clause —
 *      `DocsEmbedding` is field-only (NO brand guard), so there is no advisory
 *      WARN / safety net; the brand clause is mandatory and manual.
 *   2. The cache is keyed by BRAND, not source. A brand entry holds ALL of that
 *      brand's chunks across every source, so brand-A and brand-B never share a
 *      cache entry — even when brand-B populates the cache first. The earlier
 *      cache was keyed by `source` only, so whichever brand loaded a shared source
 *      first served EVERY brand thereafter: the silent leak.
 *
 * `brand` is REQUIRED at every function boundary — callers pass `defaultBrand()`
 * when brand is absent (we do not silently default here; that would muddy the
 * isolation guarantee). For the single-brand default, `find({ brand: 'acme' })`
 * returns exactly the rows the old `find({ source: 'product_docs' })` returned, because
 * those rows now carry `brand: acme` — grounding is content-identical.
 *
 * Used by:
 *   - Planner: orchestrator.ts pulls product_doc_context for each call (brand from lead)
 *   - Telegram: /docs find <query> (operator — defaultBrand() for now)
 */

import { DocsEmbedding } from '../db/models/docs-embedding.js';
import { embedTexts, cosineSimilarity } from './embedding-client.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('docs-rag');

interface CachedEmbedding {
  _id: string;
  source: string;
  file_path: string;
  chunk_index: number;
  text: string;
  embedding: number[];
  tags?: string[];
}

interface CacheState {
  embeddings: CachedEmbedding[];
  loadedAt: Date;
  brand: string;
}

/**
 * Cache keyed by BRAND. Each entry holds every chunk for that brand,
 * across all of its sources. Brand is the isolation boundary — two brands never
 * share an entry.
 */
const cache: Map<string, CacheState> = new Map();

/**
 * Load all of a brand's embeddings into memory. Idempotent.
 * Called lazily on first retrieval and again after each sync (via invalidateCache).
 */
export async function loadEmbeddingsCache(brand: string): Promise<number> {
  log.info({ brand }, 'Loading embeddings cache');
  // Brand clause is MANDATORY and MANUAL here: DocsEmbedding is field-only with
  // NO brand guard, so a brand-less read has no advisory WARN and no safety net.
  const docs = await DocsEmbedding.find(withBrand(brand, {})).lean();
  const embeddings = docs.map((d) => ({
    _id: String(d._id),
    source: d.source,
    file_path: d.file_path,
    chunk_index: d.chunk_index,
    text: d.text,
    embedding: d.embedding,
    tags: d.tags ?? undefined,
  }));
  cache.set(brand, { embeddings, loadedAt: new Date(), brand });
  log.info({ brand, count: embeddings.length }, 'Embeddings cache loaded');
  return embeddings.length;
}

/**
 * Invalidate a brand's cache entry. Invalidation is brand-WIDE (the optional
 * `source` is for logging only): a re-embed of one source simply reloads all of
 * that brand's chunks on the next retrieval — correct and cheap. Never touches
 * another brand's entry.
 */
export function invalidateCache(brand: string, source?: string): void {
  cache.delete(brand);
  log.debug({ brand, source }, 'Cache invalidated (brand-wide)');
}

export interface RetrievalResult {
  file_path: string;
  chunk_index: number;
  text: string;
  similarity: number;
  tags?: string[];
}

/**
 * Retrieve top-K chunks for a query within a brand.
 * Embeds the query, computes cosine vs every cached chunk for that brand,
 * returns top-K. An optional `source` post-filters the candidate pool to a
 * single source (still within the brand) — omit it to search all of the brand's
 * sources, which is the most leak-proof default.
 */
export async function retrieveDocsContext(
  query: string,
  options: { brand: string; topK?: number; source?: string; min_similarity?: number }
): Promise<RetrievalResult[]> {
  const { brand } = options;
  const topK = options.topK ?? 6;
  const minSim = options.min_similarity ?? 0.0;

  // Ensure this brand's cache is loaded
  if (!cache.has(brand)) {
    await loadEmbeddingsCache(brand);
  }
  const state = cache.get(brand);
  if (!state || state.embeddings.length === 0) {
    // A brand with no docs → empty grounding → planner proceeds ungrounded (safe).
    log.warn({ brand }, 'No embeddings available — RAG returns empty');
    return [];
  }

  // Embed the query. Brand rides on the embedding's AiCallLog row.
  const result = await embedTexts([query], { brand });
  const queryVec = result.vectors[0];
  if (!queryVec) return [];

  // Candidate pool is brand-scoped by construction (cache key is brand). The
  // optional source filter narrows WITHIN the brand — never across brands.
  const pool = options.source
    ? state.embeddings.filter((e) => e.source === options.source)
    : state.embeddings;

  // Score every candidate
  const scored = pool.map((e) => ({
    file_path: e.file_path,
    chunk_index: e.chunk_index,
    text: e.text,
    similarity: cosineSimilarity(queryVec, e.embedding),
    tags: e.tags,
  }));

  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.filter((s) => s.similarity >= minSim).slice(0, topK);
}

export function getCacheStats(
  brand: string,
  source?: string
): { loaded: boolean; count: number; loadedAt?: Date } {
  const state = cache.get(brand);
  if (!state) return { loaded: false, count: 0 };
  const count = source
    ? state.embeddings.filter((e) => e.source === source).length
    : state.embeddings.length;
  return { loaded: true, count, loadedAt: state.loadedAt };
}
