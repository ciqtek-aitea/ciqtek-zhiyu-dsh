#!/usr/bin/env bash
# Final step of build-hr-dmg.sh. Only seal the builder's private staging copy.
set -euo pipefail

STAGE_DIR="${1:?staging directory required}"
SOURCE_APP="${2:?source shell required}"
OUT_DMG="${3:?output DMG required}"
BUILD_ID="${4:?build id required}"
NODE_BIN="${5:?node binary required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME='DeepSeek Harness.app'
STAGED_APP="$STAGE_DIR/$APP_NAME"
export CSC_IDENTITY_AUTO_DISCOVERY=false
export LC_ALL=C

if [[ "${STAGE_DIR##*/}" != zhiyu-dmg-stage.* || -L "$STAGE_DIR" || -L "$STAGED_APP" ||
      ! -d "$STAGED_APP" || "$SOURCE_APP" -ef "$STAGED_APP" || -d "$OUT_DMG" ]]; then
  echo '[build-hr-dmg] Refusing unsafe staging or output path' >&2
  exit 1
fi

# This builder handles local ad-hoc shells only. Never replace a distribution identity.
signature_settings() {
  local details
  details="$(/usr/bin/codesign -dvvv "$1" 2>&1)"
  if [[ "$details" != *'Signature=adhoc'* || "$details" != *'Identifier=com.deepseek.harness'* ||
        "$details" != *'(adhoc,runtime)'* ]]; then
    echo '[build-hr-dmg] Expected a hardened ad-hoc Harness shell' >&2
    return 1
  fi
  printf '%s\n' "$details" | grep -E '^(Identifier|Signature|TeamIdentifier|Runtime Version)='
  /usr/bin/codesign -d --entitlements - "$1" 2>/dev/null
}

mkdir -p "$(dirname "$OUT_DMG")"
WORK="$(mktemp -d "$(dirname "$OUT_DMG")/.zhiyu-image.XXXXXX")"
IMAGE="$WORK/build.dmg"
MOUNT="$WORK/mount"
mounted=0
cleanup_image() {
  if [[ "$mounted" == 1 ]]; then
    /usr/bin/hdiutil detach "$MOUNT" || return 1
  fi
  # No recursive removal of a mount point, even if attachment was interrupted.
  if [[ -d "$MOUNT" ]]; then rmdir "$MOUNT" || return 1; fi
  if [[ -f "$IMAGE" ]]; then rm "$IMAGE"; fi
  rmdir "$WORK"
}
trap cleanup_image EXIT
mkdir "$MOUNT"

# The staging copy must still contain the verified shell, not a different executable.
for file in 'Info.plist' 'Resources/app.asar' '_CodeSignature/CodeResources' 'MacOS/DeepSeek Harness'; do
  cmp "$SOURCE_APP/Contents/$file" "$STAGED_APP/Contents/$file"
done
expected="$(signature_settings "$SOURCE_APP")"
verify_assembled() {
  local app="$1"
  local suite="$app/Contents/Resources/bundled-recruiting-suite"
  "$NODE_BIN" "$SCRIPT_DIR/verify-hr-shell.mjs" "$app"
  local observed
  observed="$(signature_settings "$app")"
  if [[ "$observed" != "$expected" ]]; then
    echo '[build-hr-dmg] Signing properties or entitlements changed' >&2
    return 1
  fi
  cmp "$SCRIPT_DIR/bootstrap-hr-desktop.mjs" "$suite/bootstrap-hr-desktop.mjs"
  "$NODE_BIN" "$suite/bootstrap-hr-desktop.mjs" --bundle-dir "$suite" --verify-package
  "$NODE_BIN" -e 'const m = require(process.argv[1]); if (m.buildId !== process.argv[2]) throw Error("Unexpected suite buildId")' "$suite/suite-manifest.json" "$BUILD_ID"
}

# Every resource is in place now. Preserve the existing runtime policy and nested
# signatures, and regenerate only the outer resource seal without certificate lookup.
/usr/bin/codesign --force --sign - --timestamp=none \
  --preserve-metadata=identifier,entitlements,flags,runtime,requirements "$STAGED_APP"
verify_assembled "$STAGED_APP"

/usr/bin/hdiutil create -volname "知遇AI招聘-macOS-arm64" -srcfolder "$STAGE_DIR" -format UDZO "$IMAGE"
/usr/bin/hdiutil verify "$IMAGE"
/usr/bin/hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$MOUNT" "$IMAGE"
mounted=1
verify_assembled "$MOUNT/$APP_NAME"
for file in '_CodeSignature/CodeResources' 'MacOS/DeepSeek Harness'; do
  cmp "$STAGED_APP/Contents/$file" "$MOUNT/$APP_NAME/Contents/$file"
done
/usr/bin/hdiutil detach "$MOUNT"
mounted=0

# Rename on the destination volume only after the exact image passed both checks.
mv -f "$IMAGE" "$OUT_DMG"
