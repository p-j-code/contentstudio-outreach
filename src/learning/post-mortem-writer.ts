/**
 * Post-mortem writer — auto post-mortem generation core.
 *
 * Per.md: when a conversation hits a terminal stage
 * (won/lost/parked/churned), generate a structured post-mortem — for a WON deal,
 * which signals predicted the close earliest; for a LOST deal, a grounded
 * hypothesis for why; and the key turning points either way. This file builds
 * and exposes the pure generation function (`generatePostMortem`) ONLY — it does
 * not read from Mongo and does not persist anything. The caller (a future
 * phase's `scoreConversation()` hook + `analytics.ts` worker case) is
 * responsible for loading the transcript/score and persisting the result to
 * `ConversationScore.post_mortem` (see score-conversation.ts's
 * `// hypothesis_if_lost + winning_signals_if_won require LLM analysis (TODO)`
 * comment — that TODO is closed by a later phase wiring this in, not here).
 *
 * Mirrors proposal-generator.ts / proposal-schema.ts's one-call structured-
 * output pattern exactly: a single grounded AI call via
 * aiClient().call({task:'post_mortem_generation'}), Zod-validated output, and a
 * ValidationError thrown (never coerced) on a malformed or out-of-range response.
 * The schema lives in this file (not split into a sibling `*-schema.ts`) since,
 * unlike proposal-schema.ts, nothing outside this generation path needs to
 * import it independently yet.
 */

import { z } from 'zod';
import { aiClient, type AiTool } from '../conversation/ai-client.js';
import { createLogger } from '../utils/logger.js';
import { defaultBrand } from '../config/brand.js';

const log = createLogger('post-mortem-writer');

// ============================================================
// Types — transcript + score signals the caller has already loaded.
// ============================================================

export type PostMortemVerdict = 'won' | 'lost' | 'parked' | 'ongoing';

/** Minimal message shape this module needs — mirrors score-conversation.ts's
 *  local `MessageLike` seam so callers can pass a lean/hydrated Message straight
 *  through without extra mapping. */
export interface PostMortemMessageLike {
  direction?: string;
  body?: string;
  sentiment?: { label?: string } | null;
  variant_label?: string | null;
  createdAt?: Date;
}

/** Subset of ConversationScore.signals relevant to a post-mortem narrative —
 *  every field optional so a caller can pass through whatever it already has. */
export interface PostMortemScoreSignals {
  quality_score?: number;
  outcome_score?: number;
  engagement_score?: number;
  sentiment_arc?: number;
  deal_weight_at_score?: number;
  ai_cost_inr_total?: number;
  deal_value_inr?: number;
  demo_booked?: boolean;
  demo_done?: boolean;
}

export interface GeneratePostMortemInput {
  lead_id: string;
  conversation_id: string;
  brand?: string;
  business_name?: string;
  verdict: PostMortemVerdict;
  /** Full ordered transcript — `key_turning_points[].turn` is validated against
   *  this array's length (0-indexed, matches array position). */
  messages: PostMortemMessageLike[];
  signals?: PostMortemScoreSignals;
}

// ============================================================
// Zod schema for the structured output + validation.
// ============================================================

export const KeyTurningPointSchema = z.object({
  turn: z.number().int().min(0),
  event: z.string().min(1),
  deal_weight_delta: z.number(),
});
export type KeyTurningPoint = z.infer<typeof KeyTurningPointSchema>;

/**
 * Both narrative fields are optional at the Zod level (an AI response for a
 * `parked`/`ongoing` conversation may reasonably omit either) — the won/lost
 * "exactly the right field is populated" requirement is enforced in
 * validatePostMortemOutput() below, conditioned on the caller-supplied verdict,
 * NOT baked into the schema itself (the schema alone can't know the verdict).
 */
export const PostMortemOutputSchema = z.object({
  hypothesis_if_lost: z.string().min(1).optional(),
  winning_signals_if_won: z.array(z.string().min(1)).optional(),
  key_turning_points: z.array(KeyTurningPointSchema),
});
export type PostMortemOutput = z.infer<typeof PostMortemOutputSchema>;

/** Thrown when the AI's tool_use payload fails schema validation OR references
 *  a turn beyond the transcript OR omits the field its verdict requires.
 *  Mirrors ProposalValidationError (proposal-schema.ts) exactly — never
 *  coerced into a plausible-looking post-mortem. */
