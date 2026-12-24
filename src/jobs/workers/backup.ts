/**
 * Backup worker.
 *
 * Orchestrates nightly backup and weekly restore drill by shelling out
 * to scripts/backup-nightly.sh and scripts/restore-drill.sh.
 *
 * Records every run in the `backup_runs` Mongo collection for audit trail.
 * If restore drill fails 2× in a row, forces shadow_mode on the agent.
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackupRun } from '../../db/models/backup-run.js';
import { createLogger } from '../../utils/logger.js';
import { env } from '../../utils/env.js';
import { notify, sendToOperatorCritical } from '../../telegram/bot.js';
import { defaultBrand } from '../../config/brand.js';
import { config } from '../../config/loader.js';
import { setHalt } from '../../engagement/halt-flag.js';

const log = createLogger('backup-worker');
const execAsync = promisify(exec);

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = join(__dirname, '..', '..', '..', 'scripts');

type ScriptRunner = (
  scriptPath: string,
  scriptEnv: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; stderr: string }>;

async function runScript(
  scriptPath: string,
  scriptEnv: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return execAsync(`bash ${JSON.stringify(scriptPath)}`, {
    maxBuffer: 10 * 1024 * 1024, // 10 MB stdout buffer
    timeout: 60 * 60 * 1000, // 1 hour timeout
    env: scriptEnv,
  });
}

// Test seam — inject a fake script runner so a forced
// nightly-backup/restore-drill failure can be driven through the REAL BullMQ
// worker (proving BullMQ's own job-failure bookkeeping fires), without
// shelling out to the real scripts/*.sh (which need real mongodump/rclone).
// Pass null to restore. Never call in production code.
let runScriptImpl: ScriptRunner = runScript;
export function __setRunScriptForTest(fn: ScriptRunner | null): void {
  runScriptImpl = fn ?? runScript;
}

interface BackupExecutionPolicy {
  scriptEnv: NodeJS.ProcessEnv;
  requireEncryption: boolean;
  requireOffsite: boolean;
  cleanupDrillDb: boolean;
}

function configuredValue(envValue: string | undefined, configValue: string | undefined): string | undefined {
  const value = envValue?.trim() || configValue?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** Resolve backup.yaml into the explicit contract both shell scripts enforce. */
/**
 * Where the nightly backup actually writes, resolved the SAME way the scripts
 * resolve it: BACKUP_LOCAL_ROOT env wins, then backup.yaml's `local.bay2_root`.
 *
 * Exists so operator alerts stop hardcoding a path. The literal
 * `/srv/contentstudio/backups` in the drill-failed alert was wrong on the actual
 * deployment host — the server has `/srv/data1`, `/srv/data2`, `/srv/data3` and a lowercase
 * `/srv/data1`, but no `/srv/data2` at all — so the alert sent the operator to a
 * directory that could never hold a backup.
 */
function backupRoot(): string {
  const configured = configuredValue(
    process.env.BACKUP_LOCAL_ROOT,
    config().backup.backup?.local?.bay2_root,
  );
  return configured ?? '(BACKUP_LOCAL_ROOT unset)';
}

