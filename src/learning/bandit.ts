/**
 * Multi-armed bandit for KB variant selection (Thompson sampling).
 *
 * For each (intent_key, variant_letter) pair, we maintain a Beta(α, β)
 * distribution representing our belief about the variant's quality.
 *
 *   sampleVariant: draws θ ~ Beta(α, β) for each arm; arg-max wins.
 *   recordOutcome: updates Beta parameters from observed quality_score.
 *
 * Why Thompson sampling vs. epsilon-greedy:
 *   - Better cold start (high variance early = natural exploration)
 *   - Smooth exploit/explore transition (no abrupt epsilon decay)
 *   - Confidence-aware: low-confidence arms get more shots even if mean is lower
 *
 * Conversion of quality_score [0,100] to Beta update:
 *   p = quality_score / 100, treated as a (continuous) "success probability"
 *   alpha += p, beta += (1 - p)
 *   This gives proper Beta updates for soft labels.
 *
 * Cold-start prior: Beta(2, 2). Symmetric around 0.5 with non-trivial variance.
 * After ~10 scored uses with quality avg 0.7, arm converges to mean ~0.65,
 * which dominates a fresh arm at mean 0.5.
 */

import { Types } from 'mongoose';
import { VariantStats, type VariantStatsDoc } from '../db/models/variant-stats.js';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { ConversationScore } from '../db/models/conversation-score.js';
import { BanditCredit } from '../db/models/bandit-credit.js';
import { appendPendingDecision } from '../db/models/pending-decision.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('bandit');

const SUCCESS_THRESHOLD = 60; // quality_score ≥ 60 counts as a "success use"
const RECENT_SCORES_WINDOW = 50;
const RESCORE_DELTA_THRESHOLD = 5; // minimum |delta| in score points to trigger a re-credit

// M3 (audit-backlog.md, 2026-06-10): recordOutcomesForConversation's rescore path
// does `$inc: { alpha: deltaP, beta: -deltaP }` with no Mongo-side floor, so an
// asymmetric run of rescores can in principle drive a stored alpha/beta to zero
// or negative. sampleBeta()'s gamma/ratio sampler requires strictly positive shape
// parameters, so every alpha/beta pulled off a VariantStats doc for sampling or a
// mean estimate is floored to MIN_BETA_PARAM here — a no-op for any healthy arm,
// a guard for a corrupted one. This does NOT change what's stored in Mongo.
const MIN_BETA_PARAM = 0.01;
function safeParam(n: number): number {
  return n >= MIN_BETA_PARAM ? n : MIN_BETA_PARAM;
}

// ============================================================
// Sampling: pick a variant from a candidate list
// ============================================================
export interface VariantCandidate {
  intent_key: string;
  variant_letter: string;
}

/**
 * Pure retirement partition. Given arms (with mean, total_scored,
 * status), return which indices survive selection and which newly qualify for
 * retirement. An arm retires when it has >= retireAfter scored samples AND its
 * mean trails the best arm's mean by >= lossMargin. Already-retired arms are
 * excluded but not re-flagged. The last surviving arm is never retired: if every
 * live arm qualifies for retirement, the best-mean live arm is rescued (kept in
 * survivorIdx and removed from retireIdx). Already-retired arms are never used as
 * the rescue candidate — only as an absolute last resort when every arm has
 * status==='retired'.
 */
export function partitionRetirement(
  arms: Array<{ mean: number; total_scored: number; status?: string }>,
  opts: { retireAfter: number; lossMargin: number },
): { survivorIdx: number[]; retireIdx: number[] } {
  if (arms.length === 0) return { survivorIdx: [], retireIdx: [] };
  const bestMean = Math.max(...arms.map((a) => a.mean));
  const survivorIdx: number[] = [];
  const retireIdx: number[] = [];
  arms.forEach((a, i) => {
    const isRetired = a.status === 'retired';
    const qualifies = a.total_scored >= opts.retireAfter && bestMean - a.mean >= opts.lossMargin;
    if (isRetired || qualifies) {
      if (qualifies && !isRetired) retireIdx.push(i);
    } else {
      survivorIdx.push(i);
    }
  });
  if (survivorIdx.length === 0) {
    // Prefer the best live (non-retired) arm for rescue. Only fall back to the
    // global best when every arm has status==='retired' — degenerate input but
    // must still guarantee at least one survivor.
    const livePool = arms
      .map((a, i) => ({ a, i }))
      .filter(({ a }) => a.status !== 'retired');
    const pool = livePool.length > 0 ? livePool : arms.map((a, i) => ({ a, i }));
    let bestIdx = pool[0]!.i;
    for (const { a, i } of pool) {
      if (a.mean > arms[bestIdx]!.mean) bestIdx = i;
    }
    survivorIdx.push(bestIdx);
    const k = retireIdx.indexOf(bestIdx);
    if (k >= 0) retireIdx.splice(k, 1);
  }
  return { survivorIdx, retireIdx };
}

