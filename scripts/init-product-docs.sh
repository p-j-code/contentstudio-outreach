#!/usr/bin/env bash
# ============================================================
# Initial clone of product-docs alongside the agent.
# Run once on a fresh install. Subsequent updates happen automatically
# via the docs-sync worker.
# ============================================================

set -euo pipefail

REPO_URL="${PRODUCT_DOCS_GIT_URL:-}"
TOKEN="${PRODUCT_DOCS_GIT_TOKEN:-}"
BRANCH="${PRODUCT_DOCS_BRANCH:-main}"
TARGET_DIR="$(dirname "$(realpath "$0")")/../product-docs"

if [ -z "${REPO_URL}" ]; then
  echo "✗ PRODUCT_DOCS_GIT_URL not set in .env"
  exit 1
fi

if [ -d "${TARGET_DIR}/.git" ]; then
  echo "✓ product-docs already cloned at ${TARGET_DIR}"
  echo "  To force re-init, delete the directory first: rm -rf ${TARGET_DIR}"
  exit 0
fi

# Build URL with token for private repos
if [ -n "${TOKEN}" ]; then
  # GitHub HTTPS with token
  CLONE_URL=$(echo "${REPO_URL}" | sed -E "s|https://([^/]+)/|https://x-access-token:${TOKEN}@\1/|")
else
  CLONE_URL="${REPO_URL}"
fi

echo "Cloning ${REPO_URL} (branch: ${BRANCH}) to ${TARGET_DIR}..."
git clone --depth 1 --branch "${BRANCH}" "${CLONE_URL}" "${TARGET_DIR}"

# Reset stored credentials from URL — we'll re-authenticate per-pull instead
cd "${TARGET_DIR}"
git remote set-url origin "${REPO_URL}"

echo "✓ product-docs cloned successfully"
echo ""
echo "Next steps:"
echo "  1. Verify file count: find ${TARGET_DIR} -name '*.md' | wc -l"
echo "  2. Start the agent — it will trigger initial embedding on startup if auto_pull_on_startup: true"
echo "  3. Telegram: /docs status"
