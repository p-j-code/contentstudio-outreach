/**
 * KB auto-promotion — the cost-over-time lever.
 *
 * Scans approved_verbatim PLANNER traces, clusters them by (intent, normalized
 * reply), and once a cluster's size >= kb.promote_to_kb_after_uses writes the
 * operator-approved reply VERBATIM as a new variant into
 * config/kb/learned/<intent>.yaml (a new overlay dir that kb-matcher.loadKb also
 * reads). Idempotent: each learned variant carries a `signature` (hash of the
 * normalized reply); re-runs upsert by signature and never duplicate.
 *
 * Result: a repeat inbound that used to cost a ~₹1 planner call now serves from
 * KB at ₹0 (variant_label KB:<intent>/<letter>).
 *
 * The approval stage / intent is not stored on the trace, so intent is derived
 * from the trace's Message.variant_label ("AI:<intent>").
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { Message } from '../db/models/message.js';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { loadKb, kbVariantLetters } from './kb-matcher.js';
import { parseVariantLabelForStage } from './approval-autoflip.js';
import { appendPendingDecision } from '../db/models/pending-decision.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('kb-promotion');

const __dirname = dirname(fileURLToPath(import.meta.url));
const LEARNED_DIR = join(__dirname, '..', '..', 'config', 'kb', 'learned');

/** Test seam — allows smoke tests to redirect writes to a temp dir without touching real config. */
let _learnedDirOverride: string | null = null;
export function _setLearnedDirForTest(dir: string | null): void {
  _learnedDirOverride = dir;
}
function getLearnedDir(): string { return _learnedDirOverride ?? LEARNED_DIR; }

/** Normalize a reply for clustering: lowercase, collapse whitespace, trim. */
export function normalizeReply(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Stable signature for an (intent, normalized reply) pair. */
export function replySignature(intent: string, normalized: string): string {
  return createHash('sha1').update(`${intent}\u0000${normalized}`).digest('hex').slice(0, 16);
}

/** Next single uppercase letter not already used by the intent's variants. */
export function nextVariantLetter(used: Iterable<string>): string {
  const taken = new Set([...used]);
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    if (!taken.has(letter)) return letter;
  }
  // Exhausted A-Z — scan for the first free Z${n} (1-indexed, skipping any
  // already taken from prior overflow promotions).
  let n = 1;
  while (taken.has(`Z${n}`)) n++;
  return `Z${n}`;
}

interface LearnedVariant {
  variant_letter: string;
  copy_template: string;
  language: string;
  channel_constraints: string[];
  signature: string;
  promoted_uses: number;
  promoted_at: string;
}
interface LearnedFile {
  intent_key: string;
  description?: string;
  variants: LearnedVariant[];
}

function learnedPath(intent: string): string {
  return join(getLearnedDir(), `${intent}.yaml`);
}

function readLearned(intent: string): LearnedFile {
  const p = learnedPath(intent);
  if (!existsSync(p)) return { intent_key: intent, description: `Machine-promoted variants for ${intent}`, variants: [] };
  try {
    const parsed = parseYaml(readFileSync(p, 'utf-8')) as LearnedFile;
    return { intent_key: intent, description: parsed.description, variants: parsed.variants ?? [] };
  } catch {
    return { intent_key: intent, description: `Machine-promoted variants for ${intent}`, variants: [] };
  }
}

