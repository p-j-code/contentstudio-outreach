/**
 * Sequence strategy registry — config-defined outbound recipes the ε-greedy
 * picker chooses from, ranker scores. Same pattern as discovery/strategies.ts,
 * pointed at conversion instead of lead-finding.
 *
 * A sequence strategy is an ordered list of touches:
 *   { step, channel_priority, days_after_prev, angle, language? }
 *
 * `channel_priority` is an ordered list of preferred channels for that step;
 * channel-selector.ts picks the first one that is (a) validated on the lead, (b)
 * has a wired adapter, and (c) hasn't been used yet in this sequence (unless
 * `allow_repeat_channel: true` on the step).
 *
 * `angle` is a free-form label (e.g. "soft_intro", "case_study", "direct_ask")
 * that the opener-generator's enrichment placeholders + template family can key
 * off. The angle goes into the OpenerContext.enrichment record so existing
 * templates can react to it; new templates can be added without code changes.
 */

import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { withBrand } from '../db/brand-scope.js';

const log = createLogger('outreach:sequences');

// bounded dispatch-retry policy for touch-runner.ts's
// auto-send path. A capped/blocked/shadowed/failed dispatch attempt is
// retried on the next scheduled 'next_touch' cycle up to this many attempts
// total before the touch is marked failed and the operator is alerted once.
// Not config-keyed: this is an internal reliability knob, not a per-brand or
// per-strategy tuning surface (unlike sequence timing itself).
export const DISPATCH_RETRY_LIMIT = 3;
export const DISPATCH_RETRY_DELAY_MS = 60 * 60 * 1000; // 1h — gives daily-cap/shadow/whitelist conditions time to clear

export type ChannelKind = 'whatsapp' | 'instagram' | 'email';

/** 'voice_note' routes the step through
 *  createVoiceNoteTouchAndRoute (a review-gated WhatsApp voice-note draft)
 *  instead of the text opener path. 'text' is the default for every step
 *  that doesn't set it — existing sequences are unaffected. */
export type SequenceStepType = 'text' | 'voice_note';

export interface SequenceStep {
  step: number;
  channel_priority: ChannelKind[];
  days_after_prev: number;
  angle: string;
  step_type: SequenceStepType;
  allow_repeat_channel?: boolean;
  language?: 'en' | 'hi' | 'hinglish';
}

export interface SequenceStrategy {
  name: string;
  description?: string;
  steps: SequenceStep[];
}

// ------------------------------------------------------------------
// Loading from config
// ------------------------------------------------------------------
export function listSequenceStrategies(): SequenceStrategy[] {
  const raw = config().agent.outreach?.sequences ?? {};
  const out: SequenceStrategy[] = [];
  for (const [name, def] of Object.entries(raw)) {
    if (!def || !Array.isArray(def.steps) || def.steps.length === 0) {
      log.warn({ name }, 'Skipping malformed sequence strategy');
      continue;
    }
    const steps: SequenceStep[] = def.steps.map((s, i) => ({
      step: i + 1,
      channel_priority: s.channel_priority,
      days_after_prev: Math.max(0, s.days_after_prev ?? 3),
      angle: s.angle ?? 'default',
      step_type: s.step_type === 'voice_note' ? 'voice_note' : 'text',
      ...(s.allow_repeat_channel !== undefined && { allow_repeat_channel: s.allow_repeat_channel }),
      ...(s.language && { language: s.language }),
    }));
    out.push({ name, description: def.description, steps });
  }
  return out;
}

export function getSequenceStrategy(name: string): SequenceStrategy | null {
  return listSequenceStrategies().find((s) => s.name === name) ?? null;
}

// ------------------------------------------------------------------
// ε-greedy auto-picker — same pattern as discovery's pickAutoStrategy
// ------------------------------------------------------------------
export interface AutoPickResult {
  strategy: SequenceStrategy;
  reason: 'explore_undersampled' | 'exploit_top' | 'explore_random' | 'cold_random';
}

export async function pickAutoSequence(opts: {
  /** Brand to scope sample-count + ranker reads to (prevents a
   *  newly onboarded brand from exploiting another brand's pooled outcomes). */
  brand: string;
  rng?: () => number;
}): Promise<AutoPickResult | null> {
  const candidates = listSequenceStrategies();
  if (candidates.length === 0) return null;
  const { brand } = opts;
  const rng = opts.rng ?? Math.random;

  const minSample = config().agent.scoring?.variant_score?.min_sample_size ?? 30;
  const exploit = config().agent.scoring?.bandit?.exploit_ratio ?? 0.7;

  // Sample sizes from completed sequences (replied | parked | completed),
  // scoped to this brand only.
  const counts = await OutreachSequence.aggregate<{ _id: string; n: number }>([
    { $match: withBrand(brand, { status: { $in: ['replied', 'parked', 'completed'] } }) },
    { $group: { _id: '$strategy_name', n: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((c) => [c._id, c.n]));

  // explore any under-sampled strategy first (round-robin among those).
  const undersampled = candidates.filter((s) => (countMap.get(s.name) ?? 0) < minSample);
  if (undersampled.length > 0) {
    const picked = undersampled[Math.floor(rng() * undersampled.length)]!;
    return { strategy: picked, reason: 'explore_undersampled' };
  }

  // ε-greedy. Exploit the ranker's top, else explore random.
  if (rng() < exploit) {
    // Lazy require to avoid a circular import at module load.
    const { rankSequenceStrategies } = await import('./sequence-ranker.js');
    const ranked = await rankSequenceStrategies({
      brand,
      since: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
    });
    const top = ranked[0];
    if (top) {
      const match = candidates.find((c) => c.name === top.strategy);
      if (match) return { strategy: match, reason: 'exploit_top' };
    }
    // Fall through to random if nothing ranked yet.
  }
  const picked = candidates[Math.floor(rng() * candidates.length)]!;
  return { strategy: picked, reason: rng() < exploit ? 'cold_random' : 'explore_random' };
}
