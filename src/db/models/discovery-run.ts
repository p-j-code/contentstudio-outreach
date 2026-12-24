/**
 * DiscoveryRun — one record per discovery job invocation.
 *
 * Written by the discovery worker; read by the source and strategy rankers.
 */

import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

const DiscoveryRunSchema = new Schema(
  {
    /** Tenant/brand discriminator. Thunk default resolves per-document
     *  at insert time via defaultBrand(). Optional in O2 (no required:true). */
    brand: { type: String, default: () => defaultBrand(), index: true },
    source: { type: String, required: true, index: true },
    geo: { type: String, required: true },
    max_results: { type: Number },
    job_id: { type: String, index: true },
    strategy_run_id: { type: String, index: true },
    strategy_name: { type: String, index: true },

    started_at: { type: Date, default: Date.now, index: true },
    finished_at: Date,
    ok: { type: Boolean, default: false },

    candidates_found: { type: Number, default: 0 },
    new_leads_created: { type: Number, default: 0 },
    duplicates_skipped: { type: Number, default: 0 },

    cost_inr: { type: Number, default: 0 },
    verification_cost_inr: { type: Number, default: 0 },
    verification_dropped: { type: Map, of: Number, default: () => new Map<string, number>() },
    verification_degraded_batches: { type: Number, default: 0 },

    error_messages: { type: [String], default: [] },
  },
  { timestamps: true },
);

// brand-fronted: brand-scoped run history by source / strategy.
DiscoveryRunSchema.index({ brand: 1, source: 1, started_at: -1 });
DiscoveryRunSchema.index({ brand: 1, strategy_name: 1, started_at: -1 });

attachBrandGuard(DiscoveryRunSchema, 'DiscoveryRun');

export type DiscoveryRunDoc = InferSchemaType<typeof DiscoveryRunSchema>;
export const DiscoveryRun: Model<DiscoveryRunDoc> = model<DiscoveryRunDoc>(
  'DiscoveryRun',
  DiscoveryRunSchema,
);
