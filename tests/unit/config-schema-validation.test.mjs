/**
 * zod validation for every YAML config file.
 *
 * Hermetic — file + zod only, no Mongo. Copies the REAL `config/` dir into a
 * fresh tmp dir per section (mirrors tests/unit/registry-loader.test.mjs's mkdtempSync
 * pattern) and drives `new Config(tmpDir)` directly, so nothing here ever
 * touches the checked-in config files. Proves:
 *
 *   - A valid full config dir loads without throwing (sanity — the real
 *     shipped config/ across every AGENT_ENV must keep validating clean).
 *   - A type/range violation (daily_send_cap negative or a string) is FATAL —
 *     `ConfigValidationError` names the file + key-path + layer, both via the
 *     bare `validateConfig` unit and via a full `new Config(tmpDir)` boot.
 *   - The SAME violation surfacing on a hot-reload (the exact code path
 *     `watch()`'s watchFile callback runs) logs an error and KEEPS the
 *     previously-loaded good config — does not throw, does not crash.
 *   - Deleting the active env's overlay file OR whitelist file is FATAL at
 *     construction; a missing PER-BRAND overlay is NOT (stays optional).
 *   - An unknown top-level or nested key is detected (`findUnknownConfigKeys`)
 *     and does NOT fail validation — the value round-trips via passthrough
 *     (no silent data loss) — and is actually logged (subprocess stdout check).
 *   - backup.yaml (validated ad-hoc by scheduler.ts, not loader.ts) has its
 *     own schema and fatal-shape-violation behavior at the `validateConfig`
 *     layer.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/config-schema-validation.test.mjs
 */

