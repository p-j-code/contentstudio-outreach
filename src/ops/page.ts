/**
 * `GET /ops` — the ops console shell, plus its static ES modules.
 *
 * AUTH mirrors /dashboard exactly: a one-time `?token=` navigation exchanges the
 * dashboard token for an HttpOnly session cookie and redirects to a clean URL,
 * so the secret never sits in history, a referrer, or client JS. Every asset
 * request is behind the same gate — an unauthenticated visitor gets 401, not a
 * login-shaped page that leaks the app's structure.
 *
 * CSP. The dashboard's policy is `script-src 'unsafe-inline'`, which permits
 * inline scripts but NOT external files — it predates having any. This console
 * ships real modules, so it needs its own policy with `'self'`. The rest of the
 * dashboard's headers are reused unchanged. `'unsafe-inline'` is still required
 * here for exactly one thing: the `<script type="importmap">` block, which the
 * vendored preact hooks build needs to resolve its bare `preact` specifier.
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Router, Request, Response, NextFunction } from 'express';
import { Router as createRouter } from 'express';
import express from 'express';
import {
  exchangeDashboardQueryToken,
  requireDashboardToken,
  requireKnownDashboardBrand,
} from '../dashboard/api.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('ops:page');

/**
 * Resolve `public/ops` relative to the compiled file. At runtime this module
 * lives at `dist/ops/page.js`, so the repo root is two levels up; in a
 * ts-node/tsx dev run it is `src/ops/page.ts` and the same arithmetic holds.
 * Falls back to CWD so an unusual working directory degrades to a clear 404
 * rather than serving nothing with no explanation.
 */
export function resolveOpsAssetDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, '../../public/ops'), resolve(process.cwd(), 'public/ops')];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'app.js'))) return candidate;
  }
  return candidates[0] as string;
}

function setOpsSecurityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // 'self' for the ES modules; 'unsafe-inline' only for the importmap block.
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "img-src 'self' data:",
      // Inbound email HTML renders in a sandboxed iframe with a null origin;
      // `frame-src 'self'` covers the srcdoc document it creates.
      "frame-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
  );
  next();
}

const SHELL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Acme Ops Console</title>
<link rel="stylesheet" href="/ops/styles.css">
<script type="importmap">
{"imports":{"preact":"/ops/vendor/preact.mjs"}}
</script>
</head>
<body>
<div id="root"><div style="padding:40px;text-align:center;color:#888">Loading console…</div></div>
<script type="module" src="/ops/app.js"></script>
</body>
</html>`;

export function createOpsPageRouter(): Router {
  const router = createRouter();
  const assetDir = resolveOpsAssetDir();

  if (!existsSync(join(assetDir, 'app.js'))) {
    log.error({ assetDir }, 'Ops console assets not found — /ops will 404. Is public/ deployed?');
  }

  router.use(setOpsSecurityHeaders);

  // The token exchange must run before the auth gate: it is what MINTS the
  // session the gate then accepts.
  router.get('/', (req: Request, res: Response, next: NextFunction) => {
    // Return to /ops, not the dashboard's default — otherwise the one-time
    // `?token=` bootstrap authenticates the operator and then lands them on
    // the analytics page.
    if (exchangeDashboardQueryToken(req, res, '/ops')) return;
    next();
  });

  router.use(requireDashboardToken);
  router.use(requireKnownDashboardBrand);

  router.get('/', (_req: Request, res: Response) => {
    res.type('html').send(SHELL_HTML);
  });

  // Static modules, served only to an authenticated operator. `index:false`
  // and `dotfiles:'deny'` keep this to exactly the files we shipped; express's
  // static handler already rejects path traversal.
  router.use(
    express.static(assetDir, {
      index: false,
      dotfiles: 'deny',
      etag: true,
      maxAge: 0,
      setHeaders: (res) => {
        // These are versioned by deploy, not by filename, so they must not be
        // cached across a release or an operator would run stale JS against a
        // new API.
        res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  return router;
}
