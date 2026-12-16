#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Preserve explicit caller environment overrides before sourcing .secrets/mobile-release.env
_ENV_SSH_HOST="${RELEASE_SSH_HOST-}"
_ENV_SSH_KEY="${RELEASE_SSH_KEY-}"
_ENV_SSH_PORT="${RELEASE_SSH_PORT-}"
_ENV_REMOTE_DIR="${RELEASE_REMOTE_DIR-}"
_ENV_PUBLIC_BASE_URL="${RELEASE_PUBLIC_BASE_URL-}"
_ENV_EXISTING_JSON="${RELEASE_EXISTING_VERSION_JSON-}"

SECRET_ENV_FILE="${REPO_ROOT}/.secrets/mobile-release.env"
if [ -f "${SECRET_ENV_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${SECRET_ENV_FILE}"
fi

[ -n "${_ENV_SSH_HOST}" ] && RELEASE_SSH_HOST="${_ENV_SSH_HOST}"
[ -n "${_ENV_SSH_KEY}" ] && RELEASE_SSH_KEY="${_ENV_SSH_KEY}"
[ -n "${_ENV_SSH_PORT}" ] && RELEASE_SSH_PORT="${_ENV_SSH_PORT}"
[ -n "${_ENV_REMOTE_DIR}" ] && RELEASE_REMOTE_DIR="${_ENV_REMOTE_DIR}"
[ -n "${_ENV_PUBLIC_BASE_URL}" ] && RELEASE_PUBLIC_BASE_URL="${_ENV_PUBLIC_BASE_URL}"
[ -n "${_ENV_EXISTING_JSON}" ] && RELEASE_EXISTING_VERSION_JSON="${_ENV_EXISTING_JSON}"

RELEASE_SSH_HOST="${RELEASE_SSH_HOST:-}"
RELEASE_SSH_KEY="${RELEASE_SSH_KEY:-}"
RELEASE_SSH_PORT="${RELEASE_SSH_PORT:-22}"
RELEASE_REMOTE_DIR="${RELEASE_REMOTE_DIR:-/data/dshbots-gateway/state/releases}"
RELEASE_PUBLIC_BASE_URL="${RELEASE_PUBLIC_BASE_URL:-}"
RELEASE_EXISTING_VERSION_JSON="${RELEASE_EXISTING_VERSION_JSON:-}"

VERSION=""
BUILD=""
MIN_BUILD=""
CHANGELOG=""
CHANGELOG_FILE=""
ANDROID_APK=""
IOS_IPA=""
IOS_MODE=""
IOS_BUNDLE_ID=""
IOS_TITLE=""
TESTFLIGHT_URL=""
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/publish-mobile-release.sh [options]

Required:
  --version <x.y.z>            Release version string (e.g. 1.2.0)
  --build <n>                  Positive integer build number (e.g. 7)

Release targets (at least one required):
  --android-apk <path>         Path to signed Android .apk artifact
  --ios-ipa <path>             Path to signed iOS .ipa artifact
  --ios-mode <ota|testflight>  iOS install mode (default: ota when --ios-ipa is given,
                               testflight when --testflight-url is given without --ios-ipa)
  --testflight-url <url>       TestFlight https:// or itms-beta:// URL (required for testflight mode)

Optional metadata:
  --min-build <n>              Minimum supported build number (triggers force update below this)
  --changelog <text>           Release notes text
  --changelog-file <path>      Read release notes from UTF-8 text file
  --ios-bundle-id <id>         Override auto-extracted CFBundleIdentifier from .ipa
  --ios-title <title>          Override auto-extracted CFBundleDisplayName from .ipa
  --dry-run                    Validate, compute hashes, print merged version.json without SSH/upload
  -h, --help                   Show this help message

Configuration (via environment or gitignored .secrets/mobile-release.env):
  RELEASE_SSH_HOST             SSH target, e.g. deploy@your-gateway.example.com
  RELEASE_SSH_KEY              Optional SSH private key path
  RELEASE_SSH_PORT             Optional SSH port (default: 22)
  RELEASE_REMOTE_DIR           Remote releases dir (default: /data/dshbots-gateway/state/releases)
  RELEASE_PUBLIC_BASE_URL      Optional gateway public base URL for post-publish smoke checks
EOF
}

