/**
 * WhatsApp voice-note approval + dispatch.
 *
 * Proves the full voice-note send path, end to end, with no real Meta or
 * Telegram network call:
 *
 *   Section 1 — createVoiceNoteTouchAndRoute() generates + persists an
 *               APPROVAL-GATED draft: review mode, status 'pending' (never auto),
 *               channel whatsapp, variant_label persisted,
 *               and the synthesized audio (base64 + mime + provider) on the draft.
 *   Section 2 — The approval card carries an audio preview: the synthesized bytes
 *               are sent to the operator as a Telegram audio message (spy), and the
 *               card text renders the voice-note indicator + "Spoken script".
 *   Section 3 — No auto-send bypass: a still-pending draft is NOT dispatchable; only
 *               after approve (dispatchApprovedDraft) does executeDispatch → guardSend
 *               → the adapter's MEDIA send run — the adapter (test-doubled) receives
 *               the audio bytes + mime, and canSend is consulted with isTemplate:false
 *               (a voice note is a free-form send → the opt-in/24h gate applies).
 *   Section 4 — Suppressed correctly under the EXISTING guardSend gates (not
 *               reimplemented): kill-switch (halted), whitelist_block, and dry_run
 *               each stop the audio send before the adapter — exactly like a text WA send.
 *   Section 5 — The REAL WhatsAppAdapter: its shadow branch handles audio with no
 *               network (criterion 5), and its Meta two-step media flow (upload →
 *               media_id → type:'audio' payload) matches Meta's Cloud API shapes,
 *               driven by the __setWhatsAppFetch seam.
 *
 * Runs under AGENT_ENV=staging (WhatsApp resolves live + out of guardSend shadow —
 * the precedent) with AI_PROVIDER_MODE=mock (deterministic TTS), a
 * mongodb-memory-server DB, an in-memory halt connection, a test-doubled WA adapter,
 * and spied Telegram send methods. Wired into test:unit.
 *
 * Run: node tests/unit/whatsapp-voice-note-dispatch.test.mjs
 */

process.env.AGENT_ENV = 'staging';
process.env.DRY_RUN = 'false'; // staging really "sends" (through the test double)
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
// NOTE: DISABLE_TELEGRAM_SEND is deliberately LEFT UNSET so notify() +
// sendVoiceNotePreviewToOperator() reach the spied telegram methods (mirrors
// tests/unit/brand-ops-surfaces.test.mjs). No real Telegram call is made — the methods are
// replaced below. The integration bootstrap (_setup.mjs) sets it back to '1', so
// it is deleted AGAIN after startTestMongo() below, right before the spies.
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'hello@outreach.acme.example';
process.env.EMAIL_INBOUND_SECRET ||= 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET ||= 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET ||= 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'stub-content-posted-secret';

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

// ---- Mongo (in-memory) ----
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

// The bootstrap above re-sets DISABLE_TELEGRAM_SEND=1; drop it so the spied
// telegram methods (below) actually receive the card + audio-preview sends.
delete process.env.DISABLE_TELEGRAM_SEND;

