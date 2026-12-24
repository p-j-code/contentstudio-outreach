/**
 * content-posted worker — O4 (the attribution bridge) INGEST half.
 *
 * Consumes one job per `content-posted` webhook delivery (enqueued by the
 * router) and upserts ONE `ContentPost` per `posts[]` entry, idempotently
 * across retries.
 *
 * THE ONE-PLACE FIELD MAP: `mapEntryToContentPost()` below is the SINGLE
 * `posts[]`-entry → `ContentPost` mapping (PROVISIONAL on D3: the cross-repo
 * contract is not frozen). When D3 freezes, a field rename is a one-function edit
 * here and nowhere else; `ContentPost.raw` keeps the original entry so nothing is
 * lost.
 *
 * IDEMPOTENCY: the upsert key is the synthetic `{brand, content_id, platform}` —
 * both fields are present for platform AND manual sends, so the upsert needs no
 * null-handling branch. Re-processing the same payload updates the same row (no
 * dup). A manual-send (null `platform_post_id`) is excluded from the partial-unique
 * `{brand,platform,platform_post_id}` and so never collides with another null.
 * `brand` is carried in BOTH the filter and `$setOnInsert` so a non-Acme post
 * never silently inherits the schema-default thunk's brand.
 *
 * DATABASE OUTAGE: the route answers 200 as soon as Redis accepts the job, so
 * from then on this queue holds the only copy anything will act on. A Mongo outage
 * therefore PARKS the delivery (moveToDelayed + DelayedError, same as the pause path
 * in inbound-message.ts) until Mongo is back, instead of burning 3 attempts in ~45s.
 * On 2026-08-19/20 four deliveries (5 posts) were dropped into the failed set that way.
 *
 * Mirrors `outbound-send.ts` for the worker shell (start* factory using
 * bullmqConnection() + bullmqPrefix(), concurrency from config).
 */

import { Worker, DelayedError, type Job } from 'bullmq';
import type { HydratedDocument } from 'mongoose';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { ContentPost, type ContentPostDoc } from '../../db/models/content-post.js';
import { defaultBrand, isValidBrandSlug } from '../../config/brand.js';
import { config } from '../../config/loader.js';
import { createLogger } from '../../utils/logger.js';
import { sendToOperatorCritical } from '../../telegram/bot.js';

const log = createLogger('worker:content-posted');

/** Thrown when required contract data is absent. The worker lets it fail the
 * BullMQ job so the full delivery remains in the retained failed-job ledger. */
export class ContentPostDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentPostDataError';
  }
}

/**
 * Default concurrency. `content_posted` is not (yet) a key in the config
 * `concurrency` type; to avoid a config-type change this phase we fall back to
 * this constant and read an overlay-supplied value opportunistically (narrow cast
 * below). Wire a typed `concurrency.content_posted` key when the contract firms up.
 */
const CONTENT_POSTED_CONCURRENCY_DEFAULT = 2;

/** While Mongo is unreachable, parked deliveries re-check this often. */
const DB_RECHECK_MS = 30_000;

/** Driver/Mongoose errors meaning "the database could not be reached", as opposed to
 *  "the database rejected this data". Matched by name: Mongoose re-wraps some of the
 *  driver's classes, so instanceof would miss them. */
const DB_UNREACHABLE_ERRORS = new Set([
  'MongoServerSelectionError',
  'MongooseServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoPoolClearedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

export function isDatabaseUnreachable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    DB_UNREACHABLE_ERRORS.has(err.name) ||
    // Mongoose's own buffer timeout is a bare MongooseError with no code.
    (err.name === 'MongooseError' && err.message.includes('buffering timed out'))
  );
}

/**
 * One entry of a `content-posted` webhook delivery.
 *
 * Deliberately LOOSE: the authoritative shape is owned upstream and not frozen.
 * The named fields are the contract we currently expect; the index signature lets
 * forward-compat fields flow through (and into `raw`) without widening to `any`.
 * The single posts[]-entry → ContentPost field map lives in
 * `mapEntryToContentPost()` below — keep it there.
 */
