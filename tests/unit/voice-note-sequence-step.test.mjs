/**
 * Voice-note sequence step type.
 *
 * A sequence step can now set `step_type:'voice_note'`, which routes
 * touch-runner's executeStep through createVoiceNoteTouchAndRoute (a WhatsApp
 * voice-note draft) instead of the text opener path. Two invariants
 * matter here beyond "it dispatches":
 *
 *   - NO auto-send bypass: a voice_note step never auto-sends, even with
 *     outreach.auto_send:true (the exact config that DOES auto-send a text
 *     step) — createVoiceNoteTouchAndRoute hardcodes approval.mode:'review'.
 *   - Honest sent-stamping: the sequence only records the touch (and advances
 *     current_step) once the approval card actually reached the operator
 *     (card_sent). A failed card send leaves the step un-recorded — retriable,
 *     not falsely marked sent — even though the Message draft itself still
 *     exists (reachable via /draft pending, same accepted tradeoff as
 *     expansion-nudge.ts).
 *
 * Section 1 — regression: every EXISTING shipped sequence step defaults to
 *             step_type 'text' (unset in config) — byte-identical to pre-phase.
 * Section 2 — a due voice_note step, with auto_send:true, produces a
 *             review-gated approval card (audio preview + card) and NEVER
 *             auto-sends; the sequence records the touch (current_step
 *             advances) only because the card reached Telegram.
 * Section 3 — approve -> dispatch through the SAME spine a text touch uses
 *             (approveTouch -> dispatchDraft -> executeDispatch -> guardSend
 *             -> whatsapp adapter media send).
 * Section 4 — a failed card send (DISABLE_TELEGRAM_SEND=1) leaves the step
 *             un-recorded: touches stays empty, current_step stays 0, the
 *             sequence reports hold:true — but the orphaned draft still
 *             exists (not silently dropped).
 * Section 5 — an EXISTING text sequence, run through executeStep unmodified,
 *             still takes the text opener path (no voice-note metadata) —
 *             the code-path branch is genuinely conditional, not always-on.
 *
 * Runs under AGENT_ENV=staging (WhatsApp resolves live + out of guardSend
 * shadow) with AI_PROVIDER_MODE=mock (deterministic TTS), a
 * mongodb-memory-server DB, an in-memory halt connection, a test-doubled WA
 * adapter, and spied Telegram send methods — mirrors
 * tests/unit/whatsapp-voice-note-dispatch.test.mjs's env/harness exactly.
 *
 * Run: npx tsc && npm run build && node tests/unit/voice-note-sequence-step.test.mjs
 */

process.env.AGENT_ENV = 'staging';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
// Left UNSET (not '1') so notify()/sendApprovalCard reach the spied Telegram
// methods below — mirrors tests/unit/whatsapp-voice-note-dispatch.test.mjs. The
// integration bootstrap re-sets it; deleted again right after startTestMongo().
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';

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
function okTruthy(label, value) {
  if (value) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected truthy, got ${JSON.stringify(value)}`);
    fail++;
  }
}

function makeHaltConn() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
  };
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

delete process.env.DISABLE_TELEGRAM_SEND;

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { executeStep, approveTouch } = await import('../../dist/outreach/touch-runner.js');
const { listSequenceStrategies, getSequenceStrategy } = await import('../../dist/outreach/sequences.js');
const { bot } = await import('../../dist/telegram/bot.js');

const BRAND = defaultBrand();
__setHaltConnectionForTest(makeHaltConn());

// The halt flag was not the only Redis reader on this path. A voice_note step
// dispatches over WhatsApp, and the WA preflight (platform-monitor's canSend →
// limits.ts, and its alert de-dup in alerts.ts) each reach for
// bullmqConnection(). With REDIS_URL pinned to the hermetic
// `redis://placeholder:6379`, ioredis entered an unbounded reconnect loop and
// executeStep() never returned — this file hung `npm run test:compliance`
// indefinitely (27+ min observed) rather than failing. Both modules already
// expose an injection seam; use them, exactly as the halt flag does above.
const { __setPlatformLimitsRedis } = await import('../../dist/platform-monitor/limits.js');
const { __setAlertsRedis } = await import('../../dist/platform-monitor/alerts.js');
__setPlatformLimitsRedis(makeHaltConn());
__setAlertsRedis(makeHaltConn());

// `platform_monitor.enabled: true` in the staging overlay, so canSend() also
// preflights template health against PlatformState (Mongo). An empty test DB
// means every template reads as unknown → deny → the selector holds and the
// section under test never runs. Seed the templates this strategy's angle can
// resolve to as APPROVED, plus a CONNECTED number, so the preflight passes and
// the assertions actually exercise the voice_note routing they exist to check.
const { upsertTemplate } = await import('../../dist/platform-monitor/store.js');
const waTemplates = config().agent.outreach?.whatsapp?.templates ?? {};
const templateNames = new Set();
for (const entry of Object.values(waTemplates)) {
  if (!entry) continue;
  if (typeof entry.name === 'string') templateNames.add(`${entry.name}|${entry.language ?? 'en'}`);
  else {
    for (const variant of Object.values(entry)) {
      if (variant && typeof variant.name === 'string') {
        templateNames.add(`${variant.name}|${variant.language ?? 'en'}`);
      }
    }
  }
}
for (const key of templateNames) {
  const [name, language] = key.split('|');
  await upsertTemplate(
    { name, language, status: 'APPROVED', category: 'MARKETING', quality_rating: 'GREEN' },
    new Date(),
    'reconcile',
  );
}

const WHITELISTED_WA = '+91XXXXXXXXXX'; // shipped staging whitelist entry

// ---- Telegram spies ----
const tg = bot();
const sentMessages = [];
const sentAudio = [];
tg.telegram.sendMessage = async (chatId, text, opts) => {
  sentMessages.push({ chatId, text, opts });
  return { message_id: sentMessages.length };
};
tg.telegram.sendAudio = async (chatId, media, opts) => {
  sentAudio.push({ chatId, media, opts });
  return { message_id: 1000 + sentAudio.length };
};

let acctCounter = 0;
async function makeWaAccount() {
  acctCounter += 1;
  return Account.create({
    account_key: `wa-vn-seq-${acctCounter}`,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '123456789012345',
    display_name: 'WA sender',
    roles: [],
    daily_cap: 80,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
    brand: BRAND,
  });
}

let leadCounter = 0;
async function makeWaLead(number = WHITELISTED_WA) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `VN Seq Bakers ${leadCounter}`,
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
    enrichment_data: { channel_validation: { phone_valid: true } },
  });
}