// ---- Under-test modules ----
const { defaultBrand } = await import('../../dist/config/brand.js');
const { clearEnvCache } = await import('../../dist/utils/env.js');
const { setHalt, __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
const { __setChannelAdapterForTest } = await import('../../dist/channels/registry.js');
const {
  getWhatsAppAdapter,
  __setWhatsAppFetch,
  buildAudioPayload,
  uploadAudioMedia,
} = await import('../../dist/channels/whatsapp-adapter.js');
const {
  createVoiceNoteTouchAndRoute,
  dispatchApprovedDraft,
  executeDispatch,
} = await import('../../dist/conversation/orchestrator.js');
const { buildApprovalCard } = await import('../../dist/telegram/cards/approval-card.js');
const { MOCK_INTRO_CLIP_BYTES } = await import('../../dist/conversation/voice-note-generator.js');
const { bot } = await import('../../dist/telegram/bot.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');

const BRAND = defaultBrand();
__setHaltConnectionForTest(makeHaltConn());

// A number present in the shipped staging whatsapp whitelist (config/whitelist/
// contacts.staging.yaml) so guardSend's whitelist gate ALLOWS the happy path.
const WHITELISTED_WA = '+91XXXXXXXXXX';
const NON_WHITELISTED_WA = '+910000010297';

// The controlled script (bypasses copy generation — dispatch is what we test here;
// generation itself is covered by tests/unit/voice-note-generator.test.mjs). 'kb' source →
// grounding-check runs price-guard only, and there is no price → passes clean.
const SCRIPT_OVERRIDE = {
  script: 'Namaste Wheatleaf Bakers! Acme se — do minute ka ek chhota sa idea share karna tha. Reply mil sakta hai?',
  source: 'kb',
  variant_label: 'opener:wa_template:soft_intro/A',
};

// ---- Telegram spies (no DISABLE_TELEGRAM_SEND → real methods, replaced here) ----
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

async function makeWaAccount(key) {
  return Account.create({
    account_key: key,
    channel: 'whatsapp',
    persona: 'brand_team',
    identifier: '123456789012345', // phone_number_id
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

async function makeWaLead(number) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: { whatsapp: { number, opted_in: true, opted_in_at: new Date() } },
  });
}

try {
  const account = await makeWaAccount('wa-voice-note');

  // ============================================================
  // Section 1 — Draft is generated + approval-gated + persists the audio
  // ============================================================
  console.log('\nSection 1 — createVoiceNoteTouchAndRoute persists an approval-gated voice-note draft');
  const lead = await makeWaLead(WHITELISTED_WA);
  const res = await createVoiceNoteTouchAndRoute({
    lead,
    account_id: account._id,
    angle: 'soft_intro',
    scriptOverride: SCRIPT_OVERRIDE,
  });
  ok('createVoiceNoteTouchAndRoute returns ok', res.ok, true);
  okTruthy('a draft_id was returned', res.draft_id);

  const draft = await Message.findById(res.draft_id).lean();
  okTruthy('draft persisted', draft);
  ok('draft channel is whatsapp', draft.channel, 'whatsapp');
  ok('draft direction is outbound', draft.direction, 'outbound');
  ok('draft approval mode is review (never auto)', draft.approval.mode, 'review');
  ok('draft approval status is pending (awaits operator)', draft.approval.status, 'pending');
  ok('variant_label persisted', draft.variant_label, SCRIPT_OVERRIDE.variant_label);
  const vn = draft.outreach_metadata?.voice_note;
  okTruthy('outreach_metadata.voice_note present', vn);
  okTruthy('voice_note carries base64 audio', vn?.audio_base64);
  ok('voice_note mime_type is audio/mpeg', vn?.mime_type, 'audio/mpeg');
  ok('voice_note provider is mock', vn?.provider, 'mock');
  ok('voice_note intro_clip_included true', vn?.intro_clip_included, true);
  ok('voice_note angle carried', vn?.angle, 'soft_intro');
  const decoded = Buffer.from(vn.audio_base64, 'base64');
  okTruthy('decoded audio has the Alex intro prepended', decoded.subarray(0, MOCK_INTRO_CLIP_BYTES.length).equals(MOCK_INTRO_CLIP_BYTES));

  // ============================================================
  // Section 2 — Approval card carries an audio preview
  // ============================================================
  console.log('\nSection 2 — Approval card + audio preview (Telegram spies)');
  okTruthy('an audio preview was sent to the operator', sentAudio.length >= 1);
  okTruthy('the audio preview carries real bytes (Buffer)', Buffer.isBuffer(sentAudio[0]?.media?.source));
  okTruthy('the audio preview bytes are non-empty', (sentAudio[0]?.media?.source?.length ?? 0) > 0);
  const cardMsg = sentMessages.find((m) => typeof m.text === 'string' && m.text.includes('Voice note'));
  okTruthy('the approval card was sent', cardMsg);
  okTruthy('card text flags the audio preview', cardMsg?.text.includes('audio preview'));
  okTruthy('card labels the body as the spoken script', cardMsg?.text.includes('Spoken script'));
  okTruthy('card keeps the approval keyboard (Send/Edit/Reject)', cardMsg?.opts?.reply_markup);

  // Pure card render (belt-and-suspenders): the voice_note indicator line.
  const card = buildApprovalCard({
    brand: BRAND,
    draft_id: 'x',
    stage: 'voice_note_touch',
    lead_summary: 'Wheatleaf Bakers (touched)',
    deal_weight: 40,
    channel_label: 'whatsapp',
    variant_label: SCRIPT_OVERRIDE.variant_label,
    body: SCRIPT_OVERRIDE.script,
    voice_note: { mime_type: 'audio/mpeg', provider: 'mock', intro_clip_included: true },
  });
  okTruthy('buildApprovalCard renders the 🎙️ voice-note indicator', card.text.includes('🎙️'));
  okTruthy('buildApprovalCard names the media type', card.text.includes('audio/mpeg'));

  // ============================================================
  // Section 3 — No auto-send; approve → executeDispatch → adapter media send
  // ============================================================
  console.log('\nSection 3 — approve → executeDispatch → guardSend → adapter media send (test-doubled)');
  const sendCalls = [];
  const canSendCalls = [];
  __setChannelAdapterForTest('whatsapp', {
    kind: 'whatsapp',
    accountId: 'fake',
    async send(m) { sendCalls.push(m); return { ok: true, provider_message_id: 'fake-vn-123' }; },
    async canSend(to, opts) { canSendCalls.push({ to, opts }); return { ok: true }; },
    onInbound() {},
  });

  // (a) No auto-send bypass: a pending draft cannot be dispatched (claim requires
  //     queued/approved — 'pending' is not claimable).
  const beforePending = sendCalls.length;
  const pendingExec = await executeDispatch(res.draft_id);
  // The claim still refuses a 'pending' draft (that is what the next assertion
  // proves — the adapter is never reached). What changed is the REPORTED reason:
  // this used to fall through to `already_sent`, which is `ok: true` and a lie
  // for a draft that was never sent — a caller like the touch runner would
  // advance its sequence on it. executeDispatch now returns ok:false with an
  // explicit "not proof of delivery" reason, so assert BOTH halves of the real
  // contract: not dispatched, and not falsely reported as delivered.
  ok('a still-pending voice note is NOT reported as delivered', pendingExec.ok, false);
  ok('a still-pending voice note is NOT auto-dispatched', pendingExec.reason, 'channel_adapter_error');
  ok('adapter NOT called for a pending (unapproved) draft', sendCalls.length, beforePending);

  // (b) Operator approves (dispatchApprovedDraft is exactly what the "Send" button
  //     calls) → worker runs executeDispatch.
  const disp = await dispatchApprovedDraft(res.draft_id);
  ok('dispatchApprovedDraft queues the approved voice note', disp.ok, true);
  okTruthy('dispatch reports queued', disp.queued);
  const exec = await executeDispatch(res.draft_id);
  ok('executeDispatch returns ok', exec.ok, true);
  ok('the test-doubled adapter received exactly one media send', sendCalls.length, beforePending + 1);
  const sent = sendCalls[0];
  okTruthy('adapter send carried the audio', sent.audio);
  okTruthy('audio.bytes is a Buffer', Buffer.isBuffer(sent.audio?.bytes));
  ok('audio.mime_type is audio/mpeg', sent.audio?.mime_type, 'audio/mpeg');
  ok('audio bytes match the persisted clip', sent.audio?.bytes?.toString('base64'), vn.audio_base64);
  ok('the spoken script rides as the body', sent.body, SCRIPT_OVERRIDE.script);
  okTruthy('canSend was consulted before send', canSendCalls.length >= 1);
  ok('canSend called with isTemplate:false (free-form → opt-in/24h gate applies)', canSendCalls[0].opts?.isTemplate, false);

  const sentDraft = await Message.findById(res.draft_id).lean();
  ok('draft marked sent', sentDraft.approval.status, 'sent');
  ok('variant_label intact post-send (bandit loop)', sentDraft.variant_label, SCRIPT_OVERRIDE.variant_label);

  // ============================================================
  // Section 4 — Suppression under the existing guardSend gates
  // ============================================================
  console.log('\nSection 4 — suppressed under kill-switch / whitelist / dry-run (guardSend, not reimplemented)');

  async function freshApprovedVoiceNote(toNumber) {
    const l = await makeWaLead(toNumber);
    const r = await createVoiceNoteTouchAndRoute({
      lead: l,
      account_id: account._id,
      angle: 'soft_intro',
      scriptOverride: SCRIPT_OVERRIDE,
    });
    await dispatchApprovedDraft(r.draft_id); // → status 'queued'
    return r.draft_id;
  }

  // (a) Kill-switch.
  const killedId = await freshApprovedVoiceNote(WHITELISTED_WA);
  const beforeKill = sendCalls.length;
  await setHalt('paused', true);
  const killedExec = await executeDispatch(killedId);
  await setHalt('paused', false);
  ok('kill-switch suppresses the voice note (halted)', killedExec.reason, 'halted');
  ok('adapter NOT called while killed', sendCalls.length, beforeKill);

  // (b) Whitelist block (recipient not in the staging whitelist).
  const strangerId = await freshApprovedVoiceNote(NON_WHITELISTED_WA);
  const beforeStranger = sendCalls.length;
  const strangerExec = await executeDispatch(strangerId);
  ok('non-whitelisted recipient is whitelist-blocked', strangerExec.reason, 'whitelist_block');
  ok('adapter NOT called for a non-whitelisted recipient', sendCalls.length, beforeStranger);

  // (c) Dry-run.
  const dryId = await freshApprovedVoiceNote(WHITELISTED_WA);
  const beforeDry = sendCalls.length;
  process.env.DRY_RUN = 'true';
  clearEnvCache();
  const dryExec = await executeDispatch(dryId);
  process.env.DRY_RUN = 'false';
  clearEnvCache();
  ok('dry-run suppresses the voice note', dryExec.reason, 'dry_run');
  ok('adapter NOT called under dry-run', sendCalls.length, beforeDry);

  __setChannelAdapterForTest('whatsapp', null); // restore the real adapter

  // ============================================================
  // Section 5 — The REAL adapter: shadow branch + Meta two-step media flow
  // ============================================================
  console.log('\nSection 5 — real WhatsAppAdapter shadow branch + Meta media upload/send shapes');
  const adapter = getWhatsAppAdapter();

  // (a) Shadow branch handles audio with NO Meta network call.:
  // the adapter now resolves shadow through the SINGLE source
  // `isChannelHeldInShadow` (the same guardSend uses), NOT its old env-global
  // `shadow_in_nonprod` self-decision. Staging WA is deliberately NOT held in
  // shadow (go-live), so we force shadow_mode on to exercise the branch — and
  // the result is now an EXPLICIT { ok:true, shadow:true } with NO fabricated
  // `shadow_audio_<ts>` id.
  const { config: cfgLoader } = await import('../../dist/config/loader.js');
  cfgLoader().__setAgentOverrideForTest({ shadow_mode: true });
  let fetchCalls = 0;
  __setWhatsAppFetch(async () => {
    fetchCalls++;
    return { ok: true, json: async () => ({}) };
  });
  const shadowRes = await adapter.send({
    to: WHITELISTED_WA,
    body: SCRIPT_OVERRIDE.script,
    account_id: '',
    audio: { bytes: Buffer.from('fake-audio-bytes'), mime_type: 'audio/mpeg' },
    metadata: { lead_id: 'l', draft_id: 'd', brand: BRAND },
  });
  ok('held-in-shadow send of a voice note returns ok', shadowRes.ok, true);
  ok('shadow result is an explicit shadow:true marker (no fabricated id)', shadowRes.shadow, true);
  ok('shadow result has NO fabricated provider_message_id', shadowRes.provider_message_id, undefined);
  ok('NO Meta network call was made in shadow', fetchCalls, 0);
  cfgLoader().__setAgentOverrideForTest({ shadow_mode: false });

  // (b) Real Meta two-step flow: upload → media_id, then the type:'audio' payload.
  const fetchLog = [];
  __setWhatsAppFetch(async (url, init) => {
    fetchLog.push({ url: String(url), method: init?.method, body: init?.body });
    return { ok: true, json: async () => ({ id: 'MEDIA_ABC123' }) };
  });
  const up = await uploadAudioMedia(
    'https://graph.facebook.com/v21.0/123456789012345/media',
    'TEST_TOKEN',
    { bytes: Buffer.from('opus-or-mp3-bytes'), mime_type: 'audio/mpeg' },
  );
  ok('uploadAudioMedia returns ok', up.ok, true);
  ok('uploadAudioMedia returns the media_id', up.media_id, 'MEDIA_ABC123');
  ok('exactly one upload call', fetchLog.length, 1);
  okTruthy('upload targets the /media endpoint', fetchLog[0].url.includes('/media'));
  ok('upload is a POST', fetchLog[0].method, 'POST');
  okTruthy('upload body is multipart FormData', fetchLog[0].body instanceof FormData);
  ok('form declares messaging_product=whatsapp', fetchLog[0].body.get('messaging_product'), 'whatsapp');
  ok('form declares the audio mime type', fetchLog[0].body.get('type'), 'audio/mpeg');
  okTruthy('form carries the file part', fetchLog[0].body.get('file'));

  const payload = buildAudioPayload('910000010149', 'MEDIA_ABC123');
  ok('audio payload messaging_product', payload.messaging_product, 'whatsapp');
  ok('audio payload type is audio', payload.type, 'audio');
  ok('audio payload references the media_id', payload.audio.id, 'MEDIA_ABC123');
  ok('audio payload targets the recipient', payload.to, '910000010149');

  // (c) Upload failure surfaces a clean error (non-throwing).
  __setWhatsAppFetch(async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'unsupported codec' } }) }));
  const upFail = await uploadAudioMedia('https://graph.facebook.com/v21.0/x/media', 'T', { bytes: Buffer.from('x'), mime_type: 'audio/mpeg' });
  ok('upload failure returns ok:false', upFail.ok, false);
  okTruthy('upload failure carries the Meta error message', String(upFail.error).includes('unsupported codec'));

  __setWhatsAppFetch(fetch); // restore
} finally {
  __setHaltConnectionForTest(null);
  __setChannelAdapterForTest('whatsapp', null);
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
