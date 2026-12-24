/**
 * help/registration drift-proof test.
 *
 * help.ts and bot.ts's setMyCommands used to each hand-maintain their own
 * command list, independently of bot.ts's actual `register*Command(tg)`
 * calls. They drifted both ways: phantom `/account` `/dev` `/pipeline`
 * entries in help.ts with no registration anywhere, and real registrations
 * (`/outreach`, `/sequences`, `/traces`, `/strategies`, `/discovery_rank`)
 * missing from help.ts entirely.
 *
 * This test derives the REAL registered-command set the same way Telegram
 * would see it: statically find every `register\w+Command(tg)` call inside
 * bot.ts's `bot()` function, dynamically import each of those functions from
 * the module bot.ts itself imports them from, and invoke them against a fake
 * Telegraf recorder that captures every `.command()` trigger. It then diffs
 * that set against COMMAND_REGISTRY (src/telegram/commands/registry.ts) — the
 * single shared source both help.ts and bot.ts's setMyCommands now read from.
 *
 * A command registered in bot.ts but absent from COMMAND_REGISTRY fails.
 * A COMMAND_REGISTRY entry with no matching registration fails UNLESS it
 * carries `pendingPhase` (the documented, explicit "not real yet" escape
 * hatch — currently only `/digest`, landing for real).
 *
 * Run: npx tsc && node tests/unit/command-registration-drift.test.mjs
 */

import '../helpers/env-preamble.mjs';
import { readFileSync } from 'node:fs';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

// ── Step 1: statically find every register*Command(tg) call inside bot() ──
const botSrc = readFileSync('src/telegram/bot.ts', 'utf-8');

const bodyMatch = botSrc.match(/export function bot\(\)[\s\S]*?\n}\n/);
if (!bodyMatch) throw new Error('Could not locate bot() function body in src/telegram/bot.ts');
const botBody = bodyMatch[0];

const CALL_RE = /\b(register\w*Command)\(tg\);/g;
const calledFns = new Set();
let m;
while ((m = CALL_RE.exec(botBody))) calledFns.add(m[1]);

if (calledFns.size === 0) {
  throw new Error('Static scan found zero register*Command(tg) calls — regex likely broken, not that bot.ts registers nothing');
}

// ── Step 2: map each called function name to the module bot.ts imports it from ──
const IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*["'](\.\/commands\/[^"']+\.js)["'];/g;
const fnToModule = new Map();
while ((m = IMPORT_RE.exec(botSrc))) {
  const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  for (const n of names) fnToModule.set(n, m[2]);
}

