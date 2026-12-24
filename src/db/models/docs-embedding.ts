import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';

/**
 * One record per embedded chunk from product-docs (or any external doc source).
 * Used by planner RAG: cosine-similarity search returns top-k chunks
 * for inclusion as product_doc_context.
 */
const DocsEmbeddingSchema = new Schema(
  {
    /** Tenant/brand discriminator. FIELD ONLY this change — declaring it
     *  stops strict mode from stripping O1's backfilled `brand` on re-embed.
     *  No guard / no compound-index work here (per-brand docs-RAG is). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    source: { type: String, required: true, index: true, default: 'product_docs' },

    /** Path relative to source root, e.g. 'main-menu/orders/new-order-flow.md' */
    file_path: { type: String, required: true, index: true },

    /** Chunk index within the file (0, 1, 2, ...) */
    chunk_index: { type: Number, required: true },

    /** Raw text of the chunk */
    text: { type: String, required: true },

    /** Embedding vector. Length depends on model:
     *  - text-embedding-3-small: 1536
     *  - local nomic-embed-text: 768
     */
    embedding: { type: [Number], required: true },

    /** Source commit SHA when this chunk was embedded */
    source_commit: { type: String, index: true },

    /** Embedding model used (for migrations later) */
    embedding_model: { type: String, required: true },

    /** Tags extracted from file path / front-matter */
    tags: { type: [String], index: true },

    /** Approximate character offset within the file */
    char_offset_start: Number,
    char_offset_end: Number,
  },
  { timestamps: true }
);

DocsEmbeddingSchema.index({ source: 1, file_path: 1, chunk_index: 1 }, { unique: true });

// For cosine-similarity search, MongoDB Atlas Vector Search would be ideal.
// On self-hosted Mongo, do the search in app code (load all embeddings
// to memory once, refresh on sync, compute cosine in Node — fine at <100K chunks).

export type DocsEmbeddingDoc = InferSchemaType<typeof DocsEmbeddingSchema>;
export const DocsEmbedding: Model<DocsEmbeddingDoc> = model<DocsEmbeddingDoc>(
  'DocsEmbedding',
  DocsEmbeddingSchema
);