die() {
  echo "[publish-mobile-release] ERROR: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --build)
      [ $# -ge 2 ] || die "--build requires a value"
      BUILD="$2"
      shift 2
      ;;
    --min-build)
      [ $# -ge 2 ] || die "--min-build requires a value"
      MIN_BUILD="$2"
      shift 2
      ;;
    --changelog)
      [ $# -ge 2 ] || die "--changelog requires a value"
      CHANGELOG="$2"
      shift 2
      ;;
    --changelog-file)
      [ $# -ge 2 ] || die "--changelog-file requires a value"
      CHANGELOG_FILE="$2"
      shift 2
      ;;
    --android-apk)
      [ $# -ge 2 ] || die "--android-apk requires a value"
      ANDROID_APK="$2"
      shift 2
      ;;
    --ios-ipa)
      [ $# -ge 2 ] || die "--ios-ipa requires a value"
      IOS_IPA="$2"
      shift 2
      ;;
    --ios-mode)
      [ $# -ge 2 ] || die "--ios-mode requires a value"
      IOS_MODE="$2"
      shift 2
      ;;
    --ios-bundle-id)
      [ $# -ge 2 ] || die "--ios-bundle-id requires a value"
      IOS_BUNDLE_ID="$2"
      shift 2
      ;;
    --ios-title)
      [ $# -ge 2 ] || die "--ios-title requires a value"
      IOS_TITLE="$2"
      shift 2
      ;;
    --testflight-url)
      [ $# -ge 2 ] || die "--testflight-url requires a value"
      TESTFLIGHT_URL="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

[ -n "${VERSION}" ] || die "--version is required"
[[ "${BUILD}" =~ ^[1-9][0-9]*$ ]] || die "--build must be a positive integer"
if [ -n "${MIN_BUILD}" ]; then
  [[ "${MIN_BUILD}" =~ ^[0-9]+$ ]] || die "--min-build must be a non-negative integer"
fi

if [ -n "${CHANGELOG_FILE}" ]; then
  [ -f "${CHANGELOG_FILE}" ] || die "Changelog file not found: ${CHANGELOG_FILE}"
  CHANGELOG="$(cat "${CHANGELOG_FILE}")"
fi

if [ -z "${IOS_MODE}" ]; then
  if [ -n "${IOS_IPA}" ]; then
    IOS_MODE="ota"
  elif [ -n "${TESTFLIGHT_URL}" ]; then
    IOS_MODE="testflight"
  fi
fi

PUBLISH_ANDROID=0
PUBLISH_IOS=0
[ -n "${ANDROID_APK}" ] && PUBLISH_ANDROID=1
if [ -n "${IOS_IPA}" ] || [ "${IOS_MODE}" = "testflight" ]; then
  PUBLISH_IOS=1
fi

if [ "${PUBLISH_ANDROID}" -eq 0 ] && [ "${PUBLISH_IOS}" -eq 0 ]; then
  die "At least one target is required: --android-apk, --ios-ipa, or --ios-mode testflight --testflight-url <url>"
fi

if [ -n "${IOS_MODE}" ] && [ "${IOS_MODE}" != "ota" ] && [ "${IOS_MODE}" != "testflight" ]; then
  die "--ios-mode must be 'ota' or 'testflight'"
fi

if [ "${IOS_MODE}" = "testflight" ]; then
  [ -n "${TESTFLIGHT_URL}" ] || die "--testflight-url is required when --ios-mode testflight"
  if [[ ! "${TESTFLIGHT_URL}" =~ ^(https://|itms-beta://) ]]; then
    die "--testflight-url must start with https:// or itms-beta://"
  fi
fi

SAFE_APK_RE='^[A-Za-z0-9._-]{1,128}\.apk$'
SAFE_IPA_RE='^[A-Za-z0-9._-]{1,128}\.ipa$'

calc_sha256() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  else
    python3 -c 'import hashlib,sys; h=hashlib.sha256();
with open(sys.argv[1],"rb") as f:
    for c in iter(lambda: f.read(65536), b""): h.update(c)
print(h.hexdigest())' "${file}"
  fi
}

calc_size_bytes() {
  local file="$1"
  wc -c < "${file}" | tr -d '[:space:]'
}

extract_ipa_plist_meta() {
  local ipa_path="$1"
  local plist_entry=""
  if command -v unzip >/dev/null 2>&1 && command -v plutil >/dev/null 2>&1; then
    plist_entry="$(unzip -Z1 "${ipa_path}" 2>/dev/null | grep -E '^Payload/[^/]+\.app/Info\.plist$' | head -n 1 || true)"
    if [ -n "${plist_entry}" ]; then
      local json_meta
      json_meta="$(unzip -p "${ipa_path}" "${plist_entry}" | plutil -convert json -o - - 2>/dev/null || true)"
      if [ -n "${json_meta}" ]; then
        node -e '
          const data = JSON.parse(process.argv[1]);
          const bid = typeof data.CFBundleIdentifier === "string" ? data.CFBundleIdentifier.trim() : "";
          const name = (typeof data.CFBundleDisplayName === "string" && data.CFBundleDisplayName.trim())
            ? data.CFBundleDisplayName.trim()
            : (typeof data.CFBundleName === "string" ? data.CFBundleName.trim() : "");
          process.stdout.write(bid + "\t" + name + "\n");
        ' "${json_meta}"
        return 0
      fi
    fi
  fi

  if command -v python3 >/dev/null 2>&1; then
    python3 - "${ipa_path}" <<'PY'
import plistlib, re, sys, zipfile
ipa = sys.argv[1]
with zipfile.ZipFile(ipa, 'r') as zf:
    matches = [n for n in zf.namelist() if re.match(r'^Payload/[^/]+\.app/Info\.plist$', n)]
    if not matches:
        sys.exit(0)
    data = plistlib.loads(zf.read(matches[0]))
    bid = str(data.get('CFBundleIdentifier') or '').strip()
    name = str(data.get('CFBundleDisplayName') or data.get('CFBundleName') or '').strip()
    sys.stdout.write(f"{bid}\t{name}\n")
PY
    return 0
  fi
}

ANDROID_FILENAME=""
ANDROID_SHA256=""
ANDROID_SIZE=0
if [ "${PUBLISH_ANDROID}" -eq 1 ]; then
  [ -f "${ANDROID_APK}" ] || die "Android APK not found: ${ANDROID_APK}"
  ANDROID_FILENAME="$(basename "${ANDROID_APK}")"
  [[ "${ANDROID_FILENAME}" =~ ${SAFE_APK_RE} ]] || die "Unsafe Android APK filename '${ANDROID_FILENAME}' (must match ${SAFE_APK_RE})"
  ANDROID_SHA256="$(calc_sha256 "${ANDROID_APK}")"
  ANDROID_SIZE="$(calc_size_bytes "${ANDROID_APK}")"
  echo "[publish-mobile-release] Android APK: ${ANDROID_FILENAME} (${ANDROID_SIZE} bytes, sha256=${ANDROID_SHA256})"
fi

IOS_FILENAME=""
IOS_SHA256=""
IOS_SIZE=0
if [ -n "${IOS_IPA}" ]; then
  [ -f "${IOS_IPA}" ] || die "iOS IPA not found: ${IOS_IPA}"
  IOS_FILENAME="$(basename "${IOS_IPA}")"
  [[ "${IOS_FILENAME}" =~ ${SAFE_IPA_RE} ]] || die "Unsafe iOS IPA filename '${IOS_FILENAME}' (must match ${SAFE_IPA_RE})"
  IOS_SHA256="$(calc_sha256 "${IOS_IPA}")"
  IOS_SIZE="$(calc_size_bytes "${IOS_IPA}")"
  META_LINE="$(extract_ipa_plist_meta "${IOS_IPA}" || true)"
  AUTO_BUNDLE_ID="$(printf '%s' "${META_LINE}" | awk -F'\t' '{print $1}')"
  AUTO_TITLE="$(printf '%s' "${META_LINE}" | awk -F'\t' '{print $2}')"
  if [ -z "${IOS_BUNDLE_ID}" ] && [ -n "${AUTO_BUNDLE_ID}" ]; then
    IOS_BUNDLE_ID="${AUTO_BUNDLE_ID}"
  fi
  if [ -z "${IOS_TITLE}" ] && [ -n "${AUTO_TITLE}" ]; then
    IOS_TITLE="${AUTO_TITLE}"
  fi
  echo "[publish-mobile-release] iOS IPA: ${IOS_FILENAME} (${IOS_SIZE} bytes, sha256=${IOS_SHA256}, bundleId=${IOS_BUNDLE_ID:-<unset>}, title=${IOS_TITLE:-<default>})"
fi

if [ "${PUBLISH_IOS}" -eq 1 ] && [ "${IOS_MODE}" = "ota" ]; then
  [ -n "${IOS_IPA}" ] || die "--ios-ipa is required when --ios-mode ota"
  [ -n "${IOS_BUNDLE_ID}" ] || die "Could not extract CFBundleIdentifier from IPA; please pass --ios-bundle-id <id>"
fi

if [ "${DRY_RUN}" -eq 0 ] && [ -z "${RELEASE_SSH_HOST}" ]; then
  die "RELEASE_SSH_HOST is required (set in environment or .secrets/mobile-release.env, or pass --dry-run)"
fi

command -v node >/dev/null 2>&1 || die "node is required to merge version.json"

unset TEMP TMP
if [[ -z "${TMPDIR:-}" || "${TMPDIR}" == */tmp/oacp-* || ! -d "${TMPDIR}" || ! -w "${TMPDIR}" ]]; then
  DARWIN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
  if [[ -n "$DARWIN_TMP" && -d "$DARWIN_TMP" && -w "$DARWIN_TMP" ]]; then
    export TMPDIR="$DARWIN_TMP"
  else
    export TMPDIR="/tmp"
  fi
fi
TMP_DIR="$(mktemp -d "${TMPDIR%/}/zhiyu-mobile-release.XXXXXX")"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

SSH_OPTS=(-p "${RELEASE_SSH_PORT}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-P "${RELEASE_SSH_PORT}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
if [ -n "${RELEASE_SSH_KEY}" ]; then
  SSH_OPTS+=(-i "${RELEASE_SSH_KEY}")
  SCP_OPTS+=(-i "${RELEASE_SSH_KEY}")
fi

EXISTING_JSON_PATH="${TMP_DIR}/existing-version.json"
MERGED_JSON_PATH="${TMP_DIR}/version.json"

if [ "${DRY_RUN}" -eq 1 ]; then
  if [ -n "${RELEASE_EXISTING_VERSION_JSON}" ] && [ -f "${RELEASE_EXISTING_VERSION_JSON}" ]; then
    cp "${RELEASE_EXISTING_VERSION_JSON}" "${EXISTING_JSON_PATH}"
  else
    printf '{}\n' > "${EXISTING_JSON_PATH}"
  fi
else
  echo "[publish-mobile-release] Fetching existing remote version.json (if present)..."
  if ! ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "test -f $(printf '%q' "${RELEASE_REMOTE_DIR}/version.json") && cat $(printf '%q' "${RELEASE_REMOTE_DIR}/version.json") || printf '{}\n'" > "${EXISTING_JSON_PATH}"; then
    die "Failed to connect to ${RELEASE_SSH_HOST} to read remote version.json"
  fi
fi

PUBLISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"

MERGER_VERSION="${VERSION}" \
MERGER_BUILD="${BUILD}" \
MERGER_MIN_BUILD="${MIN_BUILD}" \
MERGER_CHANGELOG="${CHANGELOG}" \
MERGER_PUBLISHED_AT="${PUBLISHED_AT}" \
MERGER_PUBLISH_ANDROID="${PUBLISH_ANDROID}" \
MERGER_PUBLISH_IOS="${PUBLISH_IOS}" \
MERGER_ANDROID_FILENAME="${ANDROID_FILENAME}" \
MERGER_ANDROID_SHA256="${ANDROID_SHA256}" \
MERGER_ANDROID_SIZE="${ANDROID_SIZE}" \
MERGER_IOS_MODE="${IOS_MODE}" \
MERGER_IOS_FILENAME="${IOS_FILENAME}" \
MERGER_IOS_SHA256="${IOS_SHA256}" \
MERGER_IOS_SIZE="${IOS_SIZE}" \
MERGER_IOS_BUNDLE_ID="${IOS_BUNDLE_ID}" \
MERGER_IOS_TITLE="${IOS_TITLE}" \
MERGER_TESTFLIGHT_URL="${TESTFLIGHT_URL}" \
node - "${EXISTING_JSON_PATH}" "${MERGED_JSON_PATH}" <<'EOF_NODE'
const fs = require('node:fs');
const [existingPath, outPath] = process.argv.slice(2);
const env = process.env;

let manifest = {};
try {
  const raw = fs.readFileSync(existingPath, 'utf8').trim();
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      manifest = parsed;
    }
  }
} catch (err) {
  console.error('[publish-mobile-release] Warning: ignoring malformed existing version.json:', err.message);
}

const version = env.MERGER_VERSION || '';
const build = Number(env.MERGER_BUILD);
const minBuildArg = env.MERGER_MIN_BUILD ?? '';
const changelog = env.MERGER_CHANGELOG ?? '';
const publishedAt = env.MERGER_PUBLISHED_AT || new Date().toISOString();
const publishAndroid = env.MERGER_PUBLISH_ANDROID === '1';
const publishIos = env.MERGER_PUBLISH_IOS === '1';

manifest.schemaVersion = 1;
manifest.updatedAt = publishedAt;

if (publishAndroid) {
  const prev = manifest.android && typeof manifest.android === 'object' ? manifest.android : {};
  const minSupportedBuild = minBuildArg !== ''
    ? Number(minBuildArg)
    : (Number.isInteger(prev.minSupportedBuild) ? prev.minSupportedBuild : 0);
  manifest.android = {
    version,
    build,
    minSupportedBuild,
    changelog: changelog || prev.changelog || '',
    publishedAt,
    filename: env.MERGER_ANDROID_FILENAME || '',
    sha256: env.MERGER_ANDROID_SHA256 || '',
    sizeBytes: Number(env.MERGER_ANDROID_SIZE || 0),
  };
}

if (publishIos) {
  const prev = manifest.ios && typeof manifest.ios === 'object' ? manifest.ios : {};
  const minSupportedBuild = minBuildArg !== ''
    ? Number(minBuildArg)
    : (Number.isInteger(prev.minSupportedBuild) ? prev.minSupportedBuild : 0);
  const iosMode = env.MERGER_IOS_MODE || 'ota';
  const iosFilename = env.MERGER_IOS_FILENAME || prev.filename || '';
  const iosSha256 = env.MERGER_IOS_SHA256 || prev.sha256 || '';
  const iosSize = env.MERGER_IOS_FILENAME
    ? Number(env.MERGER_IOS_SIZE || 0)
    : (Number.isInteger(prev.sizeBytes) ? prev.sizeBytes : 0);
  const iosBundleId = env.MERGER_IOS_BUNDLE_ID || prev.bundleId || '';
  const iosTitle = env.MERGER_IOS_TITLE || prev.title || 'DSH Bots';
  const testflightUrl = iosMode === 'testflight'
    ? (env.MERGER_TESTFLIGHT_URL || '')
    : (env.MERGER_TESTFLIGHT_URL || prev.testflightUrl || '');

  manifest.ios = {
    version,
    build,
    minSupportedBuild,
    changelog: changelog || prev.changelog || '',
    publishedAt,
    installMode: iosMode,
    bundleId: iosBundleId,
    title: iosTitle,
    filename: iosFilename,
    sha256: iosSha256,
    sizeBytes: iosSize,
    testflightUrl,
  };
}

fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
EOF_NODE

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "[publish-mobile-release] === DRY RUN ==="
  echo "[publish-mobile-release] Remote target: ${RELEASE_SSH_HOST:-<unset>}:${RELEASE_REMOTE_DIR}"
  if [ "${PUBLISH_ANDROID}" -eq 1 ]; then
    echo "[publish-mobile-release] Would upload Android APK -> ${RELEASE_REMOTE_DIR}/android/${ANDROID_FILENAME}"
  fi
  if [ -n "${IOS_IPA}" ]; then
    echo "[publish-mobile-release] Would upload iOS IPA -> ${RELEASE_REMOTE_DIR}/ios/${IOS_FILENAME}"
  fi
  echo "[publish-mobile-release] Would atomically replace -> ${RELEASE_REMOTE_DIR}/version.json"
  echo "[publish-mobile-release] Generated version.json:"
  cat "${MERGED_JSON_PATH}"
  exit 0
fi

REMOTE_DIR_Q="$(printf '%q' "${RELEASE_REMOTE_DIR}")"
echo "[publish-mobile-release] Ensuring remote directories exist..."
ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "mkdir -p ${REMOTE_DIR_Q}/android ${REMOTE_DIR_Q}/ios"

if [ "${PUBLISH_ANDROID}" -eq 1 ]; then
  REMOTE_APK="${RELEASE_REMOTE_DIR}/android/${ANDROID_FILENAME}"
  REMOTE_APK_TMP="${REMOTE_APK}.tmp.$$"
  echo "[publish-mobile-release] Uploading Android APK..."
  scp "${SCP_OPTS[@]}" "${ANDROID_APK}" "${RELEASE_SSH_HOST}:${REMOTE_APK_TMP}"
  ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "chmod 644 $(printf '%q' "${REMOTE_APK_TMP}") && mv -f $(printf '%q' "${REMOTE_APK_TMP}") $(printf '%q' "${REMOTE_APK}")"
fi

if [ -n "${IOS_IPA}" ]; then
  REMOTE_IPA="${RELEASE_REMOTE_DIR}/ios/${IOS_FILENAME}"
  REMOTE_IPA_TMP="${REMOTE_IPA}.tmp.$$"
  echo "[publish-mobile-release] Uploading iOS IPA..."
  scp "${SCP_OPTS[@]}" "${IOS_IPA}" "${RELEASE_SSH_HOST}:${REMOTE_IPA_TMP}"
  ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "chmod 644 $(printf '%q' "${REMOTE_IPA_TMP}") && mv -f $(printf '%q' "${REMOTE_IPA_TMP}") $(printf '%q' "${REMOTE_IPA}")"
fi

REMOTE_MANIFEST="${RELEASE_REMOTE_DIR}/version.json"
REMOTE_MANIFEST_TMP="${REMOTE_MANIFEST}.tmp.$$"
echo "[publish-mobile-release] Atomically updating remote version.json..."
scp "${SCP_OPTS[@]}" "${MERGED_JSON_PATH}" "${RELEASE_SSH_HOST}:${REMOTE_MANIFEST_TMP}"
ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "chmod 644 $(printf '%q' "${REMOTE_MANIFEST_TMP}") && mv -f $(printf '%q' "${REMOTE_MANIFEST_TMP}") $(printf '%q' "${REMOTE_MANIFEST}")"

if [ -n "${RELEASE_PUBLIC_BASE_URL}" ]; then
  BASE_URL="${RELEASE_PUBLIC_BASE_URL%/}"
  echo "[publish-mobile-release] Running post-publish smoke checks against ${BASE_URL}..."
  HEALTH_BODY="${TMP_DIR}/healthz.json"
  HEALTH_CODE="$(curl -sS -o "${HEALTH_BODY}" -w '%{http_code}' "${BASE_URL}/healthz")"
  [ "${HEALTH_CODE}" = "200" ] || die "Smoke check failed: GET ${BASE_URL}/healthz returned HTTP ${HEALTH_CODE}"
  ONEID_ENABLED="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if (!d.ok) process.exit(1); console.log(d.oneidEnabled ? "1" : "0");' "${HEALTH_BODY}")"
  echo "[publish-mobile-release] PASS: /healthz -> 200 (oneidEnabled=${ONEID_ENABLED})"

  SMOKE_PLATFORM="android"
  [ "${PUBLISH_ANDROID}" -eq 0 ] && SMOKE_PLATFORM="ios"
  VERSION_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/app/version?platform=${SMOKE_PLATFORM}")"
  if [ "${ONEID_ENABLED}" = "1" ]; then
    [ "${VERSION_CODE}" = "401" ] || die "Smoke check failed: unauthenticated /app/version expected 401 with OneID enabled, got ${VERSION_CODE}"
    echo "[publish-mobile-release] PASS: unauthenticated /app/version?platform=${SMOKE_PLATFORM} -> 401"
  else
    [ "${VERSION_CODE}" = "200" ] || die "Smoke check failed: /app/version expected 200 without OneID, got ${VERSION_CODE}"
    echo "[publish-mobile-release] PASS: /app/version?platform=${SMOKE_PLATFORM} -> 200"
  fi
fi

echo "[publish-mobile-release] Release v${VERSION} (build ${BUILD}) published successfully."
