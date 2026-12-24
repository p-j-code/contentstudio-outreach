/**
 * Voice channel-selector integration + supervised-canary cap.
 *
 *   Section 1 — Regression: with selector_enabled:false (the shipped default in
 *               every env), selectOutreachChannel's output is byte-identical to
 *               pre-phase behavior — voice is NEVER offered, even when a caller
 *               explicitly puts it in priority/liveAdapters (defense-in-depth,
 *               not just an absent-from-priority accident).
 *   Section 2 — Eligibility gates, selector_enabled forced true via the test
 *               seam: below-min-deal-weight, no-prior-non-response, and
 *               outside-call-window each produce a distinct voice_ineligible:*
 *               hold reason, never a throw. An eligible lead (deal-weight met,
 *               phone present, prior non-response touch on another channel,
 *               call-window open) IS selected.
 *   Section 3 — Supervised-canary rule: assertVoiceSelectorCanaryCap
 *               (pure combinatorial matrix) AND a full `new Config(dir)` boot
 *               both prove selector_enabled:true in canary REQUIRES
 *               max_selector_calls_per_day <= 5 — fatal ConfigValidationError
 *               otherwise (including when the cap is left unset).
 *
 * Runs under AGENT_ENV=canary (so Section 3 exercises the real canary gate)
 * with a mongodb-memory-server DB.
 *
 * Run: node tests/unit/voice-selector-eligibility.test.mjs
 */

import { mkdtempSync, readFileSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AGENT_ENV = 'canary';
process.env.DRY_RUN = 'false';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';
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
function noThrow(label, fn) {
  try {
    const v = fn();
    console.log(`  ✓ ${label}`);
    pass++;
    return v;
  } catch (err) {
    console.error(`  ✗ ${label}: threw ${err?.name ?? ''} ${err?.message ?? err}`);
    fail++;
    return undefined;
  }
}
function throwsConfigValidationError(label, fn, ConfigValidationError, messageIncludes) {
  try {
    fn();
    console.error(`  ✗ ${label}: expected ConfigValidationError, returned normally`);
    fail++;
  } catch (err) {
    if (!(err instanceof ConfigValidationError)) {
      console.error(`  ✗ ${label}: threw ${err?.name ?? err} (not ConfigValidationError): ${err?.message ?? err}`);
      fail++;
      return;
    }
    const msgOk = !messageIncludes || err.message.includes(messageIncludes);
    if (msgOk) {
      console.log(`  ✓ ${label}`);
      pass++;
    } else {
      console.error(`  ✗ ${label}: message=${err.message} (expected to include ${messageIncludes})`);
      fail++;
    }
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Types } = (await import('mongoose')).default;

const BRAND = defaultBrand();

async function makeLead(overrides = {}) {
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: 'Wheatleaf Bakers',
    pipeline_stage: 'touched',
    deal_weight: 40,
    channels: { whatsapp: { number: '+910000010001', opted_in: true, verified: true, opted_in_at: new Date() } },
    ...overrides,
  });
}

/** A CONFIRMED-sent outbound touch on `channel` with no reply after it — the
 *  "prior non-response" fixture shape hasPriorNonResponseTouch() looks for. */
/**
 * `createdAt` is pinned an hour in the past rather than left to `timestamps:true`.
 *
 * hasPriorNonResponseTouch() (channel-selector.ts) looks for an inbound message
 * with `createdAt: { $gt: lastOutbound.createdAt }`. Section 2c creates the
 * outbound and its inbound reply back-to-back, so with both defaulted to "now"
 * they routinely landed in the SAME millisecond, `$gt` found nothing, and the
 * reply was invisible — the assertion then flipped depending on machine speed
 * (observed: 1 pass in 5 runs). Pinning the outbound into the past makes the
 * ordering explicit and the test deterministic. Production is unaffected: a real
 * reply is never in the same millisecond as the touch it answers.
 */