import { mkdtempSync, writeFileSync, rmSync, cpSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// ── Env setup — MUST be before any project module import ──────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_config_schema';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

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

function noThrow(label, fn) {
  try {
    const v = fn();
    console.log(`  ✓ ${label}`);
    pass++;
    return v;
  } catch (err) {
    console.error(`  ✗ ${label}: threw ${err?.name ?? ''} ${err?.message ?? err}`);
    fail++;
    return undefined;
  }
}

/** Assert `fn()` throws a *typed* ConfigValidationError naming the offending
 *  file + (optionally) a substring of the message (the key-path/reason). */
function throwsConfigValidationError(label, fn, { file, messageIncludes, layer } = {}) {
  try {
    fn();
    console.error(`  ✗ ${label}: expected ConfigValidationError, returned normally`);
    fail++;
  } catch (err) {
    if (!(err instanceof ConfigValidationError)) {
      console.error(`  ✗ ${label}: threw ${err?.name ?? err} (not ConfigValidationError): ${err?.message ?? err}`);
      fail++;
      return;
    }
    const fileOk = !file || err.file === file;
    const layerOk = !layer || err.layer === layer;
    const msgOk = !messageIncludes || err.message.includes(messageIncludes);
    if (fileOk && layerOk && msgOk) {
      console.log(`  ✓ ${label} (file: ${err.file}, layer: ${err.layer})`);
      pass++;
    } else {
      console.error(
        `  ✗ ${label}: file=${err.file} layer=${err.layer} message=${err.message} (expected file=${file}, layer=${layer}, messageIncludes=${messageIncludes})`,
      );
      fail++;
    }
  }
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { Config, ConfigValidationError } = await import('../../dist/config/loader.js');
const { validateConfig, findUnknownConfigKeys, AgentConfigSchema, BackupConfigSchema } = await import(
  '../../dist/config/schemas.js'
);

// ── tmp-dir fixture helpers — full copies of the REAL config/, never mutated
// in place (each test gets its own dir) ────────────────────────────────────────
const REAL_CONFIG_DIR = join(process.cwd(), 'config');
const roots = [];
function freshConfigDir() {
  const d = mkdtempSync(join(tmpdir(), 'outreach-config-schema-'));
  cpSync(REAL_CONFIG_DIR, d, { recursive: true });
  roots.push(d);
  return d;
}

// A minimal-but-COMPLETE AgentConfig object — every field the schema marks
// REQUIRED is present with a valid value, so `validateConfig` only ever fails
// on whatever this test deliberately breaks (not on an incidental gap).
const MINIMAL_AGENT = {
  identity: {
    brand_name: 'X',
    brand_slug: 'x',
    founder_name: 'F',
    default_persona: 'p',
    signature_brand: 'b',
    signature_founder: 'f',
  },
  icp: { geo_priority: [], signals_positive: [], signals_negative: [] },
  volume: { daily_lead_intake_cap: 5, weekly_intake_cap: 10 },
  scoring: {
    variant_score: {
      weights: { open_rate: 0.1, reply_rate: 0.1, positive_sentiment_rate: 0.1, demo_booked_rate: 0.1, close_rate: 0.1 },
      min_sample_size: 1,
      retirement_loss_margin: 0.1,
      retirement_after_samples: 1,
    },
    bandit: { exploit_ratio: 0.8, explore_ratio: 0.2 },
    deal_weight: {},
  },
  kb: { semantic_match_threshold: 0.5, ai_fallback_threshold: 0.5, promote_to_kb_after_uses: 1 },
  ai: { primary_provider: 'anthropic', models: {}, fallback_chain: [], cost_ceiling_inr_per_day: 1, alert_at_pct: 50 },
  monitoring: { health_checks: [] },
  concurrency: {
    inbound_messages: 1,
    outbound_sends: 1,
    discovery: 1,
    enrichment: 1,
    embedding: 1,
    analytics: 1,
    telegram: 1,
    docs_events: 1,
  },
  dead_letter: { enabled: true, alert_after_n_in_dlq: 1, retention_days: 1 },
};

// ============================================================
// Section 1 — a valid full config dir loads without throwing
// ============================================================
console.log('\nSection 1 — valid config (real files, copied) loads clean');

const validDir = freshConfigDir();
const cfg = noThrow('new Config(validDir) does not throw', () => new Config(validDir));
ok('agent config readable', typeof cfg?.agent?.volume?.daily_lead_intake_cap, 'number');
ok('accounts config readable', typeof cfg?.accounts?.routing_rule, 'string');
ok('approval matrix readable', typeof cfg?.approvalMatrix?.global_overrides?.kill_switch, 'boolean');
ok('calendar config readable', typeof cfg?.calendar?.calendar?.timezone, 'string');

// ============================================================
// Section 2 — fatal: type/range violation on daily_send_cap
// ============================================================
console.log('\nSection 2 — fatal type/range violation on daily_send_cap (bare validateConfig)');

throwsConfigValidationError(
  'daily_send_cap negative -> fatal, names file + key-path',
  () => validateConfig({ ...MINIMAL_AGENT, daily_send_cap: -5 }, AgentConfigSchema, 'agent.yaml', 'base'),
  { file: 'agent.yaml', layer: 'base', messageIncludes: 'daily_send_cap' },
);

throwsConfigValidationError(
  'daily_send_cap non-numeric string -> fatal, names file + key-path',
  () => validateConfig({ ...MINIMAL_AGENT, daily_send_cap: 'oops' }, AgentConfigSchema, 'agent.yaml', 'base'),
  { file: 'agent.yaml', layer: 'base', messageIncludes: 'daily_send_cap' },
);

console.log('\nSection 2b — same violation, full end-to-end boot via new Config(dir)');

const badBootDir = freshConfigDir();
writeFileSync(join(badBootDir, 'agent.yaml'), readFileSync(join(badBootDir, 'agent.yaml'), 'utf-8') + '\ndaily_send_cap: -5\n');
throwsConfigValidationError(
  'new Config(dir) with a bad agent.yaml throws at boot, names agent.yaml',
  () => new Config(badBootDir),
  { file: 'agent.yaml', layer: 'base', messageIncludes: 'daily_send_cap' },
);

// ============================================================
// Section 3 — hot-reload: same violation logs + keeps previous, no throw
// ============================================================
console.log('\nSection 3 — hot-reload path (watchFile callback body) keeps last-known-good');

const reloadDir = freshConfigDir();
const liveCfg = noThrow('new Config(reloadDir) does not throw (baseline)', () => new Config(reloadDir));
const before = liveCfg.agent.volume.daily_lead_intake_cap;
ok('baseline daily_lead_intake_cap is the local-overlay value (5)', before, 5);

// Overwrite the ACTIVE env's overlay file with an out-of-range value —
// __reloadAgentForTest() runs the EXACT try/catch/keep-previous code the real
// watchFile callback runs (see loader.ts's tryReload), without waiting on its
// 2s poll interval.
writeFileSync(
  join(reloadDir, 'overlays', 'agent.local.overlay.yaml'),
  'volume:\n  daily_lead_intake_cap: -5\n  weekly_intake_cap: 25\n',
);
const badReloadResult = noThrow('__reloadAgentForTest() does not throw on a bad reload', () => liveCfg.__reloadAgentForTest());
ok('bad reload returns false (rejected)', badReloadResult, false);
ok('agent config UNCHANGED after bad reload (keep-previous)', liveCfg.agent.volume.daily_lead_intake_cap, before);

// A GOOD reload afterwards still swaps in the new value — proves the
// keep-previous branch isn't just "reload is permanently broken".
writeFileSync(
  join(reloadDir, 'overlays', 'agent.local.overlay.yaml'),
  'volume:\n  daily_lead_intake_cap: 7\n  weekly_intake_cap: 25\n',
);
const goodReloadResult = noThrow('__reloadAgentForTest() does not throw on a good reload', () => liveCfg.__reloadAgentForTest());
ok('good reload returns true (swapped)', goodReloadResult, true);
ok('agent config reflects the new value after a good reload', liveCfg.agent.volume.daily_lead_intake_cap, 7);

// ============================================================
// Section 4 — missing REQUIRED files are fatal; missing brand overlay is NOT
// ============================================================
console.log('\nSection 4 — missing active-env overlay/whitelist is fatal; missing brand overlay is not');

const missingOverlayDir = freshConfigDir();
rmSync(join(missingOverlayDir, 'overlays', 'agent.local.overlay.yaml'));
throwsConfigValidationError(
  'missing active env overlay file -> fatal at boot',
  () => new Config(missingOverlayDir),
  { file: 'overlays/agent.local.overlay.yaml', layer: 'overlay:local' },
);

const missingWhitelistDir = freshConfigDir();
rmSync(join(missingWhitelistDir, 'whitelist', 'contacts.local.yaml'));
throwsConfigValidationError(
  'missing active env whitelist file -> fatal at boot',
  () => new Config(missingWhitelistDir),
  { file: 'whitelist/contacts.local.yaml', layer: 'whitelist:local' },
);

const brandOverlayDir = freshConfigDir();
const brandCfg = noThrow('new Config(brandOverlayDir) does not throw (baseline)', () => new Config(brandOverlayDir));
ok('brand overlay file does not exist for this made-up brand', existsSync(join(brandOverlayDir, 'overlays', 'agent.totally-made-up-brand.brand.overlay.yaml')), false);
const brandView = noThrow('forBrand() with NO overlay file does not throw', () => brandCfg.forBrand('totally-made-up-brand'));
ok('missing brand overlay -> view.agent === base agent (unchanged, not fatal)', brandView?.agent, brandCfg.agent);

// ============================================================
// Section 5 — unknown keys: detected, warn-only (never fatal), preserved
// ============================================================
console.log('\nSection 5 — unknown top-level/nested keys warn, never throw, never dropped');

const withUnknownKeys = {
  ...MINIMAL_AGENT,
  extra_bogus_top_level_key: 'top',
  identity: { ...MINIMAL_AGENT.identity, bogus_nested_key: 'nested' },
};
const unknownPaths = findUnknownConfigKeys(withUnknownKeys, AgentConfigSchema);
ok('detects unknown TOP-LEVEL key', unknownPaths.includes('extra_bogus_top_level_key'), true);
ok('detects unknown NESTED key with dotted path', unknownPaths.includes('identity.bogus_nested_key'), true);

const validatedWithUnknown = noThrow(
  'validateConfig does NOT throw when only unknown keys are present',
  () => validateConfig(withUnknownKeys, AgentConfigSchema, 'agent.yaml', 'base'),
);
ok('unknown top-level key preserved (passthrough — no silent data loss)', validatedWithUnknown?.extra_bogus_top_level_key, 'top');
ok('unknown nested key preserved (passthrough)', validatedWithUnknown?.identity?.bogus_nested_key, 'nested');

// Prove the warning is actually LOGGED (not just detectable) — spawn a fresh
// process so we can inspect its raw stdout independent of this test's logger.
console.log('\nSection 5b — unknown key produces an actual startup warning log line');

const probeScript = `
  import('./dist/config/schemas.js').then(({ validateConfig, AgentConfigSchema }) => {
    validateConfig(${JSON.stringify(withUnknownKeys)}, AgentConfigSchema, 'agent.yaml', 'base');
  });
`;
const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
  cwd: process.cwd(),
  encoding: 'utf-8',
  // NODE_ENV must NOT be 'development' here: that is the one condition under which
  // logger.ts attaches the pino-pretty transport (src/utils/logger.ts), and this
  // section parses the child's stdout as JSON. A dev box (or any `.env` setting
  // NODE_ENV=development, which is the committed default) therefore made the
  // assertion below unsatisfiable — every line was pretty-printed text, the
  // JSON.parse fell into the "ignore non-JSON" catch, and sawWarnForBoth stayed
  // false no matter how correctly the warning had been emitted.
  env: { ...process.env, NODE_ENV: 'test' },
});
ok('probe subprocess exits cleanly (warning is non-fatal)', probe.status, 0);
const probeOut = `${probe.stdout}${probe.stderr}`;
let sawWarnForBoth = false;
for (const line of probeOut.split('\n').filter(Boolean)) {
  try {
    const rec = JSON.parse(line);
    if (rec.level === 40 && rec.file === 'agent.yaml' && rec.layer === 'base' && rec.key_path === 'extra_bogus_top_level_key') {
      sawWarnForBoth = true;
    }
  } catch {
    /* non-JSON line (e.g. pretty transport) — ignore */
  }
}
ok('subprocess stdout contains a level=40 (warn) log naming file+layer+key_path', sawWarnForBoth, true);

// ============================================================
// Section 6 — backup.yaml schema (validated ad-hoc by scheduler.ts)
// ============================================================
console.log('\nSection 6 — backup.yaml schema');

const goodBackup = {
  backup: {
    schedule: { nightly_cron: '0 2 * * *', weekly_restore_drill_cron: '0 3 * * 0' },
    encryption: { enabled: true, gpg_recipient: 'me@example.com' },
  },
};
noThrow('valid backup.yaml object passes', () => validateConfig(goodBackup, BackupConfigSchema, 'backup.yaml', 'backup'));

throwsConfigValidationError(
  'backup.yaml wrong type (nightly_cron as number) -> fatal, names file + key-path',
  () =>
    validateConfig(
      { backup: { schedule: { nightly_cron: 123 } } },
      BackupConfigSchema,
      'backup.yaml',
      'backup',
    ),
  { file: 'backup.yaml', layer: 'backup', messageIncludes: 'schedule.nightly_cron' },
);

// ── Cleanup ───────────────────────────────────────────────────────────────────
for (const d of roots) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log('\n✅ zod config validation — fatal type/range at boot, keep-previous on hot-reload, warn-only on unknown keys.');
