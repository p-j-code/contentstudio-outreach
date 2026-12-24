// Unit tests for trace-recorder's edit distance + classification math.
//
// The recorder uses normalized Levenshtein to score how much the operator
// edited a draft. The classification thresholds (verbatim/minor/major/rewrite)
// drive what shows up in `/traces stats` and eventually what gets selected for
// training. Wrong numbers here = wrong picture of how the system is doing.

import assert from 'node:assert/strict';

// Reproduces normalizedLevenshtein + classifyEdit from trace-recorder.ts.
// If production drifts from these formulas, prod numbers are wrong.
function normalizedLevenshtein(a, b) {
  const MAX = 5000;
  const s1 = (a ?? '').slice(0, MAX);
  const s2 = (b ?? '').slice(0, MAX);
  if (s1 === s2) return 0;
  if (s1.length === 0 || s2.length === 0) return 1;
  let prev = new Array(s2.length + 1);
  let curr = new Array(s2.length + 1);
  for (let j = 0; j <= s2.length; j++) prev[j] = j;
  for (let i = 1; i <= s1.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return Math.min(1, prev[s2.length] / Math.max(s1.length, s2.length));
}

function classifyEdit(n) {
  if (n < 0.02) return 'verbatim';
  if (n < 0.15) return 'minor';
  if (n < 0.50) return 'major';
  return 'rewrite';
}

// ----- normalizedLevenshtein -----

// Identical strings → 0
assert.equal(normalizedLevenshtein('Hi Ravi bhai!', 'Hi Ravi bhai!'), 0);

// Empty vs non-empty → 1
assert.equal(normalizedLevenshtein('', 'anything'), 1);
assert.equal(normalizedLevenshtein('anything', ''), 1);

// Both empty → 0 (identical empty strings)
assert.equal(normalizedLevenshtein('', ''), 0);

// Single-char diff in a long string → tiny ratio
const long1 = 'Hi Ravi bhai, aapki collection kaafi solid hai. Demo lena hai?';
const long2 = 'Hi Ravi bhai, aapki collection kaafi solid hai. Demo lena hain?';  // 1-char addition
const tinyEdit = normalizedLevenshtein(long1, long2);
assert.ok(tinyEdit > 0 && tinyEdit < 0.02, `1-char edit should be <0.02, got ${tinyEdit}`);

// Half rewrite
const sub1 = 'Pricing tier Starter hai ₹1999 se shuru.';
const sub2 = 'Cost wise Growth tier dekho ₹3999 se start.';
const subDistance = normalizedLevenshtein(sub1, sub2);
assert.ok(subDistance > 0.3, `substantial substitution should be >0.3, got ${subDistance}`);

// Totally different strings → close to 1
const huge = normalizedLevenshtein('abc', 'xyz');
assert.equal(huge, 1, 'completely different short strings should be 1');

// ----- classifyEdit boundaries -----

// 0 → verbatim
assert.equal(classifyEdit(0), 'verbatim');
assert.equal(classifyEdit(0.0199), 'verbatim');

// 0.02 → minor
assert.equal(classifyEdit(0.02), 'minor');
assert.equal(classifyEdit(0.1499), 'minor');

// 0.15 → major
assert.equal(classifyEdit(0.15), 'major');
assert.equal(classifyEdit(0.4999), 'major');

// 0.50 → rewrite
assert.equal(classifyEdit(0.5), 'rewrite');
assert.equal(classifyEdit(1.0), 'rewrite');

// ----- combined sanity -----
assert.equal(classifyEdit(normalizedLevenshtein('Hi Ravi bhai!', 'Hi Ravi bhai!')), 'verbatim');
assert.equal(classifyEdit(normalizedLevenshtein(long1, long2)), 'verbatim'); // 1-char fix stays verbatim
assert.equal(classifyEdit(normalizedLevenshtein('abc', 'xyz')), 'rewrite');

// Realistic operator edit — fix a typo + change one word
const draft = 'Hi bhai, aapki Instagram dekhi. Solid collection hai. Demo lena chahiye?';
const sent = 'Hi bhai, aapka Instagram dekha. Solid collection hai. Demo lena chahiye?';
const realDistance = normalizedLevenshtein(draft, sent);
// 'dekhi' → 'dekha' is 1 char, 'aapki' → 'aapka' is 1 char; ~2/72 ≈ 0.028 → minor
assert.equal(classifyEdit(realDistance), 'minor', `2-char fix in 72-char msg should be 'minor', got distance ${realDistance}`);

console.log('  ✓ Identical strings → 0');
console.log('  ✓ Empty-vs-not → 1');
console.log('  ✓ Both empty → 0');
console.log('  ✓ 1-char edit in long string → verbatim');
console.log('  ✓ Half-rewrite → major');
console.log('  ✓ Totally different → 1');
console.log('  ✓ Classification boundaries at 0.02 / 0.15 / 0.50');
console.log('  ✓ Realistic 2-char operator edit → minor');
console.log('\nAll trace-recorder tests passed ✓');

// ============================================================
// ConversationTrace.brand: stamping + cross-brand isolation.
//
// ConversationTrace had no `brand` field, so approval-autoflip.ts's
// `{ brand, ... }` filter was silently matched against `undefined` on every
// doc (mongo.ts's strictQuery:true actually strips an unknown-path condition
// from the query entirely) — every brand iteration pooled ALL brands' traces.
// These sections prove (a) recordTrace() stamps brand from the source
// Message, not the schema default, and (b) runApprovalAutoflip() now reads
// ONLY the evaluated brand's traces even when a louder, more-recent brand-B
// trace set exists in the same collection.
//
// Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/trace-recorder.test.mjs
// (requires `tsc` first — imports dist/**)
// ============================================================

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';

let brandPass = 0;
let brandFail = 0;
function bcheck(cond, label) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    brandPass++;
  } else {
    console.error(`  ✗ ${label}`);
    brandFail++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
const { Types } = await import('mongoose');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { Message } = await import('../../dist/db/models/message.js');
const { AiCallLog } = await import('../../dist/db/models/ai-call-log.js');
const { recordTrace } = await import('../../dist/conversation-traces/trace-recorder.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { runApprovalAutoflip } = await import('../../dist/conversation/approval-autoflip.js');
const { getOverrideMode } = await import('../../dist/conversation/approval-overrides.js');
const { config } = await import('../../dist/config/loader.js');

// runApprovalAutoflip() checks the kill switch via halt-flag, whose default
// connection is bullmqConnection() — a real ioredis against the placeholder
// REDIS_URL above (maxRetriesPerRequest:null → the GET never resolves, the
// suite hangs). Inject the in-memory seam like the other unit tests do.
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest({ get: async () => null, set: async () => {}, del: async () => {} });

await startTestMongo();
await clearTestDb();

// brand A = default ('acme'); brand B = NON-default ('globex'). Asserts
// below name 'globex' explicitly so a forgotten/broken brand thread fails loud.
const BRAND_A = defaultBrand();
const BRAND_B = 'globex';
bcheck(BRAND_A !== BRAND_B, 'test requires a non-default scoped brand');

const oid = () => new Types.ObjectId();

// ── Section 1: recordTrace() stamps brand from the source Message ─────────
console.log('\n=== Section 1: recordTrace() stamps brand from Message ===\n');
{
  const message = await Message.create({
    conversation_id: oid(),
    lead_id: oid(),
    account_id: oid(),
    channel: 'whatsapp',
    direction: 'outbound',
    body: 'Final sent body',
    variant_label: 'AI:pricing_question',
    brand: BRAND_B, // non-default — proves stamping isn't just the schema thunk
    approval: { status: 'sent', original_draft: 'Final sent body' },
  });
  await AiCallLog.create({
    lead_id: message.lead_id,
    task: 'planner',
    provider: 'anthropic',
    model: 'claude-mock',
    mode: 'mock',
    succeeded: true,
    user_prompt: 'test prompt',
    response_text: 'Final sent body',
  });

  const res = await recordTrace({ message, operator_decision: 'approved_verbatim' });
  bcheck(res.ok === true, 'recordTrace() succeeded (matching AiCallLog found)');

  const trace = await ConversationTrace.findOne({ message_id: message._id }).lean();
  bcheck(trace !== null, 'trace persisted');
  bcheck(trace?.brand === BRAND_B, `trace.brand === source Message brand (${BRAND_B}), got ${trace?.brand}`);
  bcheck(trace?.brand !== defaultBrand(), 'trace.brand is NOT the schema default thunk value (non-vacuous)');
}

// ── Section 2: schema field + query actually discriminate by brand ────────
console.log('\n=== Section 2: brand field is a real, queryable path ===\n');
await clearTestDb();
{
  await ConversationTrace.create([
    { brand: BRAND_A, lead_id: oid(), message_id: oid(), task: 'planner', channel: 'whatsapp', system_prompt: 's', user_prompt: 'u', model_response: 'm', final_sent: 'f', operator_decision: 'approved_verbatim' },
    { brand: BRAND_B, lead_id: oid(), message_id: oid(), task: 'planner', channel: 'whatsapp', system_prompt: 's', user_prompt: 'u', model_response: 'm', final_sent: 'f', operator_decision: 'approved_verbatim' },
  ]);
  const aOnly = await ConversationTrace.countDocuments({ brand: BRAND_A });
  const bOnly = await ConversationTrace.countDocuments({ brand: BRAND_B });
  const all = await ConversationTrace.countDocuments({});
  bcheck(aOnly === 1, `{brand: BRAND_A} matches exactly 1 doc, got ${aOnly}`);
  bcheck(bOnly === 1, `{brand: BRAND_B} matches exactly 1 doc, got ${bOnly}`);
  bcheck(all === 2, `unscoped query still sees both (${all})`);
}

// ── Section 3: runApprovalAutoflip() end-to-end brand isolation ───────────
// consecutive_approvals real threshold from config/approval_matrix.yaml —
// read live so this test tracks the config rather than hardcoding a value
// that could silently drift out of sync.
console.log('\n=== Section 3: runApprovalAutoflip() reads ONLY the evaluated brand ===\n');
await clearTestDb();
{
  const promo = config().approvalMatrix.learning_promotions.auto_flip_to_auto_after;
  promo.enabled = true; // ships disabled
  const stageEntry = config().approvalMatrix.approval_matrix.pricing_question;
  bcheck(stageEntry?.mode === 'review', `'pricing_question' stage still defaults to review (precondition), got ${stageEntry?.mode}`);

  const N = promo.consecutive_approvals;
  const now = Date.now();

  // Brand A: N consecutive approved_verbatim traces for 'pricing_question',
  // oldest first in time (all well within sample_window_days).
  for (let i = 0; i < N; i++) {
    const msg = await Message.create({
      conversation_id: oid(), lead_id: oid(), account_id: oid(),
      channel: 'whatsapp', direction: 'outbound', body: `A reply ${i}`,
      variant_label: 'AI:pricing_question', brand: BRAND_A,
    });
    await ConversationTrace.create({
      brand: BRAND_A, lead_id: msg.lead_id, message_id: msg._id, task: 'planner',
      channel: 'whatsapp', system_prompt: 's', user_prompt: 'u', model_response: 'm',
      final_sent: 'f', operator_decision: 'approved_verbatim',
      createdAt: new Date(now - (N - i) * 1000),
      outcome: { stage_at_capture: 'engaged' },
    });
  }

  // Brand B "noise": MORE RECENT rejected traces for the same derived stage.
  // If the brand filter were silently dropped (the pre-fix bug), these would
  // sort first (newest-first) in the pooled query and zero out brand-A's
  // leading verbatim streak — the flip below would then NOT happen.
  const NOISE = 5;
  for (let j = 0; j < NOISE; j++) {
    const msg = await Message.create({
      conversation_id: oid(), lead_id: oid(), account_id: oid(),
      channel: 'whatsapp', direction: 'outbound', body: `B reply ${j}`,
      variant_label: 'AI:pricing_question', brand: BRAND_B,
    });
    await ConversationTrace.create({
      brand: BRAND_B, lead_id: msg.lead_id, message_id: msg._id, task: 'planner',
      channel: 'whatsapp', system_prompt: 's', user_prompt: 'u', model_response: 'm',
      final_sent: 'f', operator_decision: 'rejected',
      createdAt: new Date(now + j * 1000), // newer than every brand-A row
      outcome: { stage_at_capture: 'engaged' },
    });
  }

  bcheck(await ConversationTrace.countDocuments({ brand: BRAND_A }) === N, `seeded exactly ${N} brand-A traces`);
  bcheck(await ConversationTrace.countDocuments({ brand: BRAND_B }) === NOISE, `seeded exactly ${NOISE} brand-B noise traces`);

  const result = await runApprovalAutoflip();

  bcheck(
    result.flipped.includes(`${BRAND_A}:pricing_question`),
    `runApprovalAutoflip flipped ${BRAND_A}:pricing_question despite louder, more-recent brand-B noise (proves isolation) — flipped=${JSON.stringify(result.flipped)}`,
  );
  bcheck(
    !result.flipped.some((f) => f.startsWith(`${BRAND_B}:`)),
    'no brand-B flip appears in the result (brand-B was never evaluated — no registry entry for it)',
  );
  bcheck(getOverrideMode(BRAND_A, 'pricing_question') === 'auto', 'brand-A override cache now reads auto for pricing_question');
  bcheck(getOverrideMode(BRAND_B, 'pricing_question') === undefined, 'brand-B has no override — its noise traces were never counted');
}

await stopTestMongo();

console.log(`\n${brandPass + brandFail} 2 assertions: ${brandPass} passed, ${brandFail} failed`);
if (brandFail > 0) {
  process.exit(1);
}
console.log('\n✅ ConversationTrace.brand stamped from source Message; runApprovalAutoflip is brand-isolated even under louder cross-brand noise.');
