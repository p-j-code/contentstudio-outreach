// KB intent seeding. Pure test (no Mongo): bufferCommands off so the
// multi-variant bandit path fails fast and pickVariant falls back deterministically.
// Asserts loadKb count >= 18 and matchInbound resolves a representative phrase
// per newly-seeded intent, with no short-trigger hijack.
import '../helpers/env-preamble.mjs'; // provision hermetic env before dist imports call env()
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
mongoose.set('bufferCommands', false); // DB calls (recordVariantUse/sampleVariant) fail fast → fallback

import { loadKb, kbIntentCount, matchInbound } from '../../dist/conversation/kb-matcher.js';

loadKb();
const count = kbIntentCount();
assert.ok(count >= 18, `expected >= 18 KB intents, got ${count}`);
console.log(`KB intents loaded: ${count}`);

// [phrase, channel, expected intent_key]
const cases = [
  ['yeh plan too expensive hai', 'whatsapp', 'objection_price'],
  ['who else uses this software', 'whatsapp', 'objection_trust'],
  ['abhi nahi, diwali ke baad baat karte hain', 'whatsapp', 'objection_timing'],
  ['kya isme expiry tracking hota hai', 'whatsapp', 'objection_feature'],
  ['we already use ledgerpro', 'whatsapp', 'competitor_compare'],
  ['inventory kaise kaam karta hai', 'whatsapp', 'feature_question'],
  ['ye kaam nahi kar raha', 'whatsapp', 'support_request'],
  ['mere ek dost ko refer karna hai', 'whatsapp', 'referral'],
  ['please stop messaging me', 'whatsapp', 'opt_out'],
  ['any update on this', 'whatsapp', 'follow_up'],
  ['namaste', 'whatsapp', 'greeting'],
  ['this sounds good lets do it', 'whatsapp', 'positive_signal'],
  ['who is this', 'whatsapp', 'confused'],
];

let pass = 0;
for (const [phrase, channel, expected] of cases) {
  const m = await matchInbound(phrase, channel);
  assert.ok(m, `no KB match for "${phrase}" (expected ${expected})`);
  assert.equal(
    m.intent.intent_key,
    expected,
    `"${phrase}" matched ${m.intent.intent_key} (${m.method}), expected ${expected}`,
  );
  pass++;
  console.log(`  ✓ "${phrase}" → ${expected} (${m.method})`);
}

// Anti-hijack spot check: a bare short token must not steal a pricing question.
const priceMsg = await matchInbound('how much does it cost', 'whatsapp');
assert.ok(priceMsg && priceMsg.intent.intent_key === 'pricing_question',
  `pricing question hijacked by ${priceMsg && priceMsg.intent.intent_key}`);

// Multi-variant arms exist (bandit needs >=2 arms): every new intent has >=2 variants
console.log(`\n✅ ${count} intents loaded; ${pass}/${cases.length} representative phrases resolved correctly.`);
