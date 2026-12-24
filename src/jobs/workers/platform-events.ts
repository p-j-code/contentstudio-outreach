/**
 * Platform-events worker.
 *
 * Consumes the `platform-events` queue — one job per Meta account-level webhook
 * change that the WhatsApp webhook handler fanned out (it returns HTTP 200
 * immediately and never blocks on this). Each job:
 *   1. Parses the { field, value } via event-router (pure).
 *   2. Dedupes by the parsed event key (events can be redelivered for 7 days).
 *   3. Applies the upsert to platform_state + fires the divergence alert.
 *
 * Idempotency: dedupe key written to Redis AFTER a successful apply (24h TTL).
 * A failed apply leaves the key absent, so BullMQ can retry and the event is
 * not permanently lost. Fail-open: if Redis errors on check we still process
 * (a duplicate alert is cheaper than a dropped event).
 *
 * Concurrency 1 — keeps last-write-wins ordering simple; volume is tiny
 * (account events are rare relative to messages).
 */

import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { env } from '../../utils/env.js';
import { createLogger } from '../../utils/logger.js';
import { parsePlatformEvent } from '../../platform-monitor/event-router.js';
import { applyPhoneNumber, applyTemplate, applyWaba } from '../../platform-monitor/apply.js';
import { sendPlatformAlert } from '../../platform-monitor/alerts.js';

const log = createLogger('worker:platform-events');

const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

/** Read-only dedupe check. Returns true if this event has already been applied. */
async function checkDedupe(dedupe: string): Promise<boolean> {
  try {
    const redis = bullmqConnection();
    const key = `${env().REDIS_KEY_PREFIX}platform_evt:${dedupe}`;
    const existing = await redis.get(key);
    return existing !== null;
  } catch (err) {
    log.warn({ dedupe, err: (err as Error).message }, 'dedupe check failed — processing anyway');
    return false; // fail open: an extra apply is safer than a silent drop
  }
}

/**
 * Mark an event as successfully applied. Called AFTER the apply succeeds so a
 * failed apply can be retried (the key is not set prematurely).
 * Fail-open: if Redis is down the apply already happened (idempotent upserts)
 * and a retry would re-apply harmlessly.
 */
async function setDedupe(dedupe: string): Promise<void> {
  try {
    const redis = bullmqConnection();
    const key = `${env().REDIS_KEY_PREFIX}platform_evt:${dedupe}`;
    await redis.set(key, '1', 'PX', DEDUPE_TTL_MS);
  } catch (err) {
    log.warn(
      { dedupe, err: (err as Error).message },
      'dedupe set failed — event applied but not marked; retry will re-apply (safe)',
    );
  }
}

async function processJob(job: Job<JobPayloads['platform-events']>): Promise<unknown> {
  const { field, value } = job.data;
  const parsed = parsePlatformEvent(field, value, {
    phoneNumberIdHint: job.data.phone_number_id_hint,
    wabaIdHint: job.data.waba_id_hint,
    entryTime: job.data.entry_time,
  });

  if (parsed.kind === 'ignored') {
    log.debug({ field }, 'Platform event ignored (no mapping)');
    return { ok: true, ignored: field };
  }

  // Check-before-apply: bail out if this event was already successfully applied.
  // The key is only SET after a successful apply, so a failed apply leaves the
  // key absent and the job retryable.
  if (await checkDedupe(parsed.dedupe)) {
    log.debug({ dedupe: parsed.dedupe }, 'Duplicate platform event — skipping');
    return { ok: true, deduped: true };
  }

  switch (parsed.kind) {
    case 'template': {
      const alerted = await applyTemplate(parsed.upsert, parsed.stateUpdatedAt, 'webhook');
      await setDedupe(parsed.dedupe);
      return { ok: true, kind: 'template', alerted };
    }
    case 'phone_number': {
      const alerted = await applyPhoneNumber(parsed.upsert, parsed.stateUpdatedAt, 'webhook');
      await setDedupe(parsed.dedupe);
      return { ok: true, kind: 'phone_number', alerted };
    }
    case 'waba': {
      const alerted = await applyWaba(parsed.upsert, parsed.stateUpdatedAt, 'webhook');
      await setDedupe(parsed.dedupe);
      return { ok: true, kind: 'waba', alerted };
    }
    case 'capability': {
      const { max_phone_numbers, max_daily_conversation_per_phone } = parsed.info;
      await sendPlatformAlert(
        'info',
        `Business capability updated: max numbers ${max_phone_numbers ?? '—'}, max daily conv/number ${max_daily_conversation_per_phone ?? '—'}.`,
      );
      await setDedupe(parsed.dedupe);
      return { ok: true, kind: 'capability' };
    }
    default: {
      // TypeScript exhaustiveness guard: if a new `kind` is added to
      // ParsedPlatformEvent without a matching case above, `parsed` will have
      // type `never` here and tsc will fail at compile time, forcing the dev to
      // add a handler. At runtime we throw so BullMQ retries / dead-letters the
      // job (visible) instead of silently dropping it (invisible + unrecoverable).
      // The dedupe key has NOT been set, so a retry after the worker is updated
      // will apply the event correctly.
      const unhandled: never = parsed;
      throw new Error(
        `Unhandled platform event kind: ${(unhandled as unknown as { kind: string }).kind}`,
      );
    }
  }
}

// Exported for testing only — allows tests to invoke the processor directly
// without spinning up a real BullMQ worker or Redis connection.
export { processJob as _processJobForTest };

export function startPlatformEventsWorker(): Worker<JobPayloads['platform-events']> {
  const worker = new Worker<JobPayloads['platform-events']>(
    'platform-events',
    processJob,
    { connection: bullmqConnection(), prefix: bullmqPrefix(), concurrency: 1 },
  );

  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, field: job?.data.field, err: err.message }, 'Platform event job failed');
  });
  log.info('Platform-events worker started');
  return worker;
}
