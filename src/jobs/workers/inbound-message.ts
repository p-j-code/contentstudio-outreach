/**
 * Worker for the `inbound-messages` queue.
 *
 * Webhook endpoints (WhatsApp / IG / Email) enqueue raw InboundMessage payloads.
 * This worker pulls them off the queue and runs the conversation orchestrator.
 *
 * Concurrency default: 5 (config/agent.yaml > concurrency.inbound_messages)
 */

import { Worker, DelayedError, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { handleInbound } from '../../conversation/orchestrator.js';
import { isPaused } from '../../telegram/commands/pause.js';
import { createLogger } from '../../utils/logger.js';
import { config } from '../../config/loader.js';
import { brandForAccount } from '../../config/registry.js';
import { sendToOperatorCritical } from '../../telegram/bot.js';

const log = createLogger('worker:inbound');

/** While the kill switch is on, parked inbound jobs re-check this often. */
const PAUSE_RECHECK_MS = 60_000;

/**
 * The queue processor, exported for hermetic unit testing (the paused path is
 * driven with a fake job + the halt-flag test seam — no Redis needed).
 */
export function makeInboundProcessor() {
  return async (job: Job<JobPayloads['inbound-messages']>, token?: string) => {
    // Kill switch: PARK the job instead of consuming it. Returning a value here
    // would COMPLETE the job — the customer's message would be gone forever
    // (the webhook's Redis SETNX dedup even blocks the provider's redelivery).
    // moveToDelayed keeps it queued; it re-checks every PAUSE_RECHECK_MS until
    // /resume lifts the halt. DelayedError tells BullMQ the job was moved, not
    // failed — no retry attempt is consumed however long the pause lasts.
    if (await isPaused()) {
      log.warn({ jobId: job.id }, 'Kill switch active — parking inbound until /resume');
      await job.moveToDelayed(Date.now() + PAUSE_RECHECK_MS, token);
      throw new DelayedError();
    }

    try {
      const result = await handleInbound(job.data);
      if (result.status === 'busy') {
        // A previous worker died after taking the durable Message lease. Delay
        // this SAME job until that lease can be reclaimed; completing here would
        // recreate the original silent-loss bug, while throwing a normal error
        // would burn retry attempts merely waiting for a lease timeout.
        await job.moveToDelayed(
          Date.now() + Math.max(1_000, result.retry_after_ms),
          token,
        );
        throw new DelayedError();
      }
      return { ok: true, status: result.status };
    } catch (err) {
      if (err instanceof DelayedError) throw err;
      log.error({ err, jobId: job.id, from: job.data.from }, 'Inbound processing failed');
      throw err; // re-throw so BullMQ retries per defaultJobOptions
    }
  };
}

/**
 * Final-attempt DLQ handler. When inbound processing exhausts every BullMQ
 * retry the customer's message is about to be lost SILENTLY — the exact
 * fail-closed case the brief demands we "alert loudly and park" instead of drop.
 * Raise a retried, high-priority operator alert via sendToOperatorCritical so a
 * human can reply manually. Fires only on the final attempt (earlier failures
 * still retry). Exported for hermetic unit testing with a fake job (no Redis).
 */
export async function alertInboundDlqOnFinalAttempt(
  job: Pick<Job<JobPayloads['inbound-messages']>, 'id' | 'data' | 'attemptsMade' | 'opts'> | undefined,
  err: Error,
): Promise<void> {
  if (!job) return;
  // BullMQ increments attemptsMade AFTER each failed run, so on the last run it
  // equals opts.attempts (defaultJobOptions sets attempts:3 for this queue).
  const finalAttempt = (job.attemptsMade ?? 0) >= (job.opts?.attempts ?? 3);
  log.error(
    { jobId: job.id, attemptsMade: job.attemptsMade, finalAttempt, err: err.message },
    finalAttempt ? 'Inbound job FAILED (final attempt) — DLQ + alert' : 'Inbound job failed (will retry)',
  );
  if (!finalAttempt) return;

  // Resolve the receiving brand so the alert routes to that brand's operator
  // (mirrors handleInbound's brandForAccount(receiving_id)); defaultBrand() when
  // absent keeps the single-brand path identical.
  const brand = brandForAccount(job.data?.receiving_id ?? '');
  await sendToOperatorCritical(
    brand,
    `🚨 *Inbound processing FAILED (max retries — DLQ)*\n\n` +
      `From: \`${job.data?.from ?? 'unknown'}\`\n` +
      `Channel: \`${job.data?.channel ?? 'unknown'}\`\n` +
      `Provider msg id: \`${job.data?.provider_message_id ?? 'none'}\`\n` +
      `Error: \`${err.message.slice(0, 200)}\`\n\n` +
      `The customer's inbound was NOT processed. Reply to them manually.`,
  );
}

export function startInboundWorker(): Worker {
  const concurrency = config().agent.concurrency.inbound_messages;

  const worker = new Worker<JobPayloads['inbound-messages']>(
    'inbound-messages',
    makeInboundProcessor(),
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency,
    }
  );

  worker.on('completed', (job) => {
    log.debug({ jobId: job.id }, 'Inbound job completed');
  });

  worker.on('failed', (job, err) => {
    // on the final attempt this raises a loud, retried operator alert
    // (fail-closed) instead of the old silent TODO — total inbound loss is no
    // longer invisible. Fire-and-forget with a catch so an alert-send hiccup
    // can't throw inside the event handler.
    void alertInboundDlqOnFinalAttempt(job, err).catch((alertErr) =>
      log.error({ err: (alertErr as Error).message, jobId: job?.id }, 'Inbound DLQ alert failed to send'),
    );
  });

  log.info({ concurrency }, 'Inbound worker started');
  return worker;
}
