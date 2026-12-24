import mongoose from 'mongoose';
import { bullmqConnection } from '../jobs/connection.js';
import { workerRuntimeStatus, type WorkerRuntimeStatus } from '../jobs/workers/index.js';

export interface RuntimeCheck {
  ok: boolean;
  status: string;
  required?: boolean;
}

export interface RuntimeReadiness {
  ok: boolean;
  status: 'ready' | 'not_ready' | 'shutting_down';
  ts: string;
  checks: {
    runtime: RuntimeCheck;
    mongo: RuntimeCheck;
    redis: RuntimeCheck;
    workers: RuntimeCheck & { active: number; expected: number; running: number };
  };
}

interface RuntimeState {
  ready: boolean;
  shuttingDown: boolean;
}

export interface RuntimeReadinessDeps {
  now: () => Date;
  runtimeState: () => RuntimeState;
  mongoState: () => number;
  mongoPing: () => Promise<void>;
  queueRequired: () => boolean;
  redisState: () => string;
  redisPing: () => Promise<void>;
  workers: () => WorkerRuntimeStatus;
  timeoutMs: number;
}

let runtimeReady = false;
let runtimeShuttingDown = false;

/** Mark the point at which boot has completed and the HTTP listener is active. */
export function setRuntimeReady(ready: boolean): void {
  runtimeReady = ready;
  if (ready) runtimeShuttingDown = false;
}

/** Readiness must flip false before shutdown starts accepting no new work. */
export function beginRuntimeShutdown(): void {
  runtimeReady = false;
  runtimeShuttingDown = true;
}

function mongoStateName(state: number): string {
  switch (state) {
    case 0: return 'disconnected';
    case 1: return 'connected';
    case 2: return 'connecting';
    case 3: return 'disconnecting';
    default: return 'unknown';
  }
}

async function withTimeout(operation: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('probe_timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const defaultDeps: RuntimeReadinessDeps = {
  now: () => new Date(),
  runtimeState: () => ({ ready: runtimeReady, shuttingDown: runtimeShuttingDown }),
  mongoState: () => mongoose.connection.readyState,
  mongoPing: async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('mongo_not_connected');
    await db.admin().command({ ping: 1 });
  },
  queueRequired: () => process.env.DISABLE_QUEUE !== '1',
  redisState: () => bullmqConnection().status,
  redisPing: async () => {
    const response = await bullmqConnection().ping();
    if (response !== 'PONG') throw new Error('redis_ping_failed');
  },
  workers: workerRuntimeStatus,
  timeoutMs: 1_500,
};

/**
 * Testable readiness evaluation. The response intentionally contains only
 * coarse component state; connection strings, hosts, credentials, and probe
 * errors never cross the HTTP boundary.
 */
export async function evaluateRuntimeReadiness(
  overrides: Partial<RuntimeReadinessDeps> = {},
): Promise<RuntimeReadiness> {
  const deps = { ...defaultDeps, ...overrides };
  const state = deps.runtimeState();
  const mongoState = deps.mongoState();
  const queueRequired = deps.queueRequired();
  const workerState = deps.workers();

  let mongoOk = false;
  if (mongoState === 1) {
    try {
      await withTimeout(deps.mongoPing(), deps.timeoutMs);
      mongoOk = true;
    } catch {
      mongoOk = false;
    }
  }

  let redisOk = !queueRequired;
  let redisStatus = 'disabled';
  if (queueRequired) {
    try {
      redisStatus = deps.redisState();
    } catch {
      redisStatus = 'unavailable';
    }
  }
  if (queueRequired && redisStatus === 'ready') {
    try {
      await withTimeout(deps.redisPing(), deps.timeoutMs);
      redisOk = true;
    } catch {
      redisOk = false;
      redisStatus = 'unresponsive';
    }
  }

  const runtimeOk = state.ready && !state.shuttingDown;
  const workersOk = workerState.ok;
  const ok = runtimeOk && mongoOk && redisOk && workersOk;
  const status = state.shuttingDown ? 'shutting_down' : ok ? 'ready' : 'not_ready';

  return {
    ok,
    status,
    ts: deps.now().toISOString(),
    checks: {
      runtime: { ok: runtimeOk, status: state.shuttingDown ? 'shutting_down' : state.ready ? 'ready' : 'starting' },
      mongo: { ok: mongoOk, status: mongoOk ? 'connected' : mongoStateName(mongoState) },
      redis: { ok: redisOk, status: redisStatus, required: queueRequired },
      workers: {
        ok: workersOk,
        status: workerState.required
          ? workerState.startup_completed && workersOk ? 'running' : 'not_running'
          : 'disabled',
        required: workerState.required,
        active: workerState.active,
        expected: workerState.expected,
        running: workerState.running,
      },
    },
  };
}
