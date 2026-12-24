import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';

const DocsSyncRunSchema = new Schema(
  {
    /** Tenant/brand discriminator. FIELD ONLY this change — declaring it
     *  stops strict mode from stripping O1's backfilled `brand` on sync-rewrite.
     *  No guard / no compound-index work here (per-brand docs-RAG is). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    source: { type: String, required: true, default: 'product_docs', index: true },
    trigger: { type: String, enum: ['scheduled', 'manual', 'startup', 'webhook'], required: true },
    started_at: { type: Date, required: true, index: true },
    finished_at: Date,
    duration_seconds: Number,
    succeeded: { type: Boolean, default: false },

    commit_before: String,
    commit_after: String,
    files_added: [String],
    files_modified: [String],
    files_deleted: [String],

    embedding_jobs_enqueued: Number,
    embedding_jobs_completed: Number,
    embedding_jobs_failed: Number,

    consecutive_failures_before_this: Number,

    error_message: String,
    error_stack: String,
  },
  { timestamps: true }
);

DocsSyncRunSchema.index({ source: 1, succeeded: 1, started_at: -1 });

export type DocsSyncRunDoc = InferSchemaType<typeof DocsSyncRunSchema>;
export const DocsSyncRun: Model<DocsSyncRunDoc> = model<DocsSyncRunDoc>(
  'DocsSyncRun',
  DocsSyncRunSchema
);
