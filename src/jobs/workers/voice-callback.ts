/**
 * Voice-callback worker — drains delayed callback re-attempt jobs
 * enqueued by scheduleVoiceCallback (src/outreach/voice-runner.ts) when a call
 * ends callback_requested/retry_later.
 *
 * A job's `delay_ms` already lands it inside the call-window; when it fires, the
 * re-dial goes back through placeCallForLead, which re-runs the FULL pre-dial
 * compliance gate (DND → window → suppression → per-lead cap) + guardSend +
 * daily-cap increment. So the worker itself adds no bespoke gating — it just
 * re-enters the one safe dial path. Mirrors the outreach worker's shape.
 */

import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';
import { placeCallForLead } from '../../outreach/voice-runner.js';
import { config } from '../../config/loader.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('worker:voice-callback');

export function startVoiceCallbackWorker(): Worker<JobPayloads['voice']> {
  const worker = new Worker<JobPayloads['voice']>(
    'voice',
    async (job: Job<JobPayloads['voice']>) => {
      if (job.data.kind === 'callback_reattempt') {
        const result = await placeCallForLead({
          lead_id: job.data.lead_id,
          account_id: job.data.account_id,
          ...(job.data.brand ? { brand: job.data.brand } : {}),
        });
        log.info(
          { lead_id: job.data.lead_id, ok: result.ok, reason: result.reason },
          'Voice callback re-attempt dialed',
        );
        return result;
      }
      return { ok: false, reason: `unknown_kind:${(job.data as { kind: string }).kind}` };
    },
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency: config().agent.concurrency.outbound_sends ?? 2,
    },
  );
  worker.on('failed', (job, err) => {
    log.error({ job_id: job?.id, kind: job?.data.kind, err: err.message }, 'Voice callback job failed');
  });
  log.info('Voice callback worker started');
  return worker;
}