function backupExecutionPolicy(): BackupExecutionPolicy {
  const backup = config().backup.backup;
  if (!backup) throw new Error('backup.yaml is missing the required backup section');

  const encryptionEnabled = backup.encryption?.enabled;
  if (typeof encryptionEnabled !== 'boolean') {
    throw new Error('backup.encryption.enabled must be explicitly configured');
  }
  const recipient = configuredValue(process.env.BACKUP_GPG_RECIPIENT, backup.encryption?.gpg_recipient);
  if (encryptionEnabled && (!recipient || /^<.*>$/.test(recipient))) {
    throw new Error('Backup encryption is required but no real GPG recipient is configured');
  }

  // Env-overridable like every other setting resolved in this function
  // (recipient/remote/bucket/local root above and below). Without this the
  // provider was the ONE backup knob a host could not adjust without editing
  // the tracked YAML — which on a real deployment means either weakening the
  // committed prod default for everyone, or carrying a permanent local diff
  // that fights `git pull`. `disabled`/`none` mean "local-only backups", the
  // right posture for a host with no object-store credentials provisioned yet.
  const provider = configuredValue(process.env.BACKUP_OFFSITE_PROVIDER, backup.offsite?.provider);
  if (!provider) throw new Error('backup.offsite.provider must be explicitly configured');
  const requireOffsite = provider !== 'disabled' && provider !== 'none';
  if (requireOffsite && provider !== 'cloudflare_r2') {
    throw new Error(`Unsupported backup offsite provider: ${provider}`);
  }
  const remote = configuredValue(process.env.RCLONE_REMOTE_NAME, backup.offsite?.rclone_remote_name);
  const bucket = configuredValue(process.env.RCLONE_R2_BUCKET, backup.offsite?.bucket);
  if (requireOffsite && (!remote || !bucket)) {
    throw new Error('Offsite backup is required but rclone remote/bucket configuration is incomplete');
  }

  const spotCheckRecords = backup.validation?.spot_check_records;
  if (!Number.isInteger(spotCheckRecords) || (spotCheckRecords ?? 0) <= 0) {
    throw new Error('backup.validation.spot_check_records must be a positive integer');
  }
  const mustPass = backup.validation?.must_pass;
  if (!mustPass || mustPass.length === 0) {
    throw new Error('backup.validation.must_pass must contain at least one restore criterion');
  }
  const cleanupDrillDb = backup.validation?.cleanup_drill_db ?? true;

  const retention = backup.local?.retention;
  const scriptEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BACKUP_REQUIRE_ENCRYPTION: String(encryptionEnabled),
    BACKUP_REQUIRE_OFFSITE: String(requireOffsite),
    RESTORE_REQUIRE_OFFSITE: String(requireOffsite),
    RESTORE_CLEANUP_DRILL_DB: String(cleanupDrillDb),
    RESTORE_SPOT_CHECK_RECORDS: String(spotCheckRecords),
    RESTORE_MUST_PASS: mustPass.join(','),
  };
  if (recipient) scriptEnv.BACKUP_GPG_RECIPIENT = recipient;
  if (remote) scriptEnv.RCLONE_REMOTE_NAME = remote;
  if (bucket) scriptEnv.RCLONE_R2_BUCKET = bucket;
  // configuredValue, NOT a bare yaml assignment. `...process.env` above already
  // carried the operator's BACKUP_LOCAL_ROOT into scriptEnv; assigning
  // `backup.local.bay2_root` unconditionally CLOBBERED it, inverting the
  // precedence every other setting here uses — and contradicting backupRoot()
  // above, whose whole docblock states "BACKUP_LOCAL_ROOT env wins".
  //
  // The two then disagreed in the worst possible way: operator alerts reported
  // the env path while the backup actually wrote to the yaml path. On the server that
  // meant every artifact landed in /srv/contentstudio/backups — a directory the
  // script mkdir -p'd onto the 7.5GB ROOT filesystem (3.1GB free), while the
  // 1.6TB volume the operator configured sat unused.
  const localRoot = configuredValue(process.env.BACKUP_LOCAL_ROOT, backup.local?.bay2_root);
  if (localRoot) scriptEnv.BACKUP_LOCAL_ROOT = localRoot;
  if (retention?.daily !== undefined) scriptEnv.RETENTION_DAILY = String(retention.daily);
  if (retention?.weekly !== undefined) scriptEnv.RETENTION_WEEKLY = String(retention.weekly);
  if (retention?.monthly !== undefined) scriptEnv.RETENTION_MONTHLY = String(retention.monthly);

  return { scriptEnv, requireEncryption: encryptionEnabled, requireOffsite, cleanupDrillDb };
}

/**
 * Returns `{ succeeded }` (rather than throwing) so callers that only care
 * about the audit trail — the BullMQ worker case below rethrows on `false` so
 * a failure ALSO shows up in BullMQ's own failed-job/DLQ bookkeeping, not just
 * the BackupRun record + critical alert this function already produces.
 */