export interface SampledVariant extends VariantCandidate {
  sampled_theta: number;
  alpha: number;
  beta: number;
  total_uses: number;
}

/**
 * Thompson sample across candidate variants. Returns the winner (or null
 * if no candidates). Initializes arm rows in Mongo if they don't exist yet.
 *
 * If `channel` is provided, only arms compatible with that channel are
 * considered (caller filters before passing in).
 *
 * `brand` is LIVE: every VariantStats read/seed/retire keys on it, so
 * a brand-A sample only ever reads/creates a brand-A arm. The Beta math itself is
 * unchanged — only which (brand,intent,variant) row is touched.
 */
export async function sampleVariant(
  candidates: VariantCandidate[],
  brand = defaultBrand(),
): Promise<SampledVariant | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const stats = await getOrCreateArm(candidates[0]!, brand);
    const a = safeParam(stats.alpha);
    const b = safeParam(stats.beta);
    return {
      ...candidates[0]!,
      sampled_theta: a / (a + b),
      alpha: stats.alpha,
      beta: stats.beta,
      total_uses: stats.total_uses ?? 0,
    };
  }

  // Load all arms in parallel
  const arms = await Promise.all(candidates.map((c) => getOrCreateArm(c, brand)));

  // Retirement: exclude arms that have enough samples AND trail the
  // best arm's mean by >= retirement_loss_margin. Never retire the last arm.
  const vs = config().agent.scoring?.variant_score;
  const retireAfter = vs?.retirement_after_samples ?? 50;
  const lossMargin = vs?.retirement_loss_margin ?? 0.15;
  const meanOf = (a: VariantStatsDoc) => safeParam(a.alpha) / (safeParam(a.alpha) + safeParam(a.beta));

  const { survivorIdx, retireIdx } = partitionRetirement(
    arms.map((a) => ({ mean: meanOf(a), total_scored: a.total_scored ?? 0, status: (a as { status?: string }).status })),
    { retireAfter, lossMargin },
  );
  const pool = survivorIdx.map((i) => ({ candidate: candidates[i]!, arm: arms[i]! }));

  // Persist newly-retired arms (best-effort, fire-and-forget).
  for (const i of retireIdx) {
    const arm = arms[i]!;
    // brand in the filter: retiring a brand-A arm must NOT flip a brand-B arm's
    // status (a cross-brand write bug without it).
    void VariantStats.updateOne(
      { brand, intent_key: arm.intent_key, variant_letter: arm.variant_letter },
      { $set: { status: 'retired', retired_reason: `trails best by >= ${lossMargin} after ${retireAfter} samples`, retired_at: new Date() } },
    ).catch(() => undefined);
    log.info({ arm: `${arm.intent_key}/${arm.variant_letter}`, mean: meanOf(arm).toFixed(3) }, 'Variant retired');
    void appendPendingDecision({
      kind: 'variant_retire',
      summary: `Retired ${arm.intent_key}/${arm.variant_letter} (trailing best by ≥ ${lossMargin}) — confirm?`,
      payload: { intent_key: arm.intent_key, variant_letter: arm.variant_letter },
      dedupe_key: `retire:${arm.intent_key}:${arm.variant_letter}`,
      brand,
    }).catch(() => undefined);
  }

  // Persist revival of any rescued retired arm. When all arms were retired,
  // partitionRetirement selects the best-mean as sole survivor without writing
  // back 'active' — so the next call would re-read it as 'retired' and re-rescue
  // infinitely. This write breaks that cycle. Fire-and-forget is safe: a missed
  // write just causes one extra rescue on the next call (no correctness harm).
  for (const i of survivorIdx) {
    const arm = arms[i]!;
    if ((arm as { status?: string }).status === 'retired') {
      // brand in the filter: reviving a brand-A arm must NOT flip a brand-B arm.
      void VariantStats.updateOne(
        { brand, intent_key: arm.intent_key, variant_letter: arm.variant_letter },
        { $set: { status: 'active' } },
      ).catch(() => undefined);
      log.info(
        { arm: `${arm.intent_key}/${arm.variant_letter}` },
        'Retired arm rescued as sole survivor — revived to active',
      );
    }
  }

  // If only one survivor remains, return it directly (no sampling needed).
  if (pool.length === 1) {
    const { candidate, arm } = pool[0]!;
    return {
      ...candidate,
      sampled_theta: meanOf(arm),
      alpha: arm.alpha,
      beta: arm.beta,
      total_uses: arm.total_uses ?? 0,
    };
  }

  // Sample θ for each surviving arm
  const samples = pool.map(({ candidate, arm }) => ({
    intent_key: candidate.intent_key,
    variant_letter: candidate.variant_letter,
    theta: sampleBeta(safeParam(arm.alpha), safeParam(arm.beta)),
    alpha: arm.alpha,
    beta: arm.beta,
    total_uses: arm.total_uses ?? 0,
  }));

  // Pick arg-max
  samples.sort((a, b) => b.theta - a.theta);
  const winner = samples[0]!;

  log.debug(
    {
      winner: `${winner.intent_key}/${winner.variant_letter}`,
      theta: winner.theta.toFixed(3),
      arms_considered: samples.length,
      runner_up: samples[1] ? `${samples[1].variant_letter}@${samples[1].theta.toFixed(3)}` : null,
    },
    'Thompson sample',
  );

  return {
    intent_key: winner.intent_key,
    variant_letter: winner.variant_letter,
    sampled_theta: winner.theta,
    alpha: winner.alpha,
    beta: winner.beta,
    total_uses: winner.total_uses,
  };
}