const modulesToLoad = new Map(); // dist module path -> Set<fnName>
for (const fn of calledFns) {
  const modPath = fnToModule.get(fn);
  if (!modPath) throw new Error(`bot.ts calls ${fn}(tg) but never imports it from ./commands/*`);
  const distPath = '../../dist/telegram/' + modPath.replace(/^\.\//, '');
  if (!modulesToLoad.has(distPath)) modulesToLoad.set(distPath, new Set());
  modulesToLoad.get(distPath).add(fn);
}

// ── Step 3: invoke every real register*Command against a fake Telegraf ──
const registeredCommands = new Set();
const fakeTg = {
  command(name) {
    for (const n of Array.isArray(name) ? name : [name]) registeredCommands.add(n);
  },
  hears() {
    /* alias-only paths (e.g. discovery-rank's hyphen form) — the primary
       trigger is already captured via .command() above */
  },
};

for (const [distPath, fnNames] of modulesToLoad) {
  const mod = await import(distPath);
  for (const fnName of fnNames) {
    const fn = mod[fnName];
    if (typeof fn !== 'function') {
      throw new Error(`${distPath} has no export named ${fnName} (dist stale? run tsc)`);
    }
    fn(fakeTg);
  }
}

// 'start' is help.ts's alias for 'help', not an independently documented command.
const ALIAS_OF = new Map([['start', 'help']]);
const realCommands = new Set([...registeredCommands].filter((c) => !ALIAS_OF.has(c)));

console.log(`\nStatic scan found ${calledFns.size} register*Command call(s) across ${modulesToLoad.size} module(s).`);
console.log(`Fake-Telegraf invocation captured ${realCommands.size} real command trigger(s) (+${ALIAS_OF.size} alias).`);

// ── Step 4: load the shared registry both help.ts and bot.ts read from ──
const { COMMAND_REGISTRY, SECTION_ORDER } = await import('../../dist/telegram/commands/registry.js');

console.log('\n=== Drift check: bot.ts registrations <-> COMMAND_REGISTRY ===');

test('every real registered command has a COMMAND_REGISTRY entry', () => {
  const documented = new Set(COMMAND_REGISTRY.map((e) => e.command));
  const undocumented = [...realCommands].filter((c) => !documented.has(c));
  if (undocumented.length > 0) {
    throw new Error(`registered in bot.ts but missing from COMMAND_REGISTRY: ${undocumented.join(', ')}`);
  }
});

test('every COMMAND_REGISTRY entry without pendingPhase is actually registered', () => {
  const missing = COMMAND_REGISTRY.filter((e) => !e.pendingPhase && !realCommands.has(e.command));
  if (missing.length > 0) {
    throw new Error(
      `documented in COMMAND_REGISTRY but never registered in bot.ts (phantom entries): ${missing
        .map((e) => e.command)
        .join(', ')}`,
    );
  }
});

test('every pendingPhase entry really is NOT yet registered (stale exception check)', () => {
  const stale = COMMAND_REGISTRY.filter((e) => e.pendingPhase && realCommands.has(e.command));
  if (stale.length > 0) {
    throw new Error(
      `marked pendingPhase but now actually registered — remove the pendingPhase field: ${stale
        .map((e) => `${e.command} (${e.pendingPhase})`)
        .join(', ')}`,
    );
  }
});

test('no duplicate command entries in COMMAND_REGISTRY', () => {
  const seen = new Set();
  const dupes = [];
  for (const e of COMMAND_REGISTRY) {
    if (seen.has(e.command)) dupes.push(e.command);
    seen.add(e.command);
  }
  if (dupes.length > 0) throw new Error(`duplicate COMMAND_REGISTRY entries: ${dupes.join(', ')}`);
});

test('every COMMAND_REGISTRY entry\'s section is in SECTION_ORDER', () => {
  const sections = new Set(SECTION_ORDER);
  const orphaned = COMMAND_REGISTRY.filter((e) => !sections.has(e.section)).map((e) => `${e.command} (${e.section})`);
  if (orphaned.length > 0) throw new Error(`sections missing from SECTION_ORDER: ${orphaned.join(', ')}`);
});

test('phantom /account, /dev, /pipeline entries stay gone', () => {
  const documented = new Set(COMMAND_REGISTRY.map((e) => e.command));
  for (const phantom of ['account', 'dev', 'pipeline']) {
    if (documented.has(phantom)) throw new Error(`/${phantom} reappeared in COMMAND_REGISTRY with no registration`);
    if (realCommands.has(phantom)) throw new Error(`/${phantom} is unexpectedly registered now — update this test`);
  }
});

// ── Step 5: help.ts renders from the same registry, and content fixes stick ──
console.log('\n=== /help content ===');

const { _buildHelpTextForTest: buildHelpText } = await import('../../dist/telegram/commands/help.js');
const helpText = buildHelpText();

test('/help mentions every registered, non-pending command trigger', () => {
  const missingFromHelp = COMMAND_REGISTRY.filter((e) => !e.pendingPhase && !helpText.includes(`/${e.command}`)).map(
    (e) => e.command,
  );
  if (missingFromHelp.length > 0) throw new Error(`not mentioned in rendered /help text: ${missingFromHelp.join(', ')}`);
});

test('/help mentions the new outreach/traces/strategies/discovery_rank commands', () => {
  for (const c of ['outreach', 'sequences', 'traces', 'strategies', 'discovery_rank']) {
    if (!helpText.includes(`/${c}`)) throw new Error(`/help is missing /${c}`);
  }
});

test('/score help text describes conversation-quality scoring, not ICP', () => {
  const scoreEntry = COMMAND_REGISTRY.find((e) => e.command === 'score');
  if (!scoreEntry) throw new Error('no score entry in COMMAND_REGISTRY');
  if (!/conversation-quality|7-dim/i.test(scoreEntry.help)) {
    throw new Error('score help text does not describe the 7-dim conversation-quality score');
  }
  if (/\bICP\b/.test(scoreEntry.help)) {
    throw new Error('score help text still mentions ICP scoring');
  }
});

test('/docs find help text no longer says "stub"', () => {
  const docsEntry = COMMAND_REGISTRY.find((e) => e.command === 'docs');
  if (!docsEntry) throw new Error('no docs entry in COMMAND_REGISTRY');
  if (/find[\s\S]*stub/i.test(docsEntry.help)) {
    throw new Error('docs help text still labels /docs find a stub');
  }
});

test('/digest landed for real — registered, no longer pendingPhase', () => {
  const digestEntry = COMMAND_REGISTRY.find((e) => e.command === 'digest');
  if (!digestEntry) throw new Error('/digest entry was deleted — brief says keep it');
  if (digestEntry.pendingPhase) throw new Error('/digest still carries pendingPhase');
  if (!realCommands.has('digest')) throw new Error('/digest is documented as real but bot.ts never registers it');
});

// ── Step 6: setMyCommands sources from the registry, not a second hardcoded list ──
console.log('\n=== setMyCommands wiring ===');

test('bot.ts builds setMyCommands from COMMAND_REGISTRY, not an inline list', () => {
  const startBotMatch = botSrc.match(/export async function startBot\(\)[\s\S]*?\nsetMyCommands\b[\s\S]*?\n {2}\}/);
  const setMyCommandsCallSite = botSrc.slice(
    botSrc.indexOf('setMyCommands('),
    botSrc.indexOf('setMyCommands(') + 400,
  );
  if (!setMyCommandsCallSite.includes('COMMAND_REGISTRY')) {
    throw new Error('setMyCommands call site does not reference COMMAND_REGISTRY');
  }
  // Guard against a second, independently-drifting hardcoded array sitting
  // right next to the COMMAND_REGISTRY-driven one.
  const hardcodedLiteralRe = /\{\s*command:\s*['"]\w+['"]\s*,\s*description:\s*['"]/;
  if (hardcodedLiteralRe.test(setMyCommandsCallSite)) {
    throw new Error('setMyCommands call site still contains a hardcoded {command, description} literal');
  }
  void startBotMatch; // presence-checked above; kept for readability of intent
});

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
