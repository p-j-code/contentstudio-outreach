# Stage 1: build
#
# Base is pinned to the bookworm variant deliberately: the runtime stage adds
# MongoDB's apt repo by Debian codename, so a silent `node:22-slim` bump to a
# newer Debian would point that repo at a suite MongoDB has not published yet.
# Node major stays 22 to match .node-version.
FROM node:22-bookworm-slim AS builder
WORKDIR /app

# mongodb-memory-server (devDependency) downloads a ~100 MB mongod binary in its
# postinstall. It is only ever used by the test suite — never inside the image.
ENV MONGOMS_DISABLE_POSTINSTALL=1

COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

# Stage 2: runtime
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Debian, not alpine, is a requirement of the backup subsystem — not a preference:
#   - MongoDB publishes no musl build of mongosh or the Database Tools, and
#     scripts/restore-drill.sh require_command's both (mongorestore + mongosh).
#   - The scripts rely on GNU behaviour busybox does not implement: `du -sb`,
#     `stat -c%s`, `date -d yesterday`, `cp -al`.
# Alpine would satisfy neither, and the failure is silent-then-fatal: a failed
# drill twice in a row sets forced_shadow (src/jobs/workers/backup.ts), which
# blocks ALL outbound dispatch via the halt gate in engagement/whitelist-guard.ts.

# Pinned so the image is reproducible; both URLs below were checked against
# MongoDB's release metadata (downloads.mongodb.org/tools/db/full.json).
ARG MONGO_TOOLS_VERSION=100.14.0

# Backup/restore toolchain. Every binary here is require_command'd by
# scripts/backup-nightly.sh or scripts/restore-drill.sh:
#   ca-certificates : rclone validates R2 TLS against the system store (node
#                     bundles its own CA set, so the base image does not need it)
#   wget            : the docker-compose.yml healthcheck (`wget -q --spider`)
#   gnupg           : gpg --encrypt (nightly) and gpg --decrypt (drill — the
#                     latter needs gpg-agent, which the gnupg metapackage pulls)
#   rclone          : verified offsite copyto / lsf / size against Cloudflare R2
#   redis-tools     : redis-cli BGSAVE + INFO persistence
# node:22-bookworm-slim installs ca-certificates/wget/gnupg to fetch node and then
# purges them, so none of these survive into the base image — they must be
# reinstalled here.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      wget \
      gnupg \
      rclone \
      redis-tools; \
# mongosh comes from MongoDB's own apt repo — Debian dropped every mongodb
# package after the SSPL relicense, so bookworm main has no mongosh at all.
# (Comments inside this RUN sit at column 0: that is the form Docker documents
# as stripped from a line continuation.)
    install -d /usr/share/keyrings; \
# Downloaded to a file rather than piped into gpg: /bin/sh here is dash, where
# `set -e` ignores a failed left side of a pipe, so a 404 would dearmor empty
# input into a valid-looking empty keyring.
    wget -qO /tmp/mongodb-server-8.0.asc https://pgp.mongodb.com/server-8.0.asc; \
    gpg --dearmor -o /usr/share/keyrings/mongodb-server-8.0.gpg /tmp/mongodb-server-8.0.asc; \
    rm -f /tmp/mongodb-server-8.0.asc; \
    echo "deb [signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg] https://repo.mongodb.org/apt/debian bookworm/mongodb-org/8.0 main" \
      > /etc/apt/sources.list.d/mongodb-org-8.0.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends mongodb-mongosh; \
# mongodump/mongorestore are NOT in that repo's package index (it carries the
# mongodb-org-tools metapackage, whose mongodb-database-tools dependency lives
# elsewhere), so the Database Tools are fetched as a standalone .deb. MongoDB
# builds a debian12 package for x86_64 only; on arm64 the newest matching build
# is the ubuntu2204 one, which shares bookworm's glibc/OpenSSL 3 ABI. Any other
# architecture fails the build here rather than shipping an image whose restore
# drill can never pass.
    dpkgArch="$(dpkg --print-architecture)"; \
    case "${dpkgArch}" in \
      amd64) toolsDeb="mongodb-database-tools-debian12-x86_64-${MONGO_TOOLS_VERSION}.deb" ;; \
      arm64) toolsDeb="mongodb-database-tools-ubuntu2204-arm64-${MONGO_TOOLS_VERSION}.deb" ;; \
      *) echo "MongoDB publishes no Database Tools build for ${dpkgArch}" >&2; exit 1 ;; \
    esac; \
    wget -q "https://fastdl.mongodb.org/tools/db/${toolsDeb}"; \
    apt-get install -y --no-install-recommends "./${toolsDeb}"; \
    rm -f "${toolsDeb}"; \
    rm -rf /var/lib/apt/lists/*; \
# Fail the BUILD on a missing binary. The whole point of this layer is that a gap
# must never surface as a 3am backup failure that silently halts all sending.
    mongodump --version > /dev/null; \
    mongorestore --version > /dev/null; \
    mongosh --version > /dev/null; \
    rclone --version > /dev/null; \
    redis-cli --version > /dev/null; \
    gpg --version > /dev/null

# Install production deps only
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy built artifacts
COPY --from=builder /app/dist ./dist
COPY config ./config

# The backup worker resolves SCRIPTS_DIR relative to dist/jobs/workers/backup.js
# (../../../scripts → /app/scripts) and runs `bash <path>`. It must be
# in the runtime stage, or the backup worker cannot find the scripts.
COPY scripts ./scripts

# Ops console client assets (ES modules + vendored preact/htm), resolved by
# dist/ops/page.js as ../../public/ops. They are
# not built into dist/, so they are copied here.
COPY public ./public

# Create runtime dirs (will be overridden by volume mounts)
RUN mkdir -p /app/data /app/logs

# Non-root user. Debian's adduser rejects busybox's -S/-G flags, so this uses
# groupadd/useradd — but the uid:gid stays 1001:1001, because bind-mounted host
# directories are already owned by it. The home directory is not decorative: gpg
# puts its keyring and agent socket under $HOME, and backup encryption fails
# without a writable one. Docker does not reliably derive HOME from /etc/passwd,
# hence the explicit ENV below.
RUN groupadd -g 1001 agent && \
    useradd -u 1001 -g agent -m -d /home/agent -s /usr/sbin/nologin agent && \
    chmod 0755 /app/scripts/*.sh && \
    chown -R agent:agent /app /home/agent
ENV HOME=/home/agent
USER agent

EXPOSE 4500
CMD ["node", "dist/index.js"]
