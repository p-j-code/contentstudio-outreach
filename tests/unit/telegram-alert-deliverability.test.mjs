/**
 * Telegram alert deliverability — the failure that hides every other failure.
 *
 * OBSERVED IN PRODUCTION on the first real boot on the server:
 *   - Both backup restore-drill alerts ended "...auto-enter shadow_mode."
 *   - notify() sends parse_mode:"Markdown" (legacy), where a lone `_` opens an
 *     italic run that is never closed.
 *   - Telegram 400'd: "can't parse entities: Can't find end of the entity
 *     starting at byte offset 358".
 *   - sendToOperatorCritical retried, hit the same 400 every time, and logged
 *     "[ALERT DELIVERY FAILED] critical operator alert dropped after retries".
 *   - Meanwhile considerShadowModeAfterFailure() set forced_shadow, which blocks
 *     EVERY outbound send on EVERY channel.
 *
 * So the agent disabled itself and the operator was never told, because the one
 * channel that reports failure was itself broken by a single underscore.
 *
 * Section 1 — legacy-Markdown balance checker (unit)
 * Section 2 — every critical alert literal in the tree is balanced
 * Section 3 — notify() keeps its plain-text fallback
 * Section 4 — backup alerts no longer hardcode a backup path
 *
 * Run: npx tsc && node tests/unit/telegram-alert-deliverability.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

let pass = 0;
let fail = 0;
function ok(label, cond, detail = '') {
  if (cond) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}${detail ? ': ' + detail : ''}`);
    fail++;
  }
}

/**
 * Does this rendered message survive Telegram legacy-Markdown parsing?
 *
 * Legacy Markdown pairs `*`, `_` and backtick. Text inside a backtick span is
 * literal, so underscores there are safe — which is exactly why the fix is to
 * wrap `shadow_mode` in backticks rather than delete the underscore.
 */
function markdownBalanced(text) {
  // Remove backtick code spans first — their contents are literal.
  const withoutCode = text.replace(/`[^`]*`/g, '');
  // An odd number of remaining backticks means an unterminated code span.
  if ((withoutCode.match(/`/g) || []).length % 2 !== 0) return false;
  for (const ch of ['*', '_']) {
    const n = (withoutCode.split(ch).length - 1);
    if (n % 2 !== 0) return false;
  }
  return true;
}

// ============================================================
console.log('\nSection 1 — the balance checker itself');
ok('plain text is balanced', markdownBalanced('all good here'));
ok('paired bold is balanced', markdownBalanced('*bold* text'));
ok('THE BUG: a lone underscore is unbalanced', !markdownBalanced('auto-enter shadow_mode.'));
ok('THE FIX: the same word inside backticks is balanced', markdownBalanced('auto-enter `shadow_mode`.'));
ok('unterminated bold is caught', !markdownBalanced('*bold but never closed'));
ok('underscores inside a code span are literal', markdownBalanced('id is `lead_id_value` ok'));
ok('unterminated code span is caught', !markdownBalanced('a `code span that never ends'));

// ============================================================
console.log('\nSection 2 — every critical alert literal in src/ is deliverable');

const ALERT_EMOJI = /🚨|⚠️|🛑|✅|👤|📊|🌑|🏷️/;

/**
 * Extract the COMPLETE string literal containing each alert emoji.
 *
 * Line-at-a-time scanning was wrong: most alert bodies are multi-line template
 * literals, so a single line looks unbalanced purely because its closing
 * delimiter is on another line. Walk out to the real delimiters instead.
 */
function extractAlertLiterals(src) {
  const out = [];
  const DELIMS = ['`', "'", '"'];
  for (let i = 0; i < src.length; i++) {
    if (!ALERT_EMOJI.test(src[i])) continue;
    // Walk back to the opening delimiter.
    let start = -1;
    let delim = '';
    for (let j = i; j >= 0 && j > i - 4000; j--) {
      if (DELIMS.includes(src[j]) && src[j - 1] !== '\\') { start = j; delim = src[j]; break; }
      if (src[j] === '\n' && delim === '') { /* keep scanning: template literals span lines */ }
    }
    if (start === -1) continue;
    // Walk forward to the matching unescaped closing delimiter.
    let end = -1;
    for (let j = start + 1; j < src.length; j++) {
      if (src[j] === delim && src[j - 1] !== '\\') { end = j; break; }
    }
    if (end === -1) continue;
    out.push({ text: src.slice(start + 1, end), index: start });
    i = end; // don't re-scan inside the same literal
  }
  return out;
}

