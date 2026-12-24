#!/usr/bin/env bash
set -euo pipefail

# Clean macOS launcher for DeepSeek Harness (Item #332):
# Clears stale/sandbox TEMP/TMP/TMPDIR (e.g. /tmp/oacp-*) and resolves macOS DARWIN_USER_TEMP_DIR
# so DSH and child `recruit-*` CLIs never inherit an expired ephemeral temp directory.
#
# Usage:
#   bash scripts/launch-dsh-clean.sh [--dry-run] [--app "DeepSeek Harness"]

DRY_RUN=0
PREPARE_ONLY=0
VERIFY_ONLY=0
SKIP_VERIFY=0
APP_NAME="DeepSeek Harness"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prepare-recruiting-only)
      PREPARE_ONLY=1
      shift
      ;;
    --verify-only)
      VERIFY_ONLY=1
      shift
      ;;
    --no-verify)
      SKIP_VERIFY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force)
      # Kept for compatibility. Never override a competing writer.
      shift
      ;;
    --app)
      APP_NAME="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: scripts/launch-dsh-clean.sh [--dry-run] [--prepare-recruiting-only] [--verify-only] [--no-verify] [--force] [--app \"DeepSeek Harness\"]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

verify_host_tmpdir() {
  local wait_secs="${1:-20}"
  local host_pid=""
  local i=0
  while true; do
    host_pid="$(pgrep -f 'dsh-desktop-host/lib/index\.js' 2>/dev/null | head -n 1 || true)"
    if [[ -n "$host_pid" || "$i" -ge "$wait_secs" ]]; then
      break
    fi
    sleep 1
    i=$((i + 1))
  done
  if [[ -z "$host_pid" ]]; then
    echo "[launch-dsh-clean] ERROR: dsh-desktop-host not found after ${wait_secs}s; cannot verify TMPDIR." >&2
    return 1
  fi
  local env_dump
  env_dump="$(ps eww -p "$host_pid" 2>/dev/null | tr ' ' '\n' | grep -E '^(TMPDIR|TEMP|TMP)=' || true)"
  if printf '%s\n' "$env_dump" | grep -Eq '/tmp/oacp-'; then
    echo "[launch-dsh-clean] ERROR: dsh-desktop-host (pid=$host_pid) inherited ephemeral /tmp/oacp-* temp env:" >&2
    printf '%s\n' "$env_dump" >&2
    return 1
  fi
  local host_tmpdir
  host_tmpdir="$(printf '%s\n' "$env_dump" | awk -F= '$1=="TMPDIR"{print $2; exit}')"
  if [[ -z "$host_tmpdir" || ! -d "$host_tmpdir" || ! -w "$host_tmpdir" ]]; then
    echo "[launch-dsh-clean] ERROR: dsh-desktop-host (pid=$host_pid) has missing/unwritable TMPDIR='${host_tmpdir}'." >&2
    return 1
  fi
  echo "[launch-dsh-clean] VERIFIED dsh-desktop-host pid=$host_pid TMPDIR=$host_tmpdir"
  return 0
}

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
  verify_host_tmpdir 0
  exit $?
fi

unset TEMP TMP
DARWIN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
if [[ -n "$DARWIN_TMP" && "$DARWIN_TMP" != */tmp/oacp-* && -d "$DARWIN_TMP" && -w "$DARWIN_TMP" ]]; then
  CLEAN_TMPDIR="$DARWIN_TMP"
elif [[ -n "${TMPDIR:-}" && "${TMPDIR}" != */tmp/oacp-* && -d "${TMPDIR}" && -w "${TMPDIR}" ]]; then
  CLEAN_TMPDIR="$TMPDIR"
else
  WORKBENCH_TMP="$HOME/.local/share/zhiyu-workbench/.workbench/tmp"
  mkdir -p "$WORKBENCH_TMP"
  chmod 700 "$WORKBENCH_TMP" 2>/dev/null || true
  if [[ -d "$WORKBENCH_TMP" && -w "$WORKBENCH_TMP" ]]; then
    CLEAN_TMPDIR="$WORKBENCH_TMP"
  else
    CLEAN_TMPDIR="/tmp"
  fi
fi

export TMPDIR="$CLEAN_TMPDIR"

# Never open another writer against the same desktop/trial storage.
if ! PROCESS_LIST="$(ps -axo pid=,command= 2>/dev/null)"; then
  echo "[launch-dsh-clean] Cannot confirm DSH storage ownership" >&2
  exit 2
fi
if printf '%s\n' "$PROCESS_LIST" | grep -E 'dsh-desktop-host(/lib/index\.js)?([[:space:]]|$)|ds-bot[[:space:]].*--profile' >/dev/null; then
  echo "[launch-dsh-clean] DSH_PROFILE_CONTENTION_DETECTED: close the competing instance normally after checking active tasks." >&2
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[launch-dsh-clean] DRY_RUN TMPDIR=$TMPDIR (TEMP/TMP cleared; would run: env -u TEMP -u TMP -u DARWIN_USER_TEMP_DIR TMPDIR=\"$TMPDIR\" open -a \"$APP_NAME\") launch blocked"
    exit 0
  fi
  exit 2
fi

# Existing desktops can run the same offline checks before a coordinated shell update.
# This mode deliberately performs no installation and never opens the old app afterwards.
if [[ "$PREPARE_ONLY" -eq 1 ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[launch-dsh-clean] DRY_RUN offline checks and schedule binding only"
    exit 0
  fi
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  NODE_BIN="${DSH_RECRUITING_NODE_BIN:-/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node}"
  exec "$NODE_BIN" "$SCRIPT_DIR/bootstrap-hr-desktop.mjs" --prepare-only --bundle-dir "$SCRIPT_DIR"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[launch-dsh-clean] DRY_RUN TMPDIR=$TMPDIR (TEMP/TMP cleared)"
  echo "[launch-dsh-clean] Would run: env -u TEMP -u TMP TMPDIR=\"$TMPDIR\" open -a \"$APP_NAME\""
  exit 0
fi

env -u TEMP -u TMP -u DARWIN_USER_TEMP_DIR TMPDIR="$TMPDIR" open -a "$APP_NAME"
if [[ "$SKIP_VERIFY" -eq 0 ]]; then
  verify_host_tmpdir 20
fi
