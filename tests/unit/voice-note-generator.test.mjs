// Voice-note generator smoke check (WhatsApp voice notes, content half).
// Verifies: (1) script generation via the existing whatsapp opener-template path
// for an angle that has one, (2) fallback to the AI 'opener_generation' task for
// an angle that doesn't, (3) grounding-check gating — both pass and fail paths,
// reusing evaluateDraftSafety/buildHallucinationAlert (not reimplemented), and
// (4) deterministic mock TTS with the Alex intro clip prepended, no real API key.
// Usage: tsc && node tests/unit/voice-note-generator.test.mjs
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
mongoose.set('bufferCommands', false); // no DB here → opener arm fetch fails fast → sequential fallback

import {
  generateVoiceNoteScript,
  checkVoiceNoteScriptSafety,
  synthesizeVoiceNote,
  generateVoiceNote,
  MOCK_INTRO_CLIP_BYTES,
} from '../../dist/conversation/voice-note-generator.js';
import { loadOpenerFamilies } from '../../dist/conversation/opener-generator.js';
import { clearEnvCache } from '../../dist/utils/env.js';

loadOpenerFamilies();

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

const LEAD = {
  _id: 'lead-test-1',
  brand: 'acme',
  business_name: 'Wheatleaf Bakes',
  tier: 'C',
  signals: { detected_pains: [] },
  enrichment_data: {},
};

console.log('\n--- Script generation ---');

await test('soft_intro (has a whatsapp opener template) -> KB-sourced script, no {{placeholder}} leaks', async () => {
  const result = await generateVoiceNoteScript(LEAD, 'soft_intro', 'acme');
  assert.ok(result, 'generateVoiceNoteScript returned null');
  assert.equal(result.source, 'kb');
  assert.ok(result.script.includes('Wheatleaf Bakes'), 'script does not mention the business name');
  assert.ok(!result.script.includes('{{'), 'unrendered placeholder leaked into the script');
  assert.match(result.variant_label, /^opener:soft_intro_whatsapp\/[A-Z]$/, 'variant_label does not follow the opener:<family>/<letter> convention');
});

await test('case_study (no whatsapp opener template exists) -> AI-fallback script', async () => {
  const result = await generateVoiceNoteScript(LEAD, 'case_study', 'acme');
  assert.ok(result, 'generateVoiceNoteScript returned null for the AI-fallback path');
  assert.equal(result.source, 'ai');
  assert.equal(result.variant_label, 'AI:voice_note/case_study');
  assert.ok(result.script.includes('Wheatleaf Bakes'), 'AI-fallback script does not mention the business name');
  assert.ok(result.script.length > 0, 'AI-fallback script is empty');
});

await test('same (lead, angle) -> byte-identical script text across calls (mock AI determinism)', async () => {
  const a = await generateVoiceNoteScript(LEAD, 'case_study', 'acme');
  const b = await generateVoiceNoteScript(LEAD, 'case_study', 'acme');
  assert.equal(a.script, b.script, 'AI-fallback mock script is not deterministic');
});

console.log('\n--- Grounding-check gating (reused, not reimplemented) ---');

await test('pass path — grounded, correctly-priced KB script is not flagged', async () => {
  const script = await generateVoiceNoteScript(LEAD, 'soft_intro', 'acme');
  const safety = await checkVoiceNoteScriptSafety(script, { brand: 'acme', lead_id: String(LEAD._id), business_name: LEAD.business_name });
  assert.equal(safety.flagged, false, 'a clean KB-sourced script was flagged');
  assert.equal(safety.price_mismatches.length, 0);
});

await test('fail path — a script quoting a wrong price is flagged via price-guard', async () => {
  const badScript = {
    script: 'Starter tier sirf ₹1,111/mo mein milega — bahut acha deal!',
    source: 'kb',
    variant_label: 'opener:soft_intro_whatsapp/A',
  };
  const safety = await checkVoiceNoteScriptSafety(badScript, { brand: 'acme', lead_id: String(LEAD._id), business_name: LEAD.business_name });
  assert.equal(safety.flagged, true, 'a wrong-price script was not flagged');
  assert.ok(safety.price_mismatches.length >= 1, 'no price mismatch recorded');
});

