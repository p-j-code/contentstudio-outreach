// Opener-rendering smoke check (wired into test:unit by).
// Verifies: every sequence angle renders a real opener body in mock mode,
// the business_name-only fallback works for bare (angle-only) enrichment,
// no unrendered {{placeholder}} leaks, and per-angle copy genuinely differs.
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
mongoose.set('bufferCommands', false); // no DB here → opener arm fetch fails fast → sequential fallback
import { generateOpener, loadOpenerFamilies } from '../../dist/conversation/opener-generator.js';

const ANGLES = [
  'soft_intro', 'warm_compliment', 'case_study',
  'direct_ask', 'direct_intro', 'pain_point', 'breakup', 'book_demo',
];

loadOpenerFamilies();

function baseCtx(angle, enrichment) {
  return {
    lead_id: 'test-lead',
    business_name: 'Wheatleaf Bakes',
    tier: 'C',
    channel: 'email',
    detected_pains: [],
    enrichment: { angle, ...enrichment },
  };
}

const bodies = {};
let printed = '';

for (const angle of ANGLES) {
  // Richer path (web_research present → variant A)
  const rich = await generateOpener(
    baseCtx(angle, {
      business_summary: 'Pune-based celebration cake shop, family-run since 1998.',
      product_focus: 'celebration cakes, sourdough bread',
    }),
  );
  assert.ok(rich, `[rich] generateOpener returned null for angle=${angle}`);
  assert.ok(rich.rendered_body.length > 20, `[rich] empty body for ${angle}`);
  assert.ok(!rich.rendered_body.includes('{{'), `[rich] unrendered placeholder for ${angle}`);

  // Bare path (only angle present → business_name fallback variant)
  const bare = await generateOpener(baseCtx(angle, {}));
  assert.ok(bare, `[bare] generateOpener returned null for angle=${angle} — fallback missing`);
  assert.ok(!bare.rendered_body.includes('{{'), `[bare] unrendered placeholder for ${angle}`);

  // Anti-pattern eyeball assertions (cheap, structural)
  const body = rich.rendered_body;
  assert.ok(!/Dear Sir|Dear Madam/i.test(body), `[${angle}] uses Dear Sir/Madam`);
  assert.ok(!/https?:\/\//i.test(body), `[${angle}] contains a link in turn 1`);
  assert.ok(!/How are you\?/i.test(body), `[${angle}] opens with How are you?`);

  bodies[angle] = body;
  printed += `\n===== ${angle} (${rich.template_family} / ${rich.variant_letter} / ${rich.persona}) =====\n${body}\n`;
}

// Per-angle differentiation: breakup must not equal soft_intro
assert.notStrictEqual(bodies.breakup, bodies.soft_intro, 'breakup == soft_intro (no differentiation)');
assert.notStrictEqual(bodies.case_study, bodies.direct_ask, 'case_study == direct_ask');

// book_demo: its copy must reference the booking CTA (demo call + calendar/slot ask).
assert.ok(/demo/i.test(bodies.book_demo), 'book_demo copy does not mention "demo"');
assert.ok(/calendar|slot/i.test(bodies.book_demo), 'book_demo copy does not reference the calendar/slot CTA');

console.log(printed);
console.log('\n✅ all 8 angles render (rich + bare fallback), no placeholder leaks, anti-patterns clean, book_demo references the booking CTA.');
