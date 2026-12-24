/**
 * Hermetic-credential guard for the whole `test-*.mjs` chain.
 *
 * WHY THIS EXISTS — the `||=` stubbing convention was unsafe on a provisioned box.
 * Every test stubs its credentials with `process.env.X ||= 'stub'`, and
 * `tests/helpers/env-preamble.mjs` documented that as deliberate ("a REAL value from the
 * operator's `.env`/CI shell always wins"). That reasoning holds for the
 * CONNECTION vars (Mongo/Redis — a real URI just means the test persists
 * somewhere real and harmless) but is actively dangerous for OUTBOUND PROVIDER
 * credentials: `src/utils/env.ts` starts with `import 'dotenv/config'`, so on a
 * machine with a populated `.env` the real token is already in `process.env` by
 * the time the test's `||=` runs — the stub never applies and the adapter takes
 * its REAL send branch.
 *
 * Observed: `tests/unit/single-shadow-owner.test.mjs` runs `AGENT_ENV=staging
 * DRY_RUN=false` and asserts the WhatsApp adapter "attempts the real send path
 * (fails on missing token)". With a real `WHATSAPP_ACCESS_TOKEN` in `.env` that
 * became a live POST to graph.facebook.com — bypassing guardSend, the whitelist,
 * dry-run and the daily caps — which hung `npm run test:compliance` indefinitely.
 * Same latent exposure for Resend, Razorpay, Exotel/Vapi, Google Calendar and the
 * AI providers across the other `DRY_RUN=false` tests.
 *
 * THE FIX — hard-force (`=`, never `||=`) every outbound provider credential to
 * empty BEFORE `.env` is read. Preloaded via `NODE_OPTIONS=--require=<abs path>`
 * from the test:* npm scripts, it runs ahead of the test entry, so when
 * `dotenv/config` later evaluates it finds the key already present in
 * `process.env` and — being non-override by default (dotenv 16.x `main.js`:
 * `if (hasOwnProperty(processEnv, key)) return`) — leaves the empty value alone.
 *
 * WHY CommonJS, not ESM — NODE_OPTIONS is inherited by every child process a test
 * spawns, and `--import` (the ESM preload) is REJECTED by node when the child also
 * passes `--input-type=module`: "ERR_INPUT_TYPE_NOT_ALLOWED: --input-type can only
 * be used with string input". tests/unit/config-schema-validation.test.mjs spawns exactly such
 * a probe, so an ESM preload broke it. A `--require` CJS preload composes with
 * `--input-type=module` cleanly and sets env identically. `tests/helpers/env-guard.mjs` is a
 * thin ESM re-export of this file for the tests that `import` it directly.
 *
 * Empty (not a fake token) is deliberate: it makes the EXISTING `||=` lines in
 * ~250 test files finally do what they always claimed to. `'' || 'stub'` is
 * `'stub'`, so a test that wants a fake token still gets exactly the fake token
 * it asked for, and a test that never stubs one now correctly sees "no
 * credential" instead of silently borrowing yours.
 *
 * Connection/identity vars are deliberately NOT cleared here — `tests/helpers/env-preamble.mjs`
 * still owns those with `||=`, and its "real value wins" rationale remains correct
 * for them.
 */

/** Credentials that can cause a real outbound call to a third party. */
const OUTBOUND_PROVIDER_CREDENTIALS = [
  // Meta — WhatsApp Cloud API + Instagram Graph
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'IG_BRAND_ACCESS_TOKEN',
  'IG_FOUNDER_ACCESS_TOKEN',
  'IG_SPECIALIST_ACCESS_TOKEN',
  'INSTAGRAM_APP_SECRET',
  // Email
  'RESEND_API_KEY',
  // Payments
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  // Telephony + voice agent
  'VOICE_TELEPHONY_ACCOUNT_SID',
  'VOICE_TELEPHONY_API_KEY',
  'VOICE_TELEPHONY_API_SECRET',
  'VOICE_AGENT_API_KEY',
  // Discovery / enrichment scrapers
  'GOOGLE_PLACES_API_KEY',
  // Calendar (a real refresh token writes real events — and events.insert runs
  // with sendUpdates:'all', so Google emails a genuine invite to the attendee).
  // All THREE are cleared: isConfigured() requires the full triple, so any one
  // of them being empty keeps the adapter on its mock branch. Clearing only two
  // left the guard depending on which var the operator happened to have set.
  'GOOGLE_CALENDAR_CLIENT_ID',
  'GOOGLE_CALENDAR_CLIENT_SECRET',
  'GOOGLE_CALENDAR_REFRESH_TOKEN',
  // AI providers — belt-and-braces behind AI_PROVIDER_MODE=mock
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_AI_API_KEY',
  // Misc outbound
  'TTS_API_KEY',
  'PRODUCT_API_KEY',
  'PRODUCT_DOCS_GIT_TOKEN',
];

for (const key of OUTBOUND_PROVIDER_CREDENTIALS) {
  process.env[key] = '';
}

/**
 * Credentials that must stay NON-EMPTY (the zod EnvSchema requires them, and 14
 * root tests neither stub them nor import `tests/helpers/env-preamble.mjs`, so clearing them
 * to '' would fail env validation at import time) but must never be the REAL
 * value. Replaced with an obviously-fake constant instead of emptied.
 *
 * TELEGRAM_BOT_TOKEN is the live example. `DISABLE_TELEGRAM_SEND` below is the
 * usual short-circuit, but it is not sufficient on its own:
 * `tests/unit/voice-note-sequence-step.test.mjs` line ~99 deliberately `delete`s it to
 * exercise the real send path. With the operator's real token still in
 * `process.env` (its own `||= 'dummy'` stub never applying, for exactly the
 * reason this whole guard exists) that became a genuine Telegram API call from a
 * test run — which hung `npm run test:compliance` for 27+ minutes, the same
 * failure mode as the WhatsApp one. With a fake token the call fails fast on 401.
 */
const NEUTERED_CREDENTIALS = {
  TELEGRAM_BOT_TOKEN: 'test-dummy-bot-token',
  RAZORPAY_WEBHOOK_SECRET: 'test-dummy-razorpay-webhook-secret',
};

for (const [key, value] of Object.entries(NEUTERED_CREDENTIALS)) {
  process.env[key] = value;
}

// Belt-and-braces on top of the neutered token: the normal short-circuit so the
// vast majority of tests never even attempt a Telegram round-trip. A test that
// specifically wants the send path can still delete this — and now gets a fake
// token when it does, rather than the operator's real one.
process.env.DISABLE_TELEGRAM_SEND = '1';

module.exports = { OUTBOUND_PROVIDER_CREDENTIALS, NEUTERED_CREDENTIALS };