export async function runNightlyBackup(): Promise<{ succeeded: boolean }> {
  const startedAt = new Date();
  log.info('Starting nightly backup');

  const run = await BackupRun.create({
    kind: 'nightly_backup',
    started_at: startedAt,
    succeeded: false, // updated on completion
  });

  try {
    const policy = backupExecutionPolicy();
    const { stdout, stderr } = await runScriptImpl(
      join(SCRIPTS_DIR, 'backup-nightly.sh'),
      policy.scriptEnv,
    );

    log.debug({ stdout: stdout.slice(0, 500), stderr: stderr.slice(0, 500) }, 'Backup script output');

    // Parse result manifest written by the script
    const manifest = parseBackupManifest(stdout, policy);

    run.set({
      finished_at: new Date(),
      duration_seconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
      succeeded: true,
      encrypted: manifest.encrypted,
      integrity_verified: manifest.integrity_verified,
      artifacts: manifest.artifacts,
      offsite_upload: manifest.offsite_upload,
    });
    await run.save();

    log.info(
      {
        duration_s: run.duration_seconds,
        uploaded_bytes: manifest.offsite_upload?.total_uploaded_bytes,
      },
      'Nightly backup completed'
    );

    const chat = env().TELEGRAM_DEFAULT_CHAT_ID;
    if (chat) {
      const sizeMb = ((manifest.offsite_upload?.total_uploaded_bytes ?? 0) / 1024 / 1024).toFixed(1);
      const sent = await notify(
        chat,
        `✅ *Nightly backup complete*\n\nDuration: ${run.duration_seconds}s\nUploaded: ${sizeMb} MB to R2\nMongo + Redis + Config all backed up.`,
        { silent: true }
      );
      if (!sent) log.warn('Nightly backup success notification not delivered — non-fatal');
    }
    return { succeeded: true };
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string };
    log.error({ err: e.message, stderr: e.stderr }, 'Nightly backup FAILED');

    run.set({
      finished_at: new Date(),
      duration_seconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
      succeeded: false,
      error_message: e.message,
      error_stack: e.stack ?? '',
    });
    await run.save();

    // Critical failure alert: backup jobs swallow their own
    // errors and return ok, so this message is the operator's ONLY signal.
    await sendToOperatorCritical(
      defaultBrand(),
      `🚨 *NIGHTLY BACKUP FAILED*\n\nError: \`${e.message.slice(0, 200)}\`\n\nCheck \`${backupRoot()}\` manually. Files NOT cleaned up — preserved for investigation.`
    );
    return { succeeded: false };
  }
}

/** See `runNightlyBackup`'s doc comment — same `{ succeeded }` contract. */
export async function runWeeklyRestoreDrill(): Promise<{ succeeded: boolean }> {
  const startedAt = new Date();
  log.info('Starting weekly restore drill');

  const run = await BackupRun.create({
    kind: 'restore_drill',
    started_at: startedAt,
    succeeded: false,
  });

  try {
    const policy = backupExecutionPolicy();
    const { stdout, stderr } = await runScriptImpl(
      join(SCRIPTS_DIR, 'restore-drill.sh'),
      policy.scriptEnv,
    );

    log.debug({ stdout: stdout.slice(0, 500), stderr: stderr.slice(0, 500) }, 'Restore drill output');

    const validation = parseRestoreValidation(stdout, policy);

    run.set({
      finished_at: new Date(),
      duration_seconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
      succeeded: validation.passed,
      validation: validation.details,
      restore_drill: {
        restored_to_db: validation.details.restored_to_db,
        validation_passed: validation.passed,
        records_validated: validation.details.spot_check_results?.length ?? 0,
        drill_db_cleaned_up: validation.details.drill_db_cleaned_up,
      },
    });
    await run.save();

    const chat = env().TELEGRAM_DEFAULT_CHAT_ID;
    if (validation.passed) {
      log.info({ records: validation.details.spot_check_results?.length }, 'Restore drill PASSED');
      // Clear any forced_shadow halt from prior failures.
      await setHalt('forced_shadow', false);
      if (chat) {
        const sent = await notify(
          chat,
          `✅ *Weekly restore drill passed*\n\nValidated ${
            validation.details.spot_check_results?.length ?? 0
          } records from yesterday's backup. R2 backup confirmed restorable.\nAny forced halt from prior failures has been cleared.`,
          { silent: true }
        );
        if (!sent) log.warn('Weekly restore drill success notification not delivered — non-fatal');
      }
    } else {
      log.error({ details: validation.details }, 'Restore drill FAILED');
      // Critical failure alert — see the nightly-backup note.
      await sendToOperatorCritical(
        defaultBrand(),
        // `shadow_mode` MUST stay inside backticks: notify() sends legacy
        // Markdown, where a lone `_` opens an italic run and 400s the entire
        // message. This alert used to end "...auto-enter shadow_mode." bare,
        // so it was never delivered — the agent halted itself in silence.
        // The path is read from config, not hardcoded: the old literal
        // /srv/contentstudio/backups does not exist on the server (lowercase /srv/data2
        // is not a mount point there), so it sent the operator to a directory
        // that was never going to contain a backup.
        `🚨 *RESTORE DRILL FAILED*\n\nYesterday's backup did NOT restore cleanly. Check \`${backupRoot()}\` manually. If this fails again, agent will auto-enter \`shadow_mode\`.`
      );
      await considerShadowModeAfterFailure();
      return { succeeded: false };
    }
    return { succeeded: true };
  } catch (err) {
    const e = err as Error;
    log.error({ err: e.message }, 'Restore drill threw');
    run.set({
      finished_at: new Date(),
      duration_seconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
      succeeded: false,
      error_message: e.message,
      error_stack: e.stack ?? '',
    });
    await run.save();
    // Alert on the THROWN path too, not just on `validation.passed === false`.
    // A script that never ran at all — ENOENT (scripts/ missing from the image),
    // a missing mongorestore/mongosh/gpg binary, a non-zero exit, the 1h timeout
    // — lands here, and until now produced only a log line. That made the FIRST
    // drill failure completely silent to the operator: the only message they
    // ever saw was considerShadowModeAfterFailure()'s forced-halt notice a week
    // later, after the SECOND failure had already blocked all outbound dispatch.
    // Mirrors the nightly-backup catch above.
    await sendToOperatorCritical(
      defaultBrand(),
      // See the FAILED-alert note above: `shadow_mode` stays backticked or
      // legacy Markdown 400s and this alert is dropped entirely.
      `🚨 *RESTORE DRILL ERRORED*\n\nThe drill script did not complete: \`${e.message.slice(0, 200)}\`\n\nThis is NOT a failed validation — the drill never produced a verdict (missing script/binary, non-zero exit, or timeout). Backups are unverified. If this happens again, the agent will auto-enter \`shadow_mode\`.`
    );
    await considerShadowModeAfterFailure();
    return { succeeded: false };
  }
}

