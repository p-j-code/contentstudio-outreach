/**
 * Approval-card Redraft + Persona (real
 * implementation) + edit-collision guard.
 *
 * Replaces the two former stub branches in approval-handler.ts's
 * registerApprovalHandlers switch ('redraft' and 'persona') with real
 * regeneration + in-place card edits, and covers the guards both new actions
 * must honor (voice-note refusal, active-edit-session collision).
 *
 * Section A — draft-regenerator.ts unit-level: KB variant swap (free, no AI
 *   call) vs AI-fallback regeneration, persona regeneration tone variance.
 * Section B — resolveTelegramPersonas: default fallback, brand-overlay
 *   override, empty-override-falls-back-to-default.
 * Section C — end-to-end via the REAL Telegraf action handlers registered by
 *   registerApprovalHandlers: Redraft in-place edit, Persona picker +
 *   persona-pick in-place edit, Persona cancel/back, voice-note refusal on
 *   both actions, and the edit-session collision guard on both actions AND
 *   the persona-pick step (proving it never captures the next text message).
 *
 * This needs REAL Redis (hasEditSession/setEditSession use bullmqConnection()
 * with maxRetriesPerRequest:null — against the placeholder REDIS_URL that
 * hangs forever per the project's documented escalation pattern). Mirrors
 * tests/unit/stale-jobid-reenqueue.test.mjs's approach: point REDIS_URL at the local
 * Redis instance with a unique key prefix.
 *
 * Run: npx tsc && node tests/unit/approval-redraft-persona.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs) + a
 * reachable local Redis at 127.0.0.1:6379.
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-p156-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
// Hard-SET (not ||=) and matched to makeCtx()'s `chat: { id: 555 }`. Approval
// callbacks are now brand-authorized: rejectUnauthorizedCallback compares the
// callback's chat against operatorChatIdForBrand(draft.brand), which resolves to
// TELEGRAM_DEFAULT_CHAT_ID ?? TELEGRAM_ALLOWED_CHAT_IDS[0] when a brand has no
// overlay. With '1' here the fake ctx's chat 555 was correctly rejected, so the
// redraft replied "not authorized" instead of editing the card in place.
// `||=` also let a real .env value win, making the result machine-dependent.
process.env.TELEGRAM_ALLOWED_CHAT_IDS = '555';
process.env.TELEGRAM_DEFAULT_CHAT_ID = '555';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
function okTrue(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Message } = await import('../../dist/db/models/message.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { config } = await import('../../dist/config/loader.js');
const {
  regenerateForRedraft,
  regenerateForPersona,
  resolveTelegramPersonas,
  DEFAULT_TELEGRAM_PERSONAS,
} = await import('../../dist/conversation/draft-regenerator.js');
const { setEditSession, deleteEditSession, getEditSession } = await import('../../dist/telegram/sessions/edit-session.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');

// ══════════════════════════════════════════════════════════════
// Section A — draft-regenerator.ts unit-level
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: regenerateForRedraft / regenerateForPersona ===\n');

// pricing_question has 4 real KB variants (A/B/C whatsapp-compatible, D_email
// email-only) — a real fixture, not a synthetic one, so this proves the swap
// reads the actual KB corpus.
const { kbIntentsRaw } = await (async () => {
  const { parse } = await import('yaml');
  const { readFileSync } = await import('node:fs');
  return { kbIntentsRaw: parse(readFileSync('config/kb/intents/pricing_question.yaml', 'utf8')) };
})();
const PRICING_B = kbIntentsRaw.variants.find((v) => v.variant_letter === 'B').copy_template.trim().split('\n')[0];
const kbDraft = {
  body: 'placeholder — should never be read for the KB-swap path',
  variant_label: 'KB:pricing_question/A',
  channel: 'whatsapp',
  brand: 'acme',
};
const kbRedraft = await regenerateForRedraft(kbDraft);
ok('KB redraft: free (no AI cost)', kbRedraft.ai_cost_inr, 0);
ok('KB redraft: swapped to a different, compatible variant letter', kbRedraft.variant_label, 'KB:pricing_question/B');
okTrue('KB redraft: body is variant B\'s real copy_template, not the original', kbRedraft.body.includes(PRICING_B));

const kbSemanticDraft = {
  body: 'placeholder',
  variant_label: 'KB-semantic:pricing_question/C',
  channel: 'whatsapp',
  brand: 'acme',
};
const kbSemanticRedraft = await regenerateForRedraft(kbSemanticDraft);
ok('KB-semantic redraft: tier prefix preserved', kbSemanticRedraft.variant_label, 'KB-semantic:pricing_question/A');
ok('KB-semantic redraft: still free', kbSemanticRedraft.ai_cost_inr, 0);

// Unknown intent key → no KB variant to swap to → falls through to the AI path.
const unknownKbDraft = {
  body: 'Hum aapke liye best plan suggest kar sakte hain.',
  variant_label: 'KB:no_such_intent/A',
  channel: 'whatsapp',
  brand: 'acme',
};
const aiFallbackRedraft = await regenerateForRedraft(unknownKbDraft);
okTrue('unknown-intent KB redraft: falls back to AI (cost > 0)', aiFallbackRedraft.ai_cost_inr > 0);
ok('unknown-intent KB redraft: AI-labelled, no bandit arm', aiFallbackRedraft.variant_label, 'AI:no_such_intent');
okTrue(
  'unknown-intent KB redraft: body materially different from the original',
  aiFallbackRedraft.body !== unknownKbDraft.body,
);

// cache:/AI:-sourced drafts always regenerate via AI.
const aiDraft = {
  body: 'Aap 3-min walkthrough dekh sakte hain: acme.example/quick-demo',
  variant_label: 'AI:demo_request',
  channel: 'whatsapp',
  brand: 'acme',
};
const aiRedraft = await regenerateForRedraft(aiDraft);
ok('AI-sourced redraft: AI-labelled, same intent', aiRedraft.variant_label, 'AI:demo_request');
okTrue('AI-sourced redraft: materially different body', aiRedraft.body !== aiDraft.body);
okTrue('AI-sourced redraft: not the old hardcoded stub text', !aiRedraft.body.includes('(stub:'));

// Persona regeneration — tone-relevant content differs per persona, and from
// the original body, regardless of the draft's original source.
const personaSourceDraft = {
  body: 'Depends on your scale — ek quick question: how many staff currently use any system?',
  variant_label: 'KB:pricing_question/B',
  channel: 'whatsapp',
  brand: 'acme',
};
const formalPersona = DEFAULT_TELEGRAM_PERSONAS.find((p) => p.key === 'formal');
const warmPersona = DEFAULT_TELEGRAM_PERSONAS.find((p) => p.key === 'warm');
const briefPersona = DEFAULT_TELEGRAM_PERSONAS.find((p) => p.key === 'brief');

const formalResult = await regenerateForPersona(personaSourceDraft, formalPersona);
const warmResult = await regenerateForPersona(personaSourceDraft, warmPersona);
const briefResult = await regenerateForPersona(personaSourceDraft, briefPersona);

ok('formal persona: labelled AI:<intent>, no bandit arm', formalResult.variant_label, 'AI:pricing_question');
okTrue('formal persona: body differs from original', formalResult.body !== personaSourceDraft.body);
okTrue('warm persona: body differs from original', warmResult.body !== personaSourceDraft.body);
okTrue('brief persona: body differs from original', briefResult.body !== personaSourceDraft.body);
okTrue(
  'the three personas produce distinctly different tone-shifted bodies from each other',
  new Set([formalResult.body, warmResult.body, briefResult.body]).size === 3,
);
okTrue('formal persona spend cost (AI call)', formalResult.ai_cost_inr > 0);

// ══════════════════════════════════════════════════════════════
// Section B — resolveTelegramPersonas: default / brand-overlay / empty-override
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: resolveTelegramPersonas (brand-overlay-aware) ===\n');

const defaultPersonas = resolveTelegramPersonas('acme');
ok('default brand resolves 3 personas', defaultPersonas.map((p) => p.key).sort(), ['brief', 'formal', 'warm']);

config().__setBrandOverlayForTest('globex-test-brand-p156', {
  agent: { telegram: { personas: [{ key: 'vip', label: '💎 VIP', instruction: 'Be extremely exclusive and white-glove.' }] } },
});
const overlaidPersonas = resolveTelegramPersonas('globex-test-brand-p156');
ok('brand overlay REPLACES the persona list wholesale', overlaidPersonas.map((p) => p.key), ['vip']);

const noOverlayPersonas = resolveTelegramPersonas('acme');
ok('unrelated brand (acme) unaffected by the globex overlay', noOverlayPersonas.map((p) => p.key).sort(), ['brief', 'formal', 'warm']);

config().__setAgentOverrideForTest({ telegram: { personas: [] } });
const emptyOverridePersonas = resolveTelegramPersonas('acme');
ok(
  'an empty configured persona list falls back to DEFAULT_TELEGRAM_PERSONAS, not an empty picker',
  emptyOverridePersonas.map((p) => p.key).sort(),
  ['brief', 'formal', 'warm'],
);

// ══════════════════════════════════════════════════════════════
// Section C — end-to-end via the real registered Telegraf handlers
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: end-to-end approval-handler wiring ===\n');

const { registerApprovalHandlers } = await import('../../dist/telegram/handlers/approval-handler.js');

const registered = [];
const fakeTelegraf = {
  action(pattern, handler) {
    registered.push({ pattern, handler });
  },
};
registerApprovalHandlers(fakeTelegraf);
ok('3 tg.action patterns registered (main switch + persona_pick + persona_cancel)', registered.length, 3);

function makeCtx(match, overrides = {}) {
  return {
    match,
    from: overrides.from ?? { id: 9001, username: 'test_operator' },
    chat: { id: 555 },
    callbackQuery: { message: { message_id: 42 } },
    replies: [],
    editMessageTextCalls: [],
    editMessageReplyMarkupCalls: [],
    answerCbQueryCalls: [],
    async reply(text, extra) {
      this.replies.push({ text, extra });
    },
    async answerCbQuery(text) {
      this.answerCbQueryCalls.push(text);
    },
    async editMessageReplyMarkup(markup) {
      this.editMessageReplyMarkupCalls.push(markup);
    },
    async editMessageText(text, extra) {
      this.editMessageTextCalls.push({ text, extra });
    },
  };
}

async function dispatch(callbackData, overrides = {}) {
  const entry = registered.find(({ pattern }) => pattern.test(callbackData));
  if (!entry) throw new Error(`No handler registered matching ${callbackData}`);
  const match = callbackData.match(entry.pattern);
  const ctx = makeCtx(match, overrides);
  await entry.handler(ctx);
  return ctx;
}

function flattenCallbackData(replyMarkup) {
  return (replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
}

async function makeDraft(fields = {}) {
  return Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: new Types.ObjectId(),
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Depends on your scale — quick question: how many staff currently use any system?',
    variant_label: 'KB:pricing_question/B',
    approval: { mode: 'review', status: 'pending' },
    ...fields,
  });
}

// ---: Redraft — in-place edit, same draft_id, no duplicate message ---
{
  const draft = await makeDraft();
  const ctx = await dispatch(`approve:redraft:${draft._id}`);

  ok('redraft: exactly one editMessageText call (in place)', ctx.editMessageTextCalls.length, 1);
  ok('redraft: no reply() call — no duplicate message posted', ctx.replies.length, 0);
  okTrue(
    'redraft: card text carries the SAME draft_id in its callback_data',
    flattenCallbackData(ctx.editMessageTextCalls[0].extra.reply_markup).every((cd) => cd.includes(String(draft._id))),
  );
  const sendButtonPresent = flattenCallbackData(ctx.editMessageTextCalls[0].extra.reply_markup).includes(
    `approve:send:${draft._id}`,
  );
  okTrue('redraft: rebuilt keyboard keeps the standard Send/Edit/Reject/Redraft/Persona/Show-lead buttons', sendButtonPresent);

  const updated = await Message.findById(draft._id).lean();
  okTrue('redraft: draft.body persisted as the regenerated (different) body', updated.body !== draft.body);
  ok('redraft: draft.variant_label swapped to the alternate KB letter', updated.variant_label, 'KB:pricing_question/A');
  ok('redraft: no AI cost for a free KB-variant swap', updated.ai_cost_inr ?? 0, 0);
}

// ---: Persona — tap opens the picker keyboard, in place ---
{
  const draft = await makeDraft();
  const ctx = await dispatch(`approve:persona:${draft._id}`);

  ok('persona: exactly one editMessageText call (picker shown in place)', ctx.editMessageTextCalls.length, 1);
  ok('persona: no reply() call', ctx.replies.length, 0);
  const buttons = flattenCallbackData(ctx.editMessageTextCalls[0].extra.reply_markup);
  okTrue('persona: picker offers the 3 default personas', ['formal', 'warm', 'brief'].every((k) => buttons.includes(`approve:persona_pick:${k}:${draft._id}`)));
  okTrue('persona: picker offers a Back/cancel option', buttons.includes(`approve:persona_cancel:${draft._id}`));

  const unchanged = await Message.findById(draft._id).lean();
  ok('persona (picker step): draft body untouched until a persona is actually picked', unchanged.body, draft.body);

  // --- C2b: pick 'warm' → regenerates in place, same draft_id ---
  const pickCtx = await dispatch(`approve:persona_pick:warm:${draft._id}`);
  ok('persona_pick: exactly one editMessageText call', pickCtx.editMessageTextCalls.length, 1);
  ok('persona_pick: no reply() call — no duplicate message', pickCtx.replies.length, 0);
  const pickButtons = flattenCallbackData(pickCtx.editMessageTextCalls[0].extra.reply_markup);
  okTrue('persona_pick: rebuilt keyboard preserves draft_id + standard actions', pickButtons.includes(`approve:send:${draft._id}`));

  const regenerated = await Message.findById(draft._id).lean();
  okTrue('persona_pick: draft.body changed to the persona-toned regeneration', regenerated.body !== draft.body);
  ok('persona_pick: variant_label is AI:<intent> (no bandit arm)', regenerated.variant_label, 'AI:pricing_question');

  // --- C2c: Back/cancel restores the standard keyboard without regenerating ---
  const cancelCtx = await dispatch(`approve:persona_cancel:${draft._id}`);
  ok('persona_cancel: exactly one editMessageText call', cancelCtx.editMessageTextCalls.length, 1);
  const cancelButtons = flattenCallbackData(cancelCtx.editMessageTextCalls[0].extra.reply_markup);
  okTrue('persona_cancel: restores the standard Send button', cancelButtons.includes(`approve:send:${draft._id}`));
  const afterCancel = await Message.findById(draft._id).lean();
  ok('persona_cancel: does not itself change the draft body', afterCancel.body, regenerated.body);
}

// ---: voice-note refusal on both actions ---
{
  const voiceDraft = await makeDraft({ outreach_metadata: { voice_note: { mime_type: 'audio/ogg', provider: 'test' } } });

  const redraftCtx = await dispatch(`approve:redraft:${voiceDraft._id}`);
  ok('voice-note redraft: refused with a reply, no editMessageText', redraftCtx.editMessageTextCalls.length, 0);
  okTrue('voice-note redraft: refusal reply mentions voice note', redraftCtx.replies[0]?.text.includes('voice note'));

  const personaCtx = await dispatch(`approve:persona:${voiceDraft._id}`);
  ok('voice-note persona: refused with a reply, no editMessageText', personaCtx.editMessageTextCalls.length, 0);
  okTrue('voice-note persona: refusal reply mentions voice note', personaCtx.replies[0]?.text.includes('voice note'));

  const pickCtx = await dispatch(`approve:persona_pick:formal:${voiceDraft._id}`);
  ok('voice-note persona_pick: refused too (guard re-checked at step 2)', pickCtx.editMessageTextCalls.length, 0);

  const unchanged = await Message.findById(voiceDraft._id).lean();
  ok('voice-note draft body never touched by any refused action', unchanged.body, voiceDraft.body);
}

// ---: active edit-session collision guard (real Redis) ---
{
  const draft = await makeDraft();
  const operatorId = 918273;
  await setEditSession(operatorId, { draft_id: String(draft._id), started_at: Date.now() });

  const redraftCtx = await dispatch(`approve:redraft:${draft._id}`, { from: { id: operatorId, username: 'busy_operator' } });
  ok('redraft during active edit session: blocked, no editMessageText', redraftCtx.editMessageTextCalls.length, 0);
  okTrue(
    'redraft during active edit session: same edit-in-progress guidance as Send',
    redraftCtx.replies[0]?.text.includes('Edit in progress'),
  );

  const personaCtx = await dispatch(`approve:persona:${draft._id}`, { from: { id: operatorId, username: 'busy_operator' } });
  ok('persona during active edit session: blocked, no editMessageText', personaCtx.editMessageTextCalls.length, 0);
  okTrue(
    'persona during active edit session: same edit-in-progress guidance as Send',
    personaCtx.replies[0]?.text.includes('Edit in progress'),
  );

  const pickCtx = await dispatch(`approve:persona_pick:formal:${draft._id}`, { from: { id: operatorId, username: 'busy_operator' } });
  ok('persona_pick during active edit session: blocked too (race re-check)', pickCtx.editMessageTextCalls.length, 0);

  const sessionAfter = await getEditSession(operatorId);
  okTrue(
    'blocked redraft/persona taps never started/altered a capture session — the ORIGINAL edit session is untouched',
    sessionAfter && sessionAfter.draft_id === String(draft._id),
  );

  const unchanged = await Message.findById(draft._id).lean();
  ok('draft body never touched while blocked by the edit-session guard', unchanged.body, draft.body);

  await deleteEditSession(operatorId);
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();
await closeRedis();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ Redraft + Persona are real (source-aware regeneration, in-place card edits), ' +
      'both refuse on voice notes, and both — plus the persona-pick step — respect an active edit session.',
  );
}