await test('generateVoiceNote() blocks synthesis on a flagged script (no audio produced)', async () => {
  const badScript = {
    script: 'Growth plan ₹55,555/mo ho gaya hai.',
    source: 'kb',
    variant_label: 'opener:soft_intro_whatsapp/A',
  };
  const result = await generateVoiceNote(LEAD, 'soft_intro', { brand: 'acme', scriptOverride: badScript });
  assert.equal(result.ok, false, 'generateVoiceNote did not block on a flagged script');
  assert.equal(result.reason, 'grounding_check_flagged');
  assert.equal(result.safety.flagged, true);
  assert.equal('audio' in result, false, 'audio was produced despite the flagged script — synthesis was not blocked');
});

await test('generateVoiceNote() proceeds to synthesis on a clean script', async () => {
  const result = await generateVoiceNote(LEAD, 'soft_intro', { brand: 'acme' });
  assert.equal(result.ok, true, `expected ok:true, got reason=${result.reason}`);
  assert.ok(result.audio, 'no audio produced for a clean script');
  assert.equal(result.safety.flagged, false);
});

console.log('\n--- TTS: deterministic mock branch + intro clip prepend ---');

await test('mock synthesis is byte-identical across runs for the same script', async () => {
  const text = 'Hi Wheatleaf Bakes — quick note about billing aur inventory.';
  const a = await synthesizeVoiceNote(text);
  const b = await synthesizeVoiceNote(text);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.ok(a.audio.bytes.equals(b.audio.bytes), 'mock TTS output is not byte-identical across calls');
  assert.equal(a.audio.provider, 'mock');
  assert.equal(a.audio.mime_type, 'audio/mpeg');
  assert.equal(a.audio.intro_clip_included, true);
});

await test('different scripts -> different mock audio bytes (not a constant stub)', async () => {
  const a = await synthesizeVoiceNote('Script one.');
  const b = await synthesizeVoiceNote('A completely different script two.');
  assert.ok(!a.audio.bytes.equals(b.audio.bytes), 'two different scripts produced identical audio bytes');
});

await test('Alex intro clip is prepended (config-referenced asset; mock falls back to a placeholder, no real file needed)', async () => {
  const result = await synthesizeVoiceNote('Sample script.');
  assert.equal(result.ok, true);
  const prefix = result.audio.bytes.subarray(0, MOCK_INTRO_CLIP_BYTES.length);
  assert.ok(prefix.equals(MOCK_INTRO_CLIP_BYTES), 'intro clip placeholder bytes are not prepended to the synthesized audio');
});

console.log('\n--- TTS: live mode without TTS_API_KEY is unavailable, never a throw ---');

await test('live mode + no TTS_API_KEY -> ok:false with a clear skip reason, no throw', async () => {
  const prevMode = process.env.AI_PROVIDER_MODE;
  const prevKey = process.env.TTS_API_KEY;
  delete process.env.TTS_API_KEY;
  process.env.AI_PROVIDER_MODE = 'live';
  clearEnvCache();
  try {
    const result = await synthesizeVoiceNote('Sample script.');
    assert.equal(result.ok, false, 'expected voice-note synthesis to be unavailable without TTS_API_KEY in live mode');
    assert.equal(result.reason, 'voice_note_unavailable:no_TTS_API_KEY');
  } finally {
    process.env.AI_PROVIDER_MODE = prevMode;
    if (prevKey === undefined) delete process.env.TTS_API_KEY;
    else process.env.TTS_API_KEY = prevKey;
    clearEnvCache();
  }
});

await test('mock branch still works after restoring AI_PROVIDER_MODE=mock', async () => {
  const result = await synthesizeVoiceNote('Sample script.');
  assert.equal(result.ok, true);
  assert.equal(result.audio.provider, 'mock');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
// Force-exit: the mock AiCallLog write is a fire-and-forget Mongoose op with no
// live connection; abandoning it here avoids a buffer-timeout hang on exit.
process.exit(failed > 0 ? 1 : 0);
