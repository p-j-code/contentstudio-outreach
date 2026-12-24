/**
 * Preload bootstrap for `npm run eval`.
 *
 * `node --import tests/helpers/eval-env-bootstrap.mjs dist/scripts/eval.js` runs this BEFORE
 * the eval entry (and therefore before any dist module calls env(), which
 * process.exit(1)s on a missing required var). It:
 *
 *   1. Loads a real `.env` if present (dotenv/config) — real values always win.
 *   2. Fills ONLY still-missing required vars with harmless placeholders, so the
 *      eval runs end-to-end in a bare environment with no `.env` and no API key
 *      (Mongo persistence then degrades gracefully — the report still prints).
 *   3. HARD-forces mock + local so the eval is deterministic regardless of what a
 *      real `.env` sets (AI_PROVIDER_MODE=mock is the whole point of an offline eval).
 *
 * `||=` (not `=`) for the connection vars so a provisioned box keeps its real
 * MONGODB_URI/REDIS_URL and actually persists the EvalRun; a bare box uses the
 * localhost placeholder and warns on the failed connect. Mirrors tests/helpers/env-preamble.mjs
 * (the test-side equivalent) but preserves real values for the persistence path.
 */
import 'dotenv/config';

process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/acme_eval';
process.env.MONGODB_DB_NAME ||= 'contentstudio_outreach';
process.env.REDIS_URL ||= 'redis://127.0.0.1:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'eval-placeholder';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '';

// Deterministic offline eval — never a real provider, never a non-local overlay.
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DRY_RUN ||= 'true';
