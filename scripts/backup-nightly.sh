#!/usr/bin/env bash
# Nightly Mongo + Redis + config backup. A zero exit status means every required
# artifact exists, checksums verified, encryption completed when required, and
# every expected offsite object was observed after upload.

set -euo pipefail

fail() {
  echo "BACKUP ERROR: $*" >&2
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

require_uint() {
  case "$2" in
    ''|*[!0-9]*) fail "$1 must be a non-negative integer" ;;
  esac
}

require_value MONGODB_URI
require_value MONGODB_DB_NAME
require_value REDIS_URL

BACKUP_REQUIRE_ENCRYPTION="${BACKUP_REQUIRE_ENCRYPTION:-true}"
BACKUP_REQUIRE_OFFSITE="${BACKUP_REQUIRE_OFFSITE:-true}"
require_bool BACKUP_REQUIRE_ENCRYPTION "${BACKUP_REQUIRE_ENCRYPTION}"
require_bool BACKUP_REQUIRE_OFFSITE "${BACKUP_REQUIRE_OFFSITE}"

if [ "${BACKUP_REQUIRE_ENCRYPTION}" = "true" ]; then
  require_value BACKUP_GPG_RECIPIENT
fi
if [ "${BACKUP_REQUIRE_OFFSITE}" = "true" ]; then
  require_value RCLONE_REMOTE_NAME
  require_value RCLONE_R2_BUCKET
fi

for tool in mongodump redis-cli tar sha256sum stat find node; do
  require_command "${tool}"
done
[ "${BACKUP_REQUIRE_ENCRYPTION}" = "false" ] || require_command gpg
[ "${BACKUP_REQUIRE_OFFSITE}" = "false" ] || require_command rclone

DATE="$(date +%Y-%m-%d)"
WEEK_NUM="$(date +%Y-%V)"
MONTH="$(date +%Y-%m)"
DAY_OF_WEEK="$(date +%u)"

ROOT="${BACKUP_LOCAL_ROOT:-/srv/contentstudio/backups}"
[ -n "${ROOT}" ] || fail "BACKUP_LOCAL_ROOT resolved to an empty path"
DAILY="${ROOT}/daily/${DATE}"
WEEKLY="${ROOT}/weekly/${WEEK_NUM}"
MONTHLY="${ROOT}/monthly/${MONTH}"

RETENTION_DAILY="${RETENTION_DAILY:-7}"
RETENTION_WEEKLY="${RETENTION_WEEKLY:-4}"
RETENTION_MONTHLY="${RETENTION_MONTHLY:-12}"
require_uint RETENTION_DAILY "${RETENTION_DAILY}"
require_uint RETENTION_WEEKLY "${RETENTION_WEEKLY}"
require_uint RETENTION_MONTHLY "${RETENTION_MONTHLY}"

mkdir -p "${DAILY}" "${WEEKLY}" "${MONTHLY}" "${ROOT}/manifests"

echo "[1/7] Mongo dump → ${DAILY}/mongo/"
mongodump --uri="${MONGODB_URI}" --gzip --out="${DAILY}/mongo" --quiet
MONGO_FILE_COUNT="$(find "${DAILY}/mongo" -type f -size +0c -print | wc -l | tr -d ' ')"
[ "${MONGO_FILE_COUNT}" -gt 0 ] || fail "mongodump produced no non-empty files"
MONGO_SIZE="$(du -sb "${DAILY}/mongo" | cut -f1)"
[ "${MONGO_SIZE}" -gt 0 ] || fail "Mongo artifact size is zero"

echo "[2/7] Redis BGSAVE → ${DAILY}/redis.rdb"
BGSAVE_RESPONSE="$(redis-cli -u "${REDIS_URL}" BGSAVE)"
case "${BGSAVE_RESPONSE}" in
  *"Background saving started"*|*"Background saving scheduled"*) ;;
  *) fail "Redis rejected BGSAVE: ${BGSAVE_RESPONSE}" ;;
esac
BGSAVE_COMPLETE=false
for _attempt in {1..60}; do
  sleep 2
  PERSISTENCE_INFO="$(redis-cli -u "${REDIS_URL}" INFO persistence | tr -d '\r')"
  if grep -q '^rdb_bgsave_in_progress:0$' <<<"${PERSISTENCE_INFO}" && \
     grep -q '^rdb_last_bgsave_status:ok$' <<<"${PERSISTENCE_INFO}"; then
    BGSAVE_COMPLETE=true
    break
  fi
