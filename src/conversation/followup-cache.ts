/**
 * Predicted-followup cache — Layer 2 of the orchestrator's hierarchy.
 *
 * After each planner call, we cache the 3-5 predicted_next_questions
 * with their prepared_answers, keyed by lead_id + pipeline_stage.
 * When the lead actually asks something semantically close to a prediction,
 * we serve from cache → 0 AI calls.
 *
 * Cache invalidates on:
 *   - 24h TTL
 *   - Pipeline stage transition
 *   - Explicit invalidate(lead_id)
 *
 * Match strategy (in order, return first hit):
 *   1. Trigram Jaccard similarity ≥ 0.55  → confidence = jaccard score
 *   2. Token overlap ratio ≥ 0.55 AND ≥3 shared tokens (≥3 chars each)
 *   3. Word-boundary substring of predicted Q in inbound (≥6 chars)
 *
 * Returns null when no method clears threshold. Caller falls through to planner.
 */

import type { PredictedQuestion } from './planner.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';

const log = createLogger('followup-cache');

interface CacheEntry {
  questions: PredictedQuestion[];
  stored_at: number;
  pipeline_stage: string;
  hit_count: number;
}

const cache = new Map<string, CacheEntry>();
const TTL_MS = 24 * 60 * 60 * 1000;

// the key is fronted by brand (`${brand}:${leadId}:${channel}`).
// A lead is sticky-bound to exactly one brand, so brand-A and brand-B leads
// already have distinct leadIds — the cache is transitively brand-isolated. The
// brand front is DEFENSIVE / self-documenting (and proven by test): a brand-A
// followup can never be served to a brand-B lookup even if a leadId is reused.
function cacheKey(brand: string, leadId: string, channel: string): string {
  return `${brand}:${leadId}:${channel}`;
}
const TRIGRAM_THRESHOLD = 0.55;
const TOKEN_OVERLAP_THRESHOLD = 0.55;
const TOKEN_MIN_SHARED = 3;
// a bare acknowledgement ("ok", "hai", "k", "hmm")
// carries almost no content, but trigram/token-overlap scoring can still find
// enough incidental overlap with a cached predicted question to clear the
// threshold (a 2-3 char fragment produces very few trigrams, so one shared
// trigram can dominate the Jaccard score). Reject anything below this floor
// BEFORE any matching strategy runs, regardless of what's cached.
const MIN_INBOUND_LENGTH = 4;

// Running hit-rate stats
let totalLookups = 0;
let totalHits = 0;

export function storeFollowups(
  leadId: string,
  channel: string,
  stage: string,
  questions: PredictedQuestion[],
  brand = defaultBrand()
): void {
  const k = cacheKey(brand, leadId, channel);
  if (!questions || questions.length === 0) {
    cache.delete(k);
    return;
  }
  cache.set(k, {
    questions,
    stored_at: Date.now(),
    pipeline_stage: stage,
    hit_count: 0,
  });
  log.debug({ leadId, channel, count: questions.length, stage }, 'Followups cached');
}

export interface FollowupMatchResult {
  question: PredictedQuestion;
  reason: 'trigram' | 'token_overlap' | 'substring';
  score: number;
}

