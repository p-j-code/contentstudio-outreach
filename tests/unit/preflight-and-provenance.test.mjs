/**
 * Boot preflight (silent-degradation config) + enrichment provenance.
 *
 * Section 1 — local is exempt: preflight is a no-op there by design
 * Section 2 — AI_PROVIDER_MODE=mock in a real env is FATAL and NOT downgradable
 * Section 3 — placeholder detection (the three shapes shipped in this repo)
 * Section 4 — backup GPG placeholder is fatal; a real value / env override clears it
 * Section 5 — calendar placeholders + partial OAuth are reported
 * Section 6 — discovery keys warn, never block boot
 * Section 7 — PREFLIGHT_ALLOW_PLACEHOLDERS downgrades placeholder fatals only
 * Section 8 — every issue carries a consequence and an actionable fix
 *
 * Run: node tests/unit/preflight-and-provenance.test.mjs
 */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AGENT_ENV ||= 'local';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';
// env() superRefine makes these fatal in every non-local env, and this test
// drives AGENT_ENV through staging/prod — without them env() would process.exit.
process.env.EMAIL_INBOUND_SECRET ||= 'x'.repeat(32);
process.env.UNSUBSCRIBE_SECRET ||= 'x'.repeat(32);
process.env.RESEND_WEBHOOK_SECRET ||= 'x'.repeat(32);
process.env.CONTENT_POSTED_WEBHOOK_SECRET ||= 'x'.repeat(32);
process.env.RAZORPAY_WEBHOOK_SECRET ||= 'x'.repeat(32);

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
const okTrue = (label, v) => ok(label, Boolean(v), true);

const { runPreflight, isPlaceholder, formatPreflightIssues } = await import(
  '../../dist/config/preflight.js'
);
const { clearEnvCache } = await import('../../dist/utils/env.js');

/** env() memoizes for the process; clearEnvCache() is the sanctioned test seam
 *  for re-reading process.env after changing AGENT_ENV / AI_PROVIDER_MODE. */
function setEnv(patch) {
  Object.assign(process.env, patch);
  clearEnvCache();
}

const find = (issues, key) => issues.find((i) => i.key === key);

// ============================================================
console.log('\nSection 1 — local is exempt');
setEnv({ AGENT_ENV: 'local', AI_PROVIDER_MODE: 'mock' });
ok('preflight is a no-op on local (mock+dry-run is the intended dev mode)', runPreflight().length, 0);

// ============================================================
console.log('\nSection 2 — mock AI in a real env is fatal');
setEnv({ AGENT_ENV: 'staging', AI_PROVIDER_MODE: 'mock' });
const mockIssues = runPreflight();
const mockIssue = find(mockIssues, 'AI_PROVIDER_MODE');
okTrue('mock mode is reported in a non-local env', mockIssue);
ok('mock mode is FATAL', mockIssue?.severity, 'fatal');
okTrue(
  'consequence explains the merge is fill-if-missing (why it is unrecoverable)',
  /fill-if-missing/i.test(mockIssue?.consequence ?? ''),
);

// Not downgradable — corrupting real leads has no legitimate use.
process.env.PREFLIGHT_ALLOW_PLACEHOLDERS = 'yes';
ok(
  'mock stays FATAL even with PREFLIGHT_ALLOW_PLACEHOLDERS=yes',
  find(runPreflight(), 'AI_PROVIDER_MODE')?.severity,
  'fatal',
);
delete process.env.PREFLIGHT_ALLOW_PLACEHOLDERS;

setEnv({ AI_PROVIDER_MODE: 'live' });
ok('live mode clears it', find(runPreflight(), 'AI_PROVIDER_MODE'), undefined);

