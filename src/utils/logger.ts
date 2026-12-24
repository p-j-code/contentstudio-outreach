import pino, { type Logger } from 'pino';
import { env } from './env.js';

/**
 * One shared root pino instance; `createLogger(name)` returns a child.
 *
 * WHY: a fresh `pino()` per module each registers its own process 'exit'
 * listener (via pino's on-exit-leak-free/SonicBoom flush) AND, in development,
 * its own pino-pretty transport worker thread. With 30+ modules that tripped
 * Node's 10-listener warning (`MaxListenersExceededWarning: 11 exit listeners`)
 * and spun up a worker per module. Child loggers share the root's destination,
 * so there is exactly ONE exit listener and ONE transport for the whole process.
 * Per-module tagging is preserved via the `name` binding (pino-pretty renders it
 * as `(name)`).
 */
let root: Logger | null = null;

function getRoot(): Logger {
  if (root) return root;
  const e = env();
  root = pino({
    level: e.LOG_LEVEL,
    base: { service: 'outreach-agent' },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...(e.NODE_ENV === 'development'
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss.l' },
          },
        }
      : {}),
  });
  return root;
}

export function createLogger(name: string): Logger {
  return getRoot().child({ name });
}

export const log = createLogger('main');
