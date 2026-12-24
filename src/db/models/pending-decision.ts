import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';
import { createLogger } from '../../utils/logger.js';

/**
 * Async decision queue. Non-urgent strategic calls the agent surfaces
 * as it runs ("promoted variant X — keep?", "strategy Y underperforms — retire?").
 * Reviewed via /decisions (list / approve N / dismiss N). Urgent alerts stay
 * immediate and separate — this is the batched, async home for the rest.
 */
const PendingDecisionSchema = new Schema(
  {
    /** Tenant/brand discriminator (brand scoping). Thunk default
     *  resolves per-document at insert time via defaultBrand(), mirroring every
     *  other brand-scoped model — so a brand-A variant retirement never shows
     *  up as an "open decision" in brand-B's digest/queue. */
    brand: { type: String, default: () => defaultBrand(), index: true },
    kind: { type: String, required: true, index: true }, // 'kb_promotion' | 'variant_retire' | 'strategy' | ...
    summary: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['open', 'approved', 'dismissed'], default: 'open', index: true },
    // Optional idempotency key so re-running a producer (e.g. weekly kb_promotion)
    // doesn't enqueue the same item twice.
    dedupe_key: { type: String, index: true },
    decided_at: Date,
    decided_by: String,
  },
  { timestamps: true },
);

PendingDecisionSchema.index({ status: 1, createdAt: 1 });
// Brand-fronted: brand-scoped open-decisions read (weekly digest, /decisions).
PendingDecisionSchema.index({ brand: 1, status: 1, createdAt: 1 });

attachBrandGuard(PendingDecisionSchema, 'PendingDecision');

export type PendingDecisionDoc = InferSchemaType<typeof PendingDecisionSchema>;
export const PendingDecision: Model<PendingDecisionDoc> = model<PendingDecisionDoc>(
  'PendingDecision',
  PendingDecisionSchema,
);

const log = createLogger('pending-decisions');

/**
 * Append a decision item. If dedupe_key is given and an OPEN item with that key
 * already exists (WITHIN THE SAME BRAND), it's left as-is (no duplicate).
 * Best-effort — callers append fire-and-forget and must not let a failure
 * affect the runtime. `brand` is optional; omitted callers fall back to the
 * schema's own default thunk (defaultBrand()), preserving prior behavior.
 */
export async function appendPendingDecision(opts: {
  kind: string;
  summary: string;
  payload?: Record<string, unknown>;
  dedupe_key?: string;
  brand?: string;
}): Promise<void> {
  try {
    if (opts.dedupe_key) {
      const existing = await PendingDecision.findOne({
        ...(opts.brand && { brand: opts.brand }),
        dedupe_key: opts.dedupe_key,
        status: 'open',
      })
        .select('_id')
        .lean();
      if (existing) return;
    }
    await PendingDecision.create({
      ...(opts.brand && { brand: opts.brand }),
      kind: opts.kind,
      summary: opts.summary,
      payload: opts.payload ?? {},
      ...(opts.dedupe_key ? { dedupe_key: opts.dedupe_key } : {}),
    });
    log.info({ kind: opts.kind }, 'Pending decision appended');
  } catch (err) {
    log.warn({ err: (err as Error).message, kind: opts.kind }, 'Failed to append pending decision (non-fatal)');
  }
}
