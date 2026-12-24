#!/usr/bin/env node
/**
 * Go-live readiness report — answers "would this boot in <env>, and what would
 * silently degrade?" WITHOUT booting, connecting to Mongo/Redis/Telegram, or
 * sending anything.
 *
 * Usage:
 *   npm run preflight             # checks prod
 *   npm run preflight -- canary   # checks canary
 *
 * Why this exists: the only way to find out whether prod would start used to be
 * to start prod. Each boot exits on the FIRST missing var, so a five-blocker
 * .env took five deploys to diagnose — against a live process that also
 * registers crons and connects the Telegram bot on success.
 *
 * NO-DRIFT DESIGN. This does not re-implement the boot rules:
 *   - env-var requirements come from EnvSchema.safeParse() itself, so every
 *     superRefine rule in env.ts is enforced here verbatim
 *   - silent-degradation checks come from runPreflight(), the same function
 *     index.ts calls
 * Only index.ts's own inline guards are mirrored (BOOT_GUARDS below), because
 * they live in the boot function and cannot be imported. That list is short and
 * flagged as the one place drift is possible.
 *
 * SECRETS ARE NEVER PRINTED — only variable NAMES and set/unset status. The
 * output is safe to paste into a chat or an issue.
 */

import 'dotenv/config';
import { EnvSchema, clearEnvCache } from '../utils/env.js';
import { config } from '../config/loader.js';
import { isPlaceholder, runPreflight, type PreflightIssue } from '../config/preflight.js';

type TargetEnv = 'staging' | 'beta' | 'canary' | 'prod';

/**
 * index.ts's inline boot guards, in boot order. THE ONE DRIFT RISK in this
 * file — these live inside main() in index.ts and cannot be imported. If you
 * add a guard there, add it here.
 */
const BOOT_GUARDS: Array<{
  name: string;
  envs: TargetEnv[];
  ok: (t: TargetEnv) => boolean;
  why: string;
}> = [
  {
    name: 'I_KNOW_THIS_IS_PROD',
    envs: ['prod'],
    ok: () => process.env.I_KNOW_THIS_IS_PROD === 'yes',
    why: 'prod refuses to start without the explicit =yes acknowledgement (prod is the only env with no whitelist at all).',
  },
  {
    name: 'RESEND_API_KEY',
    envs: ['canary', 'prod'],
    ok: () => Boolean(process.env.RESEND_API_KEY),
    why: 'email is the only live adapter; the adapter throws without it outside local.',
  },
  {
    name: 'GOOGLE_PLACES_API_KEY',
    envs: ['canary', 'prod'],
    ok: () => Boolean(process.env.GOOGLE_PLACES_API_KEY),
    why: 'gmaps is the only working discovery provider — without it you get zero leads.',
  },
  {
    name: 'TELEGRAM_ALLOWED_CHAT_IDS',
    envs: ['canary', 'prod'],
    ok: () => (process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? '').trim().length > 0,
    why: 'empty means the bot rejects every chat — no alerts, no approvals, no operator UI at all.',
  },
  {
    name: 'DISABLE_QUEUE must not be 1',
    envs: ['canary', 'prod'],
    ok: () => process.env.DISABLE_QUEUE !== '1',
    why: 'silently no-ops every enqueue; leads disappear with no trace.',
  },
  {
    name: 'DISABLE_TELEGRAM_SEND must not be 1',
    envs: ['canary', 'prod'],
    ok: () => process.env.DISABLE_TELEGRAM_SEND !== '1',
    why: 'silences every operator alert and approval card.',
  },
  {
    name: 'ADMIN_QUEUES_SECRET',
    envs: ['canary'],
    ok: () => Boolean(process.env.ADMIN_QUEUES_SECRET),
    why: 'canary mounts /admin/queues with auth — unset means every request from the social poster gets a 401. (Not mounted in prod at all.)',
  },
];

/** Config-file placeholders that block or degrade go-live. Read via the same
 *  isPlaceholder() the boot preflight uses. */
function configPlaceholderReport(): Array<{ file: string; field: string; value: string }> {
  const out: Array<{ file: string; field: string; value: string }> = [];
  let cal: Record<string, unknown> | undefined;
  try {
    cal = config().calendar?.calendar as unknown as Record<string, unknown> | undefined;
  } catch {
    return out;
  }
  if (cal) {
    for (const f of ['primary_source', 'write_to', 'default_meeting_organizer']) {
      const v = cal[f];
      if (typeof v === 'string' && isPlaceholder(v)) out.push({ file: 'config/calendar.yaml', field: f, value: v });
    }
    const reads = cal.read_calendars;
    if (Array.isArray(reads)) {
      for (const r of reads) {
        if (typeof r === 'string' && isPlaceholder(r)) {
          out.push({ file: 'config/calendar.yaml', field: 'read_calendars[]', value: r });
        }
      }
    }
  }
  return out;
}