async function makeSeq(lead, strategyName, totalSteps) {
  return OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: strategyName,
    status: 'active',
    current_step: 0,
    total_steps: totalSteps,
    started_at: new Date(),
    brand: BRAND,
  });
}

try {
  // ══════════════════════════════════════════════════════════════
  // Section 1 — regression: every shipped sequence step defaults to 'text'
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 1: existing sequences default to step_type text ===\n');

  const shipped = listSequenceStrategies();
  okTruthy('at least one shipped sequence strategy is configured', shipped.length > 0);
  let allText = true;
  for (const strat of shipped) {
    for (const s of strat.steps) {
      if (s.step_type !== 'text') allText = false;
    }
  }
  ok('every shipped sequence step defaults to step_type=text (unset in config)', allText, true);

  // ══════════════════════════════════════════════════════════════
  // Section 2 — due voice_note step: card sent, NEVER auto-sends
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 2: voice_note step is review-gated even with auto_send:true ===\n');

  const account = await makeWaAccount();
  config().agent.outreach.live_adapters = ['whatsapp'];
  // The critical config knob: auto_send:true is what makes a TEXT step
  // auto-dispatch. Prove the voice_note step ignores it entirely.
  config().agent.outreach.auto_send = true;
  config().agent.outreach.sequences = {
    ...(config().agent.outreach.sequences ?? {}),
    voice_note_seq_test: {
      steps: [{ channel_priority: ['whatsapp'], days_after_prev: 0, angle: 'soft_intro', step_type: 'voice_note' }],
    },
  };

  const strategy = getSequenceStrategy('voice_note_seq_test');
  ok('strategy step_type resolved to voice_note', strategy?.steps?.[0]?.step_type, 'voice_note');

  const lead = await makeWaLead();
  const seq = await makeSeq(lead, 'voice_note_seq_test', 1);

  const res = await executeStep(seq, lead, 1);
  ok('executeStep(voice_note) ok:true', res.ok, true);
  ok('executeStep selected whatsapp (voice notes ride on WA)', res.channel, 'whatsapp');
  ok('executeStep NEVER auto-sends a voice_note step (ignores auto_send:true)', res.auto_sent, false);
  okTruthy('a draft message_id was returned', res.message_id);

  const draft = await Message.findById(res.message_id).lean();
  okTruthy('draft persisted', draft);
  ok('draft channel is whatsapp', draft.channel, 'whatsapp');
  ok('draft approval.mode is review (never auto)', draft.approval.mode, 'review');
  ok('draft approval.status is pending', draft.approval.status, 'pending');
  okTruthy('draft carries synthesized voice-note audio', draft.outreach_metadata?.voice_note?.audio_base64);

  okTruthy('an audio preview reached the operator', sentAudio.length >= 1);
  const cardMsg = sentMessages.find((m) => typeof m.text === 'string' && m.text.includes('Voice note'));
  okTruthy('the approval card was sent to Telegram', cardMsg);

  const seqAfter = await OutreachSequence.findById(seq._id).lean();
  ok('sequence recorded exactly one touch (card_sent:true)', seqAfter.touches.length, 1);
  ok('touch channel is whatsapp', seqAfter.touches[0].channel, 'whatsapp');
  ok('touch approval_status is pending (not confirmed sent yet)', seqAfter.touches[0].approval_status, 'pending');
  ok('sequence current_step advanced to 1 (card reached the operator)', seqAfter.current_step, 1);

  // ══════════════════════════════════════════════════════════════
  // Section 3 — approve -> dispatch through the SAME spine as text
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 3: approve routes through executeDispatch -> guardSend -> WA adapter ===\n');

  const sendCalls = [];
  __setChannelAdapterForTest('whatsapp', {
    kind: 'whatsapp',
    accountId: 'fake',
    async send(m) { sendCalls.push(m); return { ok: true, provider_message_id: 'fake-vn-seq-123' }; },
    async canSend() { return { ok: true }; },
    onInbound() {},
  });

  const approveRes = await approveTouch(seq._id);
  ok('approveTouch dispatches the voice-note draft', approveRes.ok, true);
  ok('the test-doubled WA adapter received exactly one media send', sendCalls.length, 1);
  okTruthy('adapter send carried the audio', sendCalls[0]?.audio);

  const sentDraft = await Message.findById(res.message_id).lean();
  ok('draft marked sent after approval', sentDraft.approval.status, 'sent');

  const seqAfterApprove = await OutreachSequence.findById(seq._id).lean();
  ok('touch approval_status is sent (confirmed dispatch)', seqAfterApprove.touches[0].approval_status, 'sent');
  okTruthy('touch sent_at is stamped', seqAfterApprove.touches[0].sent_at);
  ok('sequence completed (single-step strategy, all steps done)', seqAfterApprove.status, 'completed');

  __setChannelAdapterForTest('whatsapp', null);

  // ══════════════════════════════════════════════════════════════
  // Section 4 — failed card send leaves the step retriable, not falsely sent
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 4: a failed approval-card send leaves the step un-recorded ===\n');

  const lead2 = await makeWaLead();
  const seq2 = await makeSeq(lead2, 'voice_note_seq_test', 1);

  process.env.DISABLE_TELEGRAM_SEND = '1'; // sendApprovalCard() returns false
  const res2 = await executeStep(seq2, lead2, 1);
  delete process.env.DISABLE_TELEGRAM_SEND;

  ok('executeStep(voice_note) with a failed card send reports ok:false', res2.ok, false);
  ok('the failure is reported as a hold (retriable), not a hard failure', res2.hold, true);
  ok('reason identifies the card-send failure', res2.reason, 'voice_note_card_not_sent');

  const seq2After = await OutreachSequence.findById(seq2._id).lean();
  ok('the step was NOT recorded on the sequence (touches empty)', seq2After.touches.length, 0);
  ok('current_step is UNCHANGED (still 0) — step stays due, not falsely marked sent', seq2After.current_step, 0);

  const orphanDraft = await Message.findOne({ lead_id: lead2._id }).lean();
  okTruthy('the Message draft still exists (not silently dropped)', orphanDraft);
  ok('the orphaned draft is still pending (reachable via /draft pending)', orphanDraft.approval.status, 'pending');

  // ══════════════════════════════════════════════════════════════
  // Section 5 — an existing TEXT sequence is genuinely unaffected
  // ══════════════════════════════════════════════════════════════
  console.log('\n=== Section 5: an existing text sequence still takes the text opener path ===\n');

  const textStrategy = getSequenceStrategy('whatsapp_first');
  okTruthy('whatsapp_first strategy is configured', Boolean(textStrategy));
  ok('whatsapp_first step 1 is step_type text', textStrategy?.steps?.[0]?.step_type, 'text');

  config().agent.outreach.auto_send = false; // review mode, mirrors the text path's default
  const lead3 = await makeWaLead();
  const seq3 = await makeSeq(lead3, 'whatsapp_first', textStrategy.steps.length);
  const res3 = await executeStep(seq3, lead3, 1);
  ok('executeStep(text) ok:true', res3.ok, true);
  const draft3 = await Message.findById(res3.message_id).lean();
  okTruthy('text step produced a normal opener draft', draft3);
  okTruthy('text draft variant_label uses the opener: convention (not a voice-note draft)', draft3.variant_label?.startsWith('opener:'));
  ok('text draft carries NO voice-note metadata', draft3.outreach_metadata?.voice_note, undefined);
} finally {
  __setHaltConnectionForTest(null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ voice_note sequence steps route through createVoiceNoteTouchAndRoute, stay review-gated regardless of auto_send, only record the touch once the operator was actually notified, and existing text sequences are unaffected.');
}
