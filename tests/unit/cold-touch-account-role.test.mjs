/**
 * Cold outreach must use the COLD sending account.
 *
 * Seen in testing: a cold first touch was assigned
 * `email_warm (founder_personal), Today: 0/150`.
 *
 * touch-runner called selectAccount() with no role_hint. email_cold and
 * email_warm were both at 0/cap, so scoreAccount's capacityScore (1 - used/cap)
 * was 1.0 for both and a deterministic hash tiebreaker chose between them —
 * roughly half of all cold touches landing on the warm account.
 *
 * Why that matters: email_cold carries warmup_curve 15/30/50/80 precisely to
 * protect a domain with no sending history. email_warm has NO curve and a
 * 150/day cap, so cold mail could go out at 10x the intended week-1 volume.
 * The persona is wrong too — opener copy signs off `brand_team`, the account
 * is `founder_personal`.
 *
 * Run: npx tsc && node tests/unit/cold-touch-account-role.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';

let pass = 0, fail = 0;
const ok = (l, c, d = '') => { if (c) { console.log(`  ✓ ${l}`); pass++; } else { console.error(`  ✗ ${l}${d ? ': ' + d : ''}`); fail++; } };

console.log('\nSection 1 — the accounts genuinely differ (this is why the hint matters)');
const accounts = parseYaml(readFileSync('config/accounts.yaml', 'utf8')).accounts;
const cold = accounts.email_cold, warm = accounts.email_warm;

ok('email_cold owns the cold_outbound role', (cold.role ?? []).includes('cold_outbound'));
ok('email_warm does NOT own cold_outbound', !(warm.role ?? []).includes('cold_outbound'));
ok('email_cold has a warmup curve', Boolean(cold.warmup_curve));
ok('email_warm has NO warmup curve — nothing throttles a cold ramp there', !warm.warmup_curve);
ok(
  `warm cap (${warm.daily_cap}) is far above cold week-1 (${cold.warmup_curve?.week_1}) — the actual risk`,
  warm.daily_cap > (cold.warmup_curve?.week_1 ?? 0) * 5,
);
ok('the two use different personas', cold.persona !== warm.persona);

console.log('\nSection 2 — touch-runner passes the role hint');
const src = readFileSync('src/outreach/touch-runner.ts', 'utf8');
const selectCalls = [...src.matchAll(/selectAccount\(\{[\s\S]{0,400}?\}\)/g)].map((m) => m[0]);
ok('touch-runner calls selectAccount', selectCalls.length > 0);

const textTouchCall = selectCalls.find((c) => /channel,/.test(c) && !/'whatsapp'/.test(c));
ok('the text-touch call exists', Boolean(textTouchCall));
ok(
  'it passes role_hint: cold_outbound so the warm account cannot win the tiebreak',
  /role_hint:\s*'cold_outbound'/.test(textTouchCall ?? ''),
);

console.log('\nSection 3 — selectAccount degrades gracefully when no account has the role');
const selSrc = readFileSync('src/engagement/account-selector.ts', 'utf8');
ok(
  'a role filter that matches nothing falls back rather than returning null',
  /roleMatched\.length > 0\) filtered = roleMatched/.test(selSrc),
);

console.log(`\n${fail === 0 ? '✅' : '❌'} cold-touch account role: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