export interface ContentPostedEntry {
  /** The social poster's per-piece content id — present for BOTH platform and manual sends.
   *  Anchors the synthetic idempotency key {brand,content_id,platform}. */
  content_id: string;
  /** 'instagram' | 'whatsapp' | 'email' | 'manual' (PROVISIONAL — bare string). */
  platform: string;
  /** Platform-native post id; absent/null for a manual-send. */
  platform_post_id?: string | null;
  platform_permalink?: string | null;
  account_key?: string | null;
  pillar?: string | null;
  format?: string | null;
  cta_token?: string | null;
  /** ISO string, epoch ms, or Date — coerced in the field map. */
  posted_at?: string | number | Date | null;
  /** Optional explicit brand on the entry; a valid slug wins over defaultBrand(). */
  brand?: string | null;
  /** Forward-compat fields preserved verbatim into ContentPost.raw. */
  [key: string]: unknown;
}

type ContentPostHydrated = HydratedDocument<ContentPostDoc>;

/** Narrow `unknown` → `string | undefined` without an `any` cast. */
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Coerce a PROVISIONAL `posted_at` (ISO string / epoch ms / Date) → Date. */
function coerceDate(value: unknown): Date | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  if (typeof value === 'string') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

/**
 * THE ONE PLACE the `content-posted` contract is mapped to `ContentPost` fields.
 * Returns the upsert key parts plus a ready `$set` doc
 * (undefined fields omitted; `platform_post_id` normalized to string|null so the
 * partial-unique cleanly excludes manual-send rows).
 */
function mapEntryToContentPost(entry: ContentPostedEntry): {
  brand: string;
  content_id: string;
  platform: string;
  set: Record<string, unknown>;
} {
  // brand: prefer an explicit valid slug on the entry; else the runtime default.
  const brand = isValidBrandSlug(entry.brand) ? entry.brand : defaultBrand();

  const content_id = asString(entry.content_id);
  const platform = asString(entry.platform);
  if (!content_id || !platform) {
    // The synthetic idempotency key requires both. Throw so BullMQ retries / DLQs
    // a malformed delivery rather than silently writing a keyless row.
    throw new ContentPostDataError(
      `content-posted entry missing required key field(s) (PROVISIONAL D3 contract): ` +
        `content_id=${JSON.stringify(entry.content_id)} platform=${JSON.stringify(entry.platform)}`,
    );
  }

  // Normalize to a NON-EMPTY string | null so the partial-unique ($type:'string')
  // EXCLUDES both manual-send (null) AND empty-id ('') rows. Without this an entry
  // with platform_post_id:'' is stored as '' (a string, index-eligible), so two
  // distinct posts that both send '' collide on the partial-unique. Never '' / undefined.
  const ppidRaw = asString(entry.platform_post_id);
  const platform_post_id = ppidRaw && ppidRaw.trim().length > 0 ? ppidRaw : null;

  const set: Record<string, unknown> = {
    platform_post_id,
    // Keep the original entry verbatim for a future D3 re-map.
    raw: entry,
  };
  const account_key = asString(entry.account_key);
  if (account_key !== undefined) set.account_key = account_key;
  const platform_permalink = asString(entry.platform_permalink);
  if (platform_permalink !== undefined) set.platform_permalink = platform_permalink;
  const pillar = asString(entry.pillar);
  if (pillar !== undefined) set.pillar = pillar;
  const format = asString(entry.format);
  if (format !== undefined) set.format = format;
  const cta_token = asString(entry.cta_token);
  if (cta_token !== undefined) set.cta_token = cta_token;
  const posted_at = coerceDate(entry.posted_at);
  if (posted_at !== undefined) set.posted_at = posted_at;

  return { brand, content_id, platform, set };
}

/**
 * Idempotent upsert of ONE posts[] entry. Exported so tests (and the attribution
 * matcher, later) can drive it without standing up BullMQ.
 */