function main(): void {
  const arg = (process.argv[2] ?? 'prod').toLowerCase();
  const valid: TargetEnv[] = ['staging', 'beta', 'canary', 'prod'];
  if (!valid.includes(arg as TargetEnv)) {
    console.error(`Usage: npm run preflight -- <${valid.join('|')}>   (default: prod)`);
    process.exit(2);
  }
  const target = arg as TargetEnv;

  console.log(`\n${'='.repeat(70)}`);
  console.log(`  GO-LIVE READINESS — AGENT_ENV=${target}`);
  console.log(`  Reads your .env. Connects to nothing. Never prints secret values.`);
  console.log(`${'='.repeat(70)}\n`);

  let blockers = 0;
  let warnings = 0;

  // ---- 1. Schema-level env requirements (env.ts superRefine, verbatim) ----
  console.log('1. Environment variables (src/utils/env.ts)\n');
  const parsed = EnvSchema.safeParse({ ...process.env, AGENT_ENV: target });
  if (parsed.success) {
    console.log('   ✓ all schema-required vars present\n');
  } else {
    for (const issue of parsed.error.issues) {
      blockers++;
      console.log(`   ✗ BLOCKER  ${issue.path.join('.') || '(root)'}`);
      console.log(`              ${issue.message}\n`);
    }
  }

  // ---- 2. index.ts boot guards ----
  console.log('2. Boot guards (src/index.ts)\n');
  const applicable = BOOT_GUARDS.filter((g) => g.envs.includes(target));
  let guardFails = 0;
  for (const g of applicable) {
    if (!g.ok(target)) {
      blockers++;
      guardFails++;
      console.log(`   ✗ BLOCKER  ${g.name}`);
      console.log(`              ${g.why}\n`);
    }
  }
  if (guardFails === 0) console.log(`   ✓ all ${applicable.length} boot guards satisfied\n`);

  // ---- 3. Silent-degradation preflight (the same fn index.ts runs) ----
  console.log('3. Silent-degradation preflight (src/config/preflight.ts)\n');
  // runPreflight() calls env(), and env() process.exit(1)s on a schema failure —
  // it cannot be caught. So this section would kill the report exactly when
  // section 1 found blockers, i.e. the only time the report matters.
  //
  // Fix: satisfy the schema with SYNTHETIC values for precisely the keys section 1
  // reported missing, then evaluate the preflight against that. Legitimate,
  // because the preflight's checks (mock mode, GPG recipient, calendar ids,
  // discovery keys) are independent of which secrets are set — a missing
  // secret must not hide an unrelated silent-degradation problem. Every value the
  // preflight actually reads is left at its REAL setting.
  const restore = new Map<string, string | undefined>();
  const setTemp = (k: string, v: string): void => {
    if (!restore.has(k)) restore.set(k, process.env[k]);
    process.env[k] = v;
  };

  setTemp('AGENT_ENV', target);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? '');
      if (!key) continue;
      // A URL-shaped key needs a URL-shaped stand-in to clear its own rule.
      setTemp(key, key.endsWith('_URL') ? 'https://synthetic.preflight.invalid' : 'synthetic-for-preflight');
    }
  }

  let issues: PreflightIssue[] = [];
  // Re-verify before calling: if the patch did not fully satisfy the schema,
  // SKIP rather than let env() exit and truncate the report.
  const recheck = EnvSchema.safeParse({ ...process.env });
  if (!recheck.success) {
    console.log(
      '   ! skipped — could not construct a schema-valid env for this target.\n' +
        `     Clear the section 1 blockers and re-run. (${recheck.error.issues.map((i) => i.path.join('.')).join(', ')})\n`,
    );
  } else {
    clearEnvCache();
    issues = runPreflight();
  }

  for (const [k, v] of restore) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  clearEnvCache();

  if (issues.length === 0) {
    console.log('   ✓ clean\n');
  } else {
    for (const i of issues) {
      if (i.severity === 'fatal') blockers++;
      else warnings++;
      console.log(`   ${i.severity === 'fatal' ? '✗ BLOCKER ' : '⚠ WARNING '} ${i.key}`);
      console.log(`              what: ${i.detail}`);
      console.log(`              cost: ${i.consequence}`);
      console.log(`              fix:  ${i.fix}\n`);
    }
  }

  // ---- 4. Config placeholders ----
  console.log('4. Config placeholders\n');
  const ph = configPlaceholderReport();
  if (ph.length === 0) {
    console.log('   ✓ none\n');
  } else {
    for (const p of ph) console.log(`   ⚠ ${p.file} → ${p.field} = ${p.value}`);
    console.log('');
  }

  // ---- Verdict ----
  console.log('='.repeat(70));
  if (blockers === 0) {
    console.log(`  READY — ${target} would boot.` + (warnings > 0 ? ` ${warnings} warning(s) above.` : ''));
    console.log('='.repeat(70) + '\n');
    process.exit(0);
  }
  console.log(`  NOT READY — ${blockers} blocker(s), ${warnings} warning(s).`);
  console.log(`  Every blocker above stops the boot. Fix them together, not one deploy at a time.`);
  console.log('='.repeat(70) + '\n');
  process.exit(1);
}

main();
