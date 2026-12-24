import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One record per `npm run eval` invocation (offline eval + regression
 * harness). Stores both halves of the gate: intent/route/stage routing
 * accuracy against the fixture set, and the LLM-as-judge copy-quality
 * aggregate. The dashboard reads the brand-scoped time series (via `withBrand` + a
 * `createdAt` sort) to surface a pass-rate trend on the dashboard + `/eval`.
 */
const EvalRunSchema = new Schema(
  {
    /** Tenant/brand discriminator. */
    brand: { type: String, default: () => defaultBrand(), index: true },

    total_fixtures: { type: Number, required: true },

    // Routing accuracy (predicted vs expected intent/route/stage), each 0-100.
    intent_accuracy: { type: Number, min: 0, max: 100, required: true },
    route_accuracy: { type: Number, min: 0, max: 100, required: true },
    stage_accuracy: { type: Number, min: 0, max: 100, required: true },
    /** Fraction of fixtures where intent AND route AND stage all matched. */
    overall_routing_accuracy: { type: Number, min: 0, max: 100, required: true },

    // Copy-quality (LLM-as-judge, mock branch in ai-client-mock.ts), each 0-100.
    copy_quality_score: { type: Number, min: 0, max: 100, required: true, index: true },
    copy_quality_dimensions: {
      grounded: Number,
      on_voice: Number,
      no_oversell: Number,
      correct_price: Number,
    },

    // Per-fixture detail, for drill-down / debugging a regression.
    results: [
      {
        fixture_id: String,
        seeded_regression: Boolean,
        predicted_intent: String,
        expected_intent: String,
        predicted_route: String,
        expected_route: String,
        predicted_stage: String,
        expected_stage: String,
        intent_match: Boolean,
        route_match: Boolean,
        stage_match: Boolean,
        copy_quality: {
          grounded: Number,
          on_voice: Number,
          no_oversell: Number,
          correct_price: Number,
          overall: Number,
        },
      },
    ],

    // ---- Voice half — all optional. A text-only eval run (or
    // any run persisted before this phase) simply omits these; a combined run
    // (the SAME `npm run eval` invocation, one EvalRun per run) carries both. ----
    voice_quality_score: { type: Number, min: 0, max: 100 },
    voice_quality_dimensions: {
      grounded: Number,
      objection_handling: Number,
      booking_appropriateness: Number,
    },
    voice_results: [
      {
        fixture_id: String,
        seeded_regression: Boolean,
        quality: {
          grounded: Number,
          objection_handling: Number,
          booking_appropriateness: Number,
          overall: Number,
        },
      },
    ],
    /** Answered-or-completed / dialed, and demo_booked / connected — computed
     *  from CallLog for the SAME brand+run (src/scripts/eval.ts). 0 when the
     *  respective denominator is 0 (never null/NaN). */
    connect_rate: { type: Number, min: 0, max: 1 },
    booking_rate: { type: Number, min: 0, max: 1 },
    voice_call_counts: {
      dialed: Number,
      connected: Number,
      demo_booked: Number,
    },

    /** the few-shot on/off gating comparison (optional; a
     *  earlier run, or a run whose main() failed before computing it,
     *  simply omits this — never a fake zero). See src/scripts/eval.ts's
     *  runFewShotComparison(). */
    few_shot_comparison: {
      baseline_score: { type: Number, min: 0, max: 100 },
      with_few_shot_score: { type: Number, min: 0, max: 100 },
    },
  },
  { timestamps: true },
);

// brand-fronted: brand-scoped trend reads sort newest-first.
EvalRunSchema.index({ brand: 1, createdAt: -1 });

attachBrandGuard(EvalRunSchema, 'EvalRun');

export type EvalRunDoc = InferSchemaType<typeof EvalRunSchema>;
export const EvalRun: Model<EvalRunDoc> = model<EvalRunDoc>('EvalRun', EvalRunSchema);