export async function upsertContentPost(entry: ContentPostedEntry): Promise<ContentPostHydrated> {
  const { brand, content_id, platform, set } = mapEntryToContentPost(entry);
  const doc = await ContentPost.findOneAndUpdate(
    { brand, content_id, platform },
    {
      $set: set,
      // brand in $setOnInsert (not just the filter) so a freshly inserted row
      // takes THIS brand, never the schema-default thunk's.
      $setOnInsert: { brand, content_id, platform },
    },
    { upsert: true, returnDocument: 'after' },
  );
  // upsert:true + new:true always returns a doc; the cast quiets the nullable type.
  return doc as ContentPostHydrated;
}

/**
 * Process one `content-posted` delivery: upsert one ContentPost per posts[] entry.
 * Exported so the test drives the full per-payload path without BullMQ.
 */
export async function processContentPostedJob(
  payload: JobPayloads['content-posted'],
  _upsertFn: (entry: ContentPostedEntry) => Promise<ContentPostHydrated> = upsertContentPost,
): Promise<{ upserted: number; skipped: number; failed: number }> {
  const posts = Array.isArray(payload?.posts) ? payload.posts : [];
  if (posts.length === 0) {
    throw new ContentPostDataError(
      `content-posted delivery rejected: ${payload?.rejection_reason ?? 'posts_missing_or_empty'}`,
    );
  }
  let upserted = 0;
  let skipped = 0;
  let failed = 0;
  const dataErrors: string[] = [];

  for (const entry of posts) {
    try {
      await _upsertFn(entry);
      upserted += 1;
    } catch (err) {
      const e = err as Record<string, unknown>;

      // E11000: duplicate key — the upsert already landed on a prior attempt.
      // Safe to absorb; do NOT count as failed (no data lost).
      if (e['code'] === 11000 || (err instanceof Error && err.message.includes('E11000'))) {
        skipped += 1;
        log.warn(
          { content_id: entry?.content_id, platform: entry?.platform },
          'content-posted entry: E11000 duplicate — skipped (already persisted)',
        );
        continue;
      }

      // ValidationError (Mongoose schema reject) or ContentPostDataError (missing
      // required key fields): bad data — will fail on every retry, so absorb per-entry.
      if (
        err instanceof Error &&
        (err.name === 'ValidationError' || err.name === 'ContentPostDataError')
      ) {
        failed += 1;
        dataErrors.push(err.message);
        log.error(
          { err, content_id: entry?.content_id, platform: entry?.platform, entry },
          'content-posted entry: data/validation error — delivery will enter retained failed-job ledger',
        );
        continue;
      }

      // Anything else (Mongo timeout, connection error, unexpected driver error):
      // re-throw so BullMQ marks the job failed and retries.
      // The upsert is idempotent — already-succeeded entries are safe to re-run.
      throw err;
    }
  }

  if (failed > 0) {
    log.error(
      { delivered: posts.length, upserted, skipped, failed },
      'content-posted delivery rejected — preserving the full BullMQ job for operator recovery',
    );
    throw new ContentPostDataError(
      `content-posted delivery contained ${failed} invalid entr${failed === 1 ? 'y' : 'ies'}: ${dataErrors.join('; ')}`,
    );
  }

  log.info(
    { delivered: posts.length, upserted, skipped, failed },
    'content-posted delivery processed',
  );

  return { upserted, skipped, failed };
}

/** Brand whose operator hears about a delivery (first valid slug, else default). */
function deliveryBrand(payload: JobPayloads['content-posted'] | undefined): string {
  const brand = payload?.posts?.[0]?.brand;
  return isValidBrandSlug(brand) ? brand : defaultBrand();
}

/** True once the operator has been told about the CURRENT outage. Cleared by the next
 *  delivery that gets through, or if the alert itself could not be delivered. */
let outageAlerted = false;

function alertDatabaseOutageOnce(payload: JobPayloads['content-posted']): void {
  if (outageAlerted) return;
  outageAlerted = true;
  void sendToOperatorCritical(
    deliveryBrand(payload),
    `⚠️ *Database unreachable*\n\n` +
      `Published-content records from the poster are on hold. ` +
      `They will be saved automatically once the database is back.`,
  )
    .then((sent) => {
      if (!sent) outageAlerted = false;
    })
    .catch((err: unknown) => {
      outageAlerted = false;
      log.warn({ err }, 'content-posted outage alert failed — will retry on the next re-check');
    });
}

