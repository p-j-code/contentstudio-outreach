/**
 * Test inbound webhook.
 *
 * POST /webhook/test-inbound — simulate an inbound message for end-to-end testing.
 *
 * Hard guard: refuses to run in AGENT_ENV=prod. Test webhook is for local/staging/beta only.
 *
 * outside local/staging (i.e. beta/canary — prod is already hard-
 * blocked above), this route is a live simulate-inbound endpoint reachable by
 * anyone who finds the URL — an easy way to inject fake leads/conversations into
 * a real deploy. src/index.ts only mounts this router in those envs when
 * TEST_INBOUND_SECRET is configured; the router ALSO checks it here (defense in
 * depth) via a constant-time `x-test-inbound-secret` header compare, mirroring
 * the timingSafeStrEqual pattern in webhooks/voice.ts.
 *
 * Example:
 *   curl -X POST http://localhost:4500/webhook/test-inbound \
 *     -H 'Content-Type: application/json' \
 *     -H 'x-test-inbound-secret: <TEST_INBOUND_SECRET>' \
 *     -d '{
 *       "from": "+910000010149",
 *       "body": "kitne ka hai bhai",
 *       "channel": "whatsapp"
 *     }'
 */

import { timingSafeEqual } from 'node:crypto';
import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import { enqueue } from '../jobs/queue.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('webhook:test-inbound');

/** Constant-time compare for a bare shared secret (header). Mirrors
 *  timingSafeStrEqual in webhooks/voice.ts. */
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

interface TestInboundPayload {
  from: string;
  body: string;
  channel?: 'whatsapp' | 'instagram' | 'email';
  account_id?: string;
}

export function testInboundRouter(): Router {
  const router = createRouter();

  router.post('/', async (req: Request, res: Response) => {
    // Hard guard — disabled in prod
    if (env().AGENT_ENV === 'prod') {
      log.warn('Test inbound webhook called in prod — refusing');
      res.status(403).json({ ok: false, error: 'test webhook disabled in prod' });
      return;
    }

    // outside local/staging, require a valid x-test-inbound-secret header.
    // Fail-closed — a missing TEST_INBOUND_SECRET here refuses every request
    // rather than falling open (index.ts should already keep the route
    // unmounted in that case; this is the defense-in-depth backstop).
    if (env().AGENT_ENV !== 'local' && env().AGENT_ENV !== 'staging') {
      const configured = env().TEST_INBOUND_SECRET;
      const header = req.header('x-test-inbound-secret') ?? '';
      if (!configured || !timingSafeStrEqual(header, configured)) {
        log.warn({ agentEnv: env().AGENT_ENV }, 'Test inbound webhook: missing/invalid x-test-inbound-secret — refusing');
        res.status(403).json({ ok: false, error: 'missing or invalid x-test-inbound-secret' });
        return;
      }
    }

    const payload = req.body as Partial<TestInboundPayload>;

    // Basic validation
    if (!payload.from || !payload.body) {
      res.status(400).json({
        ok: false,
        error: 'missing required fields: `from` and `body`',
        example: {
          from: '+910000010149',
          body: 'your message',
          channel: 'whatsapp',
        },
      });
      return;
    }

    const channel = payload.channel ?? 'whatsapp';
    if (!['whatsapp', 'instagram', 'email'].includes(channel)) {
      res.status(400).json({ ok: false, error: `invalid channel: ${channel}` });
      return;
    }

    log.info({ from: payload.from, channel, bodyPreview: payload.body.slice(0, 60) }, 'Test inbound received');

    try {
      const jobId = await enqueue('inbound-messages', {
        from: payload.from,
        body: payload.body,
        channel: channel as 'whatsapp' | 'instagram' | 'email',
        account_id: payload.account_id ?? 'test-account',
        raw: { source: 'test-webhook', received_via: 'curl' },
        received_at: new Date(),
      });

      res.json({
        ok: true,
        job_id: jobId,
        message: 'queued for orchestrator processing — watch logs and Telegram for approval card',
      });
    } catch (err) {
      log.error({ err: (err as Error).message }, 'Failed to enqueue test inbound');
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  return router;
}
