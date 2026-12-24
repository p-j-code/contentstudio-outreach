/**
 * Worker registry — starts all BullMQ workers on agent boot.
 *
 * Add new workers here as you implement them.
 * Each worker module exports `start{Name}Worker(): Worker`.
 */

import type { Worker } from 'bullmq';
import { startInboundWorker } from './inbound-message.js';
import { createEmbeddingWorker } from './embedding.js';
import { startBackupWorker } from './backup.js';
import { startOutboundWorker } from './outbound-send.js';
import { startEnrichmentWorker } from './enrichment.js';
import { startDiscoveryWorker } from './discovery.js';
import { startAnalyticsWorker } from './analytics.js';
import { startMaintenanceWorker } from './maintenance.js';
import { startOutreachWorker } from './outreach.js';
import { startPlatformEventsWorker } from './platform-events.js';
import { startContentPostedWorker } from './content-posted.js';
import { startVoiceCallbackWorker } from './voice-callback.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('workers');

const activeWorkers: Worker[] = [];
const EXPECTED_WORKER_COUNT = 12;
let startupCompleted = false;

export interface WorkerRuntimeStatus {
  required: boolean;
  startup_completed: boolean;
  active: number;
  expected: number;
  running: number;
  ok: boolean;
}

/** Read-only worker state for readiness probes. Never exposes Redis details. */
export function workerRuntimeStatus(): WorkerRuntimeStatus {
  const required = process.env.DISABLE_QUEUE !== '1';
  const running = activeWorkers.filter((worker) => worker.isRunning()).length;
  return {
    required,
    startup_completed: startupCompleted,
    active: activeWorkers.length,
    expected: required ? EXPECTED_WORKER_COUNT : 0,
    running,
    ok: !required || (startupCompleted && activeWorkers.length === EXPECTED_WORKER_COUNT && running === EXPECTED_WORKER_COUNT),
  };
}

/**
 * `DISABLE_QUEUE=1` mirrors the exact short-circuit `enqueue()` already honors
 * (src/jobs/queue.ts) — a smoke-test/validator boot with no real Redis sets it
 * to skip queue infra entirely. Without this check here, `enqueue()` alone
 * skipping Redis was not enough: every worker below still opened a live
 * BullMQ/Redis connection via `bullmqConnection()`, which retries forever
 * (ioredis default backoff) against an unreachable host. NEVER set this in
 * production — no workers running means no jobs ever process.
 */
export function startAllWorkers(): void {
  if (process.env.DISABLE_QUEUE === '1') {
    startupCompleted = true;
    log.warn('DISABLE_QUEUE=1 — skipping worker startup, no BullMQ/Redis connections opened');
    return;
  }
  log.info('Starting workers');
  activeWorkers.push(startInboundWorker());
  activeWorkers.push(createEmbeddingWorker());
  activeWorkers.push(startBackupWorker());
  activeWorkers.push(startOutboundWorker());
  activeWorkers.push(startEnrichmentWorker());
  activeWorkers.push(startDiscoveryWorker());
  activeWorkers.push(startAnalyticsWorker());
  activeWorkers.push(startMaintenanceWorker());
  activeWorkers.push(startOutreachWorker());
  activeWorkers.push(startPlatformEventsWorker());
  activeWorkers.push(startContentPostedWorker());
  activeWorkers.push(startVoiceCallbackWorker());
  startupCompleted = true;

  // TODO: implement and register:
  //   activeWorkers.push(startTelegramWorker());      // telegram queue
  //   activeWorkers.push(startDocsEventsWorker());    // docs-events queue

  log.info({ count: activeWorkers.length }, 'All workers running');
}

export async function stopAllWorkers(): Promise<void> {
  log.info('Stopping workers');
  await Promise.all(activeWorkers.map((w) => w.close()));
  activeWorkers.length = 0;
  startupCompleted = false;
}