export class PostMortemValidationError extends Error {
  readonly field: string;
  readonly received: unknown;
  readonly zodError?: z.ZodError;
  constructor(field: string, received: unknown, zodError?: z.ZodError) {
    super(`PostMortemOutput validation failed: field="${field}", received=${JSON.stringify(received)}`);
    this.name = 'PostMortemValidationError';
    this.field = field;
    this.received = received;
    this.zodError = zodError;
  }
}

function readPath(obj: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

/**
 * Parses + validates raw tool_use input into a typed PostMortemOutput.
 *
 * Two checks beyond the Zod shape, both REJECT-not-coerce (throw, never
 * silently drop/trim the offending value):
 *   1. Every key_turning_points[].turn must be < transcriptLength — a turn
 *      referencing a message that doesn't exist is a fabrication, not a
 *      rounding error, so it invalidates the whole payload (criterion 3).
 *   2. verdict === 'won' requires a non-empty winning_signals_if_won;
 *      verdict === 'lost' requires a non-empty hypothesis_if_lost. `parked`/
 *      `ongoing` conversations impose neither requirement.
 */
export function validatePostMortemOutput(
  input: unknown,
  opts: { verdict: PostMortemVerdict; transcriptLength: number },
): PostMortemOutput {
  const result = PostMortemOutputSchema.safeParse(input);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const field = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : '(root)';
    const received = firstIssue && firstIssue.path.length > 0 ? readPath(input, firstIssue.path) : input;
    log.warn(
      { field, issues: result.error.issues },
      'Post-mortem output failed schema validation — throwing PostMortemValidationError for caller to handle',
    );
    throw new PostMortemValidationError(field, received, result.error);
  }

  const data = result.data;

  for (let i = 0; i < data.key_turning_points.length; i++) {
    const kp = data.key_turning_points[i]!;
    if (kp.turn >= opts.transcriptLength) {
      log.warn(
        { turn: kp.turn, transcript_length: opts.transcriptLength },
        'Post-mortem key_turning_point references an out-of-range turn — rejecting, no fabricated turning points allowed',
      );
      throw new PostMortemValidationError(`key_turning_points.${i}.turn`, kp.turn);
    }
  }

  if (opts.verdict === 'won' && (!data.winning_signals_if_won || data.winning_signals_if_won.length === 0)) {
    log.warn({ verdict: opts.verdict }, 'Post-mortem for a won conversation is missing winning_signals_if_won');
    throw new PostMortemValidationError('winning_signals_if_won', data.winning_signals_if_won);
  }
  if (opts.verdict === 'lost' && (!data.hypothesis_if_lost || data.hypothesis_if_lost.length === 0)) {
    log.warn({ verdict: opts.verdict }, 'Post-mortem for a lost conversation is missing hypothesis_if_lost');
    throw new PostMortemValidationError('hypothesis_if_lost', data.hypothesis_if_lost);
  }

  return data;
}

// ============================================================
// AI tool definition + system/user prompt.
// ============================================================

const POST_MORTEM_TOOL: AiTool = {
  name: 'generate_post_mortem',
  description:
    'Analyze a closed conversation transcript and produce a structured post-mortem. For a WON conversation, name the signals that predicted the close earliest. For a LOST conversation, give a grounded hypothesis for why it was lost. Either way, identify the key turning points. Every key turning point MUST reference an actual numbered turn from the transcript given in the prompt — never invent a turn number beyond the transcript length.',
  input_schema: {
    type: 'object',
    required: ['key_turning_points'],
    properties: {
      hypothesis_if_lost: {
        type: 'string',
        description:
          'ONLY for a LOST conversation: a grounded hypothesis for why the deal was lost (cost / fit / timing / competitor / unknown), based strictly on the transcript and signals given — never speculation unmoored from the conversation. Omit entirely for a won conversation.',
      },
      winning_signals_if_won: {
        type: 'array',
        items: { type: 'string' },
        description:
          'ONLY for a WON conversation: which signals in the transcript predicted the close earliest (e.g. fast reply times, unprompted pricing questions, early demo confirmation). Omit entirely for a lost conversation.',
      },
      key_turning_points: {
        type: 'array',
        items: {
          type: 'object',
          required: ['turn', 'event', 'deal_weight_delta'],
          properties: {
            turn: {
              type: 'integer',
              minimum: 0,
              description:
                'The turn number from the numbered transcript in the prompt — MUST correspond to an actual message shown there; never fabricate a number beyond the last turn shown.',
            },
            event: {
              type: 'string',
              description: 'One-line description of what happened at this turn and why it mattered to the outcome.',
            },
            deal_weight_delta: {
              type: 'number',
              description: 'Approximate deal_weight change this turn caused (positive = advanced the deal, negative = set it back).',
            },
          },
        },
        description: 'The moments in the conversation that most shaped the outcome, in transcript order.',
      },
    },
  },
};