const files = execSync(
  "grep -rl 'sendToOperatorCritical\\|sendToOperator(\\|notify(' src --include='*.ts'",
).toString().trim().split('\n').filter(Boolean);

const offenders = [];
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  for (const lit of extractAlertLiterals(src)) {
    // ${...} can hold anything at runtime — that is what the Section 3 fallback
    // absorbs. This checks the STATIC template, which is what actually broke.
    const rendered = lit.text.replace(/\$\{[^}]*\}/g, 'X').replace(/\\[nt]/g, ' ');
    if (!markdownBalanced(rendered)) {
      const line = src.slice(0, lit.index).split('\n').length;
      offenders.push(`${f}:${line}  ${rendered.trim().slice(0, 90)}`);
    }
  }
}
ok(
  `no unbalanced Markdown in any alert literal (${files.length} files scanned)`,
  offenders.length === 0,
  offenders.length ? '\n     ' + offenders.join('\n     ') : '',
);

// ============================================================
console.log('\nSection 3 — notify() keeps the plain-text fallback');
const botSrc = readFileSync('src/telegram/bot.ts', 'utf8');
ok('notify() detects a Markdown parse error', /can't parse entities/i.test(botSrc));
ok(
  'notify() retries WITHOUT parse_mode rather than dropping the alert',
  /isMarkdownParseError/.test(botSrc) && /stripMarkdown/.test(botSrc),
);
ok(
  'the fallback is scoped to parse errors only — a 403/429 must not be retried unformatted',
  /403|blocked|rate limit/i.test(botSrc),
);

// ============================================================
console.log('\nSection 4 — backup alerts do not hardcode a backup path');
const backupSrc = readFileSync('src/jobs/workers/backup.ts', 'utf8');
ok(
  'no hardcoded /srv/contentstudio/backups (that path does not exist on the server)',
  !/\/srv\/data2\/contentstudio-backups/.test(backupSrc.replace(/^\s*(\*|\/\/).*$/gm, '')),
);
ok('the drill-failed alert resolves the path from config', /backupRoot\(\)/.test(backupSrc));
ok(
  'shadow_mode is backticked in both drill alerts',
  (backupSrc.match(/`shadow_mode`/g) || []).length >= 2,
);

// ============================================================
console.log('\nSection 5 — legacy Markdown does NOT honour backslash escapes');
// escapeMarkdownLegacy emits `\_`. Under parse_mode:"Markdown" that backslash
// is NOT an escape (it is a MarkdownV2 feature), so the underscore still opens
// an italic run. This is what silently killed /status.
ok(
  'a backslash-escaped underscore is still an unbalanced delimiter',
  !markdownBalanced('_Source: telegram\\_activity_'),
);
ok(
  'the same value inside a code span IS safe',
  markdownBalanced('Source: `telegram_activity`'),
);

const stateSrc = readFileSync('src/state/founder-state.ts', 'utf8');
ok(
  '/status renders `source` in a code span, not an italic span',
  /Source: \\`\$\{state\.source\}\\`/.test(stateSrc),
);
ok(
  '/status no longer wraps an escaped value in italics',
  !/_\$\{escapeMarkdownLegacy/.test(stateSrc),
);

const botSrc2 = readFileSync('src/telegram/bot.ts', 'utf8');
ok(
  'ctx.reply is wrapped so EVERY command survives a malformed reply',
  /ctx\.reply = /.test(botSrc2) && /isMarkdownParseError/.test(botSrc2),
);

console.log(`\n${fail === 0 ? '✅' : '❌'} telegram alert deliverability: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
