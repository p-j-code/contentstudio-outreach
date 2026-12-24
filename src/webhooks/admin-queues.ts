/**
 * Admin queue stats router — GET /admin/queues.
 *
 * The social poster's Telegram hub-bot polls this as its only control surface into the agent
 * besides GET /health (docs/integration.md). Mounted by
 * src/index.ts outside AGENT_ENV=prod (never mounted there).
 *
 * canary is a real-leads env reachable over the network, unlike
 * local/staging/beta (which stay open, unchanged) — so canary requires an
 * exact `x-contentstudio-admin-token` header match against ADMIN_QUEUES_SECRET,
 * mirroring the timingSafeStrEqual + fail-closed pattern in
 * webhooks/test-inbound.ts (TEST_INBOUND_SECRET). An unset secret in canary
 * refuses every request rather than falling open.
 */

import { timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { queueStats } from '../jobs/queue.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('webhook:admin-queues');

/** Constant-time compare for a bare shared secret (header). Mirrors
 *  timingSafeStrEqual in webhooks/test-inbound.ts / webhooks/voice.ts. */
function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

export function adminQueuesRouter(): Router {
  const router = createRouter();

  router.get('/', async (req: Request, res: Response) => {
    if (env().AGENT_ENV === 'canary') {
      const configured = env().ADMIN_QUEUES_SECRET;
      const header = req.header('x-contentstudio-admin-token') ?? '';
      if (!configured || !timingSafeStrEqual(header, configured)) {
        log.warn('Admin queue stats: missing/invalid x-contentstudio-admin-token — refusing (canary)');
        res.status(401).json({ ok: false, error: 'missing or invalid x-contentstudio-admin-token' });
        return;
      }
    }

    const stats = await queueStats();
    res.json(stats);
  });

  return router;
}