done
[ "${BGSAVE_COMPLETE}" = "true" ] || fail "Redis BGSAVE did not complete within 120 seconds"
REDIS_DUMP_PATH="${REDIS_DUMP_DIR:-/srv/contentstudio/redis}/dump.rdb"
[ -s "${REDIS_DUMP_PATH}" ] || fail "Redis dump is absent or empty at ${REDIS_DUMP_PATH}"
cp "${REDIS_DUMP_PATH}" "${DAILY}/redis.rdb"
REDIS_SIZE="$(stat -c%s "${DAILY}/redis.rdb")"
[ "${REDIS_SIZE}" -gt 0 ] || fail "copied Redis artifact size is zero"

echo "[3/7] Config tarball"
CONFIG_DIR="${CONFIG_DIR_PATH:-/app/config}"
[ -d "${CONFIG_DIR}" ] || fail "config directory is absent: ${CONFIG_DIR}"
tar -czf "${DAILY}/config.tar.gz" -C "$(dirname "${CONFIG_DIR}")" "$(basename "${CONFIG_DIR}")"
[ -s "${DAILY}/config.tar.gz" ] || fail "config tarball is absent or empty"
CONFIG_SIZE="$(stat -c%s "${DAILY}/config.tar.gz")"

echo "[4/7] Checksums"
(
  cd "${DAILY}"
  {
    sha256sum config.tar.gz redis.rdb
    find mongo -type f -exec sha256sum {} +
  } > checksums.sha256
  [ -s checksums.sha256 ] || exit 1
  sha256sum -c checksums.sha256 >/dev/null
)
CHECKSUM_SIZE="$(stat -c%s "${DAILY}/checksums.sha256")"
[ "${CHECKSUM_SIZE}" -gt 0 ] || fail "checksum manifest is empty"

# One portable Mongo archive gives upload/restore a fixed object name while the
# checksums continue to prove every file in the extracted dump.
tar -czf "${DAILY}/mongo.tar.gz" -C "${DAILY}" mongo
[ -s "${DAILY}/mongo.tar.gz" ] || fail "Mongo archive is absent or empty"

ARTIFACT_MANIFEST="${DAILY}/artifact-manifest.json"
node - "${ARTIFACT_MANIFEST}" "${DATE}" "${MONGO_SIZE}" "${REDIS_SIZE}" "${CONFIG_SIZE}" "${CHECKSUM_SIZE}" "${BACKUP_REQUIRE_ENCRYPTION}" <<'NODE'
const fs = require('node:fs');
const [path, date, mongoSize, redisSize, configSize, checksumSize, encrypted] = process.argv.slice(2);
const manifest = {
  date,
  encrypted: encrypted === 'true',
  artifacts: {
    mongo_dump_size_bytes: Number(mongoSize),
    redis_dump_size_bytes: Number(redisSize),
    config_tarball_size_bytes: Number(configSize),
    checksum_manifest_size_bytes: Number(checksumSize),
  },
  checksum_manifest: 'checksums.sha256',
};
fs.writeFileSync(path, `${JSON.stringify(manifest)}\n`, { encoding: 'utf8', mode: 0o600 });
NODE
[ -s "${ARTIFACT_MANIFEST}" ] || fail "artifact manifest is absent or empty"

EXPECTED_OBJECTS=()
if [ "${BACKUP_REQUIRE_ENCRYPTION}" = "true" ]; then
  echo "[5/7] GPG encrypt"
  for name in config.tar.gz redis.rdb mongo.tar.gz; do
    gpg --batch --yes --trust-model always --encrypt \
      --recipient "${BACKUP_GPG_RECIPIENT}" \
      --output "${DAILY}/${name}.gpg" "${DAILY}/${name}"
    [ -s "${DAILY}/${name}.gpg" ] || fail "encrypted artifact ${name}.gpg is absent or empty"
  done
  EXPECTED_OBJECTS=(config.tar.gz.gpg redis.rdb.gpg mongo.tar.gz.gpg checksums.sha256 artifact-manifest.json)
else
  echo "[5/7] Encryption explicitly disabled"
  EXPECTED_OBJECTS=(config.tar.gz redis.rdb mongo.tar.gz checksums.sha256 artifact-manifest.json)
fi

