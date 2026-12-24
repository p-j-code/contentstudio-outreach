/**
 * Config + content surfaces: knowledge base, docs corpus, WhatsApp platform
 * health, send-time learning, outreach sequences, and the weekly digest.
 *
 * Read-heavy, with four mutations that carry real consequences:
 *   - `reloadKnowledgeBase` re-embeds every intent (one paid embedding call per
 *     intent with triggers);
 *   - `resumeWhatsApp` re-enables customer-facing WhatsApp sends that the
 *     platform monitor deliberately paused;
 *   - `approveTouchNow` SENDS a queued outreach touch immediately;
 *   - `killSequence` permanently stops a lead's remaining touches.
 *
 * Nothing here writes YAML to disk. `reloadKnowledgeBase` re-reads config from
 * disk into memory; it does not author it. That distinction matters — a console
 * that could rewrite config would need a completely different safety story.
 */

import { Types } from 'mongoose';
import { getAllIntents, getIntent, kbStats, precomputeKbEmbeddings, reloadKb } from '../conversation/kb-matcher.js';
import { DocsSyncRun } from '../db/models/docs-sync-run.js';
import { DocsEmbedding } from '../db/models/docs-embedding.js';
import { listState } from '../platform-monitor/store.js';
import { resumeWhatsAppOutbound } from '../platform-monitor/alerts.js';
import { SendTimeStats } from '../db/models/send-time-stats.js';
import { rankSendSlots, isAllowedSlot, WEEKDAY_LABELS } from '../outreach/send-time-optimizer.js';
import { sendTimingConfig } from '../config/send-timing.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { Lead } from '../db/models/lead.js';
import { listSequenceStrategies } from '../outreach/sequences.js';
import { rankSequenceStrategies } from '../outreach/sequence-ranker.js';
import { approveTouch, rejectSequence } from '../outreach/touch-runner.js';
import { channelUsage } from '../engagement/channel-caps.js';
import { renderWeeklyDigest } from '../telegram/digest.js';
import { withBrand } from '../db/brand-scope.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:config');

// ─────────────────────────────────────────────────────────── knowledge base

export async function getKnowledgeBase(
  brand: string,
  opts: { search?: string } = {},
): Promise<
  OpsResult<{
    stats: { loaded: boolean; intents: number; embeddedIntents: number };
    intents: { intent_key: string; triggers: number; variants: number; channels: string[] }[];
  }>
> {
  const all = getAllIntents(brand);
  const needle = opts.search?.trim().toLowerCase();

  const intents = all
    .map((i) => {
      const x = i as unknown as Record<string, unknown>;
      return {
        intent_key: String(x['intent_key'] ?? ''),
        triggers: Array.isArray(x['triggers']) ? (x['triggers'] as unknown[]).length : 0,
        variants: Array.isArray(x['variants']) ? (x['variants'] as unknown[]).length : 0,
        channels: Array.isArray(x['channels']) ? (x['channels'] as string[]) : [],
      };
    })
    .filter((i) => !needle || i.intent_key.toLowerCase().includes(needle));

  return opsOk({ stats: kbStats(brand), intents });
}

export async function getKbIntent(
  brand: string,
  intentKey: string,
): Promise<OpsResult<{ intent: Record<string, unknown> | null }>> {
  const intent = getIntent(intentKey, brand);
  if (!intent) return opsFail('not_found', `intent "${intentKey}" not found`);
  // Embeddings are large float arrays with no operator value — strip them.
  const { embedding: _embedding, ...rest } = intent as unknown as Record<string, unknown>;
  return opsOk({ intent: rest });
}

/**
 * Re-read the KB from disk and re-embed.
 *
 * SPENDS MONEY: one embedding call per intent that has triggers, so cost scales
 * with KB size. Re-embedding is what makes the semantic tier work against the
 * new copy, so skipping it would leave the KB half-reloaded.
 */
export async function reloadKnowledgeBase(
  brand: string,
  actor: OpsActor,
): Promise<OpsResult<{ loaded: boolean; intents: number; embeddedIntents: number }>> {
  const stats = reloadKb(brand);
  await precomputeKbEmbeddings(brand);
  const after = kbStats(brand);
  log.warn({ actor: actor.label, brand, ...after }, 'Knowledge base reloaded + re-embedded from ops console');
  return opsOk({ ...after, loaded: stats.loaded });
}

// ─────────────────────────────────────────────────────────────────── docs

export async function getDocsStatus(
  brand: string,
): Promise<
  OpsResult<{
    last_sync: { at: string | null; status: string | null; files: number | null; chunks: number | null } | null;
    embedded_chunks: number;
  }>
