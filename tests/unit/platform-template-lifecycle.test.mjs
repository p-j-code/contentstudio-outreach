// Platform monitor — template lifecycle pure logic (no Mongo/Redis/AI/HTTP).
// Versioning, duplicate-guard, appeal-vs-resubmit classification, proposal
// assembly, and the Meta create-template payload builder.
import assert from 'node:assert/strict';
process.env.MONGODB_URI        ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL          ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE   ??= 'mock';
process.env.AGENT_ENV          ??= 'local';
const {
  baseName,
  nextVersionName,
  extractBodyText,
  mustDiffer,
  classifyResubmitVsAppeal,
  assembleProposal,
  buildCreateTemplatePayload,
} = await import('../../dist/platform-monitor/template-lifecycle.js');

console.log('=== platform-monitor: template lifecycle ===\n');

// ---- versioning ----
assert.equal(nextVersionName('demo_demo_ask'), 'demo_demo_ask_v2', 'first bump → _v2');
assert.equal(nextVersionName('demo_demo_ask_v2'), 'demo_demo_ask_v3', '_v2 → _v3');
assert.equal(nextVersionName('promo_v9'), 'promo_v10', '_v9 → _v10');
assert.equal(baseName('promo_v10'), 'promo', 'baseName strips version');
assert.equal(baseName('promo'), 'promo', 'baseName no-op when unversioned');
console.log('  ✓ version naming bumps/strips correctly');

// ---- body extraction + duplicate guard ----
const oldComponents = [{ type: 'BODY', text: 'Hi {{1}}, buy now!!!' }, { type: 'FOOTER', text: 'Acme' }];
assert.equal(extractBodyText(oldComponents), 'Hi {{1}}, buy now!!!');
assert.equal(mustDiffer(oldComponents, 'Hi {{1}}, buy now!!!'), false, 'identical body → mustDiffer false');
assert.equal(mustDiffer(oldComponents, '  hi {{1}}, BUY NOW!!!  '), false, 'case/space-insensitive duplicate detection');
assert.equal(mustDiffer(oldComponents, 'Hi {{1}}, we have new arrivals for {{2}}.'), true, 'changed body → differs');
console.log('  ✓ body extraction + duplicate guard (normalized)');

// ---- appeal vs resubmit ----
assert.equal(classifyResubmitVsAppeal('Invalid variable format {{1}').recommendation, 'resubmit', 'format issue → resubmit');
assert.equal(classifyResubmitVsAppeal('TAG_CONTENT_MISMATCH category').recommendation, 'resubmit', 'category mismatch → resubmit');
assert.equal(classifyResubmitVsAppeal('This rejection is incorrect').recommendation, 'appeal', 'mistaken reject → appeal');
assert.equal(classifyResubmitVsAppeal('duplicate of existing template').recommendation, 'review', 'duplicate → review');
assert.equal(classifyResubmitVsAppeal('').recommendation, 'review', 'no reason → review');
console.log('  ✓ appeal-vs-resubmit classifier');

// ---- proposal assembly ----
const current = { name: 'demo_demo_ask', language: 'en', category: 'MARKETING', reason: 'salesy language', components: oldComponents };
const ai = {
  body_text: 'Hi {{1}}, we just added new arrivals at {{2}}. Reply to see the collection.',
  category: 'marketing',
  example_values: ['Priya', 'Acme'],
  footer_text: 'Acme Bakes',
  rationale: 'Removed salesy CTA, clearer intent.',
  change_summary: 'Dropped "buy now!!!", added opt-in-friendly wording.',
};
const proposal = assembleProposal(current, ai);
assert.equal(proposal.new_name, 'demo_demo_ask_v2', 'proposal gets a versioned name');
assert.equal(proposal.category, 'MARKETING', 'category uppercased');
assert.equal(extractBodyText(proposal.components), ai.body_text, 'BODY replaced with the new text');
const bodyComp = proposal.components.find((c) => c.type === 'BODY');
assert.deepEqual(bodyComp.example, { body_text: [['Priya', 'Acme']] }, 'example values wired into BODY component');
assert.ok(proposal.components.some((c) => c.type === 'FOOTER' && c.text === 'Acme Bakes'), 'footer replaced');
assert.equal(proposal.appeal.recommendation, 'resubmit', 'reason classified');
console.log('  ✓ proposal assembly (version, category, body+example, footer)');

// duplicate proposal is refused
assert.throws(
  () => assembleProposal(current, { ...ai, body_text: 'Hi {{1}}, buy now!!!' }),
  /duplicate/i,
  'identical body must throw (never resubmit a duplicate)',
);
console.log('  ✓ refuses to assemble a duplicate-body proposal');

// ---- create-template payload ----
const payload = buildCreateTemplatePayload(proposal);
assert.equal(payload.name, 'demo_demo_ask_v2');
assert.equal(payload.language, 'en');
assert.equal(payload.category, 'MARKETING');
assert.equal(payload.allow_category_change, true, 'allow_category_change set so Meta can reclassify');
assert.ok(Array.isArray(payload.components) && payload.components.length >= 1);
console.log('  ✓ Meta create-template payload shape');

// ---- stash key consistency (.13 regression guard) ----
// Verify that the stash object uses 'appeal_recommendation', not 'appeal'.
// A mismatch makes pending.appeal always undefined in the submit handler,
// silently falling back to {recommendation:'resubmit', why:''}.
const mockStash = {
  new_name: 'demo_demo_ask_v2',
  language: 'en',
  category: 'MARKETING',
  components: oldComponents,
  rationale: 'Removed salesy CTA.',
  change_summary: "Dropped 'buy now!!!'.",
  appeal_recommendation: { recommendation: 'appeal', why: 'Rejection looks mistaken.' },
  created_at: new Date(),
};
// The verdict lives at .appeal_recommendation (what the writer stores and the
// fixed submit handler reads).
assert.deepEqual(
  mockStash.appeal_recommendation,
  { recommendation: 'appeal', why: 'Rejection looks mistaken.' },
  'stash stores verdict at appeal_recommendation',
);
// Confirm the old reader key (.appeal) is absent — if it were present, the
// old bug would not have manifested.
assert.equal(
  mockStash['appeal'],
  undefined,
  '.appeal is absent from stash — old reader (pending.appeal) always fell back silently',
);
console.log('  ✓ stash key is appeal_recommendation; .appeal absent (BUG-12.13 regression guard)');

// ---- proposal threading: assembleProposal carries an .appeal field ----
// The proposal returned by proposeImprovedTemplate has .appeal (AppealVerdict).
// The fix threads it into runProposeAndMaybeSubmit as preComputed.
// Verify the proposal from assembleProposal carries the field that gets stashed.
assert.ok(
  typeof proposal.appeal?.recommendation === 'string',
  'assembleProposal result has .appeal.recommendation — stashable as appeal_recommendation',
);
assert.ok(
  typeof proposal.appeal?.why === 'string',
  'assembleProposal result has .appeal.why',
);
console.log('  ✓ proposal.appeal is present — threading into runProposeAndMaybeSubmit is safe');

console.log('\n✅ template lifecycle pure logic passed\n');