/**
 * Record that a variant was used (just increment uses + last_used_at).
 * Called immediately when the variant is chosen — before we know the outcome.
 *
 * `brand` is LIVE: it keys the VariantStats row in both the filter and
 * the $setOnInsert, so a use is recorded against the per-(brand,intent,variant)
 * arm and a fresh row never takes the schema default thunk's brand. Stays
 * fire-and-forget / best-effort at the call site (don't make it blocking).
 */
export async function recordVariantUse(
  intent_key: string,
  variant_letter: string,
  brand = defaultBrand(),
): Promise<void> {
  await VariantStats.updateOne(
    { brand, intent_key, variant_letter },
    {
      $inc: { total_uses: 1 },
      $set: { last_used_at: new Date() },
      $setOnInsert: { brand, alpha: 2, beta: 2 },
    },
    { upsert: true },
  );
}

/**
 * Record an outcome — given a quality_score in [0, 100], update Beta params.
 * Called (internally only) by recordOutcomesForConversation, which recovers
 * `brand` from each outbound Message and threads it here so the outcome lands on
 * the per-(brand,intent,variant) arm. brand keys both the filter and the
 * $setOnInsert (a fresh arm never inherits the schema default thunk's brand).
 */
export async function recordOutcome(
  intent_key: string,
  variant_letter: string,
  quality_score: number,
  brand = defaultBrand(),
): Promise<{ alpha: number; beta: number; total_scored: number } | null> {
  const p = clamp(quality_score / 100, 0, 1);

  // Atomic update: alpha += p, beta += (1-p), push to recent window
  const updated = await VariantStats.findOneAndUpdate(
    { brand, intent_key, variant_letter },
    {
      $inc: {
        alpha: p,
        beta: 1 - p,
        total_scored: 1,
        sum_scores: quality_score,
        ...(quality_score >= SUCCESS_THRESHOLD && { success_uses: 1 }),
      },
      $set: { last_scored_at: new Date() },
      $push: { recent_scores: { $each: [quality_score], $slice: -RECENT_SCORES_WINDOW } },
      $setOnInsert: { brand, intent_key, variant_letter },
    },
    { upsert: true, returnDocument: 'after' },
  );

  if (!updated) return null;

  log.info(
    {
      arm: `${intent_key}/${variant_letter}`,
      quality_score,
      new_alpha: updated.alpha.toFixed(2),
      new_beta: updated.beta.toFixed(2),
      total_scored: updated.total_scored,
      mean_estimate: (updated.alpha / (updated.alpha + updated.beta)).toFixed(3),
    },
    'Variant outcome recorded',
  );

  return {
    alpha: updated.alpha,
    beta: updated.beta,
    total_scored: updated.total_scored ?? 0,
  };
}