/**
 * The queue processor, exported for hermetic unit testing (driven with a fake job).
 */
export function makeContentPostedProcessor(
  processFn: (payload: JobPayloads['content-posted']) => ReturnType<typeof processContentPostedJob> =
    processContentPostedJob,
) {
  return async (job: Job<JobPayloads['content-posted']>, token?: string) => {
    log.info(
      {
        delivery_id: job.data?.delivery_id,
        posts: job.data?.posts?.length ?? 0,
        attempt: (job.attemptsMade ?? 0) + 1,
        max: job.opts?.attempts ?? 3,
      },
      'content-posted job started',
    );
    try {
      const result = await processFn(job.data);
      outageAlerted = false;
      return result;
    } catch (err) {
      if (!isDatabaseUnreachable(err)) throw err;
      log.warn(
        { jobId: job.id, delivery_id: job.data?.delivery_id, err: (err as Error).message },
        'Database unreachable — parking content-posted delivery until it is back',
      );
      alertDatabaseOutageOnce(job.data);
      // No retry attempt is consumed, however long the outage lasts.
      await job.moveToDelayed(Date.now() + DB_RECHECK_MS, token);
      throw new DelayedError();
    }
  };
}

/**
 * Final-attempt alert, mirroring alertInboundDlqOnFinalAttempt. The hourly
 * dlq_depth_check only runs outside AGENT_ENV=local and only at 3+ failures, so
 * without this a failed delivery is invisible in local mode.
 */
export async function alertContentPostedDlqOnFinalAttempt(
  job: Pick<Job<JobPayloads['content-posted']>, 'id' | 'data' | 'attemptsMade' | 'opts'> | undefined,
  err: Error,
): Promise<void> {
  if (!job) return;
  const finalAttempt = (job.attemptsMade ?? 0) >= (job.opts?.attempts ?? 3);
  log.error(
    { job_id: job.id, attemptsMade: job.attemptsMade, finalAttempt, err: err.message },
    finalAttempt
      ? 'content-posted job FAILED (final attempt) — DLQ + alert'
      : 'content-posted job failed (will retry; upsert is idempotent)',
  );
  if (!finalAttempt) return;

  const first = job.data?.posts?.[0];
  await sendToOperatorCritical(
    deliveryBrand(job.data),
    `🚨 *Published content NOT recorded (max retries — DLQ)*\n\n` +
      `Content: \`${first?.content_id ?? 'unknown'}\`\n` +
      `Posts: \`${job.data?.posts?.length ?? 0}\`\n` +
      `Error: \`${err.message.replace(/`/g, "'").slice(0, 200)}\`\n\n` +
      `Leads from this content cannot be traced back to it until the job is retried.`,
  );
}

export function startContentPostedWorker(): Worker<JobPayloads['content-posted']> {
  // `content_posted` isn't in the config concurrency type yet (avoid a config-type
  // change this phase — see report). Read an overlay value opportunistically; the
  // cast is local + narrow (the runtime object may carry the extra key).
  const concurrency =
    (config().agent.concurrency as { content_posted?: number }).content_posted ??
    CONTENT_POSTED_CONCURRENCY_DEFAULT;

  const worker = new Worker<JobPayloads['content-posted']>(
    'content-posted',
    makeContentPostedProcessor(),
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency,
    },
  );

  worker.on('completed', (job, result) => {
    log.debug({ job_id: job.id, result }, 'content-posted job completed');
  });

  worker.on('failed', (job, err) => {
    void alertContentPostedDlqOnFinalAttempt(job, err).catch((alertErr: unknown) =>
      log.warn({ err: alertErr }, 'content-posted DLQ alert failed'),
    );
  });

  log.info({ concurrency }, 'content-posted worker started');
  return worker;
}
