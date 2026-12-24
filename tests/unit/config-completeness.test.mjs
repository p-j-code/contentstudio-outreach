/**
 * dead-key reckoning + AGENT_ENV split-brain + volume/voice
 * wiring.
 *
 * Section 1 — AGENT_ENV consistency: env()'s AGENT_ENV updates on
 *   process.env mutation + clearEnvCache() (the shared signal source), and a
 *   static source check confirms email-adapter.ts / brand-scope.ts read
 *   `env().AGENT_ENV`, never raw `process.env.AGENT_ENV` (the split-brain the
 *   phase closed). email-adapter.ts's real branch (getResend()) isn't
 *   exported and only reachable via a live-ish Resend network call, so the
 *   source check stands in for exercising it directly — the live-Mongo
 *   behavioral half of this invariant (attachBrandGuard's warn/silent flip)
 *   is already covered end-to-end by tests/unit/brand-scope.test.mjs Section 3.
 * Section 2 — ApprovalStage/approval_matrix drift: an unrecognized stage key
 *   fails ApprovalMatrixSchema validation fatally, naming the file/layer.
 * Section 3 — ${VAR} interpolation: an unset env var interpolates to '' and
 *   is reported as missing (never left as a literal ${VAR}).
 * Section 4 — kb thresholds: isKbMatchTrusted(confidence) flips as
 *   kb.ai_fallback_threshold moves across a fixed confidence value.
 * Section 5 — volume.* intake caps: checkIntakeCaps() (the extracted helper
 *   the discovery worker's job handler calls before executeDiscovery) trips
 *   daily/weekly independently and clears with no fixtures. Tested at the
 *   helper level, not through a live BullMQ worker — lighter weight, same
 *   assertion surface (worker-level wiring is a 4-line early-return around
 *   this exact call, see src/jobs/workers/discovery.ts).
 * Section 6 — outreach.voice.enabled gate: config off forces the mock branch
 *   even when isMockCall() would independently say "dial real"; config on +
 *   mock-outside-local alerts the operator exactly once per process.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/config-completeness.test.mjs
 */

import '../helpers/env-preamble.mjs';
import { readFileSync } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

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

function okTrue(label, cond) {
  ok(label, cond === true, true);
}

// ── Imports (compiled artifacts) ────────────────────────────────────────────
const { clearEnvCache, env } = await import('../../dist/utils/env.js');
const { config, ConfigValidationError } = await import('../../dist/config/loader.js');
const { validateConfig, ApprovalMatrixSchema, ApprovalMatrixOverlaySchema } = await import('../../dist/config/schemas.js');
const { interpolateEnvVars } = await import('../../dist/utils/interpolate-env.js');
const { isKbMatchTrusted } = await import('../../dist/conversation/kb-matcher.js');
const { checkIntakeCaps } = await import('../../dist/jobs/workers/discovery.js');
const { DiscoveryRun } = await import('../../dist/db/models/discovery-run.js');
const { VoiceAdapter } = await import('../../dist/channels/voice-adapter.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== Section 1 — AGENT_ENV consistency (split-brain fix) ===');

ok('precondition: env().AGENT_ENV starts local', env().AGENT_ENV, 'local');

process.env.AGENT_ENV = 'staging';
process.env.EMAIL_INBOUND_SECRET = 'stub-email-inbound-secret';
process.env.UNSUBSCRIBE_SECRET = 'stub-unsub-secret';
process.env.RESEND_WEBHOOK_SECRET = 'stub-resend-webhook-secret';
process.env.CONTENT_POSTED_WEBHOOK_SECRET = 'stub-content-posted-secret';
clearEnvCache();
ok('env() re-parses AGENT_ENV after clearEnvCache()', env().AGENT_ENV, 'staging');

process.env.AGENT_ENV = 'local';
clearEnvCache();
ok('env() flips back to local (not a one-shot)', env().AGENT_ENV, 'local');

// Static check: the fix is that both files read the memoized env() seam, not
// a raw process.env.AGENT_ENV read that could disagree with it after a
// clearEnvCache()-only mutation.
const emailAdapterSrc = readFileSync('src/channels/email-adapter.ts', 'utf-8');
const brandScopeSrc = readFileSync('src/db/brand-scope.ts', 'utf-8');
// Both files read AGENT_ENV off the memoized env() seam — either the
// literal `env().AGENT_ENV` (email-adapter.ts) or a destructured `const e =
// env(); e.AGENT_ENV` (brand-scope.ts's isDevMode()) — never a raw
// `process.env.AGENT_ENV`.
const ENV_SEAM_RE = /\benv\(\)\.AGENT_ENV\b|\be\.AGENT_ENV\b/;
okTrue('email-adapter.ts reads AGENT_ENV via the env() seam', ENV_SEAM_RE.test(emailAdapterSrc));
okTrue('email-adapter.ts has no raw process.env.AGENT_ENV read', !emailAdapterSrc.includes('process.env.AGENT_ENV'));
okTrue('brand-scope.ts reads AGENT_ENV via the env() seam', ENV_SEAM_RE.test(brandScopeSrc));
okTrue('brand-scope.ts has no raw process.env.AGENT_ENV read', !brandScopeSrc.includes('process.env.AGENT_ENV'));

// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== Section 2 — ApprovalStage/approval_matrix drift ===');

const VALID_APPROVAL_MATRIX = {
  approval_matrix: {
    first_touch_cold: { mode: 'review' },
  },
  global_overrides: {
    low_confidence_threshold: 0.7,
    high_value_lead_threshold: 80,
    kill_switch: false,
    max_auto_discount_pct: 0,
  },
  learning_promotions: {
    auto_flip_to_auto_after: {
      consecutive_approvals: 30,
      approval_rate_min: 0.95,
      sample_window_days: 14,
    },
  },
};

try {
  validateConfig(VALID_APPROVAL_MATRIX, ApprovalMatrixSchema, 'approval_matrix.yaml', 'approval_matrix');
  ok('valid approval_matrix.yaml passes', true, true);
} catch (err) {
  console.error(`  ✗ valid approval_matrix.yaml passes: threw ${err?.message ?? err}`);
  fail++;
}

const DRIFTED_APPROVAL_MATRIX = {
  ...VALID_APPROVAL_MATRIX,
  approval_matrix: {
    ...VALID_APPROVAL_MATRIX.approval_matrix,
    totally_unrecognized_stage: { mode: 'auto' },
  },
};

try {
  validateConfig(DRIFTED_APPROVAL_MATRIX, ApprovalMatrixSchema, 'approval_matrix.yaml', 'approval_matrix');
  console.error('  ✗ unrecognized stage key fails validation: expected ConfigValidationError, returned normally');
  fail++;
} catch (err) {
  const isTyped = err instanceof ConfigValidationError;
  okTrue('unrecognized stage key fails validation (typed ConfigValidationError)', isTyped);
  if (isTyped) {
    ok('error names the file', err.file, 'approval_matrix.yaml');
    ok('error names the layer', err.layer, 'approval_matrix');
    okTrue(
      'error message names the offending key path',
      err.message.includes('totally_unrecognized_stage'),
    );
  }
}

// An overlay may name only the stages it changes, but each one in full.
const overlayError = (stages) => {
  try {
    validateConfig({ approval_matrix: stages }, ApprovalMatrixOverlaySchema, 'overlay.yaml', 'overlay');
    return null;
  } catch (err) {
    return err.message;
  }
};
ok('overlay may leave stages out', overlayError({ first_touch_cold: { mode: 'review' } }), null);
okTrue(
  'overlay stage without a mode is rejected',
  overlayError({ first_touch_cold: { timeout_hours: 4 } })?.includes('approval_matrix.first_touch_cold.mode') ?? false,
);

// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== Section 3 — ${VAR} interpolation ===');

delete process.env.SOME_UNSET_VAR_P1B;
const interpolated = interpolateEnvVars('prefix-${SOME_UNSET_VAR_P1B}-suffix');
ok('unset ${VAR} interpolates to empty string', interpolated.value, 'prefix--suffix');
ok('unset ${VAR} name is reported as missing', interpolated.missing.includes('SOME_UNSET_VAR_P1B'), true);
okTrue('interpolated value never contains a literal unresolved ${VAR}', !interpolated.value.includes('${'));

process.env.SOME_SET_VAR_P1B = 'resolved';
const resolved = interpolateEnvVars('${SOME_SET_VAR_P1B}');
ok('set ${VAR} interpolates to its value', resolved.value, 'resolved');
ok('set ${VAR} is not reported as missing', resolved.missing.length, 0);

// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== Section 4 — kb.ai_fallback_threshold moves the trust boundary ===');

const CONFIDENCE = 0.80; // e.g. a multi_overlap KB match

config().__setAgentOverrideForTest({ kb: { ai_fallback_threshold: 0.70 } });
okTrue('low threshold (0.70): confidence 0.80 is trusted', isKbMatchTrusted(CONFIDENCE));

config().__setAgentOverrideForTest({ kb: { ai_fallback_threshold: 0.90 } });
okTrue('high threshold (0.90): confidence 0.80 is NOT trusted', !isKbMatchTrusted(CONFIDENCE));

// restore default for later sections
config().__setAgentOverrideForTest({ kb: { ai_fallback_threshold: 0.78 } });

// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== Sections 5-6 — Mongo-backed (volume caps + voice gate) ===');

mongoose.set('autoIndex', false);
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'test_p1b_config_completeness' });

