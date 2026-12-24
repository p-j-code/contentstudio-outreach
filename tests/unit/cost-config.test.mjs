// cost model from config + cross-provider fallback model id (pure).
import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import {
  computeAnthropicCostInr,
  computeGoogleCostInr,
  resolveStepModel,
} from '../../dist/conversation/ai-client.js';

const approx = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !~= ${b}`);

// ---- defaults preserved when pricing omits values (empty pricing → literals) ----
approx(computeAnthropicCostInr('claude-sonnet-4', 1_000_000, 0, 0, 0, {}), 3 * 84); // sonnet input
approx(computeAnthropicCostInr('claude-sonnet-4', 0, 0, 0, 1_000_000, {}), 15 * 84); // sonnet output
approx(computeAnthropicCostInr('claude-haiku', 1_000_000, 0, 0, 0, {}), 0.25 * 84); // haiku input
approx(computeAnthropicCostInr('claude-sonnet', 0, 1_000_000, 0, 0, {}), 0.3 * 84); // sonnet cache read
approx(computeAnthropicCostInr('claude-sonnet', 0, 0, 1_000_000, 0, {}), 3.75 * 84); // sonnet cache write
approx(computeGoogleCostInr('gemini-2.0-flash', 1_000_000, 0, {}), 0.075 * 84);
approx(computeGoogleCostInr('gemini-1.5-pro', 0, 1_000_000, {}), 5.0 * 84);
// no-arg path reads config (agent.yaml pricing mirrors the literals) → same numbers
approx(computeAnthropicCostInr('claude-sonnet-4', 1_000_000, 0, 0, 0), 3 * 84);
console.log('  ✓ defaults reproduce the previous hardcoded numbers');

// ---- editing usd_to_inr changes computed cost ----
const base = computeAnthropicCostInr('claude-sonnet', 1_000_000, 0, 0, 1_000_000, { usd_to_inr: 84 });
const dbl = computeAnthropicCostInr('claude-sonnet', 1_000_000, 0, 0, 1_000_000, { usd_to_inr: 168 });
approx(dbl, 2 * base);
console.log('  ✓ doubling ai.pricing.usd_to_inr doubles cost');

// ---- per-model rate override ----
approx(computeAnthropicCostInr('claude-sonnet', 1_000_000, 0, 0, 0, { usd_to_inr: 84, models: { sonnet: { input: 6 } } }), 6 * 84);
console.log('  ✓ per-model rate override applies');

// ---- cross-provider fallback model id ----
assert.equal(resolveStepModel('anthropic', 'anthropic', 'claude-x', { openai: 'gpt-4o-mini' }), 'claude-x', 'primary keeps its model');
assert.equal(resolveStepModel('openai', 'anthropic', 'claude-x', { openai: 'gpt-4o-mini', google: 'gemini-2.0-flash' }), 'gpt-4o-mini', 'openai gets a valid id, not claude-x');
assert.equal(resolveStepModel('google', 'anthropic', 'claude-x', { google: 'gemini-2.0-flash' }), 'gemini-2.0-flash');
console.log('  ✓ fallback chain resolves a provider-appropriate model id');

console.log('\n✅ config-driven cost (defaults preserved) + provider-correct fallback.');
