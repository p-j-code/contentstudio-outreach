/**
 * Smoke tests — LLM-based signal extractor.
 *
 * Covers: applicable() text-availability + staleness gating, deterministic
 * mock-mode output (AI_PROVIDER_MODE=mock, no real key needed — mirrors
 * the same mock pattern), bread_focus_vs_cake/
 * custom_cake_specialist/target_demographic derivation from gathered text, and
 * mergeIntoLead fill-if-missing semantics for the new signal keys.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/llm-signal-extractor.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { llmSignalExtractorProvider } = await import('../../dist/enrichment/llm-signal-extractor.js');
const { mergeIntoLead } = await import('../../dist/jobs/workers/enrichment.js');

let passed = 0,
  failed = 0;
function check(cond, label) {
  if (cond) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    failed++;
  }
}

function noopMarkModified(lead) {
  lead.markModified = () => {};
  return lead;
}

// Deliberately NOT a valid 24-hex ObjectId (contains "ls") — Types.ObjectId.isValid()
// short-circuits withinLeadBudget()'s leadSpendInr() to 0 without an AiCallLog.aggregate()
// call, keeping this suite Mongo-free (mirrors tests/unit/ig-profile-enricher.test.mjs's convention).
const FAKE_LEAD_ID = '6648d200000000000000ls01';

function makeLead(overrides = {}) {
  return noopMarkModified({
    _id: FAKE_LEAD_ID,
    business_name: undefined,
    channels: {},
    signals: {},
    enrichment_data: {},
    ...overrides,
  });
}

// ══════════════════════════════════════════════════════════════
// A: applicable() text-availability gating
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: applicable() text-availability gating ===\n');
{
  const noTextLead = makeLead();
  check(llmSignalExtractorProvider.applicable(noTextLead) === false, 'applicable(): false when no upstream provider left any text');

  const withWebResearch = makeLead({
    enrichment_data: { web_research: { business_summary: 'A celebration cake specialist in Pune.' } },
  });
  check(llmSignalExtractorProvider.applicable(withWebResearch) === true, 'applicable(): true when web_research.business_summary is present');


  const withWebsiteProfileOnly = makeLead({
    enrichment_data: { website_profile: { business_name: 'Honeycrust Bakers' } },
  });
  check(
    llmSignalExtractorProvider.applicable(withWebsiteProfileOnly) === true,
    'applicable(): true when only website_profile structured fields are present',
  );
}

// ══════════════════════════════════════════════════════════════
// B: mock-mode deterministic output
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: mock-mode deterministic output ===\n');
{
  const lead1 = makeLead({
    enrichment_data: {
      web_research: { business_summary: 'A dedicated birthday and wedding cake specialist offering exclusively fondant and tiered designs.' },
    },
  });
  const result1 = await llmSignalExtractorProvider.enrich(lead1);
  const lead2 = makeLead({
    enrichment_data: {
      web_research: { business_summary: 'A dedicated birthday and wedding cake specialist offering exclusively fondant and tiered designs.' },
    },
  });
  const result2 = await llmSignalExtractorProvider.enrich(lead2);

  check(result1.ok === true, 'enrich(): ok:true in mock mode');
  check(
    JSON.stringify(result1.updates?.signals) === JSON.stringify(result2.updates?.signals),
    'enrich(): identical input text produces identical output (deterministic)',
  );
  check(result1.updates?.signals?.celebration_focus === true, 'enrich(): signals.celebration_focus true for celebration/fondant/tiered text');
  check(
    result1.updates?.signals?.custom_cake_specialist === true,
    'enrich(): signals.custom_cake_specialist true when text explicitly says "dedicated"/"exclusively" cake specialist',
  );
  check(result1.updates?.signals?.target_demographic === 'celebration_hosts', 'enrich(): target_demographic derived as celebration_hosts');
  check(!!result1.updates?.enrichment_data?.llm_signal_extraction, 'enrich(): enrichment_data.llm_signal_extraction blob is populated');
}

// ══════════════════════════════════════════════════════════════
// C: bread_focus_vs_cake derivation
// ══════════════════════════════════════════════════════════════
console.log('\n=== C: bread_focus_vs_cake derivation ===\n');
{
  const breadLead = makeLead({ enrichment_data: { web_research: { business_summary: 'Specialists in sourdough bread.' } } });
  const breadResult = await llmSignalExtractorProvider.enrich(breadLead);
  check(breadResult.updates?.signals?.bread_focus_vs_cake === 'bread_focus', `bread-only text -> bread_focus (got ${breadResult.updates?.signals?.bread_focus_vs_cake})`);

  const cakeLead = makeLead({ enrichment_data: { web_research: { business_summary: 'Fine cake boutique.' } } });
  const cakeResult = await llmSignalExtractorProvider.enrich(cakeLead);
  check(
    cakeResult.updates?.signals?.bread_focus_vs_cake === 'cake_focus',
    `cake-only text -> cake_focus (got ${cakeResult.updates?.signals?.bread_focus_vs_cake})`,
  );

  const mixedLead = makeLead({ enrichment_data: { web_research: { business_summary: 'Bread and cakes under one roof.' } } });
  const mixedResult = await llmSignalExtractorProvider.enrich(mixedLead);
  check(mixedResult.updates?.signals?.bread_focus_vs_cake === 'mixed', `bread+cake text -> mixed (got ${mixedResult.updates?.signals?.bread_focus_vs_cake})`);

  const neitherLead = makeLead({ enrichment_data: { web_research: { business_summary: 'A trusted family bakery since 1970.' } } });
  const neitherResult = await llmSignalExtractorProvider.enrich(neitherLead);
  check(
    neitherResult.updates?.signals?.bread_focus_vs_cake === undefined,
    'enrich(): bread_focus_vs_cake omitted (not set) when neither bread nor cake is mentioned',
  );
}

// ══════════════════════════════════════════════════════════════
// D: staleness gate
// ══════════════════════════════════════════════════════════════
console.log('\n=== D: staleness gate ===\n');
{
  const freshLead = makeLead({
    enrichment_data: {
      web_research: { business_summary: 'Celebration cake specialists.' },
      llm_signal_extraction: { researched_at: new Date().toISOString() },
    },
  });
  check(
    llmSignalExtractorProvider.applicable(freshLead) === false,
    'applicable(): false when llm_signal_extraction was researched within the staleness window',
  );

  const staleLead = makeLead({
    enrichment_data: {
      web_research: { business_summary: 'Celebration cake specialists.' },
      llm_signal_extraction: { researched_at: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() },
    },
  });
  check(
    llmSignalExtractorProvider.applicable(staleLead) === true,
    'applicable(): true when the prior research is older than the staleness window',
  );
}

// ══════════════════════════════════════════════════════════════
// E: mergeIntoLead fill-if-missing semantics
// ══════════════════════════════════════════════════════════════
console.log('\n=== E: mergeIntoLead fill-if-missing ===\n');
{
  const lead = noopMarkModified({
    channels: {},
    signals: { celebration_focus: false, bread_focus_vs_cake: 'cake_focus' },
  });
  mergeIntoLead(lead, {
    signals: { celebration_focus: true, custom_cake_specialist: true, bread_focus_vs_cake: 'bread_focus', target_demographic: 'celebration_hosts' },
  });
  check(lead.signals.celebration_focus === false, 'mergeIntoLead: does not overwrite an existing false signal with true');
  check(lead.signals.bread_focus_vs_cake === 'cake_focus', 'mergeIntoLead: does not overwrite an existing bread_focus_vs_cake value');
  check(lead.signals.custom_cake_specialist === true, 'mergeIntoLead: fills a signal key that was previously absent');
  check(lead.signals.target_demographic === 'celebration_hosts', 'mergeIntoLead: fills target_demographic when absent');

  const emptyLead = noopMarkModified({ channels: {}, signals: {} });
  mergeIntoLead(emptyLead, {
    signals: { custom_cake_specialist: true, bread_focus_vs_cake: 'mixed', target_demographic: 'gift_buyers' },
  });
  check(emptyLead.signals.custom_cake_specialist === true, 'mergeIntoLead: fills custom_cake_specialist when absent');
  check(emptyLead.signals.bread_focus_vs_cake === 'mixed', 'mergeIntoLead: fills bread_focus_vs_cake when absent');
  check(emptyLead.signals.target_demographic === 'gift_buyers', 'mergeIntoLead: fills target_demographic when absent');
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ LLM signal extractor assertions passed.');