async function considerShadowModeAfterFailure(): Promise<void> {
  // Fetch the 2 most recent restore_drill runs regardless of outcome.
  // Only trigger if BOTH are failures — a success between two failures is not consecutive.
  const recentRuns = await BackupRun.find({ kind: 'restore_drill' })
    .sort({ started_at: -1 })
    .limit(2);

  if (recentRuns.length >= 2 && recentRuns.every((r) => r.succeeded === false)) {
    log.error('Two consecutive restore drill failures — forcing halt (forced_shadow)');
    await setHalt('forced_shadow', true);
    // Critical: the agent just halted ITSELF — the operator
    // must hear about it or sends stay blocked with no explanation.
    await sendToOperatorCritical(
      defaultBrand(),
      `🛑 *FORCED HALT — backup unverifiable*\n\nTwo consecutive restore drill failures.\n\nOutbound dispatch blocked until backups are verified restorable. Approvals still work — messages queue.\n\nFix backup pipeline. A successful restore drill will automatically lift this halt.`
    );
  }
}

interface BackupArtifacts {
  mongo_dump_path: string;
  mongo_dump_size_bytes: number;
  redis_dump_path: string;
  redis_dump_size_bytes: number;
  config_tarball_path: string;
  config_tarball_size_bytes: number;
  checksum_manifest_path: string;
  checksum_manifest_size_bytes: number;
}

interface BackupManifest {
  date: string;
  artifacts: BackupArtifacts;
  encrypted: boolean;
  integrity_verified: boolean;
  offsite_upload: {
    provider: string;
    uploaded_objects: string[];
    total_uploaded_bytes: number;
    r2_bucket: string;
    r2_prefix: string;
    verified: boolean;
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveNumber(obj: Record<string, unknown>, key: string, context: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${context}.${key} must be a positive number`);
  }
  return value;
}

function nonEmptyString(obj: Record<string, unknown>, key: string, context: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${context}.${key} must be a non-empty string`);
  }
  return value;
}