> {
  const [lastRun, chunks] = await Promise.all([
    DocsSyncRun.findOne(withBrand(brand, {})).sort({ createdAt: -1 }).lean(),
    DocsEmbedding.countDocuments(withBrand(brand, {})),
  ]);

  const r = lastRun as Record<string, unknown> | null;
  return opsOk({
    embedded_chunks: chunks,
    last_sync: r
      ? {
          at: r['createdAt'] instanceof Date ? (r['createdAt'] as Date).toISOString() : null,
          status: (r['status'] as string | undefined) ?? null,
          files: (r['files_processed'] as number | undefined) ?? null,
          chunks: (r['chunks_embedded'] as number | undefined) ?? null,
        }
      : null,
  });
}

// ────────────────────────────────────────────────────── platform (WhatsApp)

export async function getPlatformState(): Promise<OpsResult<{ entities: Record<string, unknown>[] }>> {
  const rows = await listState();
  return opsOk({
    entities: rows.map((s) => {
      const x = s as unknown as Record<string, unknown>;
      return {
        entity_type: x['entity_type'] ?? null,
        entity_id: x['entity_id'] ?? null,
        name: x['name'] ?? null,
        status: x['status'] ?? null,
        quality: x['quality_rating'] ?? null,
        category: x['category'] ?? null,
        updated_at: x['updatedAt'] instanceof Date ? (x['updatedAt'] as Date).toISOString() : null,
      };
    }),
  });
}

/**
 * Re-enable WhatsApp accounts the platform monitor paused.
 *
 * RE-ENABLES CUSTOMER-FACING SENDS. The monitor pauses accounts because Meta
 * reported a quality or status problem; resuming without fixing the underlying
 * cause risks the number being restricted further. Returns how many accounts
 * flipped so the operator sees the blast radius.
 */
export async function resumeWhatsApp(actor: OpsActor): Promise<OpsResult<{ accounts_resumed: number }>> {
  const count = await resumeWhatsAppOutbound();
  log.warn({ actor: actor.label, accounts_resumed: count }, 'WhatsApp outbound resumed from ops console');
  return opsOk({ accounts_resumed: count });
}

// ────────────────────────────────────────────────────────────── send time

export async function getSendTimeGrid(
  brand: string,
): Promise<
  OpsResult<{
    enabled: boolean;
    weekday_labels: readonly string[];
    slots: { weekday: number; hour: number; score: number; allowed: boolean; sends: number; replies: number }[];
  }>
> {
  const timing = sendTimingConfig(brand);
  const buckets = await SendTimeStats.find(withBrand(brand, {})).lean();

  const ranked = rankSendSlots(
    buckets as never,
    (timing as unknown as Record<string, unknown>)['prior_strength'] as number ?? 1,
  );

  return opsOk({
    enabled: ((timing as unknown as Record<string, unknown>)['enabled'] as boolean | undefined) ?? false,
    weekday_labels: WEEKDAY_LABELS,
    slots: ranked.map((s) => {
      const x = s as unknown as Record<string, unknown>;
      const weekday = (x['weekday'] as number | undefined) ?? 0;
      const hour = (x['hour'] as number | undefined) ?? 0;
      return {
        weekday,
        hour,
        score: (x['score'] as number | undefined) ?? 0,
        allowed: isAllowedSlot(weekday, hour, timing as never),
        sends: (x['sends'] as number | undefined) ?? 0,
        replies: (x['replies'] as number | undefined) ?? 0,
      };
    }),
  });
}

// ────────────────────────────────────────────────────────────── sequences

export interface SequenceRow {
  id: string;
  lead_id: string;
  business_name: string | null;
  strategy: string | null;
  status: string;
  step: number;
  next_touch_at: string | null;
  pending_approval: boolean;
}

export async function listSequences(
  brand: string,
  opts: { status?: string; limit?: number } = {},
): Promise<OpsResult<{ sequences: SequenceRow[]; total: number }>> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const filter: Record<string, unknown> = {};
  if (opts.status) filter['status'] = opts.status;

  const scoped = withBrand(brand, filter);
  const [rows, total] = await Promise.all([
    OutreachSequence.find(scoped).sort({ updatedAt: -1 }).limit(limit).lean(),
    OutreachSequence.countDocuments(scoped),
  ]);

  const leadIds = [...new Set(rows.map((r) => String((r as { lead_id?: Types.ObjectId }).lead_id)))]
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
  const leads = leadIds.length
    ? await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean()
    : [];
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  return opsOk({
    total,
    sequences: rows.map((s) => {
      const x = s as Record<string, unknown>;
      return {
        id: String(x['_id']),
        lead_id: String(x['lead_id']),
        business_name: nameById.get(String(x['lead_id'])) ?? null,
        strategy: (x['strategy'] as string | undefined) ?? null,
        status: String(x['status'] ?? 'active'),
        step: (x['current_step'] as number | undefined) ?? 0,
        next_touch_at: x['next_touch_at'] instanceof Date ? (x['next_touch_at'] as Date).toISOString() : null,
        pending_approval: x['pending_approval'] === true,
      };
    }),
  });
}

