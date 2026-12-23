#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Preserve explicit caller environment overrides before sourcing secret env files
_ENV_SSH_HOST="${RELEASE_SSH_HOST-}"
_ENV_SSH_KEY="${RELEASE_SSH_KEY-}"
_ENV_SSH_PORT="${RELEASE_SSH_PORT-}"
_ENV_REMOTE_DIR="${RELEASE_REMOTE_DIR-}"
_ENV_PUBLIC_BASE_URL="${RELEASE_PUBLIC_BASE_URL-}"
_ENV_EXISTING_JSON="${RELEASE_EXISTING_VERSION_JSON-}"

for SECRET_ENV_FILE in "${REPO_ROOT}/.secrets/mobile-release.env" "${REPO_ROOT}/.secrets/desktop-release.env"; do
  if [ -f "${SECRET_ENV_FILE}" ]; then
    # shellcheck disable=SC1090
    source "${SECRET_ENV_FILE}"
  fi
done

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

PLATFORM=""
ARTIFACT_FILE=""
VERSION=""
BUILD=""
ARCH=""
TITLE=""
REMOTE_FILENAME=""
CHANGELOG=""
CHANGELOG_FILE=""
EXPECTED_SHA256=""
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/publish-desktop-release.sh [options]

Required:
  --platform <macos|windows>   Target desktop platform
  --file <path>                Path to local installer (.dmg/.pkg/.zip for macos; .exe/.msi/.zip for windows)
  --version <ver>              Release version string (e.g. 0.24.2 or 1.0.0)

Optional metadata & checks:
  --changelog <text>           Release notes text
  --changelog-file <path>      Read release notes from UTF-8 text file
  --build <n>                  Positive integer build number (default: previous build + 1, or 1)
  --arch <arch>                Target architecture (default: arm64 for macos, x64 for windows)
  --title <title>              Display title (default: 知遇 AI 招聘桌面版)
  --filename <ascii-name>      Override remote ASCII filename (must match platform extension)
  --expected-sha256 <64-hex>   Verify local file SHA-256 matches before upload
  --dry-run                    Validate, compute SHA-256, print backup/upload plan & merged version.json without SSH
  -h, --help                   Show this help message

Configuration (via environment or gitignored .secrets/mobile-release.env or .secrets/desktop-release.env):
  RELEASE_SSH_HOST             SSH target, e.g. deploy@your-gateway.example.com
  RELEASE_SSH_KEY              Optional SSH private key path
  RELEASE_SSH_PORT             Optional SSH port (default: 22)
  RELEASE_REMOTE_DIR           Remote releases dir (default: /data/dshbots-gateway/state/releases)
  RELEASE_PUBLIC_BASE_URL      Optional gateway public base URL for post-publish smoke checks
  RELEASE_EXISTING_VERSION_JSON Optional local version.json path used in --dry-run merge preview
EOF
}

die() {
  echo "[publish-desktop-release] ERROR: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --platform)
      [ $# -ge 2 ] || die "--platform requires a value"
      PLATFORM="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
      shift 2
      ;;
    --file)
      [ $# -ge 2 ] || die "--file requires a value"
      ARTIFACT_FILE="$2"
      shift 2
      ;;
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
    --arch)
      [ $# -ge 2 ] || die "--arch requires a value"
      ARCH="$2"
      shift 2
      ;;
    --title)
      [ $# -ge 2 ] || die "--title requires a value"
      TITLE="$2"
      shift 2
      ;;
    --filename)
      [ $# -ge 2 ] || die "--filename requires a value"
      REMOTE_FILENAME="$2"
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
    --expected-sha256)
      [ $# -ge 2 ] || die "--expected-sha256 requires a value"
      EXPECTED_SHA256="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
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

case "${PLATFORM}" in
  macos|windows) ;;
  "") die "--platform is required (macos or windows)" ;;
  *) die "--platform must be 'macos' or 'windows' (got '${PLATFORM}')" ;;
esac