/**
 * Fully static system prompt (cacheable — Anthropic's ephemeral cache activates
 * at ≥1024 tokens; DO NOT inject per-conversation data here, that goes in
 * buildPostMortemUserPrompt). Mirrors proposal-generator.ts's
 * buildProposalSystemPrompt discipline exactly.
 */
function buildPostMortemSystemPrompt(): string {
  return `You are the AI inside Acme's outbound sales agent — a B2B SaaS for Indian bakeries — performing a POST-MORTEM ANALYSIS on a conversation that has just reached a terminal pipeline stage (won, lost, parked, or churned). This analysis feeds a long-term learning corpus: within a few months of accumulated post-mortems, Acme's founder wants a real, evidence-based understanding of "what a winning conversation looks like" versus "what a losing one looks like," so every post-mortem you generate must be grounded strictly in the transcript and signals you are given — never in generic sales-coaching platitudes that could apply to any conversation.

# Your role
You will receive a full numbered transcript of one closed conversation (every AGENT and LEAD turn, each labelled with its turn number, direction, and — where available — detected sentiment and the copy variant that produced it) plus a snapshot of the conversation's quantitative scoring signals (quality score, outcome score, engagement score, sentiment arc, deal weight at close, total AI spend, and deal value). Using ONLY this material, call generate_post_mortem exactly once with a complete structured analysis:

1. For a WON conversation: winning_signals_if_won — the specific, transcript-grounded signals that predicted the close earliest. Think about what happened well before the final "yes" that, in hindsight, was the strongest leading indicator: was it reply speed, an unprompted pricing question, immediate demo confirmation, a particular objection handled cleanly, a persona or channel that resonated? Name 2-5 concrete signals, each traceable to something that actually appears in the transcript — never a vague truism like "the lead seemed engaged."

2. For a LOST conversation: hypothesis_if_lost — ONE grounded, single-paragraph hypothesis for why this specific deal did not close. Categorize your reasoning around the most likely driver — cost sensitivity, product/ICP fit mismatch, bad timing (e.g. festival season, competing priorities), a competitor, or genuinely unclear/unknown — but state your reasoning in plain language tied to specific turns, not just a category label. If the transcript genuinely does not support a confident hypothesis, say so honestly rather than inventing a plausible-sounding but ungrounded story.

3. Either way: key_turning_points — the moments in the conversation that most shaped how it ended, in transcript order. Each turning point needs: the exact turn number from the numbered transcript (this is validated mechanically against the real transcript length — a fabricated turn number is a hard rejection, not a minor error, so double-check every number against what you were actually shown), a one-line description of what happened and why it mattered, and an approximate deal_weight_delta (positive if that turn advanced the deal, negative if it set it back).

# The single hard rule: NEVER FABRICATE A TURNING POINT
Every key_turning_points entry MUST correspond to a turn that actually appears in the numbered transcript you were given. Do not estimate, round up, or reference "around turn N" when you mean something else — use the exact number printed next to the turn in the prompt. A turning point that references a turn beyond the transcript's length will be mechanically rejected before it ever reaches the learning corpus, and the entire post-mortem generation attempt will fail as a result — so it is better to return fewer, well-grounded turning points than to pad the list with an invented one.

# What "grounded" means here
- Do not introduce facts, numbers, or claims that are not present in the transcript or the signals block (e.g. do not invent a competitor name, a specific budget figure, or a stated objection that was never actually typed by the lead).
- Sentiment and variant labels attached to each turn are hints, not conclusions — use them to support your reasoning, don't just restate them as if they were the whole analysis.
- If the transcript is short or the signals are sparse, prefer a shorter, honestly-hedged analysis over a longer, confident-sounding but unsupported one. A learning corpus built on fabricated confidence is worse than no signal at all.

# Categorizing a lost hypothesis (for your own reasoning, not literal output labels)
When you write hypothesis_if_lost, it helps to first silently work through the standard buckets founders use to triage a dead deal, then write the actual hypothesis in plain prose (do not literally output the bucket name as a tag):
- Cost: the lead engaged, understood the product, but stalled or objected once a price was named and never returned after.
- Fit: the business itself may not match Acme's ICP — too small to need multi-store tooling, a wholesale/non-retail model the product doesn't target well, or a workflow (e.g. entirely cash-and-carry, no digital records at all) the transcript suggests the product wouldn't meaningfully help.
- Timing: the lead showed real interest but explicitly deprioritized it — a festival season, an unrelated business crisis, or a stated "check back after X" that was never followed up successfully.
- Competitor: the lead mentioned or strongly implied evaluating another vendor (another product, an in-house tool) and went with that instead.
- Unknown/ghosted: the lead simply stopped replying with no stated reason — in this case, say so plainly rather than manufacturing a specific cause the transcript doesn't support; "why" not knowing is itself a valid, honest finding.
Most real losses are a blend of these, not a single clean cause — it is fine (and often more accurate) to name the primary driver and mention a secondary contributing factor, as long as both are traceable to the actual transcript.

# Why this matters beyond this one conversation
Every post-mortem you produce becomes one row in a growing corpus that Acme's copy-quality bandit, KB-promotion pipeline, and sequence ranking eventually learn from — a single fabricated or generic entry doesn't just misinform this one review, it quietly pollutes the aggregate signal that the founder later builds "what wins" heuristics on top of. Treat accuracy and honesty about uncertainty as more valuable than sounding complete or confident.

# Tone and structure
- Write like an internal sales-ops analyst writing for the founder, not customer-facing copy — plain, direct, analytical English (no Hinglish, no sales register, no hedge-everything corporate speak).
- winning_signals_if_won and hypothesis_if_lost should read as if a sharp operator reviewed the transcript once and wrote down exactly what they noticed — specific, not generic.
- key_turning_points event strings should be short (one clause), not full paragraphs — this is a scannable timeline, not prose.

# Output discipline
Call generate_post_mortem exactly once with the complete structured object. Do not output any prose outside the tool call. Populate hypothesis_if_lost XOR winning_signals_if_won according to the verdict stated in the user turn — never both, never neither, unless the verdict itself is parked/ongoing (ambiguous outcome), in which case use your judgement about which (if either) genuinely applies.`;
}