function parseOutputObject(stdout: string, prefix: string): Record<string, unknown> {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((candidate) => candidate.startsWith(prefix));
  if (!line) throw new Error(`${prefix.slice(0, -1)} output is missing`);
  try {
    const parsed = JSON.parse(line.slice(prefix.length).trim()) as unknown;
    const obj = record(parsed);
    if (!obj) throw new Error('not an object');
    return obj;
  } catch (err) {
    throw new Error(`${prefix.slice(0, -1)} output is malformed: ${(err as Error).message}`);
  }
}

/** Parse and validate evidence, never synthesize an empty success manifest. */
export function parseBackupManifest(
  stdout: string,
  requirements: Pick<BackupExecutionPolicy, 'requireEncryption' | 'requireOffsite'> = {
    requireEncryption: true,
    requireOffsite: true,
  },
): BackupManifest {
  const obj = parseOutputObject(stdout, 'MANIFEST:');
  const artifactsObj = record(obj.artifacts);
  if (!artifactsObj) throw new Error('Backup manifest artifacts must be an object');
  const artifacts: BackupArtifacts = {
    mongo_dump_path: nonEmptyString(artifactsObj, 'mongo_dump_path', 'artifacts'),
    mongo_dump_size_bytes: positiveNumber(artifactsObj, 'mongo_dump_size_bytes', 'artifacts'),
    redis_dump_path: nonEmptyString(artifactsObj, 'redis_dump_path', 'artifacts'),
    redis_dump_size_bytes: positiveNumber(artifactsObj, 'redis_dump_size_bytes', 'artifacts'),
    config_tarball_path: nonEmptyString(artifactsObj, 'config_tarball_path', 'artifacts'),
    config_tarball_size_bytes: positiveNumber(artifactsObj, 'config_tarball_size_bytes', 'artifacts'),
    checksum_manifest_path: nonEmptyString(artifactsObj, 'checksum_manifest_path', 'artifacts'),
    checksum_manifest_size_bytes: positiveNumber(
      artifactsObj,
      'checksum_manifest_size_bytes',
      'artifacts',
    ),
  };

  const encrypted = obj.encrypted === true;
  if (requirements.requireEncryption && !encrypted) {
    throw new Error('Backup manifest does not prove required encryption');
  }
  if (obj.integrity_verified !== true) {
    throw new Error('Backup manifest does not prove checksum integrity');
  }

  const offsiteObj = record(obj.offsite_upload);
  if (!offsiteObj) throw new Error('Backup manifest offsite_upload must be an object');
  const objects = offsiteObj.uploaded_objects;
  const uploadedObjects = Array.isArray(objects)
    ? objects.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  const offsite = {
    provider: typeof offsiteObj.provider === 'string' ? offsiteObj.provider : '',
    uploaded_objects: uploadedObjects,
    total_uploaded_bytes:
      typeof offsiteObj.total_uploaded_bytes === 'number' ? offsiteObj.total_uploaded_bytes : 0,
    r2_bucket: typeof offsiteObj.r2_bucket === 'string' ? offsiteObj.r2_bucket : '',
    r2_prefix: typeof offsiteObj.r2_prefix === 'string' ? offsiteObj.r2_prefix : '',
    verified: offsiteObj.verified === true,
  };
  const expectedObjects = encrypted
    ? ['config.tar.gz.gpg', 'redis.rdb.gpg', 'mongo.tar.gz.gpg', 'checksums.sha256', 'artifact-manifest.json']
    : ['config.tar.gz', 'redis.rdb', 'mongo.tar.gz', 'checksums.sha256', 'artifact-manifest.json'];
  if (
    requirements.requireOffsite &&
    (offsite.provider !== 'cloudflare_r2' ||
      !offsite.verified ||
      !expectedObjects.every((name) => offsite.uploaded_objects.includes(name)) ||
      offsite.total_uploaded_bytes <= 0 ||
      offsite.r2_bucket.length === 0 ||
      offsite.r2_prefix.length === 0)
  ) {
    throw new Error('Backup manifest does not prove a non-empty verified offsite upload');
  }

  return {
    date: nonEmptyString(obj, 'date', 'manifest'),
    artifacts,
    encrypted,
    integrity_verified: true,
    offsite_upload: offsite,
  };
}

