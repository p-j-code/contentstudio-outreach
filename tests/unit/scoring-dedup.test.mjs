/**
 * Smoke test for: phone dedup canonicalization + engagement speed-bonus curve.
 * Pure logic only — no DB, no Redis, no API keys.
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x \
 *      AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/scoring-dedup.test.mjs
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { canonicalizePhone } from '../../dist/discovery/dedup.js';
import { computeQualityScore } from '../../dist/learning/conversation-scoring.js';
import { randomMobile, spaced } from '../helpers/phone.mjs';

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else       { console.error(`  FAIL  ${label}`); failed++; }
}

// ── Section A: canonicalizePhone (skip if defect A was not confirmed) ────────
console.log('\n=== Section A: canonicalizePhone dedup normalization ===\n');

// All three forms of the same Indian mobile → same canonical key
const mobile = randomMobile();
const forms = [
  `+91-${mobile}`,   // formatted international
  `+91${mobile}`,    // compact international
  `91-${mobile}`,    // no plus, with dash
  `91${mobile}`,     // 12 digits, no plus (a format some providers return)
  `0${mobile}`,      // trunk prefix 0
  mobile,       // bare 10 digits
  `+91 ${spaced(mobile)}`,  // spaces
];
const canonical = `+91${mobile}`;

for (const form of forms) {
  check(canonicalizePhone(form) === canonical,
    `canonicalizePhone("${form}") === "${canonical}"`);
}

// Gmaps form vs IG edge-case form produce same key (the cross-provider dedup scenario)
{
  const gmapsForm = `+91${mobile}`;    // what gmaps normalizeIndianPhone emits
  const igEdgeCase = `91${mobile}`;   // what IG normalizePhone emits for "91-XXXXXXXXXX"
  check(canonicalizePhone(gmapsForm) === canonicalizePhone(igEdgeCase),
    'gmaps form and IG edge-case form canonicalize to same key');
}

// Non-Indian / international number: not mangled
{
  const intl = '+44-7700-900123';
  const result = canonicalizePhone(intl);
  check(!result.startsWith('+91'), `non-Indian number not prefixed with +91: got "${result}"`);
}

// ── Section B: engagement speed-bonus curve ──────────────────────────────────
console.log('\n=== Section B: engagement speed-bonus curve ===\n');

function makeSignals(time_to_first_reply_minutes) {
  return {
    demo_booked: false, demo_attended: false, deal_won: false,
    churned_within_60d: false, deal_value_inr: 0,
    total_outbound: 10, total_inbound: 5, avg_reply_length: 0,
    conversation_turn_count: 5, time_to_first_reply_minutes,
    sentiment_first_msg: null, sentiment_last_msg: null,
    deal_weight_delta: 0, days_since_first_touch: 10, pipeline_stage_movement: 0,
    turn_count_to_next_stage: 3, dead_silence_periods: 0, ghosting_after_n_followups: 0,
    ai_cost_inr_total: 0, founder_minutes_involved: 0, approvals_required: 0,
    approval_first_pass_rate: 1, drafts_rejected: 0, drafts_edited: 0, hallucination_flags: 0,
  };
}

// Reply in 1 minute: near-max bonus
{
  const r = computeQualityScore(makeSignals(1));
  // engagement_score = ratioScore(50) + replyLengthBonus(0) + speedBonus(~19.67) ≈ 69.67 → clamped to 69.67
  check(r.engagement_score > 65 && r.engagement_score <= 100,
    `time=1min: engagement_score ≈ ${r.engagement_score.toFixed(1)} (expected ~70)`);
}

// Reply in 30 minutes: ~half bonus (≈10)
{
  const r = computeQualityScore(makeSignals(30));
  // speedBonus = 20 - (30/60)*20 = 10
  // engagement_score ≈ 50 + 0 + 10 = 60
  check(r.engagement_score >= 55 && r.engagement_score <= 65,
    `time=30min: engagement_score ≈ ${r.engagement_score.toFixed(1)} (expected ~60)`);
}

// Reply in exactly 60 minutes: speedBonus = 0
{
  const r60 = computeQualityScore(makeSignals(60));
  const rNoReply = computeQualityScore(makeSignals(0)); // no reply → speedBonus=0
  check(Math.abs(r60.engagement_score - rNoReply.engagement_score) < 1,
    `time=60min: engagement_score ${r60.engagement_score.toFixed(1)} ≈ no-reply score ${rNoReply.engagement_score.toFixed(1)} (speedBonus=0)`);
}

// Reply after 2 hours: speedBonus = 0 (clamped, >60min)
{
  const r = computeQualityScore(makeSignals(120));
  const rNoReply = computeQualityScore(makeSignals(0));
  check(Math.abs(r.engagement_score - rNoReply.engagement_score) < 1,
    `time=120min: engagement_score ≈ no-reply score (speedBonus=0, not +20)`);
}

// OLD BEHAVIOR check: verify the old formula would give +20 for a 2-hour reply
// (This proves the fix is meaningful — the old formula was flat +20 for 40h)
{
  const oldSpeedBonus = (mins) => Math.max(0, Math.min(20, 60 - mins / 60));
  check(oldSpeedBonus(120) === 20,
    'old formula sanity: oldSpeedBonus(120min) === 20 (confirms old bug was flat)');
  const newSpeedBonus = (mins) => Math.max(0, Math.min(20, 20 - (mins / 60) * 20));
  check(newSpeedBonus(120) === 0,
    'new formula: newSpeedBonus(120min) === 0 (fixed — no bonus after 1h)');
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ scoring/dedup nits verified.');