export async function runKbPromotion(): Promise<{
  promoted: Array<{ intent: string; variant_letter: string; uses: number }>;
  clusters_evaluated: number;
}> {
  const threshold = config().agent.kb?.promote_to_kb_after_uses ?? 5;

  // Approved-verbatim planner traces (these are the ones worth caching as KB).
  // Hand-written brand match: a brand-A trace must never promote a
  // KB variant credited to brand B. Single-brand for now — mirrors
  // runKbPromotion()'s existing zero-arg call sites (maintenance worker + tests);
  // widening to a per-brand loop is a larger change out of this fix's scope.
  const traces = await ConversationTrace.find({
    brand: defaultBrand(),
    task: 'planner',
    operator_decision: 'approved_verbatim',
  })
    .select('message_id final_sent channel createdAt')
    .lean();

  if (traces.length === 0) return { promoted: [], clusters_evaluated: 0 };

  const msgIds = traces.map((t) => (t as { message_id?: unknown }).message_id).filter(Boolean);
  const msgs = await Message.find({ _id: { $in: msgIds } }).select('variant_label').lean();
  const labelById = new Map<string, string | undefined>(
    msgs.map((m) => [String((m as { _id: unknown })._id), (m as { variant_label?: string }).variant_label]),
  );

  // Cluster by (intent, normalized reply).
  interface Cluster { intent: string; normalized: string; canonical: string; count: number; channels: Set<string>; }
  const clusters = new Map<string, Cluster>();
  for (const t of traces) {
    const label = labelById.get(String((t as { message_id?: unknown }).message_id));
    if (!label) continue;
    const parsed = parseVariantLabelForStage(label);
    if (!parsed || parsed.source !== 'ai') continue; // only planner-authored
    const final = (t as { final_sent?: string }).final_sent;
    if (!final) continue;
    const normalized = normalizeReply(final);
    if (!normalized) continue;
    const sig = replySignature(parsed.intent, normalized);
    const traceChannel = (t as { channel?: string }).channel ?? 'whatsapp';
    const existing = clusters.get(sig);
    if (existing) {
      existing.count++;
      existing.channels.add(traceChannel);
    } else {
      clusters.set(sig, { intent: parsed.intent, normalized, canonical: final, count: 1, channels: new Set([traceChannel]) });
    }
  }

  const promoted: Array<{ intent: string; variant_letter: string; uses: number }> = [];
  const dirtyByIntent = new Map<string, LearnedFile>();

  for (const [sig, cluster] of clusters.entries()) {
    if (cluster.count < threshold) continue;

    const learned = dirtyByIntent.get(cluster.intent) ?? readLearned(cluster.intent);
    // Idempotency: already promoted this exact reply.
    if (learned.variants.some((v) => v.signature === sig)) {
      dirtyByIntent.set(cluster.intent, learned);
      continue;
    }
    // Pick a letter not colliding with hand-authored OR already-learned variants.
    const used = new Set<string>([
      ...kbVariantLetters(cluster.intent),
      ...learned.variants.map((v) => v.variant_letter),
    ]);
    const letter = nextVariantLetter(used);
    // Derive channel constraints from the traces that produced this cluster.
    // Sorted for deterministic YAML output.
    const channelConstraints = [...cluster.channels].sort();
    learned.variants.push({
      variant_letter: letter,
      copy_template: cluster.canonical, // EXACT operator-approved text — no paraphrase
      language: 'hinglish',
      channel_constraints: channelConstraints,
      signature: sig,
      promoted_uses: cluster.count,
      promoted_at: new Date().toISOString(),
    });
    dirtyByIntent.set(cluster.intent, learned);
    promoted.push({ intent: cluster.intent, variant_letter: letter, uses: cluster.count });
    log.info({ intent: cluster.intent, variant_letter: letter, uses: cluster.count }, 'KB promotion');
    // Surface for async review. Idempotent per (intent, signature).
    void appendPendingDecision({
      kind: 'kb_promotion',
      summary: `Promoted ${cluster.intent}/${letter} from ${cluster.count} verbatim approvals — keep?`,
      payload: { intent: cluster.intent, variant_letter: letter, signature: sig, uses: cluster.count },
      dedupe_key: `kb_promo:${cluster.intent}:${sig}`,
    }).catch(() => undefined);
  }

  // Persist any dirtied learned files.
  if (dirtyByIntent.size > 0) {
    if (!existsSync(getLearnedDir())) mkdirSync(getLearnedDir(), { recursive: true });
    for (const [intent, file] of dirtyByIntent.entries()) {
      // Only write if we actually added something for this intent in this run.
      if (!promoted.some((p) => p.intent === intent)) continue;
      writeFileSync(learnedPath(intent), stringifyYaml(file), 'utf-8');
    }
    // Refresh in-memory KB so the new variants serve immediately.
    loadKb();
  }

  return { promoted, clusters_evaluated: clusters.size };
}

/** Count learned-overlay variant files (for the digest / tests). */
export function learnedFileCount(): number {
  try {
    return readdirSync(getLearnedDir()).filter((f) => f.endsWith('.yaml')).length;
  } catch {
    return 0;
  }
}