export function findFollowupMatch(
  leadId: string,
  channel: string,
  currentStage: string,
  inboundBody: string,
  brand = defaultBrand()
): FollowupMatchResult | null {
  totalLookups++;
  const k = cacheKey(brand, leadId, channel);
  const entry = cache.get(k);
  if (!entry) return null;

  if (Date.now() - entry.stored_at > TTL_MS) {
    cache.delete(k);
    return null;
  }

  if (entry.pipeline_stage !== currentStage) {
    log.debug({ leadId, channel, was: entry.pipeline_stage, now: currentStage }, 'Stage changed — invalidating cache');
    cache.delete(k);
    return null;
  }

  const inboundNorm = normalize(inboundBody);
  if (!inboundNorm || inboundNorm.length < MIN_INBOUND_LENGTH) return null;
  const inboundTrigrams = trigrams(inboundNorm);
  const inboundTokens = tokenize(inboundNorm);

  // Strategy 1: trigram Jaccard similarity
  let bestTrigramScore = 0;
  let bestTrigramQuestion: PredictedQuestion | null = null;

  for (const q of entry.questions) {
    const qNorm = normalize(q.q);
    if (!qNorm) continue;
    const qTrigrams = trigrams(qNorm);
    const score = jaccard(inboundTrigrams, qTrigrams);
    if (score > bestTrigramScore) {
      bestTrigramScore = score;
      bestTrigramQuestion = q;
    }
  }

  if (bestTrigramQuestion && bestTrigramScore >= TRIGRAM_THRESHOLD) {
    entry.hit_count++;
    totalHits++;
    log.info(
      { leadId, channel, intent: bestTrigramQuestion.intent, score: bestTrigramScore.toFixed(3) },
      'Followup cache HIT (trigram)'
    );
    return { question: bestTrigramQuestion, reason: 'trigram', score: bestTrigramScore };
  }

  // Strategy 2: token overlap (≥3 shared, ≥55% of predicted Q's tokens)
  for (const q of entry.questions) {
    const qNorm = normalize(q.q);
    const qTokens = tokenize(qNorm);
    if (qTokens.size === 0) continue;

    let shared = 0;
    for (const t of qTokens) {
      if (inboundTokens.has(t)) shared++;
    }
    const overlapRatio = shared / qTokens.size;
    if (overlapRatio >= TOKEN_OVERLAP_THRESHOLD && shared >= TOKEN_MIN_SHARED) {
      entry.hit_count++;
      totalHits++;
      log.info(
        { leadId, channel, intent: q.intent, shared, overlapRatio: overlapRatio.toFixed(2) },
        'Followup cache HIT (token overlap)'
      );
      return { question: q, reason: 'token_overlap', score: overlapRatio };
    }
  }

  // Strategy 3: substring (predicted Q is contained in inbound, or vice versa, ≥6 chars)
  for (const q of entry.questions) {
    const qNorm = normalize(q.q);
    if (qNorm.length < 6) continue;
    if (wordBoundaryMatch(inboundNorm, qNorm) || wordBoundaryMatch(qNorm, inboundNorm)) {
      entry.hit_count++;
      totalHits++;
      log.info({ leadId, channel, intent: q.intent }, 'Followup cache HIT (substring)');
      return { question: q, reason: 'substring', score: 0.7 };
    }
  }

  // Log near-misses for debugging — these are followups that almost hit
  if (bestTrigramScore >= 0.35) {
    log.debug(
      { leadId, near_miss_score: bestTrigramScore.toFixed(3), intent: bestTrigramQuestion?.intent },
      'Followup cache near-miss',
    );
  }

  return null;
}

export function invalidateFollowups(leadId: string, channel?: string, brand = defaultBrand()): void {
  if (channel) {
    cache.delete(cacheKey(brand, leadId, channel));
  } else {
    const prefix = `${brand}:${leadId}:`;
    for (const k of cache.keys()) {
      if (k.startsWith(prefix)) cache.delete(k);
    }
  }
}

export function followupCacheStats(): {
  entries: number;
  total_lookups: number;
  total_hits: number;
  hit_rate: number;
} {
  return {
    entries: cache.size,
    total_lookups: totalLookups,
    total_hits: totalHits,
    hit_rate: totalLookups > 0 ? totalHits / totalLookups : 0,
  };
}

// ============================================================
// Similarity helpers
// ============================================================
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(s: string): Set<string> {
  return new Set(s.split(/\s+/).filter((t) => t.length >= 3));
}

function trigrams(s: string): Set<string> {
  const padded = `  ${s}  `;
  const result = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    result.add(padded.slice(i, i + 3));
  }
  return result;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const x of a) {
    if (b.has(x)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function wordBoundaryMatch(text: string, fragment: string): boolean {
  if (text === fragment) return true;
  if (!text.includes(fragment)) return false;
  const escaped = fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');
  return re.test(text);
}
