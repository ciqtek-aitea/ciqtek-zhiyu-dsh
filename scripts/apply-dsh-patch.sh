#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PATCH_FILE="${REPO_ROOT}/patches/dsh-desktop-recruiting-bridge.patch"
UPSTREAM_REF="${REPO_ROOT}/patches/UPSTREAM_REF.json"
DEFAULT_TARGET="${REPO_ROOT}/upstream/deepseek-harness"
TARGET_DIR="${1:-${DSH_UPSTREAM_DIR:-${DEFAULT_TARGET}}}"

if [[ ! -f "${PATCH_FILE}" ]]; then
  echo "[apply-dsh-patch] ERROR: patch file not found: ${PATCH_FILE}" >&2
  exit 1
fi

if [[ ! -d "${TARGET_DIR}/.git" ]]; then
  echo "[apply-dsh-patch] ERROR: target is not a git repository: ${TARGET_DIR}" >&2
  echo "[apply-dsh-patch] Hint: clone https://github.com/deepseek-ai/deepseek-harness.git first." >&2
  exit 1
fi

CURRENT_SHA="$(git -C "${TARGET_DIR}" rev-parse HEAD)"
if [[ -f "${UPSTREAM_REF}" ]]; then
  EXPECTED_SHA="$(sed -n 's/.*"commitSha"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${UPSTREAM_REF}" | head -n 1)"
  if [[ -n "${EXPECTED_SHA}" && "${CURRENT_SHA}" != "${EXPECTED_SHA}" ]]; then
    echo "[apply-dsh-patch] WARN: target HEAD (${CURRENT_SHA}) differs from locked UPSTREAM_REF (${EXPECTED_SHA})." >&2
  fi
fi

# Idempotency check: if reverse apply succeeds cleanly, patch is already applied.
if git -C "${TARGET_DIR}" apply --reverse --check "${PATCH_FILE}" >/dev/null 2>&1; then
  echo "[apply-dsh-patch] OK: patch already applied cleanly in ${TARGET_DIR} (HEAD ${CURRENT_SHA})."
  exit 0
fi

# Forward dry-run check before mutating working tree.
if ! git -C "${TARGET_DIR}" apply --check "${PATCH_FILE}"; then
  echo "[apply-dsh-patch] ERROR: patch does not apply cleanly to ${TARGET_DIR} (HEAD ${CURRENT_SHA})." >&2
  exit 1
fi

git -C "${TARGET_DIR}" apply "${PATCH_FILE}"
echo "[apply-dsh-patch] OK: applied patches/dsh-desktop-recruiting-bridge.patch to ${TARGET_DIR} (HEAD ${CURRENT_SHA})."
git -C "${TARGET_DIR}" status --short
