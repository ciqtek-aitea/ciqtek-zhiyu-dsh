#!/usr/bin/env bash
set -euo pipefail

# Clean macOS launcher for DeepSeek Harness (Item #332):
# Clears stale/sandbox TEMP/TMP/TMPDIR (e.g. /tmp/oacp-*) and resolves macOS DARWIN_USER_TEMP_DIR
# so DSH and child `recruit-*` CLIs never inherit an expired ephemeral temp directory.
#
# Usage:
#   bash scripts/launch-dsh-clean.sh [--dry-run] [--app "DeepSeek Harness"]

DRY_RUN=0
FORCE_LAUNCH=0
APP_NAME="DeepSeek Harness"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force)
      FORCE_LAUNCH=1
      shift
      ;;
    --app)
      APP_NAME="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: scripts/launch-dsh-clean.sh [--dry-run] [--force] [--app \"DeepSeek Harness\"]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

unset TEMP TMP
DARWIN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
if [[ -n "$DARWIN_TMP" && -d "$DARWIN_TMP" && -w "$DARWIN_TMP" ]]; then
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

# Item #558 P0-1 / P1-1 read-only preflight:
# 1. Warn on competing non-desktop DSH profiles (e.g. dsbot-trial) sharing ~/.dsh session/schedule locks.
# 2. Prevent accidental duplicate desktop host launches unless --force is passed.
COMPETING_PROFILES="$(ps -axo pid=,command= 2>/dev/null | grep -E 'dsh-desktop-host|ds-bot' | grep -E -- '--profile[= ]+(dsbot-trial|trial)' | grep -v grep || true)"
if [[ -n "$COMPETING_PROFILES" ]]; then
  echo "[launch-dsh-clean] WARNING: competing non-desktop DSH profile detected (may hold ~/.dsh session/schedule write handles; do NOT blind-kill without verifying idle):" >&2
  echo "$COMPETING_PROFILES" >&2
fi

EXISTING_DESKTOP="$(ps -axo pid=,command= 2>/dev/null | grep -E 'dsh-desktop-host.*--profile[= ]+desktop' | grep -v grep || true)"
if [[ -n "$EXISTING_DESKTOP" && "$DRY_RUN" -eq 0 && "$FORCE_LAUNCH" -eq 0 ]]; then
  echo "[launch-dsh-clean] ERROR: desktop dsh-desktop-host is already running; refusing duplicate launch (pass --force to override):" >&2
  echo "$EXISTING_DESKTOP" >&2
  exit 2
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[launch-dsh-clean] DRY_RUN TMPDIR=$TMPDIR (TEMP/TMP cleared)"
  echo "[launch-dsh-clean] Would run: env -u TEMP -u TMP TMPDIR=\"$TMPDIR\" open -a \"$APP_NAME\""
  exit 0
fi

env -u TEMP -u TMP TMPDIR="$TMPDIR" open -a "$APP_NAME"
