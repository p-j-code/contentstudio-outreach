#!/usr/bin/env bash
# Weekly restore drill. Success proves a configured source was fetched, the
# artifact inventory was non-empty, checksums matched after decrypt/extract,
# Mongo restored, configured data criteria passed, and cleanup followed policy.

set -euo pipefail

fail() {
  echo "RESTORE ERROR: $*" >&2
  exit 1
}

require_value() {
  local name="$1"
  [ -n "${!name:-}" ] || fail "required environment variable ${name} is missing"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command '$1' is unavailable"
}

require_bool() {
  case "$2" in
    true|false) ;;
    *) fail "$1 must be true or false" ;;
  esac
}

require_value MONGODB_URI
require_value MONGODB_DB_NAME
case "${MONGODB_DB_NAME}" in
  ''|*[!A-Za-z0-9_-]*) fail "MONGODB_DB_NAME contains unsupported characters" ;;
esac

RESTORE_REQUIRE_OFFSITE="${RESTORE_REQUIRE_OFFSITE:-true}"
BACKUP_REQUIRE_ENCRYPTION="${BACKUP_REQUIRE_ENCRYPTION:-true}"
RESTORE_CLEANUP_DRILL_DB="${RESTORE_CLEANUP_DRILL_DB:-true}"
RESTORE_SPOT_CHECK_RECORDS="${RESTORE_SPOT_CHECK_RECORDS:-10}"
RESTORE_MUST_PASS="${RESTORE_MUST_PASS:-leads_count_at_least_1,latest_message_timestamp_within_48h,approvals_count_at_least_1}"
require_bool RESTORE_REQUIRE_OFFSITE "${RESTORE_REQUIRE_OFFSITE}"
require_bool BACKUP_REQUIRE_ENCRYPTION "${BACKUP_REQUIRE_ENCRYPTION}"
require_bool RESTORE_CLEANUP_DRILL_DB "${RESTORE_CLEANUP_DRILL_DB}"
case "${RESTORE_SPOT_CHECK_RECORDS}" in
  ''|*[!0-9]*) fail "RESTORE_SPOT_CHECK_RECORDS must be a positive integer" ;;
esac
[ "${RESTORE_SPOT_CHECK_RECORDS}" -gt 0 ] || fail "RESTORE_SPOT_CHECK_RECORDS must be greater than zero"
[ -n "${RESTORE_MUST_PASS}" ] || fail "RESTORE_MUST_PASS must not be empty"

if [ "${RESTORE_REQUIRE_OFFSITE}" = "true" ]; then
  require_value RCLONE_REMOTE_NAME
  require_value RCLONE_R2_BUCKET
fi

for tool in mongorestore mongosh tar sha256sum node mktemp; do
  require_command "${tool}"
done
[ "${RESTORE_REQUIRE_OFFSITE}" = "false" ] || require_command rclone
[ "${BACKUP_REQUIRE_ENCRYPTION}" = "false" ] || require_command gpg

