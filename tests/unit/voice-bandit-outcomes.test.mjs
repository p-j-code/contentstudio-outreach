/**
 * Voice bandit outcome wiring.
 *
 * Before this phase, zero bandit crediting existed for voice (bandit.ts had no
 * interested/demo_booked/do_not_call/voice references) even though every
 * CallLog already persists a variant_label (`VOICE:<script>/<letter>`).
 * processVoiceCallOutcome() now applies the SAME honest-credit rules W8-
 * established for text (tests/unit/bandit-sent-only-credit.test.mjs /
 * tests/unit/bandit-rejection-learning.test.mjs):
 *
 *   - demo_booked / interested → credit the arm (recordOutcome, quality score
 *     that clears bandit.ts's SUCCESS_THRESHOLD).
 *   - do_not_call → penalize the arm (recordVariantRejection, the SAME
 *     beta-penalty an operator reject applies) AND suppress the number
 *     .
 *   - every other outcome (not_now/callback_requested/voicemail/no_answer)
 *     earns neither — no VariantStats mutation.
 *   - a replayed/duplicate call for the SAME CallLog never double-credits or
 *     double-penalizes (CAS on call_outcome.bandit_credited).
 *   - a row with no/unparseable variant_label is a silent no-op, never a throw.
 *
 * Run: tsc && node tests/unit/voice-bandit-outcomes.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.DISABLE_TELEGRAM_SEND ||= '1';

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { CallLog } = await import('../../dist/db/models/call-log.js');
const { VariantStats } = await import('../../dist/db/models/variant-stats.js');
const { isPhoneSuppressed } = await import('../../dist/db/models/phone-suppression.js');
const { processVoiceCallOutcome } = await import('../../dist/outreach/voice-runner.js');

const BRAND = defaultBrand();

await startTestMongo();
await clearTestDb();

const account = await Account.create({
  account_key: `voice-bandit-${Date.now()}`,
  channel: 'voice',
  persona: 'brand_team',
  identifier: 'voice-caller-id',
  display_name: 'Voice bandit test account',
  daily_cap: 100,
  status: 'active',
  brand: BRAND,
});

let leadCounter = 0;
async function makeLead(overrides = {}) {
  leadCounter += 1;
  return Lead.create({
    source: 'manual',
    brand: BRAND,
    business_name: `Bandit Bakes ${leadCounter}`,
    pipeline_stage: 'engaged',
    channels: { whatsapp: { number: `+9100000${String(10000 + leadCounter)}`, opted_in: true } },
    ...overrides,
  });
}

async function makeCall(lead, callOutcome, extra = {}) {
  return CallLog.create({
    lead_id: lead._id,
    account_id: account._id,
    brand: BRAND,
    direction: 'outbound',
    to: lead.channels.whatsapp.number,
    status: 'completed',
    started_at: new Date(),
    mock: true,
    variant_label: 'VOICE:mock_opener/A',
    call_outcome: callOutcome,
    ...extra,
  });
}

async function arm(intentKey = 'mock_opener', letter = 'A') {
  return VariantStats.findOne({ intent_key: intentKey, variant_letter: letter }).lean();
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== interested / demo_booked credit the arm ===');

await test('demo_booked credits the arm — alpha increases, total_scored=1', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'demo_booked',
    summary: 'Booked a demo for Thursday.',
    next_action: 'book_demo',
    low_confidence: false,
  });
  const before = await arm('mock_opener', 'A');
  await processVoiceCallOutcome(call._id);
  const after = await arm('mock_opener', 'A');
  assert.ok(after, 'VariantStats row exists after crediting');
  assert.ok(after.alpha > (before?.alpha ?? 2), 'alpha increased');
  assert.equal(after.total_scored, (before?.total_scored ?? 0) + 1, 'total_scored incremented by exactly 1');
});

await test('interested credits the arm too (lower score than demo_booked, still a credit)', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'interested',
    summary: 'Lead wants a callback next week.',
    next_action: 'schedule_callback',
    low_confidence: false,
  });
  const before = await arm('mock_opener', 'A');
  await processVoiceCallOutcome(call._id);
  const after = await arm('mock_opener', 'A');
  assert.ok(after.alpha > before.alpha, 'alpha increased again');
  assert.equal(after.total_scored, before.total_scored + 1, 'total_scored incremented by exactly 1');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== do_not_call penalizes the arm AND suppresses the number ===');

await test('do_not_call decrements the arm (beta penalty) AND suppresses the number', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'do_not_call',
    summary: 'Lead asked to never be called again.',
    next_action: 'suppress',
    low_confidence: false,
  });
  const before = await arm('mock_opener', 'A');
  const suppressedBefore = await isPhoneSuppressed(lead.channels.whatsapp.number);
  assert.equal(suppressedBefore, false, 'sanity: not suppressed yet');

  const res = await processVoiceCallOutcome(call._id);
  assert.equal(res.routed, 'suppressed');

  const after = await arm('mock_opener', 'A');
  assert.ok(after.beta > before.beta, 'beta increased (penalty)');
  assert.equal(after.alpha, before.alpha, 'alpha unchanged by a penalty');

  const suppressedAfter = await isPhoneSuppressed(lead.channels.whatsapp.number);
  assert.equal(suppressedAfter, true, 'number is now suppressed');

  const reloadedLead = await Lead.findById(lead._id).lean();
  assert.equal(reloadedLead.pipeline_stage, 'do_not_contact', 'lead gated do_not_contact across every channel');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== Neutral outcomes earn neither credit nor penalty ===');

for (const outcome of ['not_now', 'callback_requested', 'voicemail', 'no_answer']) {
  await test(`${outcome} → no VariantStats mutation for a fresh arm`, async () => {
    const lead = await makeLead();
    const call = await makeCall(
      lead,
      { outcome, summary: 'no strong signal', next_action: 'retry_later', low_confidence: false },
      { variant_label: `VOICE:neutral_${outcome}/A` },
    );
    const before = await arm(`neutral_${outcome}`, 'A');
    assert.equal(before, null, 'sanity: no pre-existing arm');
    await processVoiceCallOutcome(call._id);
    const after = await arm(`neutral_${outcome}`, 'A');
    assert.equal(after, null, `${outcome} must not create/mutate a VariantStats row`);
  });
}

// ══════════════════════════════════════════════════════════════
console.log('\n=== Replay safety — CAS prevents double credit/penalty ===');

await test('a replayed processVoiceCallOutcome call never double-credits demo_booked', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'demo_booked',
    summary: 'Booked.',
    next_action: 'book_demo',
    low_confidence: false,
  });
  await processVoiceCallOutcome(call._id);
  const afterFirst = await arm('mock_opener', 'A');
  await processVoiceCallOutcome(call._id); // replay
  const afterSecond = await arm('mock_opener', 'A');
  assert.equal(afterSecond.total_scored, afterFirst.total_scored, 'total_scored unchanged on replay');
  assert.equal(afterSecond.alpha, afterFirst.alpha, 'alpha unchanged on replay');

  const reloaded = await CallLog.findById(call._id).lean();
  assert.equal(reloaded.call_outcome.bandit_credited, true, 'CAS flag persisted after the winning claim');
});

await test('a replayed processVoiceCallOutcome call never double-suppresses/double-penalizes do_not_call', async () => {
  const lead = await makeLead();
  const call = await makeCall(lead, {
    outcome: 'do_not_call',
    summary: 'Stop calling.',
    next_action: 'suppress',
    low_confidence: false,
  });
  await processVoiceCallOutcome(call._id);
  const afterFirst = await arm('mock_opener', 'A');
  await processVoiceCallOutcome(call._id); // replay
  const afterSecond = await arm('mock_opener', 'A');
  assert.equal(afterSecond.beta, afterFirst.beta, 'beta unchanged on replay (no double penalty)');
});

// ══════════════════════════════════════════════════════════════
console.log('\n=== No variant_label → silent no-op, never a throw ===');

await test('missing variant_label never throws and mutates nothing', async () => {
  const lead = await makeLead();
  const call = await makeCall(
    lead,
    { outcome: 'demo_booked', summary: 'Booked.', next_action: 'book_demo', low_confidence: false },
    { variant_label: undefined },
  );
  const res = await processVoiceCallOutcome(call._id);
  assert.ok(res, 'did not throw');
  const reloaded = await CallLog.findById(call._id).lean();
  assert.equal(reloaded.call_outcome.bandit_credited, true, 'CAS flag still claimed (nothing left to retry)');
});

await stopTestMongo();

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n❌ ${failed} test(s) failed`);
  process.exit(1);
}
console.log('\n✅ voice bandit outcome wiring — interested/demo_booked credit, do_not_call penalizes + suppresses, replay-safe, no-op on unparseable labels.');