[ -n "${ARTIFACT_FILE}" ] || die "--file is required"
[ -f "${ARTIFACT_FILE}" ] || die "Artifact file not found: ${ARTIFACT_FILE}"
[ -r "${ARTIFACT_FILE}" ] || die "Artifact file is not readable: ${ARTIFACT_FILE}"
[ ! -L "${ARTIFACT_FILE}" ] || die "Refusing symlink artifact path: ${ARTIFACT_FILE}"

[ -n "${VERSION}" ] || die "--version is required"
[[ "${VERSION}" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$ ]] || die "Invalid --version '${VERSION}'"

if [ -n "${BUILD}" ]; then
  [[ "${BUILD}" =~ ^[1-9][0-9]*$ ]] || die "--build must be a positive integer"
fi

if [ -n "${CHANGELOG_FILE}" ]; then
  [ -f "${CHANGELOG_FILE}" ] || die "Changelog file not found: ${CHANGELOG_FILE}"
  CHANGELOG="$(cat "${CHANGELOG_FILE}")"
fi

if [ -z "${ARCH}" ]; then
  if [ "${PLATFORM}" = "macos" ]; then
    ARCH="arm64"
  else
    ARCH="x64"
  fi
fi
[[ "${ARCH}" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "Invalid --arch '${ARCH}'"

if [ -n "${EXPECTED_SHA256}" ]; then
  [[ "${EXPECTED_SHA256}" =~ ^[0-9a-f]{64}$ ]] || die "--expected-sha256 must be a 64-character hex string"
fi

LOCAL_BASENAME="$(basename "${ARTIFACT_FILE}")"
LOWER_BASENAME="$(printf '%s' "${LOCAL_BASENAME}" | tr '[:upper:]' '[:lower:]')"
FILE_EXT=""
case "${LOWER_BASENAME}" in
  *.dmg) FILE_EXT=".dmg" ;;
  *.pkg) FILE_EXT=".pkg" ;;
  *.exe) FILE_EXT=".exe" ;;
  *.msi) FILE_EXT=".msi" ;;
  *.zip) FILE_EXT=".zip" ;;
  *) die "Unsupported file extension for '${LOCAL_BASENAME}'" ;;
esac

if [ "${PLATFORM}" = "macos" ]; then
  case "${FILE_EXT}" in
    .dmg|.pkg|.zip) ;;
    *) die "Platform 'macos' requires .dmg, .pkg, or .zip (got '${FILE_EXT}')" ;;
  esac
  SAFE_NAME_RE='^[A-Za-z0-9._-]{1,128}\.(dmg|pkg|zip)$'
else
  case "${FILE_EXT}" in
    .exe|.msi|.zip) ;;
    *) die "Platform 'windows' requires .exe, .msi, or .zip (got '${FILE_EXT}')" ;;
  esac
  SAFE_NAME_RE='^[A-Za-z0-9._-]{1,128}\.(exe|msi|zip)$'
fi

is_safe_remote_name() {
  local name="$1"
  [[ "${name}" =~ ${SAFE_NAME_RE} ]] || return 1
  [[ "${name}" != .* ]] || return 1
  [[ "${name}" != *".."* ]] || return 1
  return 0
}

if [ -n "${REMOTE_FILENAME}" ]; then
  is_safe_remote_name "${REMOTE_FILENAME}" || die "Unsafe --filename '${REMOTE_FILENAME}' (must match ${SAFE_NAME_RE} without leading '.' or '..')"
elif is_safe_remote_name "${LOCAL_BASENAME}"; then
  REMOTE_FILENAME="${LOCAL_BASENAME}"
else
  SAFE_VER="$(printf '%s' "${VERSION}" | sed 's/[^A-Za-z0-9._-]/_/g')"
  REMOTE_FILENAME="zhiyu-dsh-${PLATFORM}-${ARCH}-v${SAFE_VER}${FILE_EXT}"
  is_safe_remote_name "${REMOTE_FILENAME}" || die "Failed to derive safe remote filename '${REMOTE_FILENAME}'"
  echo "[publish-desktop-release] Normalized non-ASCII local filename '${LOCAL_BASENAME}' -> '${REMOTE_FILENAME}'"