// ============================================================
console.log('\nSection 3 — placeholder detection');
ok('<your_gpg_key_id> is a placeholder', isPlaceholder('<your_gpg_key_id>'), true);
ok('YOUR_EXISTING_GMAIL_HERE is a placeholder', isPlaceholder('YOUR_EXISTING_GMAIL_HERE'), true);
ok('+91XXXXXXXXXX is a placeholder', isPlaceholder('+91XXXXXXXXXX'), true);
ok('empty is a placeholder', isPlaceholder(''), true);
ok('whitespace is a placeholder', isPlaceholder('   '), true);
ok('undefined is a placeholder', isPlaceholder(undefined), true);
ok('a real gpg id is not', isPlaceholder('ABCD1234EF567890'), false);
ok('a real email is not', isPlaceholder('founder@acme.example'), false);
ok('a real phone is not', isPlaceholder('+910000010001'), false);

// ============================================================
console.log('\nSection 4 — backup GPG placeholder halts the whole agent');
setEnv({ AGENT_ENV: 'staging', AI_PROVIDER_MODE: 'live' });
const gpg = find(runPreflight(), 'backup.encryption.gpg_recipient');
okTrue('shipped config/backup.yaml placeholder is caught', gpg);
ok('it is FATAL', gpg?.severity, 'fatal');
okTrue(
  'consequence names forced_shadow — the reason this is fatal and not a warning',
  /forced_shadow/i.test(gpg?.consequence ?? ''),
);
okTrue('fix mentions BACKUP_GPG_RECIPIENT', /BACKUP_GPG_RECIPIENT/.test(gpg?.fix ?? ''));

process.env.BACKUP_GPG_RECIPIENT = 'ABCD1234EF567890';
ok('a real BACKUP_GPG_RECIPIENT clears it', find(runPreflight(), 'backup.encryption.gpg_recipient'), undefined);

// An EMPTY env var must NOT satisfy it (matches backup.ts's configuredValue trim).
process.env.BACKUP_GPG_RECIPIENT = '   ';
okTrue(
  'an empty/whitespace BACKUP_GPG_RECIPIENT does NOT satisfy the check',
  find(runPreflight(), 'backup.encryption.gpg_recipient'),
);
delete process.env.BACKUP_GPG_RECIPIENT;

// ============================================================
console.log('\nSection 5 — calendar');
const { config: calCfgFn } = await import('../../dist/config/loader.js');

// Injected, NOT read from the shipped file. This assertion used to depend on
// config/calendar.yaml still containing YOUR_EXISTING_GMAIL_HERE, so the moment
// someone did the correct thing and filled in a real calendar id, the test that
// guards the detector broke. Inject the bad state instead: the detector is what
// is under test, not whether the repo currently ships a placeholder.
const calCfg = calCfgFn();
const realCalendar = calCfg.calendar.calendar;
calCfg.calendar.calendar = {
  ...realCalendar,
  primary_source: 'YOUR_EXISTING_GMAIL_HERE',
  write_to: 'YOUR_EXISTING_GMAIL_HERE',
  default_meeting_organizer: 'YOUR_EXISTING_GMAIL_HERE',
  read_calendars: ['YOUR_EXISTING_GMAIL_HERE', 'real@acme.example'],
};

const calIssues = runPreflight();
const cal = find(calIssues, 'calendar.yaml');
okTrue('placeholder calendar ids are caught', cal);
okTrue(
  'consequence explains the MISSING BUTTON, not an error',
  /booking/i.test(cal?.consequence ?? ''),
);
okTrue(
  'a placeholder inside read_calendars is caught too (one bad id kills slot lookup)',
  /read_calendars/.test(cal?.detail ?? ''),
);

const oauth = find(calIssues, 'GOOGLE_CALENDAR_*');
okTrue('absent calendar OAuth is reported', oauth);
ok('...as a warning, not a boot blocker', oauth?.severity, 'warn');
okTrue(
  'consequence names the real danger: slots offered against an EMPTY calendar',
  /empty/i.test(oauth?.consequence ?? ''),
);

// Restore, then confirm the real shipped config is clean — this is what proves
// the placeholders were actually replaced, without the detector test depending
// on it.
calCfg.calendar.calendar = realCalendar;
ok(
  'the SHIPPED config/calendar.yaml has no placeholders left',
  find(runPreflight(), 'calendar.yaml'),
  undefined,
);

