/**
 * O5-1: brand-tagged ops surfaces (Telegram).
 *
 * Proves (hermetically, no Mongo needed) the three load-bearing pieces of:
 *
 *   1. The approval card renders its brand via the ONE `brandTag` helper —
 *      NON-VACUOUS: a `globex` card contains `globex` and NOT `acme`, and vice
 *      versa. If the brand weren't threaded into the card, both asserts collapse.
 *
 *   2. `sendToOperator(brand, …)` is the ONE routing seam: it tags the message
 *      with the brand AND resolves the chat. By default (no per-brand overlay) it
 *      targets the SHARED chat. With a per-brand chat injected via the
 *      `__setBrandOverlayForTest` overlay seam (`agent.telegram.operator_chat_id`),
 *      it targets THAT chat — proving per-brand routing is a one-config-change, not
 *      a rewrite. acme (no overlay) still routes to the shared chat.
 *
 *   3. A command formatter (`/bandit`'s `formatArmsList`) labels each row's brand.
 *
 * Hermetic: spies on `bot().telegram.sendMessage` to capture (chatId, message)
 * WITHOUT hitting Telegram (DISABLE_TELEGRAM_SEND is deliberately left unset so
 * notify() reaches the spy). The card + formatter paths need no Mongo.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/brand-ops-surfaces.test.mjs
 */

import assert from 'node:assert/strict';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
// Shared operator chat = ALLOWED[0]; no per-brand default. Hard-set so a local
// .env can't perturb the routing asserts.
process.env.TELEGRAM_ALLOWED_CHAT_IDS = 'SHARED_CHAT';
// Hard-SET, not `delete`. src/utils/env.ts starts with `import 'dotenv/config'`,
// which runs when the first project module is imported BELOW this block — and
// dotenv only skips keys already present in process.env. A `delete` therefore
// left the slot empty for dotenv to refill from the operator's real .env
// (TELEGRAM_DEFAULT_CHAT_ID=<real chat>), so operatorChatId() returned that real
// id and both shared-chat asserts failed. Pre-setting the key is the same idiom
// tests/helpers/env-guard.cjs uses to keep real credentials out of tests.
// Note this pins the MIDDLE link of operatorChatId()'s
// `perBrandChat ?? TELEGRAM_DEFAULT_CHAT_ID ?? ALLOWED[0]` chain rather than the
// last — the asserts below stay non-vacuous either way, since the globex overlay
// must still override this value to pass.
process.env.TELEGRAM_DEFAULT_CHAT_ID = 'SHARED_CHAT';
// Spy on the send instead of short-circuiting it — so we can prove WHICH chat.
delete process.env.DISABLE_TELEGRAM_SEND;

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const BRAND_A = 'acme'; // default
const BRAND_B = 'globex'; // non-default scoped brand
assert.notEqual(BRAND_A, BRAND_B, 'test requires a non-default scoped brand');

// ============================================================
// Section 1 — brandTag + approval card render the brand (non-vacuous)
// ============================================================
console.log('\nSection 1 — approval card renders its brand via the single brandTag helper');

const { brandTag } = await import('../../dist/telegram/brand-tag.js');
const { buildApprovalCard } = await import('../../dist/telegram/cards/approval-card.js');

ok('brandTag(globex) includes the slug', brandTag(BRAND_B).includes(BRAND_B), true);
ok('brandTag(acme) includes the slug', brandTag(BRAND_A).includes(BRAND_A), true);

const cardFields = {
  draft_id: 'd1',
  stage: 'reply_engagement',
  lead_summary: 'Acme Bakers (engaged)',
  deal_weight: 50,
  channel_label: 'whatsapp · acc1',
  variant_label: 'KB:pricing/A',
  body: 'Namaste!',
};

const globexCard = buildApprovalCard({ ...cardFields, brand: BRAND_B });
const acmeCard = buildApprovalCard({ ...cardFields, brand: BRAND_A });

ok('globex card contains the globex tag', globexCard.text.includes(BRAND_B), true);
ok('globex card does NOT contain acme', globexCard.text.includes(BRAND_A), false);
ok('acme card contains the acme tag', acmeCard.text.includes(BRAND_A), true);
ok('acme card does NOT contain globex', acmeCard.text.includes(BRAND_B), false);
// The card uses the SAME helper (not a re-implementation).
ok('globex card tag equals brandTag output', globexCard.text.includes(brandTag(BRAND_B)), true);

// ============================================================
// Section 2 — sendToOperator: ONE seam, tag + chat routing
// ============================================================
console.log('\nSection 2 — sendToOperator tags + routes; per-brand chat is a one-config-change at the seam');

const { bot, sendToOperator } = await import('../../dist/telegram/bot.js');
const { config } = await import('../../dist/config/loader.js');

// Spy: capture (chatId, message) the moment notify() hands off to Telegram.
const tg = bot();
const sent = [];
tg.telegram.sendMessage = async (chatId, message) => {
  sent.push({ chatId, message });
  return {};
};

// Default (no per-brand overlay) → shared chat + brand tag.
const okSend1 = await sendToOperator(BRAND_B, 'hi from globex');
ok('sendToOperator returns true when the send reaches the spy', okSend1, true);
ok('default routing targets the SHARED chat', sent.at(-1)?.chatId, 'SHARED_CHAT');
ok('message is tagged with the brand', sent.at(-1)?.message.includes(BRAND_B), true);

// Inject a per-brand chat via the overlay seam — the ONE config change.
config().__setBrandOverlayForTest(BRAND_B, {
  agent: { telegram: { operator_chat_id: 'CHAT_L' } },
});
await sendToOperator(BRAND_B, 'hi again');
ok('with a per-brand chat overlay, routing targets THAT chat', sent.at(-1)?.chatId, 'CHAT_L');
ok('per-brand routed message is still brand-tagged', sent.at(-1)?.message.includes(BRAND_B), true);

// acme (no overlay) still routes to the shared chat — no leak from globex's override.
await sendToOperator(BRAND_A, 'hi from acme');
ok('acme (no overlay) still targets the shared chat', sent.at(-1)?.chatId, 'SHARED_CHAT');
ok('acme message is tagged acme, not globex', sent.at(-1)?.message.includes(BRAND_A) && !sent.at(-1)?.message.includes(BRAND_B), true);

// ============================================================
// Section 3 — a command formatter labels each row's brand (/bandit)
// ============================================================
console.log('\nSection 3 — /bandit formatter labels each arm with its brand');

const { formatArmsList } = await import('../../dist/telegram/commands/bandit.js');
const out = formatArmsList([
  { brand: BRAND_B, intent_key: 'pricing', variant_letter: 'A', alpha: 3, beta: 2, total_uses: 5, total_scored: 4 },
  { brand: BRAND_A, intent_key: 'greeting', variant_letter: 'B', alpha: 2, beta: 2, total_uses: 1, total_scored: 0 },
]);
ok('arms list labels the globex row', out.includes(BRAND_B), true);
ok('arms list labels the acme row', out.includes(BRAND_A), true);
ok('empty arms list is handled', formatArmsList([]).includes('No bandit arms'), true);

// ============================================================
// Summary
// ============================================================
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ ops surfaces carry a uniform brand tag; sendToOperator is the one routing seam (per-brand chat = one config change).');
}