interface RestoreValidationDetails {
  passed: boolean;
  leads_count?: number;
  messages_count?: number;
  conversations_count?: number;
  approvals_count?: number;
  latest_message_timestamp?: string;
  latest_message_within_48h?: boolean;
  spot_check_results?: Array<{ collection?: string; sample_id?: string; match_status?: string }>;
  criteria?: Record<string, boolean>;
  integrity_verified?: boolean;
  source?: string;
  restored_to_db?: string;
  drill_db_cleaned_up?: boolean;
  error?: string;
}

export function parseRestoreValidation(
  stdout: string,
  requirements: Pick<BackupExecutionPolicy, 'requireOffsite' | 'cleanupDrillDb'> = {
    requireOffsite: true,
    cleanupDrillDb: true,
  },
): { passed: boolean; details: RestoreValidationDetails } {
  const obj = parseOutputObject(stdout, 'VALIDATION:');
  if (typeof obj.passed !== 'boolean') throw new Error('Restore validation passed flag is missing');
  const details = obj as unknown as RestoreValidationDetails;
  if (!details.passed) return { passed: false, details };

  for (const key of ['leads_count', 'messages_count', 'conversations_count', 'approvals_count'] as const) {
    const value = details[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`Restore validation ${key} is missing or invalid`);
    }
  }
  if (
    !details.latest_message_timestamp ||
    Number.isNaN(new Date(details.latest_message_timestamp).getTime()) ||
    details.latest_message_within_48h !== true
  ) {
    throw new Error('Restore validation does not prove a recent message timestamp');
  }
  if (
    !details.spot_check_results ||
    details.spot_check_results.length === 0 ||
    details.spot_check_results.some(
      (item) => !item.sample_id || !item.collection || item.match_status !== 'ok',
    )
  ) {
    throw new Error('Restore validation contains no successful record spot checks');
  }
  if (!details.criteria || Object.values(details.criteria).some((value) => value !== true)) {
    throw new Error('Restore validation criteria are missing or not all satisfied');
  }
  if (details.integrity_verified !== true) {
    throw new Error('Restore validation does not prove artifact checksum integrity');
  }
  if (requirements.requireOffsite && details.source !== 'offsite') {
    throw new Error('Restore drill did not use the required offsite backup');
  }
  if (!details.restored_to_db) throw new Error('Restore validation is missing restored_to_db');
  if (details.drill_db_cleaned_up !== requirements.cleanupDrillDb) {
    throw new Error('Restore validation cleanup result does not match configured cleanup policy');
  }
  return { passed: true, details };
}

// ============================================================
// BullMQ worker — consumes the `backup` queue.
// Scheduled via src/jobs/scheduler.ts.
// ============================================================
import { Worker, type Job } from 'bullmq';
import { bullmqConnection, bullmqPrefix } from '../connection.js';
import type { JobPayloads } from '../queue.js';

export function startBackupWorker(): Worker<JobPayloads['backup']> {
  const worker = new Worker<JobPayloads['backup']>(
    'backup',
    async (job: Job<JobPayloads['backup']>) => {
      log.info({ kind: job.data.kind, jobId: job.id }, 'Backup queue job picked up');

      switch (job.data.kind) {
        case 'nightly_backup': {
          const { succeeded } = await runNightlyBackup();
          // The internal alert/persist logic above already ran (BackupRun.succeeded=false
          // + sendToOperatorCritical) — rethrowing here is ADDITIONALLY what makes BullMQ's
          // own job-failure bookkeeping (failed count / DLQ depth) honest.
          if (!succeeded) throw new Error('Nightly backup failed — see BackupRun for details');
          return { ok: true, kind: 'nightly_backup' };
        }
        case 'weekly_restore_drill': {
          const { succeeded } = await runWeeklyRestoreDrill();
          if (!succeeded) throw new Error('Weekly restore drill failed — see BackupRun for details');
          return { ok: true, kind: 'weekly_restore_drill' };
        }
        default:
          log.error({ data: job.data }, 'Unknown backup job kind');
          return { ok: false, reason: 'unknown_kind' };
      }
    },
    {
      connection: bullmqConnection(),
      prefix: bullmqPrefix(),
      concurrency: 1, // never run multiple backups in parallel
    },
  );

  worker.on('failed', (job, err) => {
    log.error({ jobId: job?.id, kind: job?.data.kind, err: err.message }, 'Backup job failed');
  });

  log.info('Backup worker started');
  return worker;
}
