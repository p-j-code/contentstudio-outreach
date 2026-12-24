/**
 * Smoke test: revive cold-open learning.
 *
 * Three compounding defects made opener learning completely dead:
 *   (a) nothing wrote OpenerVariant.replies_7d, so sampleOpenerCandidate's
 *       Beta(replies+1, sent-replies+1) always collapsed to Beta(1, sent+1) —
 *       a mean that strictly DECREASES with use, so the sampler could never
 *       exploit a winner.
 *   (b) touch-runner.ts's `opener:<family>/<letter>` / `opener:wa_template/<angle>`
 *       variant_label shapes were invisible to bandit.ts's parseVariantLabel
 *       (KB-only regex), so recordOutcomesForConversation silently skipped
 *       crediting every opener outbound.
 *   (c) channel-selector.ts's best_reply_rate tiebreak computed replies/sent
 *       as 0/0 for every channel (defect (a) again) and always degraded to
 *       priority order while logging a fake 'best_reply_rate' reason.
 *
 * Fix: touch-runner's detectReplyOrAdvance — the ALREADY-EXISTING moment a
 * reply is confirmed against a still-active sequence's most recently sent
 * touch — now credits OpenerVariant.replies_7d via a new, dedicated
 * opener-generator.creditOpenerReply/parseOpenerVariantLabel pair. This is
 * deliberately NOT folded into bandit.ts's parseVariantLabel/
 * recordOutcomesForConversation: doing so would flip
 * parseVariantLabel('opener:wa_template/A') from null to non-null, breaking
 * tests/unit/variant-letter-roundtrip.test.mjs's Test 3 ('opener:wa_template/A'
 * must return null) — see Section 5 below, which re-proves that contract
 * holds untouched.
 *
 * Sections:
 *   1 — parseOpenerVariantLabel: both opener label shapes parse structurally
 *   2 — sampleOpenerCandidate: exploits a real reply-rate skew at equal sent_count
 *   3 — detectReplyOrAdvance: reply attribution credits replies_7d (in-window,
 *       out-of-window no-op, wa_template no-op)
 *   4 — channel-selector best_reply_rate tiebreak reads real data, overriding
 *       priority order
 *   5 — regression: bandit.ts's parseVariantLabel is untouched (still KB-only)
 *
 * Run: node tests/unit/opener-bandit-revival.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

function okTrue(label, value) {
  ok(label, Boolean(value), true);
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { Types } = await import('mongoose');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const {
  parseOpenerVariantLabel,
  sampleOpenerCandidate,
} = await import('../../dist/conversation/opener-generator.js');
const { detectReplyOrAdvance } = await import('../../dist/outreach/touch-runner.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { parseVariantLabel } = await import('../../dist/learning/bandit.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// ============================================================
// Section 1 — parseOpenerVariantLabel parses both opener label shapes
// ============================================================
console.log('\nSection 1 — parseOpenerVariantLabel structural parsing');

const p1 = parseOpenerVariantLabel('opener:family_x/B');
okTrue('opener:family_x/B parses (non-null)', p1 !== null);
ok('  template_family', p1?.template_family, 'family_x');
ok('  variant_letter', p1?.variant_letter, 'B');

const p2 = parseOpenerVariantLabel('opener:wa_template/angle_y');
okTrue('opener:wa_template/angle_y parses (non-null)', p2 !== null);
ok('  template_family', p2?.template_family, 'wa_template');
ok('  variant_letter', p2?.variant_letter, 'angle_y');

ok('KB:pricing/A is not an opener label', parseOpenerVariantLabel('KB:pricing/A'), null);
ok('opener:unknown (no slash) does not parse', parseOpenerVariantLabel('opener:unknown'), null);

// ============================================================
// Section 2 — sampleOpenerCandidate exploits a real reply-rate skew
// ============================================================
console.log('\nSection 2 — sampleOpenerCandidate can now exploit a winner (not just avoid least-sent)');

const pool = [
  { variant: { variant_letter: 'HIGH' }, arm: { replies_7d: 40, sent_count: 50, status: 'active' } },
  { variant: { variant_letter: 'LOW' }, arm: { replies_7d: 2, sent_count: 50, status: 'active' } },
];

const N = 2000;
let highWins = 0;
for (let i = 0; i < N; i++) {
  const winner = sampleOpenerCandidate(pool);
  if (winner.variant.variant_letter === 'HIGH') highWins++;
}
const highWinRate = highWins / N;
console.log(`    HIGH-reply-rate variant won ${highWins}/${N} draws (${(highWinRate * 100).toFixed(1)}%)`);
okTrue(
  'HIGH-reply variant (40/50) decisively beats LOW-reply variant (2/50) at EQUAL sent_count',
  highWinRate > 0.85,
);

// ============================================================
// Section 3 — detectReplyOrAdvance credits replies_7d on reply attribution
// ============================================================
console.log('\nSection 3 — reply-attribution pass credits OpenerVariant.replies_7d');

async function makeLead(name) {
  return Lead.create({ source: 'manual', business_name: name });
}

// --- 3a: in-window reply credits the arm ---
{
  const lead = await makeLead('Wheatleaf Test Bakes A');
  const convId = new Types.ObjectId();
  const acctId = new Types.ObjectId();
  const sentAt = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2h ago

  const outboundMsg = await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi there, saw your celebration cakes...',
    variant_label: 'opener:soft_intro_family/A',
    approval: { status: 'sent' },
  });

  await OpenerVariant.create({
    template_family: 'soft_intro_family',
    variant_letter: 'A',
    channel: 'whatsapp',
    persona: 'brand_team',
    language: 'en',
    status: 'exploring',
    sent_count: 1,
    replies_7d: 0,
  });

  const seq = await OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: 'test_strategy',
    status: 'active',
    current_step: 1,
    total_steps: 3,
    started_at: sentAt,
    last_touch_at: sentAt,
    touches: [
      {
        step: 1,
        channel: 'whatsapp',
        message_id: outboundMsg._id,
        approval_status: 'approved',
        sent_at: sentAt,
        body_preview: 'Hi there',
        angle: 'soft_intro',
      },
    ],
  });

  const replyAt = new Date(sentAt.getTime() + 60 * 60 * 1000); // 1h after send
  await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Interested, tell me more',
    createdAt: replyAt,
  });

  const replied = await detectReplyOrAdvance(seq, lead);
  okTrue('in-window: detectReplyOrAdvance returns true', replied);
  okTrue('in-window: seq.replied set', seq.replied);

  const arm = await OpenerVariant.findOne({ template_family: 'soft_intro_family', variant_letter: 'A', channel: 'whatsapp' }).lean();
  ok('in-window: replies_7d incremented to 1', arm?.replies_7d, 1);
}

// --- 3b: reply outside the 7-day window does NOT credit the arm ---
{
  const lead = await makeLead('Wheatleaf Test Bakes B');
  const convId = new Types.ObjectId();
  const acctId = new Types.ObjectId();
  const sentAt = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000); // 9 days ago

  const outboundMsg = await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Hi there...',
    variant_label: 'opener:soft_intro_family/A', // SAME arm as 3a, to prove no further increment
    approval: { status: 'sent' },
    createdAt: sentAt,
  });

  const seq = await OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: 'test_strategy',
    status: 'active',
    current_step: 1,
    total_steps: 3,
    started_at: sentAt,
    last_touch_at: sentAt,
    touches: [
      { step: 1, channel: 'whatsapp', message_id: outboundMsg._id, approval_status: 'approved', sent_at: sentAt, body_preview: 'Hi', angle: 'soft_intro' },
    ],
  });

  const replyAt = new Date(); // "now" — 9 days after send, outside the 7d window
  await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Sorry, just seeing this now',
    createdAt: replyAt,
  });

  const replied = await detectReplyOrAdvance(seq, lead);
  okTrue('out-of-window: detectReplyOrAdvance still returns true (sequence closes out)', replied);

  const arm = await OpenerVariant.findOne({ template_family: 'soft_intro_family', variant_letter: 'A', channel: 'whatsapp' }).lean();
  ok('out-of-window: replies_7d NOT incremented a second time (stays at 1 from 3a)', arm?.replies_7d, 1);
}

// --- 3c: wa_template branch has no arm to credit — must no-op, not throw ---
{
  const lead = await makeLead('Wheatleaf Test Bakes C');
  const convId = new Types.ObjectId();
  const acctId = new Types.ObjectId();
  const sentAt = new Date(Date.now() - 2 * 60 * 60 * 1000);

  const outboundMsg = await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'outbound',
    body: '[template] cost_pain',
    variant_label: 'opener:wa_template/cost_pain',
    approval: { status: 'sent' },
  });

  const seq = await OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: 'test_strategy',
    status: 'active',
    current_step: 1,
    total_steps: 3,
    started_at: sentAt,
    last_touch_at: sentAt,
    touches: [
      { step: 1, channel: 'whatsapp', message_id: outboundMsg._id, approval_status: 'approved', sent_at: sentAt, body_preview: '[template]', angle: 'cost_pain' },
    ],
  });

  const replyAt = new Date(sentAt.getTime() + 60 * 60 * 1000);
  await Message.create({
    conversation_id: convId,
    lead_id: lead._id,
    account_id: acctId,
    channel: 'whatsapp',
    direction: 'inbound',
    body: 'Kitna cost hai?',
    createdAt: replyAt,
  });

  let threw = false;
  let replied = false;
  try {
    replied = await detectReplyOrAdvance(seq, lead);
  } catch {
    threw = true;
  }
  ok('wa_template: detectReplyOrAdvance does not throw', threw, false);
  okTrue('wa_template: still returns true (reply detected)', replied);
  const waArm = await OpenerVariant.countDocuments({ template_family: 'wa_template' });
  ok('wa_template: no OpenerVariant arm was created/credited for the fixed-template branch', waArm, 0);
}

// ============================================================
// Section 4 — channel-selector best_reply_rate tiebreak reads real data
// ============================================================
console.log('\nSection 4 — channel-selector tiebreak overrides priority order using real reply rates');

await OpenerVariant.create({
  template_family: 'tiebreak_family',
  variant_letter: 'A',
  channel: 'whatsapp',
  persona: 'brand_team',
  language: 'en',
  sent_count: 100,
  replies_7d: 50, // 50% reply rate
});
await OpenerVariant.create({
  template_family: 'tiebreak_family',
  variant_letter: 'B',
  channel: 'email',
  persona: 'brand_team',
  language: 'en',
  sent_count: 100,
  replies_7d: 5, // 5% reply rate
});

const leadForChannel = {
  _id: new Types.ObjectId(),
  channels: {
    whatsapp: { number: '+910000010149', verified: true, opted_in: true },
    email: { address: 'owner@example.com', verified: true, unsubscribed: false },
  },
  enrichment_data: {},
  signals: {},
};

const choice = await selectOutreachChannel({
  lead: leadForChannel,
  brand: defaultBrand(), // matches the brand the OpenerVariant docs above default to
  priority: ['email', 'whatsapp'], // email listed FIRST — priority order alone would pick email
  used: [],
  liveAdapters: ['whatsapp', 'email'],
});

ok('tiebreak picks whatsapp (50% real reply rate) over email (5%), despite email leading priority', choice?.channel, 'whatsapp');
ok('reason is best_reply_rate — real data drove the pick, not priority_default', choice?.reason, 'best_reply_rate');
okTrue('reply_rate_hint is populated', typeof choice?.reply_rate_hint === 'number');

// ============================================================
// Section 5 — regression: bandit.ts's parseVariantLabel stays KB-only
// ============================================================
console.log('\nSection 5 — parseVariantLabel (bandit.ts) is untouched — still returns null for opener labels');

ok("parseVariantLabel('opener:wa_template/A') still returns null", parseVariantLabel('opener:wa_template/A'), null);
ok("parseVariantLabel('opener:family_x/B') still returns null", parseVariantLabel('opener:family_x/B'), null);
const kbParsed = parseVariantLabel('KB:pricing_question/A');
okTrue('parseVariantLabel(KB:...) still parses KB labels normally', kbParsed !== null);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ opener bandit revived — replies_7d writes, sampler exploits, channel tiebreak uses real data.');
}