fi

calc_sha256() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  else
    python3 -c 'import hashlib,sys; h=hashlib.sha256()
with open(sys.argv[1],"rb") as f:
    for c in iter(lambda: f.read(65536), b""): h.update(c)
print(h.hexdigest())' "${file}"
  fi
}

calc_size_bytes() {
  local file="$1"
  wc -c < "${file}" | tr -d '[:space:]'
}

ARTIFACT_SIZE="$(calc_size_bytes "${ARTIFACT_FILE}")"
[[ "${ARTIFACT_SIZE}" =~ ^[1-9][0-9]*$ ]] || die "Artifact file is empty (0 bytes): ${ARTIFACT_FILE}"

ARTIFACT_SHA256="$(calc_sha256 "${ARTIFACT_FILE}" | tr '[:upper:]' '[:lower:]')"
[[ "${ARTIFACT_SHA256}" =~ ^[0-9a-f]{64}$ ]] || die "Failed to compute valid SHA-256 for ${ARTIFACT_FILE}"

if [ -n "${EXPECTED_SHA256}" ] && [ "${ARTIFACT_SHA256}" != "${EXPECTED_SHA256}" ]; then
  die "SHA-256 mismatch! expected=${EXPECTED_SHA256} actual=${ARTIFACT_SHA256}"
fi

echo "[publish-desktop-release] Platform: ${PLATFORM} (${ARCH})"
echo "[publish-desktop-release] Artifact: ${LOCAL_BASENAME} -> ${REMOTE_FILENAME} (${ARTIFACT_SIZE} bytes, sha256=${ARTIFACT_SHA256})"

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
TMP_DIR="$(mktemp -d "${TMPDIR%/}/zhiyu-desktop-release.XXXXXX")"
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
BACKUP_STAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
REMOTE_BACKUP_PATH="${RELEASE_REMOTE_DIR}/version.json.bak.${BACKUP_STAMP}"

if [ "${DRY_RUN}" -eq 1 ]; then
  if [ -n "${RELEASE_EXISTING_VERSION_JSON}" ] && [ -f "${RELEASE_EXISTING_VERSION_JSON}" ]; then
    cp "${RELEASE_EXISTING_VERSION_JSON}" "${EXISTING_JSON_PATH}"
  else
    printf '{}\n' > "${EXISTING_JSON_PATH}"
  fi
else
  echo "[publish-desktop-release] Fetching existing remote version.json (if present)..."
  if ! ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "test -f $(printf '%q' "${RELEASE_REMOTE_DIR}/version.json") && cat $(printf '%q' "${RELEASE_REMOTE_DIR}/version.json") || printf '{}\n'" > "${EXISTING_JSON_PATH}"; then
    die "Failed to connect to ${RELEASE_SSH_HOST} to read remote version.json"
  fi
fi

PUBLISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"

MERGER_PLATFORM="${PLATFORM}" \
MERGER_VERSION="${VERSION}" \
MERGER_BUILD="${BUILD}" \
MERGER_ARCH="${ARCH}" \
MERGER_TITLE="${TITLE}" \
MERGER_CHANGELOG="${CHANGELOG}" \
MERGER_PUBLISHED_AT="${PUBLISHED_AT}" \
MERGER_FILENAME="${REMOTE_FILENAME}" \
MERGER_SHA256="${ARTIFACT_SHA256}" \
MERGER_SIZE="${ARTIFACT_SIZE}" \
node - "${EXISTING_JSON_PATH}" "${MERGED_JSON_PATH}" <<'EOF_NODE'
const fs = require('node:fs');
const [existingPath, outPath] = process.argv.slice(2);
const env = process.env;

let manifest = {};
const raw = fs.readFileSync(existingPath, 'utf8').trim();
if (raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`[publish-desktop-release] ERROR: Existing version.json is malformed JSON (${err.message}); refusing to overwrite.`);
    process.exit(1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[publish-desktop-release] ERROR: Existing version.json must be a JSON object; refusing to overwrite.');
    process.exit(1);
  }
  manifest = parsed;
}