async function seedPriorNonResponseTouch(leadId, channel = 'email') {
  await Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: leadId,
    account_id: new Types.ObjectId(),
    channel,
    direction: 'outbound',
    body: 'hi there',
    approval: { status: 'sent' },
    createdAt: new Date(Date.now() - 3600_000),
  });
}

try {
  // ============================================================
  // Section 1 — Regression: selector_enabled:false is byte-identical
  // ============================================================
  console.log('\nSection 1 — Regression: voice never offered while selector_enabled is false (the shipped default)');

  ok('shipped canary config: outreach.voice.selector_enabled is false/unset', config().agent.outreach?.voice?.selector_enabled ?? false, false);

  const s1Lead = await makeLead({
    channels: {
      whatsapp: { number: '+910000010001', opted_in: true, verified: true, opted_in_at: new Date() },
      email: { address: 'owner@wheatleaf.example', verified: true, unsubscribed: false },
    },
  });
  await seedPriorNonResponseTouch(s1Lead._id, 'email');

  // Voice explicitly in priority AND liveAdapters — still never chosen while
  // selector_enabled is false, falls through to email.
  const s1 = await selectOutreachChannel({
    lead: s1Lead,
    brand: BRAND,
    priority: ['voice', 'email'],
    used: [],
    liveAdapters: ['voice', 'email'],
    whatsappFirst: false,
  });
  ok('voice+email priority, selector disabled → email chosen (voice skipped)', s1.hold, false);
  ok('...channel is email, not voice', s1.hold ? null : s1.channel, 'email');

  // Voice-only priority, selector disabled → hold with the specific disabled reason.
  const s1Lead2 = await makeLead();
  await seedPriorNonResponseTouch(s1Lead2._id, 'email');
  const s2 = await selectOutreachChannel({
    lead: s1Lead2,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
  });
  ok('voice-only priority, selector disabled → hold', s2.hold, true);
  ok('...hold reason is voice_ineligible:selector_disabled', s2.hold ? s2.reason : null, 'voice_ineligible:selector_disabled');

  // Existing non-voice fixtures must still behave identically (no priority/
  // liveAdapters mention voice at all) — the widened ChannelKind must not
  // perturb the plain WhatsApp/email/Instagram paths.
  const s1Lead3 = await makeLead({
    channels: { email: { address: 'a@b.com', verified: true, unsubscribed: false } },
  });
  const s3 = await selectOutreachChannel({
    lead: s1Lead3,
    brand: BRAND,
    priority: ['email'],
    used: [],
    liveAdapters: ['email'],
  });
  ok('plain email-only fixture unaffected by the voice addition', s3.hold, false);
  ok('...channel is email', s3.hold ? null : s3.channel, 'email');

  // ============================================================
  // Section 2 — Eligibility gates (selector_enabled forced true via test seam)
  // ============================================================
  console.log('\nSection 2 — Eligibility gates (selector_enabled:true via test override)');

  config().__setAgentOverrideForTest({
    outreach: { voice: { selector_enabled: true, selector_policy: { min_deal_weight: 30, requires_prior_non_response: true } } },
  });

  // 2a. Below min_deal_weight → hold, specific reason, never a throw.
  const leadLowWeight = await makeLead({ deal_weight: 10 });
  await seedPriorNonResponseTouch(leadLowWeight._id, 'email');
  const r2a = await selectOutreachChannel({
    lead: leadLowWeight,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
  });
  ok('2a below min_deal_weight → hold', r2a.hold, true);
  ok('2a reason', r2a.hold ? r2a.reason : null, 'voice_ineligible:below_min_deal_weight');

  // 2b. deal_weight OK, but no prior non-response touch on another channel.
  const leadNoPriorTouch = await makeLead({ deal_weight: 50 });
  const r2b = await selectOutreachChannel({
    lead: leadNoPriorTouch,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
  });
  ok('2b no prior non-response touch → hold', r2b.hold, true);
  ok('2b reason', r2b.hold ? r2b.reason : null, 'voice_ineligible:no_prior_non_response');

  // 2c. A prior touch exists but the lead already REPLIED to it → still counts
  // as "no prior non-response" (the reply disqualifies it).
  const leadReplied = await makeLead({ deal_weight: 50 });
  await seedPriorNonResponseTouch(leadReplied._id, 'email');
  await Message.create({
    conversation_id: new Types.ObjectId(),
    lead_id: leadReplied._id,
    account_id: new Types.ObjectId(),
    channel: 'email',
    direction: 'inbound',
    body: 'haan bataiye',
  });
  const r2c = await selectOutreachChannel({
    lead: leadReplied,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
  });
  ok('2c prior touch already replied to → hold (reply disqualifies it)', r2c.hold, true);
  ok('2c reason', r2c.hold ? r2c.reason : null, 'voice_ineligible:no_prior_non_response');

  // 2d. Everything else OK, but the call window is explicitly closed.
  const leadOutsideWindow = await makeLead({ deal_weight: 50 });
  await seedPriorNonResponseTouch(leadOutsideWindow._id, 'email');
  // A window that is never open (start === end at midnight-crossing degenerates
  // to "never" per _checkWorkingHoursWindow's exclusive-end semantics: start=00:00
  // end=00:00 → nowMin >= 0 && nowMin < 0 is always false for the normal-window
  // branch since startMin(0) <= endMin(0) is true, i.e. non-crossing 0..0).
  const neverOpenWindow = { start: '00:00', end: '00:00', tz: 'Asia/Kolkata' };
  const r2d = await selectOutreachChannel({
    lead: leadOutsideWindow,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
    voiceWorkingHours: neverOpenWindow,
  });
  ok('2d outside call window → hold', r2d.hold, true);
  ok('2d reason', r2d.hold ? r2d.reason : null, 'voice_ineligible:outside_call_window');

  // 2e. Happy path — deal-weight met, phone present, prior non-response touch,
  // call window open (unset voiceWorkingHours = no restriction) → selected.
  const leadEligible = await makeLead({ deal_weight: 50 });
  await seedPriorNonResponseTouch(leadEligible._id, 'email');
  const r2e = await selectOutreachChannel({
    lead: leadEligible,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
  });
  ok('2e eligible lead → NOT held', r2e.hold, false);
  ok('2e channel is voice', r2e.hold ? null : r2e.channel, 'voice');

  // 2f. Happy path with an explicit ALWAYS-open window too.
  const leadEligible2 = await makeLead({ deal_weight: 50 });
  await seedPriorNonResponseTouch(leadEligible2._id, 'email');
  const alwaysOpenWindow = { start: '00:00', end: '23:59', tz: 'Asia/Kolkata' };
  const r2f = await selectOutreachChannel({
    lead: leadEligible2,
    brand: BRAND,
    priority: ['voice'],
    used: [],
    liveAdapters: ['voice'],
    voiceWorkingHours: alwaysOpenWindow,
  });
  ok('2f eligible lead + explicit always-open window → NOT held', r2f.hold, false);
  ok('2f channel is voice', r2f.hold ? null : r2f.channel, 'voice');

  // Revert the test override so later sections (and other processes reusing the
  // singleton, if any) see the shipped default again.
  config().__setAgentOverrideForTest({ outreach: { voice: { selector_enabled: false } } });

  // ============================================================
  // Section 3 — Supervised-canary cap
  // ============================================================
  console.log('\nSection 3 — Supervised-canary rule: selector_enabled:true in canary requires max_selector_calls_per_day <= 5');

  const { assertVoiceSelectorCanaryCap } = await import('../../dist/config/schemas.js');
  const { Config, ConfigValidationError } = await import('../../dist/config/loader.js');

  noThrow('3a cap=3, canary, enabled → ok', () => assertVoiceSelectorCanaryCap(true, 3, 'canary'));
  noThrow('3b cap=5 (boundary), canary, enabled → ok', () => assertVoiceSelectorCanaryCap(true, 5, 'canary'));
  throwsConfigValidationError('3c cap=6, canary, enabled → FATAL', () => assertVoiceSelectorCanaryCap(true, 6, 'canary'), ConfigValidationError, 'max_selector_calls_per_day');
  throwsConfigValidationError('3d cap unset, canary, enabled → FATAL (unset is a violation, not permissive)', () => assertVoiceSelectorCanaryCap(true, undefined, 'canary'), ConfigValidationError, 'max_selector_calls_per_day');
  noThrow('3e cap=10, canary, DISABLED → ok (no-op when selector_enabled is not true)', () => assertVoiceSelectorCanaryCap(false, 10, 'canary'));
  noThrow('3f cap=undefined, canary, DISABLED → ok', () => assertVoiceSelectorCanaryCap(undefined, undefined, 'canary'));
  noThrow('3g cap=10, enabled, OUTSIDE canary (e.g. staging) → ok (no-op outside canary)', () => assertVoiceSelectorCanaryCap(true, 10, 'staging'));

  console.log('\nSection 3b — end-to-end boot via new Config(dir)');
  const REAL_CONFIG_DIR = join(process.cwd(), 'config');
  const roots = [];
  function freshConfigDir() {
    const d = mkdtempSync(join(tmpdir(), 'outreach-voice-selector-cap-'));
    cpSync(REAL_CONFIG_DIR, d, { recursive: true });
    roots.push(d);
    return d;
  }
  // The shipped canary overlay already has a top-level `outreach:` key (with a
  // `voice:` sub-block) — inject additional lines UNDER the existing
  // `  voice:\n    shadow_in_nonprod: true` block rather than appending a
  // second top-level `outreach:` key (which YAML rejects as a duplicate key).
  function injectCanaryVoiceSelector(dir, extraLines) {
    const path = join(dir, 'overlays', 'agent.canary.overlay.yaml');
    const original = readFileSync(path, 'utf-8');
    const marker = '  voice:\n    shadow_in_nonprod: true\n';
    if (!original.includes(marker)) {
      throw new Error('test fixture assumption broken: canary overlay voice block shape changed');
    }
    writeFileSync(path, original.replace(marker, `${marker}${extraLines}`));
  }

  const badDir = freshConfigDir();
  injectCanaryVoiceSelector(badDir, '    selector_enabled: true\n    max_selector_calls_per_day: 10\n');
  throwsConfigValidationError(
    'new Config(dir) with selector_enabled:true + cap:10 in canary → FATAL at boot',
    () => new Config(badDir),
    ConfigValidationError,
    'max_selector_calls_per_day',
  );

  const unsetCapDir = freshConfigDir();
  injectCanaryVoiceSelector(unsetCapDir, '    selector_enabled: true\n');
  throwsConfigValidationError(
    'new Config(dir) with selector_enabled:true + NO cap in canary → FATAL at boot',
    () => new Config(unsetCapDir),
    ConfigValidationError,
    'max_selector_calls_per_day',
  );

  const goodDir = freshConfigDir();
  injectCanaryVoiceSelector(goodDir, '    selector_enabled: true\n    max_selector_calls_per_day: 5\n');
  const goodCfg = noThrow('new Config(dir) with selector_enabled:true + cap:5 in canary → boots clean', () => new Config(goodDir));
  ok('...selector_enabled reads true', goodCfg?.agent?.outreach?.voice?.selector_enabled, true);
  ok('...max_selector_calls_per_day reads 5', goodCfg?.agent?.outreach?.voice?.max_selector_calls_per_day, 5);

  const shippedDir = freshConfigDir();
  noThrow('new Config(dir) with the SHIPPED (untouched) canary overlay → boots clean', () => new Config(shippedDir));

  for (const d of roots) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
} finally {
  await stopTestMongo();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