export async function listSequenceStrategyConfig(): Promise<OpsResult<{ strategies: unknown[] }>> {
  return opsOk({ strategies: listSequenceStrategies() as unknown[] });
}

export async function rankSequences(
  brand: string,
  days = 60,
): Promise<OpsResult<{ window_days: number; rankings: unknown[] }>> {
  const window = Math.min(Math.max(1, days), 365);
  const rankings = await rankSequenceStrategies({
    brand,
    since: new Date(Date.now() - window * 86400000),
  } as never);
  return opsOk({ window_days: window, rankings: rankings as unknown[] });
}

/** SENDS a customer-facing message immediately. */
export async function approveTouchNow(
  brand: string,
  sequenceId: string,
  actor: OpsActor,
): Promise<OpsResult<{ sequence_id: string; result: string }>> {
  if (!Types.ObjectId.isValid(sequenceId)) return opsFail('invalid', 'sequence id is not a valid ObjectId');

  const owned = await OutreachSequence.findOne(withBrand(brand, { _id: new Types.ObjectId(sequenceId) }))
    .select('_id')
    .lean();
  if (!owned) return opsFail('not_found', 'sequence not found in this brand');

  const result = await approveTouch(new Types.ObjectId(sequenceId), brand);
  if (!result.ok) return opsFail('conflict', `touch not approved: ${result.reason ?? 'unknown'}`);

  log.warn({ sequence_id: sequenceId, actor: actor.label }, 'Outreach touch approved + sent from ops console');
  return opsOk({ sequence_id: sequenceId, result: 'approved' });
}

/** IRREVERSIBLE — the lead stops receiving every remaining touch. */
export async function killSequence(
  brand: string,
  sequenceId: string,
  actor: OpsActor,
  note?: string,
): Promise<OpsResult<{ sequence_id: string; status: string }>> {
  if (!Types.ObjectId.isValid(sequenceId)) return opsFail('invalid', 'sequence id is not a valid ObjectId');

  const owned = await OutreachSequence.findOne(withBrand(brand, { _id: new Types.ObjectId(sequenceId) }))
    .select('_id')
    .lean();
  if (!owned) return opsFail('not_found', 'sequence not found in this brand');

  // NOTE the parameter order: rejectSequence(id, note, brand) — `note` is
  // SECOND, not the brand. Passing brand there would silently record the brand
  // slug as the rejection note and then default the brand, defeating the scope
  // check above.
  const result = await rejectSequence(new Types.ObjectId(sequenceId), note, brand);
  if (!result.ok) return opsFail('conflict', `sequence not killed: ${result.reason ?? 'unknown'}`);

  log.warn({ sequence_id: sequenceId, actor: actor.label }, 'Outreach sequence killed from ops console');
  return opsOk({ sequence_id: sequenceId, status: 'failed' });
}

/** Per-channel daily cap usage — what /outreach limits reports. */
export async function getChannelLimits(
  brand: string,
): Promise<OpsResult<{ channels: { channel: string; used: number | null; cap: number | null }[] }>> {
  const channels = ['email', 'whatsapp', 'instagram', 'sms', 'voice'];
  const usage = await Promise.all(channels.map((c) => channelUsage(brand, c).catch(() => null)));

  return opsOk({
    channels: channels.map((channel, i) => {
      const u = usage[i] as unknown as Record<string, unknown> | null;
      return {
        channel,
        used: (u?.['used'] as number | undefined) ?? null,
        cap: (u?.['cap'] as number | undefined) ?? null,
      };
    }),
  });
}

// ───────────────────────────────────────────────────────────────── digest

/**
 * Render the weekly digest on demand.
 *
 * Calls renderWeeklyDigest, NOT sendWeeklyDigest — the console displays it; it
 * does not push a Telegram message to the operator as a side effect of someone
 * opening a page.
 */
export async function getWeeklyDigest(brand: string): Promise<OpsResult<{ digest: string }>> {
  // Signature is (now, brand) — brand is the SECOND argument. Passing it first
  // would be read as the reference date and silently render the wrong week.
  const digest = await renderWeeklyDigest(new Date(), brand);
  return opsOk({ digest });
}