// Beta-penalty applied to an arm on an explicit operator rejection (
//) — treated as a single hard failure (equivalent to
// recordOutcome's quality_score=0: alpha += 0, beta += 1), not a soft signal.
const REJECTION_BETA_PENALTY = 1;

/**
 * Decrement a variant's Beta posterior when an operator explicitly rejects a
 * draft that used it — the bandit's only source of negative signal outside a
 * low conversation quality_score. No-op for a label that doesn't parse to a KB
 * arm (cache:/AI: labels have no Beta arm to penalize) or that carries no
 * variant_label at all.
 *
 * Callers (all three are genuine negative judgments on the copy):
 *   - the approval-card Reject tap  — src/telegram/handlers/approval-handler.ts
 *   - `/draft <id> reject`          — src/telegram/commands/draft.ts
 *   - a voice no-answer penalty     — src/outreach/voice-runner.ts
 *
 * NOT a caller: booking-handler.ts's supersede. It also sets
 * `approval.status = 'rejected'`, but that is state bookkeeping to stop
 * `/draft retry` re-sending a draft the operator replaced by booking a demo —
 * the OPPOSITE of a content rejection. Penalizing there would dock a variant
 * precisely when it converted. That draft is never sent, so
 * recordOutcomesForConversation's sent-only filter already excludes it from
 * positive credit too; neutral is the correct treatment on both sides.
 *
 * Deliberately NOT routed through BanditCredit/recordOutcome's idempotency
 * ledger — a rejection is a one-shot operator action on one specific draft,
 * not a re-scoreable conversation outcome, so there is nothing to dedupe
 * against on replay (the draft can only be rejected once; its approval.status
 * CAS in the caller already prevents a double-fire).
 */
export async function recordVariantRejection(
  variant_label: string | null | undefined,
  brand = defaultBrand(),
): Promise<{ alpha: number; beta: number } | null> {
  if (!variant_label) return null;
  const parsed = parseVariantLabel(variant_label);
  if (!parsed) return null;

  // Anchor the arm at its Beta(2,2) prior first (mirrors recordOutcomesForConversation's
  // getOrCreateArm-before-credit pattern) so a rejection on a never-selected label still
  // lands on a correctly-seeded arm.
  await getOrCreateArm(parsed, brand);
  const updated = await VariantStats.findOneAndUpdate(
    { brand, intent_key: parsed.intent_key, variant_letter: parsed.variant_letter },
    { $inc: { beta: REJECTION_BETA_PENALTY }, $set: { last_scored_at: new Date() } },
    { returnDocument: 'after' },
  );
  if (!updated) return null;

  log.info(
    {
      arm: `${parsed.intent_key}/${parsed.variant_letter}`,
      new_alpha: updated.alpha.toFixed(2),
      new_beta: updated.beta.toFixed(2),
      mean_estimate: (updated.alpha / (updated.alpha + updated.beta)).toFixed(3),
    },
    'Variant rejection recorded (beta penalty)',
  );

  return { alpha: updated.alpha, beta: updated.beta };
}

/**
 * Batch-update bandit stats for a scored conversation.
 *
 * Walks the conversation's outbound messages, finds which (intent, variant)
 * each used, and records the conversation's quality_score against each.
 * Called by analytics worker after conversation_score job persists.
 *
 * Note: every variant in the conversation gets credited the same score.
 * This is a simplification — a more sophisticated approach would weight by
 * recency or contribution, but uniform credit is the standard bandit pattern.
 */
