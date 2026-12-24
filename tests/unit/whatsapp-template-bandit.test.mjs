/**
 * Smoke test: WhatsApp-first sequencing + real template-variant
 * bandit arms.
 *
 * Proves, against the real compiled code:
 *   Section 1 — config template shape: an angle with a letter-keyed map exposes
 *               N variants; a single-object angle stays an implicit lone 'A'
 *               (backward compatible).
 *   Section 2 — WA-first channel selection: a phone-validated lead
 *               (channels.whatsapp.number + channel_validation.phone_valid===true)
 *               is preferred onto WhatsApp over email; falls back to email when
 *               WhatsApp is held (suppressed) or WA-first is disabled — via the
 *               existing eligibility/ChannelHold path, no new failure mode.
 *   Section 3 — Thompson sampling across >=2 configured template variants for one
 *               angle uses REAL OpenerVariant arms (template_family
 *               `wa_template:<angle>`, channel='whatsapp') and exploits a
 *               reply-rate skew.
 *   Section 4 — the Q3 label convention (`opener:wa_template:<angle>/<letter>`):
 *               a reply credits the sampled arm's replies_7d via creditOpenerReply
 *               (the `wa_template`-exact no-op no longer applies), while every
 *               OTHER variant_label parser (bandit.parseVariantLabel,
 *               approval-autoflip.parseVariantLabelForStage) still returns null —
 *               nothing silently mis-buckets it. The single-variant
 *               legacy `opener:wa_template/<angle>` label stays a no-op.
 *   Section 5 — end-to-end: executeStep on the `whatsapp_first` strategy's cold
 *               step emits the creditable multi-variant label and a subsequent
 *               reply credits the exact sampled arm.
 *   Section 6 — a booked demo reached via a WA-first sequence advances
 *               pipeline_stage through the SAME detectReplyOrAdvance path an
 *               email-sourced booking uses — no new code path.
 *
 * Run: npx tsc && node tests/unit/whatsapp-template-bandit.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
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
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { PhoneSuppression } = await import('../../dist/db/models/phone-suppression.js');
const {
  sampleWhatsAppTemplateVariant,
  sampleOpenerCandidate,
  parseOpenerVariantLabel,
  creditOpenerReply,
  waTemplateFamily,
} = await import('../../dist/conversation/opener-generator.js');
const {
  listWhatsAppTemplateVariants,
  getWhatsAppTemplateForAngle,
  renderWhatsAppTemplate,
} = await import('../../dist/channels/whatsapp-templates.js');
const { selectOutreachChannel } = await import('../../dist/outreach/channel-selector.js');
const { executeStep, detectReplyOrAdvance } = await import('../../dist/outreach/touch-runner.js');
const { getSequenceStrategy } = await import('../../dist/outreach/sequences.js');
const { parseVariantLabel } = await import('../../dist/learning/bandit.js');
const { parseVariantLabelForStage } = await import('../../dist/conversation/approval-autoflip.js');
const { config } = await import('../../dist/config/loader.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

const BRAND = defaultBrand();

// ============================================================
// Section 1 — config template shape (backward compatible)
// ============================================================
console.log('\nSection 1 — template config: 1..N letter-keyed variants per angle');

const softVariants = listWhatsAppTemplateVariants('soft_intro');
ok('soft_intro (multi-variant) exposes 2 variants', softVariants.length, 2);
ok('soft_intro variant letters are A,B', softVariants.map((v) => v.letter).join(','), 'A,B');

const caseVariants = listWhatsAppTemplateVariants('case_study');
ok('case_study (single-object) exposes 1 implicit variant', caseVariants.length, 1);
ok('case_study implicit letter is A', caseVariants[0]?.letter, 'A');
okTrue('case_study implicit variant carries the real spec (has a name)', Boolean(caseVariants[0]?.spec?.name));

ok('an unconfigured angle exposes 0 variants', listWhatsAppTemplateVariants('nonexistent_angle').length, 0);

// getWhatsAppTemplateForAngle: default = first variant; with letter = that variant.
ok('getWhatsAppTemplateForAngle(soft_intro) → first (A) spec', getWhatsAppTemplateForAngle('soft_intro')?.name, softVariants[0].spec.name);
ok('getWhatsAppTemplateForAngle(soft_intro, "B") → B spec', getWhatsAppTemplateForAngle('soft_intro', 'B')?.name, softVariants[1].spec.name);
ok('getWhatsAppTemplateForAngle(soft_intro, "Z") → null (no such variant)', getWhatsAppTemplateForAngle('soft_intro', 'Z'), null);

const renderLead = await Lead.create({
  source: 'mock',
  business_name: 'Wheatleaf Bakes Section1',
  brand: BRAND,
  channels: { whatsapp: { number: '+910000010297' } },
});
const renderedA = renderWhatsAppTemplate('soft_intro', renderLead);          // default → A
const renderedB = renderWhatsAppTemplate('soft_intro', renderLead, 'B');     // explicit B
ok('renderWhatsAppTemplate(soft_intro) → A template name', renderedA?.template_name, softVariants[0].spec.name);
ok('renderWhatsAppTemplate(soft_intro, "B") → B template name', renderedB?.template_name, softVariants[1].spec.name);
okTrue('renderWhatsAppTemplate(case_study) still renders (single-object backward compat)', renderWhatsAppTemplate('case_study', renderLead));

// ============================================================
// Section 2 — WA-first channel selection + graceful fallback
// ============================================================
console.log('\nSection 2 — WA-first for a phone-validated lead; email fallback when WA held');

async function makePhoneValidatedLead(number, suffix) {
  return Lead.create({
    source: 'mock',
    business_name: `WA-First Lead ${suffix}`,
    brand: BRAND,
    channels: {
      whatsapp: { number, verified: true },
      email: { address: `owner${suffix}@example.com`, verified: true, unsubscribed: false },
    },
    enrichment_data: { channel_validation: { phone_valid: true, email_valid: true } },
  });
}

const waLead = await makePhoneValidatedLead('+910000014404', 'A');

// WA-first ON (default) + both channels live → whatsapp wins over email outright.
const cWaFirst = await selectOutreachChannel({
  lead: waLead,
  brand: BRAND,
  priority: ['email', 'whatsapp'], // email FIRST in priority — WA-first must still win
  used: [],
  liveAdapters: ['email', 'whatsapp'],
});
ok('phone-validated lead → whatsapp chosen over email', cWaFirst?.channel, 'whatsapp');
ok('reason is whatsapp_first', cWaFirst?.reason, 'whatsapp_first');

// WA-first OFF → falls back to plain priority selection (email leads priority).
const cNoWaFirst = await selectOutreachChannel({
  lead: waLead,
  brand: BRAND,
  priority: ['email', 'whatsapp'],
  used: [],
  liveAdapters: ['email', 'whatsapp'],
  whatsappFirst: false,
});
ok('WA-first disabled → email (plain priority)', cNoWaFirst?.channel, 'email');
okTrue('WA-first disabled → reason is NOT whatsapp_first', cNoWaFirst?.reason !== 'whatsapp_first');

// A lead with a WhatsApp number but phone_valid NOT true must NOT trigger WA-first
// (strict gate) — proves the existing best_reply_rate/priority tie-break is intact.
const unvalidatedLead = await Lead.create({
  source: 'mock',
  business_name: 'Unvalidated Phone Lead',
  brand: BRAND,
  channels: {
    whatsapp: { number: '+910000014441', verified: true },
    email: { address: 'unv@example.com', verified: true, unsubscribed: false },
  },
  enrichment_data: {}, // no channel_validation → phone_valid undefined
});
const cUnval = await selectOutreachChannel({
  lead: unvalidatedLead,
  brand: BRAND,
  priority: ['email', 'whatsapp'],
  used: [],
  liveAdapters: ['email', 'whatsapp'],
});
okTrue('no phone_valid signal → WA-first does NOT fire (reason != whatsapp_first)', cUnval?.reason !== 'whatsapp_first');

// WA held (number globally suppressed) → whatsapp skipped, email chosen — the
// existing ChannelHold/eligibility path, no new failure mode.
const suppressedLead = await makePhoneValidatedLead('+910000014478', 'S');
await PhoneSuppression.create({ number: '910000014478', source: 'opt_out' });
const cFallback = await selectOutreachChannel({
  lead: suppressedLead,
  brand: BRAND,
  priority: ['email', 'whatsapp'],
  used: [],
  liveAdapters: ['email', 'whatsapp'],
});
ok('phone-validated but SUPPRESSED WA → falls back to email', cFallback?.channel, 'email');
okTrue('suppressed WA fallback is not a hold (email still available)', cFallback?.hold !== true);

// ============================================================
// Section 3 — Thompson sampling across >=2 real template arms
// ============================================================
console.log('\nSection 3 — Thompson sampling across the 2 configured soft_intro template arms');

const WA_FAMILY = waTemplateFamily('soft_intro'); // 'wa_template:soft_intro'
ok('waTemplateFamily(soft_intro) is namespaced (not bare "wa_template")', WA_FAMILY, 'wa_template:soft_intro');

const picked = await sampleWhatsAppTemplateVariant(
  'soft_intro',
  softVariants.map((v) => ({ letter: v.letter, language: v.spec.language })),
  'whatsapp',
);
okTrue('sampleWhatsAppTemplateVariant returns a pick', picked !== null);
okTrue('picked letter is one of the configured variants', ['A', 'B'].includes(picked?.letter));
ok('picked template_family is the WA arm family', picked?.template_family, WA_FAMILY);

const armCount = await OpenerVariant.countDocuments({ template_family: WA_FAMILY, channel: 'whatsapp' });
ok('two real OpenerVariant arms were created (one per configured variant)', armCount, 2);
const pickedArm = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: picked.letter, channel: 'whatsapp' }).lean();
ok('picked arm recorded a send (sent_count incremented)', pickedArm?.sent_count, 1);

// Skew: make arm A a clear winner (40/50) vs arm B (2/50), then Thompson-sample
// the 2 configured template arms directly and confirm A dominates.
await OpenerVariant.updateOne({ template_family: WA_FAMILY, variant_letter: 'A', channel: 'whatsapp' }, { $set: { replies_7d: 40, sent_count: 50 } });
await OpenerVariant.updateOne({ template_family: WA_FAMILY, variant_letter: 'B', channel: 'whatsapp' }, { $set: { replies_7d: 2, sent_count: 50 } });
const armA = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: 'A', channel: 'whatsapp' }).lean();
const armB = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: 'B', channel: 'whatsapp' }).lean();
const skewPool = [
  { variant: { variant_letter: 'A' }, arm: armA },
  { variant: { variant_letter: 'B' }, arm: armB },
];
const N = 1500;
let aWins = 0;
for (let i = 0; i < N; i++) {
  if (sampleOpenerCandidate(skewPool).variant.variant_letter === 'A') aWins++;
}
const aRate = aWins / N;
console.log(`    high-reply template variant A won ${aWins}/${N} draws (${(aRate * 100).toFixed(1)}%)`);
okTrue('Thompson sampling exploits the reply-rate skew (A wins >85%)', aRate > 0.85);

// ============================================================
// Section 4 — Q3 label convention: credits the right arm; no parser mis-buckets
// ============================================================
console.log('\nSection 4 — creditOpenerReply credits the sampled arm; other parsers stay null');

const multiLabel = `opener:${WA_FAMILY}/A`; // opener:wa_template:soft_intro/A
const parsedOpener = parseOpenerVariantLabel(multiLabel);
ok('parseOpenerVariantLabel template_family', parsedOpener?.template_family, WA_FAMILY);
ok('parseOpenerVariantLabel variant_letter', parsedOpener?.variant_letter, 'A');
ok('bandit.parseVariantLabel returns null for the WA-template label (not a KB arm)', parseVariantLabel(multiLabel), null);
ok('approval-autoflip.parseVariantLabelForStage returns null for the WA-template label', parseVariantLabelForStage(multiLabel), null);

// Reset arm reply counts so the credit delta is unambiguous.
await OpenerVariant.updateOne({ template_family: WA_FAMILY, variant_letter: 'A', channel: 'whatsapp' }, { $set: { replies_7d: 0 } });
await OpenerVariant.updateOne({ template_family: WA_FAMILY, variant_letter: 'B', channel: 'whatsapp' }, { $set: { replies_7d: 0 } });
await creditOpenerReply(multiLabel, 'whatsapp');
const armAAfter = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: 'A', channel: 'whatsapp' }).lean();
const armBAfter = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: 'B', channel: 'whatsapp' }).lean();
ok('creditOpenerReply incremented arm A replies_7d', armAAfter?.replies_7d, 1);
ok('creditOpenerReply left arm B untouched', armBAfter?.replies_7d, 0);

// The bare single-variant legacy label MUST still no-op (never create a
// `wa_template` arm) — the carve-out keys on the EXACT string 'wa_template'.
let threwLegacy = false;
try {
  await creditOpenerReply('opener:wa_template/case_study', 'whatsapp');
} catch {
  threwLegacy = true;
}
ok('legacy single-variant credit does not throw', threwLegacy, false);
ok('legacy single-variant credit creates NO bare wa_template arm', await OpenerVariant.countDocuments({ template_family: 'wa_template' }), 0);

// ============================================================
// Section 5 — end-to-end: executeStep cold WA emits the multi-variant label,
// and a reply credits the exact sampled arm.
// ============================================================
console.log('\nSection 5 — executeStep (whatsapp_first cold step) → creditable label → reply credit');

// Make WhatsApp a live adapter for this process so the cold-WA branch runs
// (executeStep reads live_adapters from config; local default is [email]).
config().agent.outreach.live_adapters = ['email', 'whatsapp'];

await Account.create({
  account_key: 'test-p3-whatsapp',
  channel: 'whatsapp',
  persona: 'brand_team',
  identifier: 'wa-phone-number-id',
  display_name: 'Test WA Account',
  roles: [],
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

// Fresh arms for a clean credit assertion in this section.
await OpenerVariant.deleteMany({ template_family: WA_FAMILY });

const e2eLead = await Lead.create({
  source: 'mock',
  business_name: 'Beacon Bakers E2E',
  brand: BRAND,
  channels: { whatsapp: { number: '+910000014515', verified: true } },
  enrichment_data: { channel_validation: { phone_valid: true } },
});

const strategy = getSequenceStrategy('whatsapp_first');
okTrue('whatsapp_first strategy is configured', Boolean(strategy));
ok('whatsapp_first step 1 leads with whatsapp', strategy?.steps?.[0]?.channel_priority?.[0], 'whatsapp');

const e2eSeq = await OutreachSequence.create({
  lead_id: e2eLead._id,
  strategy_name: 'whatsapp_first',
  status: 'active',
  current_step: 0,
  total_steps: strategy.steps.length,
  started_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago (reply window base)
});

const stepResult = await executeStep(e2eSeq, e2eLead, 1);
ok('executeStep ok', stepResult?.ok, true);
ok('executeStep picked whatsapp (WA-first cold step)', stepResult?.channel, 'whatsapp');

const draft = await Message.findById(stepResult.message_id).lean();
const emittedLabel = draft?.variant_label ?? '';
console.log(`    emitted variant_label: ${emittedLabel}`);
okTrue('draft label is the creditable multi-variant form opener:wa_template:soft_intro/<letter>', /^opener:wa_template:soft_intro\/[AB]$/.test(emittedLabel));
okTrue('draft carries the WA template metadata', Boolean(draft?.outreach_metadata?.wa_template?.name));

const emittedLetter = parseOpenerVariantLabel(emittedLabel).variant_letter;
const armBeforeReply = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: emittedLetter, channel: 'whatsapp' }).lean();
const repliesBefore = armBeforeReply?.replies_7d ?? 0;

// executeStep (review mode, auto_send=false) leaves the draft pending approval —
// it never reaches the provider.: creditReplyToLastTouch now only
// credits a touch whose message.approval.status==='sent', so simulate the operator
// having approved + dispatched this draft (the exact effect approveTouch() would
// leave behind) before exercising the reply-credit path this section is about.
await Message.updateOne({ _id: draft._id }, { $set: { 'approval.status': 'sent', sent_at: new Date() } });

// Lead replies inside the window → detectReplyOrAdvance credits the last touch.
await Message.create({
  conversation_id: draft.conversation_id,
  lead_id: e2eLead._id,
  account_id: draft.account_id,
  channel: 'whatsapp',
  direction: 'inbound',
  body: 'Haan bhej do details',
  createdAt: new Date(),
});
const replied = await detectReplyOrAdvance(e2eSeq, e2eLead);
okTrue('detectReplyOrAdvance detects the reply', replied);
const armAfterReply = await OpenerVariant.findOne({ template_family: WA_FAMILY, variant_letter: emittedLetter, channel: 'whatsapp' }).lean();
ok('the reply credited the EXACT sampled arm (replies_7d +1)', (armAfterReply?.replies_7d ?? 0) - repliesBefore, 1);

// ============================================================
// Section 6 — WA-first booked demo advances pipeline_stage like email
// ============================================================
console.log('\nSection 6 — a WA-first booked demo advances pipeline_stage exactly like an email booking');

async function demoBookedAdvances(strategyName, number) {
  const lead = await Lead.create({
    source: 'mock',
    business_name: `Demo Booked via ${strategyName}`,
    brand: BRAND,
    channels: number
      ? { whatsapp: { number, verified: true } }
      : { email: { address: 'demo@example.com', verified: true } },
    enrichment_data: number ? { channel_validation: { phone_valid: true } } : {},
    pipeline_stage: 'demo_booked',
  });
  const seq = await OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: strategyName,
    status: 'active',
    current_step: 1,
    total_steps: 3,
    started_at: new Date(),
  });
  // detectReplyOrAdvance mutates the hydrated seq in place (the worker persists
  // it afterwards), so read the advance off the in-memory doc.
  const advanced = await detectReplyOrAdvance(seq, lead);
  return { advanced, advanced_to_stage: seq.advanced_to_stage };
}

const waBooking = await demoBookedAdvances('whatsapp_first', '+910000014552');
const emailBooking = await demoBookedAdvances('email_first_direct', null);
okTrue('WA-first booking: detectReplyOrAdvance returns true', waBooking.advanced);
ok('WA-first booking: advanced_to_stage = demo_booked', waBooking.advanced_to_stage, 'demo_booked');
ok('email booking advances identically (parity, same code path)', emailBooking.advanced_to_stage, waBooking.advanced_to_stage);

// ============================================================
// Summary
// ============================================================
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log('\n✅ WA-first sequencing + real WhatsApp template-variant bandit arms verified.');
}