try {
  console.log('\n--- Section 5 — volume.* intake caps ---');

  config().__setAgentOverrideForTest({ volume: { daily_lead_intake_cap: 1, weekly_intake_cap: 1000 } });
  await DiscoveryRun.create({
    brand: 'p1b-daily-brand',
    source: 'mock',
    geo: 'Pune',
    new_leads_created: 5,
    started_at: new Date(),
  });
  const dailyCheck = await checkIntakeCaps('p1b-daily-brand');
  okTrue('daily cap reached when today already exceeds it', dailyCheck.reached);
  ok('daily cap reason string', dailyCheck.reason, 'daily_lead_intake_cap_reached');

  config().__setAgentOverrideForTest({ volume: { daily_lead_intake_cap: 1000, weekly_intake_cap: 1 } });
  await DiscoveryRun.create({
    brand: 'p1b-weekly-brand',
    source: 'mock',
    geo: 'Pune',
    new_leads_created: 5,
    started_at: new Date(Date.now() - 3 * 24 * 3600 * 1000),
  });
  const weeklyCheck = await checkIntakeCaps('p1b-weekly-brand');
  okTrue('weekly cap reached from a 3-day-old run, daily unaffected', weeklyCheck.reached);
  ok('weekly cap reason string', weeklyCheck.reason, 'weekly_intake_cap_reached');

  config().__setAgentOverrideForTest({ volume: { daily_lead_intake_cap: 50, weekly_intake_cap: 280 } });
  const cleanCheck = await checkIntakeCaps('p1b-clean-brand');
  ok('no fixtures for this brand: caps not reached', cleanCheck.reached, false);

  console.log('\n--- Section 6 — outreach.voice.enabled gate ---');

  const voiceMsg = {
    to: '+910000010001',
    body: 'test call',
    account_id: new mongoose.Types.ObjectId().toString(),
    metadata: {
      lead_id: new mongoose.Types.ObjectId().toString(),
      draft_id: new mongoose.Types.ObjectId().toString(),
      brand: 'acme',
    },
  };

  // Case A: voice.enabled=false — must force mock even though isMockCall()
  // would independently say "dial real" (live mode + both provider keys set).
  process.env.AI_PROVIDER_MODE = 'live';
  process.env.VOICE_TELEPHONY_API_KEY = 'stub-telephony-key';
  process.env.VOICE_AGENT_API_KEY = 'stub-agent-key';
  clearEnvCache();
  config().__setAgentOverrideForTest({ outreach: { voice: { enabled: false } } });

  const adapterA = new VoiceAdapter();
  const resultA = await adapterA.send(voiceMsg);
  okTrue('voice.enabled=false: send() succeeds', resultA.ok === true);
  const callLogA = await CallLog.findOne({ account_id: voiceMsg.account_id }).lean();
  okTrue('voice.enabled=false: CallLog persisted', Boolean(callLogA));
  ok('voice.enabled=false: CallLog.mock is true (sendMock, not sendReal)', callLogA?.mock, true);

  // Case B: voice.enabled=true + isMockCall()===true (still AI_PROVIDER_MODE
  // live/keys present from Case A would make isMockCall() false — force mock
  // explicitly) + AGENT_ENV!=='local' — alerts the operator exactly once
  // across two sends in the same process (module-level dedup guard).
  process.env.AI_PROVIDER_MODE = 'mock';
  process.env.AGENT_ENV = 'staging';
  clearEnvCache();
  config().__setAgentOverrideForTest({ outreach: { voice: { enabled: true } } });

  const alerts = [];
  __setCriticalSendFnForTest(async (brand, message) => {
    alerts.push({ brand, message });
    return true;
  });

  const adapterB = new VoiceAdapter();
  const accountIdB1 = new mongoose.Types.ObjectId().toString();
  const accountIdB2 = new mongoose.Types.ObjectId().toString();
  const voiceMsgB1 = {
    ...voiceMsg,
    account_id: accountIdB1,
    metadata: { ...voiceMsg.metadata, lead_id: new mongoose.Types.ObjectId().toString() },
  };
  const voiceMsgB2 = {
    ...voiceMsg,
    account_id: accountIdB2,
    metadata: { ...voiceMsg.metadata, lead_id: new mongoose.Types.ObjectId().toString() },
  };
  const resultB1 = await adapterB.send(voiceMsgB1);
  const resultB2 = await adapterB.send(voiceMsgB2);
  okTrue('voice.enabled=true + mock-outside-local: both sends succeed (mock)', resultB1.ok === true && resultB2.ok === true);
  const callLogB1 = await CallLog.findOne({ account_id: accountIdB1 }).lean();
  const callLogB2 = await CallLog.findOne({ account_id: accountIdB2 }).lean();
  ok('voice.enabled=true + mock: first send still mock:true', callLogB1?.mock, true);
  ok('voice.enabled=true + mock: second send still mock:true', callLogB2?.mock, true);
  ok('mock-outside-local alert fires exactly once across two sends', alerts.length, 1);

  __setCriticalSendFnForTest(null);
  process.env.AI_PROVIDER_MODE = 'mock';
  process.env.AGENT_ENV = 'local';
  delete process.env.VOICE_TELEPHONY_API_KEY;
  delete process.env.VOICE_AGENT_API_KEY;
  clearEnvCache();
  config().__setAgentOverrideForTest({ outreach: { voice: { enabled: false } } });
} finally {
  await mongoose.disconnect();
  await mongod.stop();
}

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