TOTAL_UPLOADED_BYTES=0
UPLOAD_VERIFIED=false
UPLOADED_OBJECTS=()
if [ "${BACKUP_REQUIRE_OFFSITE}" = "true" ]; then
  echo "[6/7] Verified rclone upload → ${RCLONE_REMOTE_NAME}:${RCLONE_R2_BUCKET}/${DATE}/"
  REMOTE_BASE="${RCLONE_REMOTE_NAME}:${RCLONE_R2_BUCKET}/${DATE}"
  for object in "${EXPECTED_OBJECTS[@]}"; do
    rclone copyto "${DAILY}/${object}" "${REMOTE_BASE}/${object}" --quiet
  done
  REMOTE_LIST="$(rclone lsf "${REMOTE_BASE}" --files-only)"
  for object in "${EXPECTED_OBJECTS[@]}"; do
    grep -Fxq "${object}" <<<"${REMOTE_LIST}" || fail "uploaded object could not be verified: ${object}"
    UPLOADED_OBJECTS+=("${object}")
  done
  SIZE_JSON="$(rclone size "${REMOTE_BASE}" --json)"
  TOTAL_UPLOADED_BYTES="$(node -e 'const x=JSON.parse(process.argv[1]); if(!Number.isFinite(x.bytes)) process.exit(1); process.stdout.write(String(x.bytes));' "${SIZE_JSON}")"
  [ "${TOTAL_UPLOADED_BYTES}" -gt 0 ] || fail "verified offsite prefix has zero bytes"
  UPLOAD_VERIFIED=true
else
  echo "[6/7] Offsite upload explicitly disabled"
fi

[ "${DAY_OF_WEEK}" = "7" ] && cp -al "${DAILY}/." "${WEEKLY}/"
[ "$(date +%d)" = "01" ] && cp -al "${DAILY}/." "${MONTHLY}/"

echo "[7/7] Cleanup"
find "${ROOT}/daily" -mindepth 1 -maxdepth 1 -type d -mtime "+${RETENTION_DAILY}" -exec rm -rf -- {} +
find "${ROOT}/weekly" -mindepth 1 -maxdepth 1 -type d -mtime "+$((RETENTION_WEEKLY * 7))" -exec rm -rf -- {} +
find "${ROOT}/monthly" -mindepth 1 -maxdepth 1 -type d -mtime "+$((RETENTION_MONTHLY * 30))" -exec rm -rf -- {} +

RUN_MANIFEST="${ROOT}/manifests/${DATE}.json"
node - "${RUN_MANIFEST}" "${DATE}" "${DAILY}" "${MONGO_SIZE}" "${REDIS_SIZE}" "${CONFIG_SIZE}" "${CHECKSUM_SIZE}" "${BACKUP_REQUIRE_ENCRYPTION}" "${BACKUP_REQUIRE_OFFSITE}" "${UPLOAD_VERIFIED}" "${RCLONE_R2_BUCKET:-}" "${TOTAL_UPLOADED_BYTES}" "${UPLOADED_OBJECTS[@]}" <<'NODE'
const fs = require('node:fs');
const [path, date, daily, mongoSize, redisSize, configSize, checksumSize, encrypted, offsiteRequired, verified, bucket, uploadedBytes, ...objects] = process.argv.slice(2);
const manifest = {
  date,
  artifacts: {
    mongo_dump_path: `${daily}/mongo`,
    mongo_dump_size_bytes: Number(mongoSize),
    redis_dump_path: `${daily}/redis.rdb`,
    redis_dump_size_bytes: Number(redisSize),
    config_tarball_path: `${daily}/config.tar.gz`,
    config_tarball_size_bytes: Number(configSize),
    checksum_manifest_path: `${daily}/checksums.sha256`,
    checksum_manifest_size_bytes: Number(checksumSize),
  },
  encrypted: encrypted === 'true',
  integrity_verified: true,
  offsite_upload: {
    provider: offsiteRequired === 'true' ? 'cloudflare_r2' : 'disabled',
    r2_bucket: bucket,
    r2_prefix: `${date}/`,
    uploaded_objects: objects,
    total_uploaded_bytes: Number(uploadedBytes),
    verified: verified === 'true',
  },
};
fs.writeFileSync(path, `${JSON.stringify(manifest)}\n`, { encoding: 'utf8', mode: 0o600 });
process.stdout.write(JSON.stringify(manifest));
NODE
echo
echo "✓ Nightly backup complete: ${DATE}"
echo "MANIFEST: $(tr -d '\n' < "${RUN_MANIFEST}")"
