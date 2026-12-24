/**
 * Outbound send worker.
 *
 * Consumes jobs from the `outbound-sends` queue. Each job represents an approved
 * draft that needs to actually go out. The worker:
 *   1. Loads draft + lead + account from Mongo
 *   2. Runs guards (dry-run / whitelist / shadow_mode)
 *   3. Increments account daily counter (cap + warmup enforcement)
 *   4. Dispatches via channel adapter (WhatsApp/Email/Instagram/Voice/SMS — see registry.ts)
 *   5. Marks Message sent_at + sent status
 *
 * Failure handling:
 *   - Non-retryable failures (whitelist_block, no_recipient, daily_cap_reached, etc.)
 *     return result silently — worker considers the job "complete with logged failure".
 *   - Retryable failures throw → BullMQ retries with exponential backoff (3 attempts).
 *   - After final attempt fails, draft is marked `dispatch_failed` and a loud
 *     Telegram alert fires.
 *
 * Concurrency from config: agent.yaml > concurrency.outbound_sends (default 3).
 */

import { Worker, type Job } from 'bullmq';
import { Types } from 'mongoose';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { executeDispatch, isNonRetryable } from '../../conversation/orchestrator.js';
import { Message } from '../../db/models/message.js';
import { config } from '../../config/loader.js';
import { withBrand } from '../../db/brand-scope.js';
import { sendToOperatorCritical } from '../../telegram/bot.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('worker:outbound');

export function startOutboundWorker(): Worker<JobPayloads['outbound-sends']> {
  const concurrency = config().agent.concurrency.outbound_sends ?? 3;

  const worker = new Worker<JobPayloads['outbound-sends']>(
    'outbound-sends',
    async (job: Job<JobPayloads['outbound-sends']>) => {
      const { draft_id, brand } = job.data;
      if (typeof draft_id !== 'string' || !Types.ObjectId.isValid(draft_id)) {
        throw new Error('invalid_outbound_payload:draft_id');
      }
      if (typeof brand !== 'string' || brand.trim() === '') {
        throw new Error('invalid_outbound_payload:brand');
      }
      log.info(
        { draft_id, attempt: (job.attemptsMade ?? 0) + 1, max: job.opts.attempts ?? 3 },
        'Outbound dispatch started',
      );

      const result = await executeDispatch(draft_id, brand);

      if (result.ok) {
        log.info(
          { draft_id, provider_message_id: result.provider_message_id },
          'Outbound dispatch succeeded',
        );
        return result;
      }

      // Non-retryable failures: log + return (worker treats job as complete)
      if (isNonRetryable(result.reason)) {
        log.warn({ draft_id, reason: result.reason }, 'Outbound dispatch failed (non-retryable)');
        return result;
      }

      // Retryable: throw so BullMQ retries with backoff
      throw new Error(`outbound_dispatch_retryable: ${result.reason ?? 'unknown'}`);
    },
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency,
    },
  );

  worker.on('completed', (job, result) => {
    log.debug({ job_id: job.id, draft_id: job.data.draft_id, result }, 'Outbound job completed');
  });

  worker.on('failed', async (job, err) => {
    if (!job) return;
    const finalAttempt = (job.attemptsMade ?? 0) >= (job.opts.attempts ?? 3);
    log.error(
      {
        job_id: job.id,
        draft_id: job.data.draft_id,
        attempt: job.attemptsMade,
        finalAttempt,
        err: err.message,
      },
      finalAttempt ? 'Outbound job FAILED (final attempt)' : 'Outbound job failed (will retry)',
    );

    if (finalAttempt) {
      await markDispatchFailed(job.data.draft_id, job.data.brand, err.message);
    }
  });

  log.info({ concurrency }, 'Outbound worker started');
  return worker;
}

/**
 * Final-attempt failure handler — mark Message + Telegram alert.
 */
async function markDispatchFailed(
  draft_id: string,
  brand: string,
  errorMessage: string,
): Promise<void> {
  try {
    const draft = await Message.findOne(withBrand(brand, { _id: draft_id })).select('brand').lean();
    if (!draft) return;
    const updated = await Message.updateOne(
      withBrand(brand, {
        _id: draft._id,
        'approval.status': { $in: ['approved', 'queued', 'sending'] },
      }),
      {
        $set: {
          'approval.status': 'dispatch_failed',
          'approval.approver_action_at': new Date(),
        },
      },
    );
    if (updated.modifiedCount !== 1) {
      log.info({ draft_id }, 'Final failure did not own a dispatchable status; terminal update skipped');
      return;
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, 'Failed to mark draft as dispatch_failed');
  }

  // Critical: without this alert a dispatch_failed draft is invisible until the
  // operator happens to run /draft pending.
  await sendToOperatorCritical(
    brand,
    `🚨 *Outbound dispatch failed (max retries)*\n\n` +
      `Draft: \`${draft_id}\`\n` +
      `Error: \`${errorMessage.slice(0, 200)}\`\n\n` +
      `Marked \`dispatch_failed\`. Investigate via /draft \`${draft_id}\` (when implemented) or Mongo.`,
  );
}
