import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * ContentPost — O4 (the attribution bridge) STORAGE half.
 *
 * One row per piece of content the social poster reports as posted: a platform post (IG/WA/email,
 * has a `platform_post_id`) OR a manual-send (no platform post id → null).
 * adds the webhook router + HMAC that enqueues `content-posted`; the matcher adds the
 * attribution matcher that reads `{brand,cta_token}` /
 * `{brand,platform,platform_post_id}`; the O5 rollup reads
 * `{brand,pillar,posted_at}`. This phase builds the model only.
 *
 * PROVISIONAL on: the cross-repo `content-posted` contract is NOT frozen. The
 * authoritative `posts[]`-entry → ContentPost field map lives in EXACTLY ONE place
 * — `mapEntryToContentPost()` in `src/jobs/workers/content-posted.ts` — so a frozen
 * D3 that renames fields is a one-file edit. Do NOT scatter the mapping; `raw`
 * keeps the original entry so a re-freeze can re-map without data loss.
 *
 * Mirrors `conversation-score.ts` for the shell (InferSchemaType + model<Doc> +
 * attachBrandGuard + brand-fronted compound indexes).
 */
const ContentPostSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional/defaulted — NO required:true
     * : a required brand breaks discovery / manual-add / CSV at runtime.
     *  The worker additionally carries brand in the upsert filter + $setOnInsert,
     *  so a non-Acme post never silently inherits this thunk's default
     *  (the lesson). */
    brand: { type: String, default: () => defaultBrand(), index: true },

    /** The social poster's per-piece content id. Present for BOTH platform and manual sends, so
     *  it anchors the synthetic idempotency key {brand,content_id,platform} that
     *  makes the worker upsert idempotent UNCONDITIONALLY (no null branch).
     *  PROVISIONAL D3 assumption: the social poster guarantees a stable content_id on every
     *  posts[] entry across retries. */
    content_id: { type: String, required: true },
    /** Sending account identifier (IG account / WA number / sender mailbox). */
    account_key: { type: String },
    /** Channel/platform, e.g. 'instagram' | 'whatsapp' | 'email' | 'manual'.
     *  Present for both platform and manual sends → part of the synthetic key. */
    platform: { type: String, required: true },
    /** Platform-native post id (e.g. IG media id). null for a manual-send (no
     *  platform post) — the PARTIAL unique below ($type:'string') tolerates null
     *  so many manual-send rows never collide on a shared null. */
    platform_post_id: { type: String, default: null },
    /** Public permalink to the post, when the platform returns one. */
    platform_permalink: { type: String },

    /** Content taxonomy. BARE String (tolerant): drift from the
     *  content factory/social poster enum PERSISTS rather than throwing at ingest. The closed-enum
     *  alternative would be `enum: [...]` kept in lockstep with content factory/social poster — it is
     *  intentionally NOT built here: ingest must not reject a pillar/format the
     *  upstream contract added before this model learned about it. */
    pillar: { type: String },
    format: { type: String },

    /** Attribution token embedded in the post's CTA/link — the matcher
     *  joins an inbound lead back to its originating post via {brand,cta_token}. */
    cta_token: { type: String },
    /** When the social poster says the content went live. */
    posted_at: { type: Date },

    /** The ORIGINAL posts[] entry, verbatim. Mixed by design so a
     *  contract re-freeze can re-map fields with zero data loss. */
    raw: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);

// ── Indexes ─────────────────────────────────────────────────────────────────
// with non-local autoIndex OFF at boot, these are built ONLY
// by buildBrandIndexes() in migrate-add-brand.ts — which requires ContentPost to
// be registered in BRAND_COLLECTIONS (it is). In `local` (autoIndex on) they
// auto-build for tests.

// (1) Primary idempotency key — the "synthetic key". content_id + platform are
//     present for BOTH platform and manual sends, so the worker upsert keyed on
//     this is idempotent unconditionally (a retry → same row, no dup).
ContentPostSchema.index({ brand: 1, content_id: 1, platform: 1 }, { unique: true });

// (2) No-dup among PLATFORM posts — PARTIAL unique, indexing only string-typed
//     platform_post_id. Manual-send rows (platform_post_id === null) are EXCLUDED
//     so multiple nulls never collide. Also the lookup index the matcher
//     uses for platform-id attribution.
ContentPostSchema.index(
  { brand: 1, platform: 1, platform_post_id: 1 },
  { unique: true, partialFilterExpression: { platform_post_id: { $type: 'string' } } }
);

// (3) attribution matcher — inbound lead → originating post via CTA token.
ContentPostSchema.index({ brand: 1, cta_token: 1 });

// (4) O5 per-pillar cost/performance rollup — brand-fronted time scan.
ContentPostSchema.index({ brand: 1, pillar: 1, posted_at: 1 });

attachBrandGuard(ContentPostSchema, 'ContentPost');

export type ContentPostDoc = InferSchemaType<typeof ContentPostSchema>;
export const ContentPost: Model<ContentPostDoc> = model<ContentPostDoc>('ContentPost', ContentPostSchema);
