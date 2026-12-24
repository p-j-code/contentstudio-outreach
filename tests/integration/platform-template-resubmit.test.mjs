/**
 * Integration: template resubmit lifecycle.
 *
 * Seeds a REJECTED template (with components + reason), injects the AI fix and
 * the Meta create-template HTTP call, and asserts both flows:
 *   - operator_confirm: a proposal is stashed on the doc (pending_proposal),
 *     then submit() creates a versioned PENDING template, increments the
 *     resubmit count, and marks the original superseded.
 *   - auto: rejection triggers draft + submit in one shot.
 */
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ||= 'WABA_TEST';
process.env.WHATSAPP_ACCESS_TOKEN ||= 'tok_test';

import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: template resubmit lifecycle ===\n');
await startTestMongo();
await clearTestDb();

const { clearEnvCache } = await import('../../dist/utils/env.js');
clearEnvCache();

const { config } = await import('../../dist/config/loader.js');
const { upsertTemplate, getTemplateState } = await import('../../dist/platform-monitor/store.js');
const lifecycle = await import('../../dist/platform-monitor/template-lifecycle.js');

// Live writes on (shadow off) so submitTemplate actually runs against our fake.
config().agent.platform_monitor = {
  enabled: true,
  shadow_in_nonprod: false,
  pause_quality_threshold: 'RED',
  tier_cap_buffer_pct: 90,
  template_resubmit_mode: 'operator_confirm',
  template_resubmit_max_attempts: 3,
};

// Inject the AI: returns a compliant, changed body via the tool.
lifecycle.__setLifecycleAiCall(async () => ({
  provider: 'anthropic',
  model: 'test',
  tool_uses: [
    {
      name: 'improved_template',
      input: {
        body_text: 'Hi {{1}}, new arrivals just landed at {{2}}. Reply to see the collection.',
        category: 'MARKETING',
        example_values: ['Priya', 'Acme'],
        rationale: 'Removed salesy CTA.',
        change_summary: 'Dropped "buy now!!!".',
      },
    },
  ],
  input_tokens: 10,
  output_tokens: 10,
  cost_inr: 0,
  latency_ms: 1,
}));

// Inject the Meta create-template call: capture the body, return success.
let lastSubmit = null;
lifecycle.__setLifecycleFetch(async (url, opts) => {
  lastSubmit = { url, body: JSON.parse(opts.body) };
  return { ok: true, status: 200, json: async () => ({ id: '999', status: 'PENDING' }) };
});

// Seed a REJECTED template with a salesy body + a structural-ish reason.
await upsertTemplate(
  {
    name: 'demo_demo_ask',
    language: 'en',
    status: 'REJECTED',
    category: 'MARKETING',
    reason: 'salesy language / format',
    components: [{ type: 'BODY', text: 'Hi {{1}}, buy now!!!' }],
  },
  new Date(),
  'reconcile',
);

// ---- operator_confirm: propose stashes, submit creates the new version ----
const run = await lifecycle.runProposeAndMaybeSubmit('demo_demo_ask', 'en');
assert.equal(run.action, 'proposed', 'operator_confirm proposes (does not submit)');
const stashed = await getTemplateState('demo_demo_ask', 'en');
assert.ok(stashed.pending_proposal, 'a pending proposal is stored on the doc');
assert.equal(stashed.pending_proposal.new_name, 'demo_demo_ask_v2', 'versioned name in proposal');
console.log('  ✓ operator_confirm drafts + stashes a versioned proposal');

const submit = await lifecycle.submitTemplate({
  original_name: 'demo_demo_ask',
  base_name: 'demo_demo_ask',
  new_name: stashed.pending_proposal.new_name,
  language: 'en',
  category: stashed.pending_proposal.category,
  components: stashed.pending_proposal.components,
  example_values: stashed.pending_proposal.example_values ?? [],
  rationale: '',
  change_summary: '',
  appeal: { recommendation: 'resubmit', why: '' },
});
assert.equal(submit.ok, true, 'submit succeeds against the fake');
assert.equal(lastSubmit.body.name, 'demo_demo_ask_v2', 'POSTed the versioned name');
assert.equal(lastSubmit.body.allow_category_change, true, 'allow_category_change sent');

const original = await getTemplateState('demo_demo_ask', 'en');
assert.equal(original.resubmit_attempts, 1, 'original resubmit count incremented');
assert.equal(original.superseded_by, 'demo_demo_ask_v2', 'original marked superseded');
assert.ok(!original.pending_proposal, 'pending proposal cleared after submit');
const created = await getTemplateState('demo_demo_ask_v2', 'en');
assert.equal(created.status, 'PENDING', 'new version seeded as PENDING for tracking');
console.log('  ✓ submit creates the versioned PENDING template + updates lifecycle metadata');

// ---- auto mode: rejection drafts AND submits in one call ----
config().agent.platform_monitor.template_resubmit_mode = 'auto';
await upsertTemplate(
  { name: 'promo_blast', language: 'en', status: 'REJECTED', category: 'MARKETING', reason: 'format', components: [{ type: 'BODY', text: 'SALE {{1}} now!!!' }] },
  new Date(),
  'reconcile',
);
const autoRun = await lifecycle.runProposeAndMaybeSubmit('promo_blast', 'en');
assert.equal(autoRun.action, 'submitted', 'auto mode submits directly');
assert.equal(autoRun.submit.ok, true);
assert.equal((await getTemplateState('promo_blast', 'en')).superseded_by, 'promo_blast_v2', 'auto-submitted version recorded');
console.log('  ✓ auto mode drafts and submits in one shot');

// ---- attempt cap blocks further auto resubmits ----
const capped = await getTemplateState('demo_demo_ask', 'en');
// bump attempts to the cap and verify propose refuses.
const { recordResubmit } = await import('../../dist/platform-monitor/store.js');
await recordResubmit('demo_demo_ask', 'en'); // ->2
await recordResubmit('demo_demo_ask', 'en'); // ->3 (== max)
const blocked = await lifecycle.proposeImprovedTemplate('demo_demo_ask', 'en');
assert.equal(blocked.ok, false);
assert.equal(blocked.blocked, true, 'propose refuses once attempt cap reached');
console.log('  ✓ resubmit attempt cap is enforced');

console.log('\n✅ template resubmit lifecycle integration passed\n');
