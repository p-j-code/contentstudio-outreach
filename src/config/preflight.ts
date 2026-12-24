/**
 * Boot preflight — the silent-degradation checks.
 *
 * `index.ts` already fails fast on missing SECRETS. This file covers the other
 * class: settings that let the process boot green, pass `/health`, and then do
 * nothing (or the wrong thing) for days. Every check here corresponds to a real
 * failure mode that produces no error at the moment it bites:
 *
 *   - mock AI in a real env      → irreversibly poisons live leads
 *   - placeholder GPG recipient  → halts EVERY outbound send, two weeks later
 *   - placeholder calendar ids   → no demo can be booked, or worse, availability
 *                                  is fabricated against an empty calendar
 *   - missing discovery keys     → zero leads, forever, with a green /health
 *
 * DESIGN: one pass, ALL issues, then decide. A guard that exits on the first
 * problem makes go-live a five-boot game of whack-a-mole; this reports the whole
 * list so the operator fixes it in one sitting.
 *
 * SEVERITY RULE, applied consistently:
 *   fatal — the setting causes silent DAMAGE (corrupted data, or the agent
 *           disabling itself). Refuse to boot; discovering it later is worse.
 *   warn  — the setting causes a silent GAP (a channel or source is dark).
 *           Boot, but say so loudly, every time.
 *
 * ESCAPE HATCH: `PREFLIGHT_ALLOW_PLACEHOLDERS=yes` downgrades the two
 * placeholder-config fatals to warnings, mirroring `I_KNOW_THIS_IS_PROD=yes`.
 * It does NOT downgrade the mock-AI check — there is no legitimate reason to run
 * mock enrichment against real leads, and the damage cannot be undone.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { config } from './loader.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('preflight');

export interface PreflightIssue {
  severity: 'fatal' | 'warn';
  /** Config key or env var at fault, e.g. `calendar.write_to`. */
  key: string;
  /** What is wrong, concretely. */
  detail: string;
  /** What breaks — and, critically, whether it breaks *silently*. */
  consequence: string;
  /** The exact action that clears it. */
  fix: string;
}

/** Unreplaced-placeholder shapes used across this repo's shipped config:
 *  `<your_gpg_key_id>`, `YOUR_EXISTING_GMAIL_HERE`, `+91XXXXXXXXXX`. */
export function isPlaceholder(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  const v = value.trim();
  if (v === '') return true;
  if (/^<.*>$/.test(v)) return true;          // <your_gpg_key_id>
  if (/YOUR_[A-Z0-9_]+/.test(v)) return true; // YOUR_EXISTING_GMAIL_HERE
  if (/^\+?9?1?[XY]{6,}$/i.test(v)) return true; // +91XXXXXXXXXX
  return false;
}

function placeholdersAllowed(): boolean {
  return process.env.PREFLIGHT_ALLOW_PLACEHOLDERS === 'yes';
}

/** `fatal`, unless the operator explicitly opted into placeholder configs. */
function placeholderSeverity(): PreflightIssue['severity'] {
  return placeholdersAllowed() ? 'warn' : 'fatal';
}

/**
 * Collect every silent-degradation issue for the CURRENT env. Pure apart from
 * config/env reads and one backup.yaml read — exported for the unit test.
 *
 * Returns [] on `AGENT_ENV=local`: local is the mock+dry-run development mode
 * where every one of these settings is the intended state.
 */
export function runPreflight(): PreflightIssue[] {
  const e = env();
  if (e.AGENT_ENV === 'local') return [];

  const issues: PreflightIssue[] = [];
  issues.push(...checkMockMode(e.AGENT_ENV));
  issues.push(...checkBackupEncryption());
  issues.push(...checkCalendar());
  issues.push(...checkDiscoveryKeys(e.AGENT_ENV));
  issues.push(...checkDryRun(e.AGENT_ENV));
  return issues;
}

// ============================================================
// 1. Mock AI in a real env — the irreversible one
// ============================================================
function checkMockMode(agentEnv: string): PreflightIssue[] {
  if (env().AI_PROVIDER_MODE !== 'mock') return [];
  return [
    {
      // Deliberately NOT downgradable by PREFLIGHT_ALLOW_PLACEHOLDERS.
      severity: 'fatal',
      key: 'AI_PROVIDER_MODE',
      detail: `AI_PROVIDER_MODE=mock in AGENT_ENV=${agentEnv} (mock is keyed off this var alone, never off AGENT_ENV).`,
      consequence:
        'mock_enrichment derives has_website / ig_active / celebration_focus / festival_campaigns / ' +
        'estimated_store_count from a SHA-256 of the lead _id — noise shaped like data — and the ' +
        'enrichment merge is fill-if-missing, so a later run with real keys CANNOT overwrite it. ' +
        'Those signals set icp_score and tier, so you would hand-approve outreach based on a hash. ' +
        'The damage is permanent per lead; the only remedy is deleting the lead.',
      fix: 'Set AI_PROVIDER_MODE=live (and DRY_RUN=false with it), then delete every lead enriched while mock was on.',
    },
  ];
}