DATE_TO_TEST="${RESTORE_DATE:-$(date -d 'yesterday' +%Y-%m-%d)}"
[[ "${DATE_TO_TEST}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || fail "RESTORE_DATE must use YYYY-MM-DD"

TEMP_DB="${MONGODB_DB_NAME}_restore_drill"
export RESTORE_TEMP_DB="${TEMP_DB}"
ROOT="${BACKUP_LOCAL_ROOT:-/srv/contentstudio/backups}"
DAILY="${ROOT}/daily/${DATE_TO_TEST}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/acme-restore-drill.XXXXXX")"
trap 'rm -rf -- "${WORK_DIR}"' EXIT

echo "[1/6] Pull backup for ${DATE_TO_TEST}"
SOURCE=local
if [ "${RESTORE_REQUIRE_OFFSITE}" = "true" ]; then
  rclone copy "${RCLONE_REMOTE_NAME}:${RCLONE_R2_BUCKET}/${DATE_TO_TEST}/" "${WORK_DIR}/" --quiet
  SOURCE=offsite
elif [ -d "${DAILY}" ]; then
  cp -R "${DAILY}/." "${WORK_DIR}/"
else
  fail "local backup not found for ${DATE_TO_TEST}"
fi

[ -s "${WORK_DIR}/artifact-manifest.json" ] || fail "artifact-manifest.json is absent or empty"
[ -s "${WORK_DIR}/checksums.sha256" ] || fail "checksums.sha256 is absent or empty"
node - "${WORK_DIR}/artifact-manifest.json" "${DATE_TO_TEST}" "${BACKUP_REQUIRE_ENCRYPTION}" <<'NODE'
const fs = require('node:fs');
const [path, expectedDate, expectedEncrypted] = process.argv.slice(2);
const value = JSON.parse(fs.readFileSync(path, 'utf8'));
if (!value || value.date !== expectedDate || value.encrypted !== (expectedEncrypted === 'true')) process.exit(1);
const artifacts = value.artifacts;
for (const key of ['mongo_dump_size_bytes', 'redis_dump_size_bytes', 'config_tarball_size_bytes', 'checksum_manifest_size_bytes']) {
  if (!Number.isFinite(artifacts?.[key]) || artifacts[key] <= 0) process.exit(1);
}
if (value.checksum_manifest !== 'checksums.sha256') process.exit(1);
NODE

echo "[2/6] Decrypt"
if [ "${BACKUP_REQUIRE_ENCRYPTION}" = "true" ]; then
  for name in config.tar.gz redis.rdb mongo.tar.gz; do
    [ -s "${WORK_DIR}/${name}.gpg" ] || fail "required encrypted artifact is absent: ${name}.gpg"
    gpg --batch --yes --decrypt --output "${WORK_DIR}/${name}" "${WORK_DIR}/${name}.gpg"
    [ -s "${WORK_DIR}/${name}" ] || fail "decrypted artifact is absent or empty: ${name}"
  done
else
  for name in config.tar.gz redis.rdb mongo.tar.gz; do
    [ -s "${WORK_DIR}/${name}" ] || fail "required artifact is absent or empty: ${name}"
  done
fi

echo "[3/6] Extract and verify artifacts"
tar -xzf "${WORK_DIR}/mongo.tar.gz" -C "${WORK_DIR}/"
MONGO_FILE_COUNT="$(find "${WORK_DIR}/mongo" -type f -size +0c -print | wc -l | tr -d ' ')"
[ "${MONGO_FILE_COUNT}" -gt 0 ] || fail "Mongo archive extracted no non-empty files"
(
  cd "${WORK_DIR}"
  sha256sum -c checksums.sha256 >/dev/null
)
INTEGRITY_VERIFIED=true

echo "[4/6] Restore to ${TEMP_DB}"
# The default database in MONGODB_URI must be stripped before an ns-remapped
# restore. mongorestore treats a URI path as --db, and --db is mutually
# exclusive with --nsFrom/--nsTo: given both, it silently restores NOTHING and
# still exits 0. The drill then reported leads_count:0 and failed as though the
# backup were empty, when the backup was fine and the restore never ran.
#
# Only the path is dropped — credentials, multiple hosts, +srv and the whole
# query string (replicaSet, authSource, ...) are preserved.
RESTORE_URI="$(printf '%s' "${MONGODB_URI}" | sed -E 's#^(mongodb(\+srv)?://[^/?]*)(/[^?]*)?#\1/#')"
mongorestore \
  --uri="${RESTORE_URI}" \
  --gzip \
  --nsFrom="${MONGODB_DB_NAME}.*" \
  --nsTo="${TEMP_DB}.*" \
  --drop \
  "${WORK_DIR}/mongo" \
  --quiet

# Fail loudly rather than leaving the "empty backup" ambiguity above: if the
# remap silently matched nothing, say so here instead of letting the validation
# stage report zero counts with no explanation.
RESTORED_COUNT="$(mongosh "${RESTORE_URI}" --quiet --eval 'print(db.getSiblingDB(process.env.RESTORE_TEMP_DB).getCollectionNames().length)' 2>/dev/null || echo 0)"
[ "${RESTORED_COUNT}" -gt 0 ] 2>/dev/null || fail "restore produced no collections in ${TEMP_DB} — check --nsFrom=${MONGODB_DB_NAME}.* matches the dump layout"

echo "[5/6] Validate restored data"
export RESTORE_SPOT_CHECK_RECORDS RESTORE_MUST_PASS
VALIDATION_JSON="$(mongosh "${MONGODB_URI}" --quiet --eval '
  const drill = db.getSiblingDB(process.env.RESTORE_TEMP_DB);
  const leadsCount = drill.leads.countDocuments();
  const messagesCount = drill.messages.countDocuments();
  const conversationsCount = drill.conversations.countDocuments();
  const approvalsCount = drill.messages.countDocuments({
    $or: [
      {"approval.approver_action_at": {$type: "date"}},
      {"approval.status": {$in: ["approved", "edited", "queued", "sending", "sent"]}}
    ]
  });
  const latest = drill.messages.find({createdAt: {$type: "date"}}, {createdAt: 1}).sort({createdAt: -1}).limit(1).next();
  const latestTs = latest?.createdAt instanceof Date ? latest.createdAt : null;
  const latestWithin48h = latestTs !== null && Date.now() - latestTs.getTime() <= 48 * 60 * 60 * 1000;
  const spotCount = Number(process.env.RESTORE_SPOT_CHECK_RECORDS);
  const spot = drill.leads.aggregate([
    {$sample: {size: spotCount}},
    {$project: {_id: 1, business_name: 1}}
  ]).toArray().map((lead) => ({
    collection: "leads",
    sample_id: String(lead._id),
    match_status: String(lead.business_name ?? "").trim().length > 0 ? "ok" : "mismatch"
  }));
  const criteria = {
    leads_count_at_least_1: leadsCount >= 1,
    latest_message_timestamp_within_48h: latestWithin48h,
    approvals_count_at_least_1: approvalsCount >= 1
  };
  const required = String(process.env.RESTORE_MUST_PASS).split(",").map((v) => v.trim()).filter(Boolean);
  const passed = required.length > 0 && required.every((name) => criteria[name] === true) && spot.length > 0 && spot.every((item) => item.match_status === "ok");
  print(JSON.stringify({
    passed,
    leads_count: leadsCount,
    messages_count: messagesCount,
    conversations_count: conversationsCount,
    approvals_count: approvalsCount,
    // NOT `latestTs?.toISOString() ?? null`. mongosh runs --eval through its
    // async-rewriter, which transpiles an optional-CALL (`a?.b()`) into a form
    // that drops the `this` binding, so the method runs with an undefined
    // receiver and throws "Method Date.prototype.toISOString called on
    // incompatible receiver undefined" — aborting the drill at [5/6] every
    // single run. The plain guard below is equivalent and rewriter-safe.
    // The getTime() call above never hit this: it is a plain call already
    // guarded by a latestTs !== null test.
    // NOTE: this whole eval is a single-quoted shell string — no apostrophes.
    latest_message_timestamp: latestTs === null ? null : latestTs.toISOString(),
    latest_message_within_48h: latestWithin48h,
    criteria,
    spot_check_results: spot
  }));
')"
[ -n "${VALIDATION_JSON}" ] || fail "Mongo validation returned no evidence"

echo "[6/6] Apply cleanup policy"
CLEANED_UP=false
if [ "${RESTORE_CLEANUP_DRILL_DB}" = "true" ]; then
  if ! mongosh "${MONGODB_URI}" --quiet --eval 'const result=db.getSiblingDB(process.env.RESTORE_TEMP_DB).dropDatabase(); if (!result.ok) quit(1);' >/dev/null; then
    echo "VALIDATION: {\"passed\":false,\"error\":\"drill database cleanup failed\",\"restored_to_db\":\"${TEMP_DB}\",\"drill_db_cleaned_up\":false}"
    exit 1
  fi
  CLEANED_UP=true
fi

FINAL_VALIDATION="$(node - "${VALIDATION_JSON}" "${SOURCE}" "${TEMP_DB}" "${CLEANED_UP}" "${INTEGRITY_VERIFIED}" <<'NODE'
const [raw, source, restoredToDb, cleaned, integrity] = process.argv.slice(2);
const value = JSON.parse(raw);
value.source = source;
value.restored_to_db = restoredToDb;
value.drill_db_cleaned_up = cleaned === 'true';
value.integrity_verified = integrity === 'true';
process.stdout.write(JSON.stringify(value));
NODE
)"

PASSED="$(node -e 'const x=JSON.parse(process.argv[1]); process.stdout.write(x.passed === true ? "true" : "false");' "${FINAL_VALIDATION}")"
if [ "${PASSED}" = "true" ]; then
  echo "✓ Restore drill passed for ${DATE_TO_TEST}"
  echo "VALIDATION: ${FINAL_VALIDATION}"
else
  echo "✗ Restore drill FAILED for ${DATE_TO_TEST}" >&2
  echo "VALIDATION: ${FINAL_VALIDATION}"
  exit 1
fi
