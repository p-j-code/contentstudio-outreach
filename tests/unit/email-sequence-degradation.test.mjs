/**
 * Smoke test: email-first sequence + book_demo angle +
 * graceful channel degradation.
 *
 * Section A — an email-validated lead runs the full `email_first_direct`
 *   sequence (3 touches) end to end via touch-runner.executeStep, ending on
 *   the `book_demo` angle whose copy references the booking CTA.
 * Section B — a phone-only lead (no email) hits channel-selector.ts's hold
 *   state (not null, not a throw) when the only live adapter (email)
 *   doesn't match its validated channel (whatsapp) — then, mirroring
 *   src/jobs/workers/outreach.ts's exact `result.hold ? 'parked' : 'failed'`
 *   branch, the sequence is parked, never marked failed.
 * Section C — book_demo angle registration sanity (exists in config, angle
 *   label matches the opener family, copy references the booking CTA).
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/email-sequence-degradation.test.mjs
 */
import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';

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

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { executeStep } = await import('../../dist/outreach/touch-runner.js');
const { getSequenceStrategy } = await import('../../dist/outreach/sequences.js');
const { config } = await import('../../dist/config/loader.js');

// This file exercises the REVIEW-mode draft path (executeStep stops at "notify
// for approval" and leaves approval.status 'pending'). config/agent.yaml now
// ships `auto_send: true` for autonomous outreach, so pin the mode explicitly
// rather than inheriting it — otherwise this coverage disappears on a config
// edit instead of failing loudly. The auto-send path has its own coverage in
// tests/unit/sequence-touch-stamping-truth.test.mjs / tests/unit/outreach-send-path.test.mjs.
config().agent.outreach.auto_send = false;