// ============================================================
// 2. Backup encryption — the one that halts the whole agent
// ============================================================
function checkBackupEncryption(): PreflightIssue[] {
  const backup = loadBackupYaml();
  const enc = backup?.backup?.encryption;
  if (enc?.enabled !== true) return [];

  // Env wins over YAML, and is trimmed — an empty env var does NOT satisfy this
  // (matching backup.ts's configuredValue()).
  const envRecipient = process.env.BACKUP_GPG_RECIPIENT?.trim();
  const recipient = envRecipient || enc.gpg_recipient;
  if (!isPlaceholder(recipient)) return [];

  return [
    {
      severity: placeholderSeverity(),
      key: 'backup.encryption.gpg_recipient',
      detail: `backup.encryption.enabled is true but gpg_recipient is unset or a placeholder (${JSON.stringify(recipient ?? null)}), and BACKUP_GPG_RECIPIENT is not set.`,
      consequence:
        'backupExecutionPolicy() throws on the first statement of BOTH backup jobs. Week 1: a ' +
        'nightly "BACKUP FAILED" alert at 02:00 IST. Week 2: the Sunday restore drill fails a ' +
        'second time, considerShadowModeAfterFailure() sets the persisted forced_shadow halt, and ' +
        'guardSend() gate 2 then blocks EVERY send on EVERY channel for EVERY brand. Approvals ' +
        'still work; nothing leaves. Recovery needs one passing drill.',
      fix: 'Set a real BACKUP_GPG_RECIPIENT (or backup.encryption.gpg_recipient) and import both key halves into the container keyring — or set backup.encryption.enabled: false if you accept unencrypted backups.',
    },
  ];
}

interface BackupYamlShape {
  backup?: { encryption?: { enabled?: boolean; gpg_recipient?: string } };
}

/** Read backup.yaml directly. Mirrors scheduler.ts's loadBackupConfig()
 *  non-fatal discipline: an unreadable file degrades to "nothing to check"
 *  rather than crashing the preflight that exists to give clear errors. */
function loadBackupYaml(): BackupYamlShape | null {
  try {
    const path = join(process.cwd(), 'config', 'backup.yaml');
    if (!existsSync(path)) return null;
    return (parseYaml(readFileSync(path, 'utf-8')) ?? null) as BackupYamlShape | null;
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'preflight could not read backup.yaml — skipping its checks');
    return null;
  }
}

// ============================================================
// 3. Calendar — no demo can be booked, or availability is fiction
// ============================================================
function checkCalendar(): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const cal = config().calendar?.calendar;
  if (!cal) return issues;

  const badFields = (['primary_source', 'write_to', 'default_meeting_organizer'] as const).filter(
    (f) => isPlaceholder(cal[f]),
  );
  const badReads = (cal.read_calendars ?? []).filter((c) => isPlaceholder(c));

  if (badFields.length > 0 || badReads.length > 0) {
    issues.push({
      severity: placeholderSeverity(),
      key: 'calendar.yaml',
      detail:
        `Placeholder calendar ids: ${[...badFields.map((f) => `calendar.${f}`), ...badReads.map((c) => `read_calendars[${JSON.stringify(c)}]`)].join(', ')}.`,
      consequence:
        'With GOOGLE_CALENDAR_* OAuth set, events.list() on a placeholder id THROWS; the ' +
        'orchestrator catches it (a calendar failure must never block the reply pipeline), logs a ' +
        'warn, and omits booking_slots — so the approval card renders Send/Edit/Reject with NO ' +
        'one-tap booking row. No demo can be booked, and the only signal is one warn line.',
      fix: 'Replace every placeholder in config/calendar.yaml with a real calendar id the OAuth identity can read. One unreadable id in read_calendars throws the same way.',
    });
  }

  // Partial OAuth is worse than none: isConfigured() needs all three, so 1-of-3
  // and 2-of-3 both silently fall back to the empty-busy-calendar path.
  const e = env();
  const oauth = [
    ['GOOGLE_CALENDAR_CLIENT_ID', e.GOOGLE_CALENDAR_CLIENT_ID],
    ['GOOGLE_CALENDAR_CLIENT_SECRET', e.GOOGLE_CALENDAR_CLIENT_SECRET],
    ['GOOGLE_CALENDAR_REFRESH_TOKEN', e.GOOGLE_CALENDAR_REFRESH_TOKEN],
  ] as const;
  const missing = oauth.filter(([, v]) => !v).map(([k]) => k);

  if (missing.length > 0) {
    issues.push({
      severity: 'warn',
      key: 'GOOGLE_CALENDAR_*',
      detail:
        missing.length === oauth.length
          ? 'No Google Calendar OAuth configured.'
          : `Partial Google Calendar OAuth — missing ${missing.join(', ')}. isConfigured() requires all three, so two-of-three behaves exactly like zero.`,
      consequence:
        'Slot search runs computeAvailableSlots() against an EMPTY busy list. It does not fail — ' +
        'it offers the lead times you are already booked in, and you no-show your own demo.',
      fix: 'Set all three GOOGLE_CALENDAR_* vars, or accept that offered slots are not checked against a real calendar.',
    });
  }

  return issues;
}