const platform = env.MERGER_PLATFORM;
const prev = manifest[platform] && typeof manifest[platform] === 'object' && !Array.isArray(manifest[platform])
  ? manifest[platform]
  : {};
const prevBuild = Number.isInteger(prev.build) && prev.build > 0 ? prev.build : 0;
const build = env.MERGER_BUILD ? Number(env.MERGER_BUILD) : (prevBuild + 1);
const publishedAt = env.MERGER_PUBLISHED_AT || new Date().toISOString();

manifest.schemaVersion = Number.isInteger(manifest.schemaVersion) && manifest.schemaVersion > 0
  ? manifest.schemaVersion
  : 1;
manifest.updatedAt = publishedAt;
manifest[platform] = {
  version: env.MERGER_VERSION || '',
  build,
  arch: env.MERGER_ARCH || prev.arch || (platform === 'macos' ? 'arm64' : 'x64'),
  title: env.MERGER_TITLE || prev.title || '知遇 AI 招聘桌面版',
  changelog: env.MERGER_CHANGELOG !== '' ? env.MERGER_CHANGELOG : (prev.changelog || ''),
  publishedAt,
  filename: env.MERGER_FILENAME || '',
  sha256: env.MERGER_SHA256 || '',
  sizeBytes: Number(env.MERGER_SIZE || 0),
};

fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
EOF_NODE

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "[publish-desktop-release] === DRY RUN ==="
  echo "[publish-desktop-release] Remote target: ${RELEASE_SSH_HOST:-<unset>}:${RELEASE_REMOTE_DIR}"
  echo "[publish-desktop-release] Would backup remote version.json -> ${REMOTE_BACKUP_PATH}"
  echo "[publish-desktop-release] Would upload artifact -> ${RELEASE_REMOTE_DIR}/${PLATFORM}/${REMOTE_FILENAME}"
  echo "[publish-desktop-release] Would verify remote SHA-256 == ${ARTIFACT_SHA256}"
  echo "[publish-desktop-release] Would atomically replace -> ${RELEASE_REMOTE_DIR}/version.json"
  echo "[publish-desktop-release] Generated version.json:"
  cat "${MERGED_JSON_PATH}"
  exit 0
fi

REMOTE_DIR_Q="$(printf '%q' "${RELEASE_REMOTE_DIR}")"
REMOTE_PLATFORM_DIR_Q="$(printf '%q' "${RELEASE_REMOTE_DIR}/${PLATFORM}")"
REMOTE_MANIFEST="${RELEASE_REMOTE_DIR}/version.json"
REMOTE_MANIFEST_Q="$(printf '%q' "${REMOTE_MANIFEST}")"
REMOTE_BACKUP_Q="$(printf '%q' "${REMOTE_BACKUP_PATH}")"

echo "[publish-desktop-release] Ensuring remote directory and backing up existing version.json..."
ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "mkdir -p ${REMOTE_PLATFORM_DIR_Q} && if [ -f ${REMOTE_MANIFEST_Q} ]; then cp -p ${REMOTE_MANIFEST_Q} ${REMOTE_BACKUP_Q} && chmod 644 ${REMOTE_BACKUP_Q}; fi"

REMOTE_ARTIFACT="${RELEASE_REMOTE_DIR}/${PLATFORM}/${REMOTE_FILENAME}"
REMOTE_ARTIFACT_TMP="${REMOTE_ARTIFACT}.tmp.$$"
REMOTE_ARTIFACT_Q="$(printf '%q' "${REMOTE_ARTIFACT}")"
REMOTE_ARTIFACT_TMP_Q="$(printf '%q' "${REMOTE_ARTIFACT_TMP}")"

echo "[publish-desktop-release] Uploading ${PLATFORM} artifact..."
scp "${SCP_OPTS[@]}" "${ARTIFACT_FILE}" "${RELEASE_SSH_HOST}:${REMOTE_ARTIFACT_TMP}"