// ============================================================
console.log('\nSection 6 — discovery keys warn but never block boot');
const disc = runPreflight();
const places = find(disc, 'GOOGLE_PLACES_API_KEY');
okTrue('missing GOOGLE_PLACES_API_KEY is surfaced in staging', places);
ok('PLACES is a warning in staging (canary/prod already fail fast upstream)', places?.severity, 'warn');

setEnv({ AGENT_ENV: 'prod' });
ok(
  'PLACES is NOT double-reported in prod — index.ts already fails fast on it',
  find(runPreflight(), 'GOOGLE_PLACES_API_KEY'),
  undefined,
);

// ============================================================
console.log('\nSection 7 — the escape hatch downgrades placeholder fatals only');
setEnv({ AGENT_ENV: 'prod', AI_PROVIDER_MODE: 'live' });
const strict = runPreflight();
okTrue('without the hatch there is at least one fatal', strict.some((i) => i.severity === 'fatal'));

process.env.PREFLIGHT_ALLOW_PLACEHOLDERS = 'yes';
const lenient = runPreflight();
ok('with the hatch, no fatals remain', lenient.filter((i) => i.severity === 'fatal').length, 0);
ok('but the issues are still REPORTED, not hidden', lenient.length, strict.length);
delete process.env.PREFLIGHT_ALLOW_PLACEHOLDERS;

// ============================================================
console.log('\nSection 8 — every issue is actionable');
const all = runPreflight();
okTrue('preflight found issues to check', all.length > 0);
ok(
  'every issue names a key, a consequence and a fix',
  all.every((i) => i.key && i.detail && i.consequence && i.fix),
  true,
);
ok(
  'every severity is fatal|warn',
  all.every((i) => i.severity === 'fatal' || i.severity === 'warn'),
  true,
);
const formatted = formatPreflightIssues(all);
okTrue('formatted output includes the fix lines', /fix:/.test(formatted));
okTrue('formatted output includes the cost lines', /cost:/.test(formatted));

setEnv({ AGENT_ENV: 'prod', AI_PROVIDER_MODE: 'live' });

// ============================================================
console.log('\nSection 9 — enrichment provenance makes mock contamination queryable');
const { buildEnrichmentProvenance } = await import('../../dist/jobs/workers/enrichment.js');

const cleanRun = buildEnrichmentProvenance(
  [
    { provider: 'web_research', ok: true },
    { provider: 'icp_scorer', ok: true },
  ],
  undefined,
);
ok('a clean run does not set mock_used', cleanRun.mock_used, false);
ok('every provider is recorded', cleanRun.providers.length, 2);
okTrue('run timestamp recorded', cleanRun.last_run_at instanceof Date);

const mockRun = buildEnrichmentProvenance(
  [
    { provider: 'mock_enrichment', ok: true },
    { provider: 'icp_scorer', ok: true },
  ],
  undefined,
);
ok('a mock run sets mock_used — the lead is now queryable for cleanup', mockRun.mock_used, true);

// Sticky: fill-if-missing means a later real run can never repair the signals,
// so a clean run must NOT clear the flag.
const laterCleanRun = buildEnrichmentProvenance(
  [{ provider: 'web_research', ok: true }],
  mockRun,
);
ok('mock_used is STICKY across a later clean run', laterCleanRun.mock_used, true);

// A declined provider contributed nothing and must not set the flag.
const declined = buildEnrichmentProvenance(
  [{ provider: 'mock_enrichment', ok: true, error: 'not_applicable' }],
  undefined,
);
ok('a not_applicable mock provider does NOT set mock_used', declined.mock_used, false);

// A failed provider likewise contributed nothing.
const failed = buildEnrichmentProvenance(
  [{ provider: 'mock_enrichment', ok: false, error: 'boom' }],
  undefined,
);
ok('a FAILED mock provider does not set mock_used', failed.mock_used, false);
okTrue('...but the failure is still recorded for the operator', failed.providers[0].error === 'boom');

console.log(`\n${fail === 0 ? '✅' : '❌'} preflight + provenance: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