// ============================================================
// 4. Discovery keys — zero leads, silently, with a green /health
// ============================================================
function checkDiscoveryKeys(agentEnv: string): PreflightIssue[] {
  const issues: PreflightIssue[] = [];

  // canary/prod already fatal on this in index.ts; staging/beta enforce nothing.
  if (!process.env.GOOGLE_PLACES_API_KEY && !['canary', 'prod'].includes(agentEnv)) {
    issues.push({
      severity: 'warn',
      key: 'GOOGLE_PLACES_API_KEY',
      detail: `GOOGLE_PLACES_API_KEY is unset in AGENT_ENV=${agentEnv} (only canary/prod fail fast on it).`,
      consequence:
        'gmaps is the only working discovery provider. available() returns false, the worker pushes ' +
        '"not configured" into summary.errors, and the run completes ok:true with zero leads. No ' +
        'throw, no alert, green /health — forever.',
      fix: 'Set GOOGLE_PLACES_API_KEY.',
    });
  }

  return issues;
}

// ============================================================
// 5. DRY_RUN in prod
// ============================================================
function checkDryRun(agentEnv: string): PreflightIssue[] {
  if (agentEnv !== 'prod' || !env().DRY_RUN) return [];
  return [
    {
      severity: 'warn',
      key: 'DRY_RUN',
      detail: 'DRY_RUN=true in AGENT_ENV=prod.',
      consequence:
        'guardSend() gate 1 short-circuits before the halt, whitelist and shadow gates. Nothing ' +
        'leaves the process. Drafts are still generated and still cost AI spend.',
      fix: 'Set DRY_RUN=false to actually send, or keep it if this is a deliberate dry prod run.',
    },
  ];
}

// ============================================================
// Enforcement
// ============================================================

/** Human-readable block for the boot log / operator alert. */
export function formatPreflightIssues(issues: PreflightIssue[]): string {
  return issues
    .map(
      (i, n) =>
        `${n + 1}. [${i.severity.toUpperCase()}] ${i.key}\n` +
        `   what:  ${i.detail}\n` +
        `   cost:  ${i.consequence}\n` +
        `   fix:   ${i.fix}`,
    )
    .join('\n\n');
}

/**
 * Run the preflight and exit when anything fatal is found.
 *
 * Called from index.ts AFTER the secret guards (a missing secret is a simpler,
 * more urgent error and should be reported first) and BEFORE any worker starts.
 * Logs the complete list either way, so one boot tells the operator everything.
 */
export function enforcePreflight(): void {
  const issues = runPreflight();
  if (issues.length === 0) {
    log.info('Preflight clean — no silent-degradation issues detected');
    return;
  }

  const fatals = issues.filter((i) => i.severity === 'fatal');
  const warns = issues.filter((i) => i.severity === 'warn');

  if (warns.length > 0) {
    log.warn(
      { count: warns.length, keys: warns.map((w) => w.key) },
      `Preflight found ${warns.length} silent-degradation warning(s):\n\n${formatPreflightIssues(warns)}`,
    );
  }

  if (fatals.length === 0) return;

  log.fatal(
    { count: fatals.length, keys: fatals.map((f) => f.key) },
    `Preflight found ${fatals.length} FATAL config problem(s). Each one fails silently at runtime, ` +
      `which is why this refuses to boot instead:\n\n${formatPreflightIssues(fatals)}\n\n` +
      `Set PREFLIGHT_ALLOW_PLACEHOLDERS=yes to downgrade placeholder-config fatals to warnings ` +
      `(does NOT apply to AI_PROVIDER_MODE=mock — that one corrupts data irreversibly). Aborting.`,
  );
  process.exit(1);
}