echo "[publish-desktop-release] Verifying remote SHA-256 and atomically placing artifact..."
REMOTE_SHA256="$(ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum ${REMOTE_ARTIFACT_TMP_Q} | awk '{print \$1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 ${REMOTE_ARTIFACT_TMP_Q} | awk '{print \$1}'
  else
    python3 -c 'import hashlib,sys; h=hashlib.sha256(); f=open(sys.argv[1],\"rb\"); [h.update(c) for c in iter(lambda: f.read(65536), b\"\")]; print(h.hexdigest())' ${REMOTE_ARTIFACT_TMP_Q}
  fi
" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"

if [ "${REMOTE_SHA256}" != "${ARTIFACT_SHA256}" ]; then
  ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "rm -f ${REMOTE_ARTIFACT_TMP_Q}" || true
  die "Remote SHA-256 verification failed! local=${ARTIFACT_SHA256} remote=${REMOTE_SHA256}"
fi

ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "chmod 644 ${REMOTE_ARTIFACT_TMP_Q} && mv -f ${REMOTE_ARTIFACT_TMP_Q} ${REMOTE_ARTIFACT_Q}"

REMOTE_MANIFEST_TMP="${REMOTE_MANIFEST}.tmp.$$"
REMOTE_MANIFEST_TMP_Q="$(printf '%q' "${REMOTE_MANIFEST_TMP}")"
echo "[publish-desktop-release] Atomically updating remote version.json (backup at ${REMOTE_BACKUP_PATH})..."
scp "${SCP_OPTS[@]}" "${MERGED_JSON_PATH}" "${RELEASE_SSH_HOST}:${REMOTE_MANIFEST_TMP}"
ssh "${SSH_OPTS[@]}" "${RELEASE_SSH_HOST}" "chmod 644 ${REMOTE_MANIFEST_TMP_Q} && mv -f ${REMOTE_MANIFEST_TMP_Q} ${REMOTE_MANIFEST_Q}"

if [ -n "${RELEASE_PUBLIC_BASE_URL}" ]; then
  BASE_URL="${RELEASE_PUBLIC_BASE_URL%/}"
  echo "[publish-desktop-release] Running post-publish smoke checks against ${BASE_URL}..."
  HEALTH_BODY="${TMP_DIR}/healthz.json"
  HEALTH_CODE="$(curl -sS -o "${HEALTH_BODY}" -w '%{http_code}' "${BASE_URL}/healthz")"
  [ "${HEALTH_CODE}" = "200" ] || die "Smoke check failed: GET ${BASE_URL}/healthz returned HTTP ${HEALTH_CODE}"
  ONEID_ENABLED="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if (!d.ok) process.exit(1); console.log(d.oneidEnabled ? "1" : "0");' "${HEALTH_BODY}")"
  echo "[publish-desktop-release] PASS: /healthz -> 200 (oneidEnabled=${ONEID_ENABLED})"

  PORTAL_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/download")"
  [ "${PORTAL_CODE}" = "200" ] || die "Smoke check failed: GET ${BASE_URL}/download returned HTTP ${PORTAL_CODE}"
  echo "[publish-desktop-release] PASS: /download -> 200"

  CATALOG_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/download/catalog")"
  if [ "${ONEID_ENABLED}" = "1" ]; then
    [ "${CATALOG_CODE}" = "401" ] || die "Smoke check failed: unauthenticated /download/catalog expected 401 with OneID enabled, got ${CATALOG_CODE}"
    echo "[publish-desktop-release] PASS: unauthenticated /download/catalog -> 401"
  else
    [ "${CATALOG_CODE}" = "503" ] || die "Smoke check failed: unauthenticated /download/catalog expected 503 with OneID disabled, got ${CATALOG_CODE}"
    echo "[publish-desktop-release] PASS: unauthenticated /download/catalog -> 503"
  fi
fi

echo "[publish-desktop-release] Desktop release ${PLATFORM} v${VERSION} published successfully."