export async function recordOutcomesForConversation(
  conversation_id: string,
  brand = defaultBrand(),
): Promise<{
  arms_updated: number;
}> {
  const convId = new Types.ObjectId(conversation_id);
  const score = await ConversationScore.findOne({ brand, conversation_id: convId });
  if (!score) {
    log.warn({ conversation_id, brand }, 'No score row — cannot record bandit outcomes');
    return { arms_updated: 0 };
  }

  // scope to CONFIRMED sends only. Before this fix, every
  // outbound with a variant_label was credited regardless of whether it ever
  // actually sent — a queued/capped/shadowed/rejected/dispatch_failed draft
  // (approval.status !== 'sent') carries a variant_label just like a sent one,
  // so it silently polluted the arm's Beta posterior with zero real signal.
  const outbounds = await Message.find({
    brand,
    conversation_id: convId,
    direction: 'outbound',
    'approval.status': 'sent',
  }).select('body intent_classification source variant_label brand approval');

  // Pull (intent_key, variant_letter) from each outbound. Today we store
  // intent_key only in the variant_label (free-form). Lifting it out
  // is a small structural improvement deferred to a later round; for now
  // we extract from variant_label parsing.
  const armSeen = new Set<string>();
  for (const m of outbounds) {
    const meta = (m as { variant_label?: string; intent_classification?: { intent_id?: unknown } }).variant_label;
    if (!meta) continue;
    const parsed = parseVariantLabel(meta);
    if (!parsed) continue;
    const armKey = `${parsed.intent_key}::${parsed.variant_letter}`;
    if (armSeen.has(armKey)) continue;
    armSeen.add(armKey);

    // Idempotency: attempt to claim this (conversation, arm) credit slot.
    // findOneAndUpdate with $setOnInsert and returnDocument: 'before' returns:
    //   null      → doc was newly inserted (this run is first to credit this arm)
    //   non-null  → doc already existed (arm was credited in a prior run — skip)
    // BanditCredit stays keyed by {conversation_id,intent_key,variant_letter}
    // (a conversation is one brand → already brand-unique transitively); brand is
    // stamped on insert for audit only and is NOT part of the unique key.
    const alreadyCredited = await BanditCredit.findOneAndUpdate(
      {
        conversation_id: convId,
        intent_key: parsed.intent_key,
        variant_letter: parsed.variant_letter,
      },
      {
        $setOnInsert: {
          conversation_id: convId,
          intent_key: parsed.intent_key,
          variant_letter: parsed.variant_letter,
          brand,
          quality_score_at_credit: score.quality_score ?? 50,
          credited_at: new Date(),
        },
      },
      { upsert: true, returnDocument: 'before' },
    );
    if (alreadyCredited !== null) {
      // Re-score path: apply a delta if the score has changed beyond the threshold.
      const oldScore = alreadyCredited.quality_score_at_credit;
      const newScore = score.quality_score ?? 50;
      const delta = newScore - oldScore;

      if (Math.abs(delta) < RESCORE_DELTA_THRESHOLD) {
        log.debug({ conversation_id, arm: armKey, oldScore, newScore }, 'Rescore delta below threshold — skipping');
        continue;
      }

      // CAS on quality_score_at_credit — only the winner applies the delta to VariantStats.
      // A crash after this write but before VariantStats.updateOne leaves VariantStats
      // slightly behind; the CAS key prevents double-application on retry. Accept this.
      const deltaApplied = await BanditCredit.findOneAndUpdate(
        {
          conversation_id: convId,
          intent_key: parsed.intent_key,
          variant_letter: parsed.variant_letter,
          quality_score_at_credit: oldScore,
        },
        { $set: { quality_score_at_credit: newScore, credited_at: new Date() } },
        { returnDocument: 'after' },
      );
      if (!deltaApplied) {
        log.debug({ conversation_id, arm: armKey }, 'Rescore delta CAS lost race — another scorer already applied');
        continue;
      }

      // Undo the old Beta contribution and apply the new one.
      // net delta_alpha = (new_score/100) - (old_score/100) = delta/100
      // alpha and beta stay > 0: min alpha after initial credit is 2, max single-step |deltaP| is 1.
      const deltaP = delta / 100;
      await VariantStats.updateOne(
        { brand, intent_key: parsed.intent_key, variant_letter: parsed.variant_letter },
        {
          $inc: {
            alpha: deltaP,
            beta: -deltaP,
            sum_scores: delta,
          },
          $set: { last_scored_at: new Date() },
          $push: { recent_scores: { $each: [newScore], $slice: -RECENT_SCORES_WINDOW } },
        },
      );
      log.info({ conversation_id, arm: armKey, oldScore, newScore, delta, deltaP }, 'Bandit arm re-credited with delta');
      continue;
    }

    // Ensure the arm exists at the Beta(2,2) prior before crediting. In the live
    // path sampleVariant→getOrCreateArm already seeds it, but a conversation may
    // carry a label whose arm was never selected through the bandit (e.g. a
    // hand-authored/learned variant), so anchor it here for correct posteriors.
    await getOrCreateArm({ intent_key: parsed.intent_key, variant_letter: parsed.variant_letter }, brand);
    await recordOutcome(parsed.intent_key, parsed.variant_letter, score.quality_score ?? 50, brand);
  }

  return { arms_updated: armSeen.size };
}