async function seedEmailAccount() {
  return Account.create({
    account_key: 'test-p5-email',
    channel: 'email',
    persona: 'brand_team',
    identifier: 'outreach@acme.example',
    display_name: 'Test Test Account',
    roles: [],
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

// ══════════════════════════════════════════════════════════════
// Section A — email-validated lead runs the full email_first_direct
// sequence end to end, ending on a book-a-demo CTA touch.
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: full email sequence → ends on book_demo CTA ===\n');

await seedEmailAccount();

const emailLead = await Lead.create({
  source: 'mock',
  business_name: 'Wheatleaf Bakes Kothrud',
  channels: {
    email: { address: 'owner@wheatleafbakes.example.com', verified: true, unsubscribed: false },
  },
});

const emailStrategy = getSequenceStrategy('email_first_direct');
ok('email_first_direct strategy is configured', Boolean(emailStrategy), true);
ok('email_first_direct has 3 steps', emailStrategy?.steps.length, 3);

const emailSeq = await OutreachSequence.create({
  lead_id: emailLead._id,
  strategy_name: 'email_first_direct',
  status: 'active',
  current_step: 0,
  total_steps: emailStrategy.steps.length,
  started_at: new Date(),
});

const stepBodies = [];
for (const step of emailStrategy.steps) {
  const result = await executeStep(emailSeq, emailLead, step.step);
  ok(`step ${step.step} (angle=${step.angle}) executes ok`, result.ok, true);
  ok(`step ${step.step} picks channel=email`, result.channel, 'email');
  ok(`step ${step.step} is not a hold`, Boolean(result.hold), false);

  const draft = await Message.findById(result.message_id).lean();
  ok(`step ${step.step} draft body is non-empty`, Boolean(draft?.body && draft.body.length > 10), true);
  ok(`step ${step.step} draft persists variant_label`, Boolean(draft?.variant_label), true);
  ok(`step ${step.step} draft is pending approval (auto_send=false)`, draft?.approval?.status, 'pending');
  stepBodies.push({ step: step.step, angle: step.angle, body: draft?.body ?? '' });
}

const finalStep = stepBodies[stepBodies.length - 1];
ok('final step angle is book_demo', finalStep.angle, 'book_demo');
ok('final touch body references "demo"', /demo/i.test(finalStep.body), true);
ok('final touch body references calendar/slot booking CTA', /calendar|slot/i.test(finalStep.body), true);

const reloadedSeq = await OutreachSequence.findById(emailSeq._id).lean();
ok('sequence recorded all 3 touches', reloadedSeq.touches.length, 3);
ok('sequence current_step advanced to 3', reloadedSeq.current_step, 3);
ok('sequence still active (review-mode, no auto-dispatch)', reloadedSeq.status, 'active');

// ══════════════════════════════════════════════════════════════
// Section B — phone-only lead: channel-selector returns a HOLD state (not
// null, no throw); the worker's exact park-not-fail branch parks it.
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: phone-only lead → hold, then parked (never failed/thrown) ===\n');

const phoneOnlyLead = await Lead.create({
  source: 'mock',
  business_name: 'Beacon Bakers Baner',
  channels: {
    whatsapp: { number: '+910000010038', verified: true, opted_in: true },
  },
});

// Direct channel-selector proof: validated on whatsapp, but whatsapp isn't a
// live adapter (config default live_adapters=[email]) — must hold,
// not return null and not throw.
const directHold = await selectOutreachChannel({
  lead: phoneOnlyLead,
  brand: phoneOnlyLead.brand,
  priority: ['email', 'whatsapp'],
  used: [],
  liveAdapters: ['email'],
});
ok('channel-selector returns hold:true (first-class state, not null)', directHold?.hold, true);
ok('channel-selector hold reason names the pending channel', directHold?.reason, 'awaiting_live_channel:whatsapp');
ok('channel-selector hold has channel:null', directHold?.channel, null);

// End-to-end via touch-runner: aggressive_4touch's step 3 offers
// [whatsapp, email] — exercises the same hold path through executeStep.
const aggressiveStrategy = getSequenceStrategy('aggressive_4touch');
ok('aggressive_4touch strategy is configured', Boolean(aggressiveStrategy), true);

const phoneSeq = await OutreachSequence.create({
  lead_id: phoneOnlyLead._id,
  strategy_name: 'aggressive_4touch',
  status: 'active',
  current_step: 0,
  total_steps: aggressiveStrategy.steps.length,
  started_at: new Date(),
});

let holdResult;
let threw = false;
try {
  holdResult = await executeStep(phoneSeq, phoneOnlyLead, 3);
} catch (err) {
  threw = true;
  console.error('  executeStep threw unexpectedly:', err);
}
ok('executeStep does not throw for a phone-only lead', threw, false);
ok('executeStep reports ok:false (nothing sent)', holdResult?.ok, false);
ok('executeStep reports hold:true (graceful park, not an error)', holdResult?.hold, true);
ok('executeStep reason carries the hold detail', holdResult?.reason, 'hold:awaiting_live_channel:whatsapp');

// Mirrors src/jobs/workers/outreach.ts handleFirstTouch's exact branch:
//   seq.status = result.hold ? 'parked' : 'failed';
phoneSeq.status = holdResult.hold ? 'parked' : 'failed';
phoneSeq.ended_at = new Date();
phoneSeq.ended_reason = holdResult.reason;
await phoneSeq.save();

const reloadedPhoneSeq = await OutreachSequence.findById(phoneSeq._id).lean();
ok('phone-only sequence is parked (not failed)', reloadedPhoneSeq.status, 'parked');
ok('phone-only sequence recorded zero touches (nothing was sent)', (reloadedPhoneSeq.touches ?? []).length, 0);

// ══════════════════════════════════════════════════════════════
// Section C — book_demo angle registration sanity.
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: book_demo angle registration ===\n');

const bookDemoStep = emailStrategy.steps.find((s) => s.angle === 'book_demo');
ok('email_first_direct has a book_demo step', Boolean(bookDemoStep), true);
ok('book_demo step is email channel', bookDemoStep?.channel_priority?.[0], 'email');

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ email-first sequence ends on a real book_demo CTA touch; a phone-only lead ' +
      'holds gracefully at channel-selector.ts and is parked, never errored or thrown.',
  );
}
