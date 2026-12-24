/**
 * Embedding client.
 *
 * Live mode: OpenAI text-embedding-3-small (1536-dim) via OpenAI SDK
 * Mock mode: deterministic hash-based vectors so RAG returns consistent
 *            results in dev without burning API credit.
 *
 * Embeddings are a different OpenAI endpoint from chat completions, so
 * this lives separate from src/conversation/ai-client.ts.
 */

import OpenAI from 'openai';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { AiCallLog, type AiCallLogDoc } from '../db/models/ai-call-log.js';

interface EmbedLinkage {
  /** Tenant/brand. Embeddings don't go through aiClient().call() — this
   *  client writes its OWN AiCallLog row, so the brand must be threaded here from
   *  the caller's in-scope lead/conversation/message. Absent → defaultBrand(),
   *  never null. */
  brand?: string;
  lead_id?: string;
  conversation_id?: string;
  triggering_message_id?: string;
}

/**
 * Build the embedding AiCallLog doc. Single source of truth for the embedding
 * write seam, so the brand-propagation guard test can assert linkage.brand lands
 * on the row WITHOUT a live OpenAI call (mock mode short-circuits embedTexts
 * before any AiCallLog write, so an end-to-end mock embed never writes a row).
 * Mirrors persistAiCallLog's `as unknown as Types.ObjectId` id-cast pattern.
 *
 * Brand is written explicitly (`linkage?.brand ?? defaultBrand()`) — not left to
 * the schema's defaultBrand() thunk — so it stays consistent with ai-client's
 * three write seams and survives a future schema change.
 */
export function buildEmbedAiCallLog(
  fields: { model: string; input_tokens: number; cost_inr: number; latency_ms: number },
  linkage?: EmbedLinkage,
): Partial<AiCallLogDoc> {
  return {
    task: 'embedding',
    brand: linkage?.brand ?? defaultBrand(),
    provider: 'openai',
    model: fields.model,
    mode: 'live',
    lead_id: linkage?.lead_id ? (linkage.lead_id as unknown as Types.ObjectId) : undefined,
    conversation_id: linkage?.conversation_id
      ? (linkage.conversation_id as unknown as Types.ObjectId)
      : undefined,
    triggering_message_id: linkage?.triggering_message_id
      ? (linkage.triggering_message_id as unknown as Types.ObjectId)
      : undefined,
    input_tokens: fields.input_tokens,
    output_tokens: 0,
    cost_inr: fields.cost_inr,
    latency_ms: fields.latency_ms,
    succeeded: true,
  };
}

const log = createLogger('embedding-client');

export interface EmbeddingResult {
  vectors: number[][]; // one per input
  model: string;
  input_tokens: number;
  cost_inr: number;
  latency_ms: number;
  mode: 'live' | 'mock';
}

const EMBEDDING_DIM = 1536; // text-embedding-3-small
const USD_TO_INR = 84;
const COST_PER_1K_TOKENS_USD = 0.00002; // text-embedding-3-small pricing

let openaiClient: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!openaiClient) {
    const apiKey = env().OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY not set');
    openaiClient = new OpenAI({ apiKey }); // sanctioned: embeddings-only analog of ai-client.ts — mock mode + cost tracking live in THIS module, so ai-client.ts's budget/mock rationale is preserved
  }
  return openaiClient;
}

export async function embedTexts(texts: string[], linkage?: EmbedLinkage): Promise<EmbeddingResult> {
  if (texts.length === 0) {
    return { vectors: [], model: 'noop', input_tokens: 0, cost_inr: 0, latency_ms: 0, mode: 'mock' };
  }

  if (env().AI_PROVIDER_MODE === 'mock') {
    return mockEmbed(texts);
  }

  const start = Date.now();
  const cfg = (config().agent as unknown as { external_docs?: ExternalDocsCfg }).external_docs?.product_docs?.embedding;
  const model = cfg?.model ?? 'text-embedding-3-small';

  try {
    const client = getOpenAI();
    const response = await client.embeddings.create({ model, input: texts });

    const vectors = response.data.map((d) => d.embedding);
    const input_tokens = response.usage?.total_tokens ?? estimateTokens(texts);
    const cost_inr = (input_tokens / 1000) * COST_PER_1K_TOKENS_USD * USD_TO_INR;

    log.debug(
      { model, count: texts.length, tokens: input_tokens, cost_inr: cost_inr.toFixed(4) },
      'Embeddings generated'
    );

    const embResult: EmbeddingResult = {
      vectors,
      model,
      input_tokens,
      cost_inr,
      latency_ms: Date.now() - start,
      mode: 'live',
    };

    // Fire-and-forget: write to AiCallLog so /cost includes embedding spend.
    // Non-blocking — never throw into the embed return path. Brand rides on the
    // linkage; the builder defaults it to defaultBrand() when absent.
    AiCallLog.create(
      buildEmbedAiCallLog(
        { model, input_tokens, cost_inr, latency_ms: embResult.latency_ms },
        linkage,
      ),
    ).catch((err: Error) =>
      log.warn({ err: err.message }, 'AiCallLog embed write failed — non-fatal'),
    );

    return embResult;
  } catch (err) {
    log.error({ err: (err as Error).message }, 'OpenAI embed call failed');
    throw err;
  }
}

/**
 * Deterministic mock: same text → same vector. SHA-256 expanded
 * across all dimensions, then normalized to unit length.
 * Lets RAG return consistent results in dev without a real API call.
 */
function mockEmbed(texts: string[]): EmbeddingResult {
  const vectors = texts.map((t) => hashToVector(t));
  return {
    vectors,
    model: 'mock-embedding-1536',
    input_tokens: estimateTokens(texts),
    cost_inr: 0,
    latency_ms: 5,
    mode: 'mock',
  };
}

function hashToVector(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIM).fill(0);
  // Expand SHA-256 (32 bytes) into 1536 floats by re-hashing with counters
  for (let i = 0; i < Math.ceil(EMBEDDING_DIM / 32); i++) {
    const hash = createHash('sha256').update(`${text}::${i}`).digest();
    for (let j = 0; j < 32 && i * 32 + j < EMBEDDING_DIM; j++) {
      // Map byte (0-255) to roughly [-1, 1]
      vec[i * 32 + j] = (hash[j]! - 128) / 128;
    }
  }
  return normalizeVector(vec);
}

export function normalizeVector(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  if (norm === 0) return v;
  return v.map((x) => x / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function estimateTokens(texts: string[]): number {
  // ~4 chars per token rough estimate
  return Math.ceil(texts.reduce((sum, t) => sum + t.length, 0) / 4);
}

interface ExternalDocsCfg {
  product_docs?: {
    embedding?: { provider: string; model: string };
  };
}