/**
 * Parse a variant_label like "KB:pricing_question/A", "KB-semantic:demo_request/B",
 * or "VOICE:mock_opener/A" — the voice channel's own arm namespace,
 * sharing the SAME VariantStats collection/Beta math (a distinct intent_key
 * prefix like `mock_opener` can never collide with a KB intent_key). Returns
 * null for non-arm sources (cache, ai-planner).
 *
 * The variant-letter grammar covers every form actually minted:
 *   - a bare letter (`A`)
 *   - kb-promotion.ts's Z-overflow once A-Z is exhausted (`Z1`, `Z27`, ...)
 *   - hand-authored channel-qualified compounds (`D_email`, `C_atelier_premium`)
 *     used throughout config/kb/intents/*.yaml to mark a variant as
 *     channel-specific. Before this widening, every compound label silently
 *     failed to parse and recordOutcome/recordVariantRejection no-op'd for it.
 */
export function parseVariantLabel(label: string): { intent_key: string; variant_letter: string } | null {
  const match = label.match(/^(?:KB(?:-\w+)?|VOICE):([^/]+)\/([A-Z][0-9]*(?:_[a-z0-9]+)*)$/);
  if (!match) return null;
  return { intent_key: match[1]!, variant_letter: match[2]! };
}

// ============================================================
// Helpers
// ============================================================
/**
 * Anchor an arm at its Beta(2,2) prior if it doesn't exist yet. Exported
 * so callers OTHER than sampleVariant that credit an arm which may
 * never have been sampled through (recordOutcomesForConversation's own
 * pre-recordOutcome anchor at line ~507; voice-runner.ts's
 * creditVoiceCallOutcome) can seed it correctly first — recordOutcome's own
 * $setOnInsert does NOT set alpha/beta defaults, so calling it on a
 * never-seeded arm would $inc from 0, not from the symmetric prior.
 */
export async function getOrCreateArm(
  c: VariantCandidate,
  brand = defaultBrand(),
): Promise<VariantStatsDoc> {
  // brand keys the arm in BOTH the filter AND $setOnInsert: the filter selects
  // the per-(brand,intent,variant) row; the $setOnInsert guarantees a freshly
  // inserted arm takes THIS brand, never the schema default thunk's brand —
  // otherwise the compound unique would split on a null/default-brand arm.
  const arm = await VariantStats.findOneAndUpdate(
    { brand, intent_key: c.intent_key, variant_letter: c.variant_letter },
    { $setOnInsert: { brand, intent_key: c.intent_key, variant_letter: c.variant_letter, alpha: 2, beta: 2 } },
    { upsert: true, returnDocument: 'after' },
  );
  return arm!;
}

/**
 * Sample from Beta(α, β) using the gamma-ratio method.
 * Beta(α, β) = X / (X + Y) where X ~ Gamma(α, 1), Y ~ Gamma(β, 1).
 *
 * Marsaglia & Tsang's method for Gamma sampling (α ≥ 1). For α < 1,
 * we use Marsaglia's transformation: G(α) = G(α+1) * U^(1/α).
 */
export function sampleBeta(alpha: number, beta: number): number {
  const x = sampleGamma(alpha);
  const y = sampleGamma(beta);
  return x / (x + y);
}

function sampleGamma(shape: number): number {
  if (shape < 1) {
    // Boost shape to ≥ 1, then transform back
    return sampleGamma(shape + 1) * Math.pow(Math.random(), 1 / shape);
  }
  // Marsaglia-Tsang
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let x: number, v: number;
    do {
      x = randomNormal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    const x2 = x * x;
    if (u < 1 - 0.0331 * x2 * x2) return d * v;
    if (Math.log(u) < 0.5 * x2 + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Box-Muller transform — standard normal sample */
function randomNormal(): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