function buildPostMortemUserPrompt(input: GeneratePostMortemInput): string {
  const lines: string[] = [];
  lines.push(`Business: ${input.business_name ?? 'the lead'}`);
  lines.push(`Verdict: ${input.verdict}`);
  lines.push(`Transcript turns: ${input.messages.length}`);

  const s = input.signals;
  if (s) {
    lines.push('');
    lines.push('Score signals:');
    if (s.quality_score !== undefined) lines.push(`  Quality score: ${s.quality_score}`);
    if (s.outcome_score !== undefined) lines.push(`  Outcome score: ${s.outcome_score}`);
    if (s.engagement_score !== undefined) lines.push(`  Engagement score: ${s.engagement_score}`);
    if (s.sentiment_arc !== undefined) lines.push(`  Sentiment arc: ${s.sentiment_arc}`);
    if (s.deal_weight_at_score !== undefined) lines.push(`  Deal weight at close: ${s.deal_weight_at_score}`);
    if (s.ai_cost_inr_total !== undefined) lines.push(`  Total AI cost: ₹${s.ai_cost_inr_total.toFixed(2)}`);
    if (s.deal_value_inr !== undefined) lines.push(`  Deal value: ₹${s.deal_value_inr}`);
    if (s.demo_booked !== undefined) lines.push(`  Demo booked: ${s.demo_booked}`);
    if (s.demo_done !== undefined) lines.push(`  Demo done: ${s.demo_done}`);
  }

  lines.push('');
  lines.push('Transcript (numbered turns — reference these exact turn numbers, never invent one):');
  input.messages.forEach((m, i) => {
    const who = m.direction === 'outbound' ? 'AGENT' : 'LEAD';
    const sentiment = m.sentiment?.label ? ` [sentiment: ${m.sentiment.label}]` : '';
    const variant = m.variant_label ? ` [variant: ${m.variant_label}]` : '';
    lines.push(`Turn ${i} (${who})${sentiment}${variant}: ${(m.body ?? '').slice(0, 400)}`);
  });

  lines.push('');
  const verdictInstruction =
    input.verdict === 'won'
      ? 'Populate winning_signals_if_won with the signals that predicted the close earliest — do NOT populate hypothesis_if_lost.'
      : input.verdict === 'lost'
        ? 'Populate hypothesis_if_lost with a grounded hypothesis for why the deal was lost — do NOT populate winning_signals_if_won.'
        : 'Populate whichever of hypothesis_if_lost / winning_signals_if_won best fits this conversation so far, or neither if genuinely ambiguous.';
  lines.push(
    `Generate the structured post-mortem via the generate_post_mortem tool for this ${input.verdict} conversation. ${verdictInstruction} Every key_turning_points[].turn MUST be one of the turn numbers shown above (0 to ${
      input.messages.length - 1
    }) — never a number beyond that range.`,
  );
  return lines.join('\n');
}

