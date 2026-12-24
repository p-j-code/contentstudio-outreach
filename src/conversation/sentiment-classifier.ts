/**
 * Sentiment classifier.
 *
 * Classifies an inbound message's emotional tone into one of:
 *   positive  — interested, engaged, agreeable, excited
 *   neutral   — polite, no strong stance, informational
 *   negative  — objection, irritated, dismissive, rejecting
 *   confused  — asking for clarification, unsure what was meant
 *
 * Uses Haiku via existing ai-client. Cost per call: ~₹0.01-0.02 (negligible).
 *
 * Output persists to Message.sentiment + populates Conversation.avg_sentiment over time.
 * The scoring engine reads Message.sentiment.label to compute sentiment_arc dimension.
 */

import { aiClient } from './ai-client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sentiment');

export type SentimentLabel = 'positive' | 'neutral' | 'negative' | 'confused';

export interface SentimentResult {
  label: SentimentLabel;
  confidence: number;
  cost_inr: number;
  model: string;
  /** Brief reason — useful for debugging unexpected classifications */
  reason?: string;
}

const SYSTEM_PROMPT = `You are a sentiment classifier for inbound sales messages from Indian bakeries.

Messages are in Hinglish (Hindi + English mix), Hindi, English, or transliterated regional languages. Classify the *sender's stance toward the conversation/offer*, NOT the topic they're discussing.

Categories:
- positive: interested, agreeable, excited, "yes", "haan", asking next steps, expressing buy intent
- neutral: polite acknowledgment, informational question, no clear lean
- negative: objection, dismissive, "not interested", "later", complaints, frustrated
- confused: asking what was meant, didn't understand, ambiguous

Examples:
- "haan bhai batao kya plan hai" → positive
- "thik hai dekhte hain" → neutral (vague non-commit)
- "abhi nahi chahiye" → negative
- "matlab kya hai" → confused
- "kitne paise lagenge" → neutral (just asking info, no stance)
- "wow yeh toh badhiya hai!" → positive
- "nahi nahi nahi" → negative

Respond ONLY in JSON:
{"label": "positive" | "neutral" | "negative" | "confused", "confidence": 0.0-1.0, "reason": "<10 words>"}

No prose, no markdown, no backticks. Just the JSON.`;

export async function classifySentiment(
  messageBody: string,
  leadId?: string,
  brand?: string,
): Promise<SentimentResult | null> {
  if (!messageBody.trim()) return null;

  const startMs = Date.now();
  try {
    const result = await aiClient().call({
      task: 'sentiment',
      // brand of the lead this inbound is from → AiCallLog attribution.
      // Optional/defaulted in ai-client (absent → defaultBrand(), never null).
      ...(brand && { brand }),
      system: SYSTEM_PROMPT,
      user: messageBody.slice(0, 1000), // cap input
      max_tokens: 100,
      temperature: 0.1,
      ...(leadId && { lead_id: leadId }),
    });

    const parsed = parseSentimentJson(result.text);
    if (!parsed) {
      log.warn({ raw: result.text?.slice(0, 200) }, 'Failed to parse sentiment JSON — defaulting neutral');
      return {
        label: 'neutral',
        confidence: 0.3,
        cost_inr: result.cost_inr ?? 0,
        model: result.model,
        reason: 'parse_failed',
      };
    }

    log.debug(
      {
        label: parsed.label,
        confidence: parsed.confidence,
        latency_ms: Date.now() - startMs,
        cost_inr: result.cost_inr,
      },
      'Sentiment classified',
    );

    return {
      label: parsed.label,
      confidence: parsed.confidence,
      cost_inr: result.cost_inr ?? 0,
      model: result.model,
      reason: parsed.reason,
    };
  } catch (err) {
    log.error({ err: (err as Error).message }, 'Sentiment classification failed');
    return null;
  }
}

function parseSentimentJson(raw: string | undefined): { label: SentimentLabel; confidence: number; reason?: string } | null {
  if (!raw) return null;
  // Strip markdown fences if model used them despite instructions
  const cleaned = raw.replace(/```json|```/g, '').trim();
  let obj: unknown;
  try {
    obj = JSON.parse(cleaned);
  } catch {
    // Try to extract first JSON object via regex
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return null;
    }
  }

  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as { label?: string; confidence?: number; reason?: string };
  if (!o.label || !['positive', 'neutral', 'negative', 'confused'].includes(o.label)) return null;

  return {
    label: o.label as SentimentLabel,
    confidence: clamp(o.confidence ?? 0.5, 0, 1),
    reason: o.reason,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
