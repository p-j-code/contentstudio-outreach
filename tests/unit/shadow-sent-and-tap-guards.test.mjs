/**
 * Double-tap Send no-op + edit second-tap warning +
 * `/shadow sent <draft_id>` command.
 *
 * Section A — Send double-tap guard (approval-handler.ts): two near-
 *   simultaneous Send taps on the same draft result in exactly ONE call to
 *   dispatchApprovedDraft (via the __setDispatchApprovedDraftForTest seam) —
 *   the duplicate is a silent no-op, never reaching dispatch at all, so the
 *   worker-level CAS backstop never sees (and never fake-fails) a second
 *   attempt.
 * Section B — Edit second-tap warning (edit-session.ts's pending-confirm
 *   helpers + approval-handler.ts's 'edit' case): tapping Edit while a
 *   session for a DIFFERENT draft is active warns and does not switch until
 *   the operator confirms (re-tap) or /cancel-then-re-taps.
 * Section C — `/shadow sent <draft_id>` (commands/shadow.ts): validates
 *   shadow-pending state (status + isChannelHeldInShadow) before stamping
 *   sent_manually + operator id + timestamp, and is idempotent on a repeat
 *   call.
 *
 * Needs REAL Redis (edit-session.ts's setEditSession/getEditSession use
 * bullmqConnection() against a placeholder REDIS_URL that hangs forever) —
 * mirrors tests/unit/approval-redraft-persona.test.mjs's approach.
 *
 * Run: npx tsc && node tests/unit/shadow-sent-and-tap-guards.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs) + a
 * reachable local Redis at 127.0.0.1:6379.
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.REDIS_KEY_PREFIX = `test-p157-${process.pid}:`;
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
// Hard-SET (not ||=) and matched to this file's fake ctx `chat: { id: 555 }`.
// Approval callbacks are now brand-authorized: rejectUnauthorizedCallback
// (approval-handler.ts) compares the callback's chat against
// operatorChatIdForBrand(draft.brand) — which falls back to
// TELEGRAM_DEFAULT_CHAT_ID ?? TELEGRAM_ALLOWED_CHAT_IDS[0] for a brand with no
// overlay. With '1' here every tap was rejected before reaching dispatch, so the
// tap-dedup assertions saw 0 calls. `||=` also let a real .env value win.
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
const { config } = await import('../../dist/config/loader.js');
const { dispatchApprovedDraft: realDispatch } = await import('../../dist/conversation/orchestrator.js');
const {
  registerApprovalHandlers,
  __setDispatchApprovedDraftForTest,
} = await import('../../dist/telegram/handlers/approval-handler.js');
const { getEditSession, deleteEditSession } = await import('../../dist/telegram/sessions/edit-session.js');
const { registerShadowCommand } = await import('../../dist/telegram/commands/shadow.js');
const { closeRedis } = await import('../../dist/jobs/connection.js');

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

const registered = [];
const fakeTelegraf = {
  action(pattern, handler) {
    registered.push({ pattern, handler });
  },
};
registerApprovalHandlers(fakeTelegraf);

async function dispatch(callbackData, overrides = {}) {
  const entry = registered.find(({ pattern }) => pattern.test(callbackData));
  if (!entry) throw new Error(`No handler registered matching ${callbackData}`);
  const match = callbackData.match(entry.pattern);
  const ctx = makeCtx(match, overrides);
  await entry.handler(ctx);
  return ctx;
}

async function makeDraft(fields = {}) {
  return Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: new Types.ObjectId(),
    account_id: new Types.ObjectId(),
    channel: 'whatsapp',
    direction: 'outbound',
    brand: 'acme',
    body: 'Depends on your scale — quick question: how many staff currently use any system?',
    variant_label: 'KB:pricing_question/B',
    approval: { mode: 'review', status: 'pending' },
    ...fields,
  });
}

// ══════════════════════════════════════════════════════════════
// Section A — Send double-tap guard
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: Send double-tap no-op ===\n');

{
  let dispatchCallCount = 0;
  __setDispatchApprovedDraftForTest(async (id) => {
    dispatchCallCount++;
    return await realDispatch(id);
  });

  const draft = await makeDraft({ approval: { mode: 'review', status: 'approved' } });
  const cb = `approve:send:${draft._id}`;

  const [ctxA, ctxB] = await Promise.all([dispatch(cb), dispatch(cb)]);

  ok('exactly one dispatchApprovedDraft call for two rapid Send taps', dispatchCallCount, 1);

  const repliesA = ctxA.replies.map((r) => r.text);
  const repliesB = ctxB.replies.map((r) => r.text);
  const allReplies = [...repliesA, ...repliesB];
  okTrue(
    'exactly one of the two taps got the real "queued for dispatch" reply',
    allReplies.filter((t) => t.includes('queued for dispatch')).length === 1,
  );
  okTrue(
    'the duplicate tap produced no reply at all (silent no-op, never reached dispatch)',
    repliesA.length === 0 || repliesB.length === 0,
  );

  const clearedCalls = ctxA.editMessageReplyMarkupCalls.length + ctxB.editMessageReplyMarkupCalls.length;
  ok('keyboard cleared exactly once (only the winning tap reaches the clear)', clearedCalls, 1);

  const updated = await Message.findById(draft._id).lean();
  ok('draft ends in the single-dispatch queued state, not corrupted by a race', updated.approval.status, 'queued');

  __setDispatchApprovedDraftForTest(null);
}

// A sequential (non-racing) second tap AFTER the first fully resolves must
// still be allowed to proceed (e.g. a legitimate retry after a transient
// failure) — the guard is scoped to true in-flight overlap, not permanent.
{
  let dispatchCallCount = 0;
  __setDispatchApprovedDraftForTest(async (id) => {
    dispatchCallCount++;
    return await realDispatch(id);
  });

  const draft = await makeDraft({ approval: { mode: 'review', status: 'approved' } });
  const cb = `approve:send:${draft._id}`;

  await dispatch(cb);
  await dispatch(cb); // fully sequential — first tap's claim is released by now

  ok('a second, non-overlapping tap after the first resolves is NOT blocked by the guard', dispatchCallCount, 2);

  __setDispatchApprovedDraftForTest(null);
}

// ══════════════════════════════════════════════════════════════
// Section B — Edit second-tap warning
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: Edit second-tap warning ===\n');

{
  const operatorId = 823001;
  const draftA = await makeDraft();
  const draftB = await makeDraft();
  const draftC = await makeDraft();

  // First Edit tap on draft A — enters edit mode directly, no prior session.
  const ctx1 = await dispatch(`approve:edit:${draftA._id}`, { from: { id: operatorId } });
  okTrue('first Edit tap: enters edit mode', ctx1.replies[0]?.text.includes('Edit mode active'));
  const session1 = await getEditSession(operatorId);
  ok('session now points at draft A', session1?.draft_id, String(draftA._id));

  // Edit tap on a DIFFERENT draft (B) while A's session is active — warns,
  // does not switch.
  const ctx2 = await dispatch(`approve:edit:${draftB._id}`, { from: { id: operatorId } });
  okTrue(
    'switching-draft Edit tap: warns and names the ORIGINAL draft_id',
    ctx2.replies[0]?.text.includes(String(draftA._id)),
  );
  okTrue('switching-draft Edit tap: does not claim to have entered edit mode', !ctx2.replies[0]?.text.includes('Edit mode active'));
  const sessionAfterWarning = await getEditSession(operatorId);
  ok(
    'session UNCHANGED after the warning — still draft A, not silently discarded',
    sessionAfterWarning?.draft_id,
    String(draftA._id),
  );

  // Second Edit tap on B (the SAME draft as the warning) — confirms the switch.
  const ctx3 = await dispatch(`approve:edit:${draftB._id}`, { from: { id: operatorId } });
  okTrue('confirming second tap on B: enters edit mode', ctx3.replies[0]?.text.includes('Edit mode active'));
  const sessionAfterConfirm = await getEditSession(operatorId);
  ok('session switched to draft B after the explicit confirm', sessionAfterConfirm?.draft_id, String(draftB._id));

  // /cancel (simulated) then re-tap Edit on C — the alternate confirm path;
  // no warning since there's no active session left to collide with.
  await deleteEditSession(operatorId);
  const ctx4 = await dispatch(`approve:edit:${draftC._id}`, { from: { id: operatorId } });
  okTrue('after /cancel: Edit on a new draft enters edit mode directly, no warning', ctx4.replies[0]?.text.includes('Edit mode active'));
  const sessionAfterCancelPath = await getEditSession(operatorId);
  ok('session now points at draft C', sessionAfterCancelPath?.draft_id, String(draftC._id));

  // Re-tapping Edit on the SAME draft (C) that's already the active session
  // is not a "switch" — no warning expected.
  const ctx5 = await dispatch(`approve:edit:${draftC._id}`, { from: { id: operatorId } });
  okTrue('re-tapping Edit on the SAME already-active draft: no warning, just refreshes', ctx5.replies[0]?.text.includes('Edit mode active'));

  await deleteEditSession(operatorId);
}

// ══════════════════════════════════════════════════════════════
// Section C — /shadow sent <draft_id>
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: /shadow sent <draft_id> ===\n');

{
  const operatorId = 823002;

  function fakeTelegrafCommand() {
    const handlers = {};
    return {
      command(name, handler) {
        const names = Array.isArray(name) ? name : [name];
        for (const n of names) handlers[n] = handler;
      },
      _handlers: handlers,
    };
  }

  const tg = fakeTelegrafCommand();
  registerShadowCommand(tg);
  const handler = tg._handlers.shadow;
  okTrue('registerShadowCommand registered a "shadow" handler', typeof handler === 'function');

  async function invoke(text, from = { id: operatorId }) {
    const ctx = { message: { text }, from };
    ctx.reply = async (msg) => {
      ctx.replied = msg;
      return ctx.replied;
    };
    await handler(ctx);
    return ctx.replied;
  }

  // Usage / malformed input
  okTrue('bare /shadow shows usage', (await invoke('/shadow')).includes('Usage'));
  okTrue('/shadow sent with no id shows usage', (await invoke('/shadow sent')).includes('Usage'));
  okTrue('/shadow sent <bad-id> reports invalid id', (await invoke('/shadow sent not-an-id')).includes('Invalid draft ID'));

  // Not found
  const missingId = new Types.ObjectId().toString();
  okTrue('/shadow sent <unknown id> reports not found', (await invoke(`/shadow sent ${missingId}`)).includes('not found'));

  // Not shadow-pending: already actually sent
  const sentDraft = await makeDraft({ approval: { mode: 'auto', status: 'sent' } });
  okTrue(
    'a draft already in status "sent" is not shadow-pending',
    (await invoke(`/shadow sent ${sentDraft._id}`)).includes('not shadow-pending'),
  );

  // Not shadow-pending: channel not currently held in shadow (shadow_mode off, default)
  config().__setAgentOverrideForTest({ shadow_mode: false });
  const notShadowedDraft = await makeDraft({ approval: { mode: 'review', status: 'approved' } });
  okTrue(
    'an approved draft whose channel is NOT currently held in shadow is refused',
    (await invoke(`/shadow sent ${notShadowedDraft._id}`)).includes('not currently held in shadow'),
  );

  // Valid shadow-pending draft: forces shadow_mode on so isChannelHeldInShadow is true.
  config().__setAgentOverrideForTest({ shadow_mode: true });
  const shadowDraft = await makeDraft({ approval: { mode: 'review', status: 'approved' } });
  const successReply = await invoke(`/shadow sent ${shadowDraft._id}`);
  okTrue('valid shadow-pending draft: confirms and exits shadow-pending state', successReply.includes('Logged'));

  const stamped = await Message.findById(shadowDraft._id).lean();
  ok('sent_manually stamped true', stamped.sent_manually, true);
  ok('sent_manually_by records the confirming operator id', stamped.sent_manually_by, operatorId);
  okTrue('sent_manually_at is a real timestamp', stamped.sent_manually_at instanceof Date);
  ok('approval.status flips to sent — exits shadow-pending state', stamped.approval.status, 'sent');

  // Idempotent: a repeat call does not re-stamp or error
  const repeatReply = await invoke(`/shadow sent ${shadowDraft._id}`);
  okTrue('repeat /shadow sent on an already-stamped draft reports already-marked, does not error', repeatReply.includes('already marked sent manually'));
  const stampedAgain = await Message.findById(shadowDraft._id).lean();
  ok(
    'repeat call does not change the original sent_manually_at timestamp',
    stampedAgain.sent_manually_at.toISOString(),
    stamped.sent_manually_at.toISOString(),
  );

  config().__setAgentOverrideForTest({ shadow_mode: false });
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
    '\n✅ Send double-tap is a real no-op (single dispatch attempt), Edit second-tap warns and ' +
      'requires explicit confirm, and /shadow sent validates + stamps shadow-pending drafts idempotently.',
  );
}