// ============================================================
// generatePostMortem — the pure generation + validation step.
// No DB reads, no DB writes — testable in isolation with a fixture transcript.
// ============================================================

export interface GeneratePostMortemSuccess {
  ok: true;
  post_mortem: {
    generated_at: Date;
    verdict: PostMortemVerdict;
    hypothesis_if_lost?: string;
    winning_signals_if_won?: string[];
    key_turning_points: KeyTurningPoint[];
  };
  ai_cost_inr: number;
  ai_model: string;
}

export interface GeneratePostMortemFailure {
  ok: false;
  reason: 'schema_invalid' | 'missing_tool_use';
  detail?: string;
}

export type GeneratePostMortemResult = GeneratePostMortemSuccess | GeneratePostMortemFailure;

export async function generatePostMortem(input: GeneratePostMortemInput): Promise<GeneratePostMortemResult> {
  const brand = input.brand ?? defaultBrand();
  const system = buildPostMortemSystemPrompt();
  const user = buildPostMortemUserPrompt(input);

  const result = await aiClient().call({
    task: 'post_mortem_generation',
    brand,
    system,
    user,
    tools: [POST_MORTEM_TOOL],
    lead_id: input.lead_id,
    conversation_id: input.conversation_id,
    max_tokens: 1200,
    temperature: 0.3,
  });

  const toolUse = result.tool_uses?.find((t) => t.name === POST_MORTEM_TOOL.name);
  if (!toolUse) {
    log.error(
      { conversation_id: input.conversation_id },
      'Post-mortem generation did not return tool_use — no post-mortem produced',
    );
    return { ok: false, reason: 'missing_tool_use' };
  }

  // Schema + turn-range + verdict-field validation happens BEFORE returning
  // success — a schema-invalid or turn-fabricating response is caught here and
  // NEVER reaches the caller as a plausible-looking post-mortem (criterion 3).
  let validated: PostMortemOutput;
  try {
    validated = validatePostMortemOutput(toolUse.input, {
      verdict: input.verdict,
      transcriptLength: input.messages.length,
    });
  } catch (err) {
    if (err instanceof PostMortemValidationError) {
      log.warn(
        { conversation_id: input.conversation_id, field: err.field },
        'Post-mortem schema validation failed — no post-mortem produced',
      );
      return { ok: false, reason: 'schema_invalid', detail: err.message };
    }
    throw err;
  }

  return {
    ok: true,
    post_mortem: {
      generated_at: new Date(),
      verdict: input.verdict,
      ...(validated.hypothesis_if_lost !== undefined && { hypothesis_if_lost: validated.hypothesis_if_lost }),
      ...(validated.winning_signals_if_won !== undefined && {
        winning_signals_if_won: validated.winning_signals_if_won,
      }),
      key_turning_points: validated.key_turning_points,
    },
    ai_cost_inr: result.cost_inr,
    ai_model: result.model,
  };
}
