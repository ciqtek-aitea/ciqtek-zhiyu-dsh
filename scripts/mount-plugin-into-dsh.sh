#!/usr/bin/env bash
set -euo pipefail

# Idempotently mounts @ciqtek/dsh-plugin-recruiting into a DeepSeek Harness (DSH) profile.
# Safety invariant: NEVER reads, prints, or modifies ~/.dsh/.credentials.yaml or any user secret.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Sanitize stale/ephemeral sandbox TMPDIR/TEMP/TMP (e.g. /tmp/oacp-*) before builds
unset TEMP TMP
if [[ -z "${TMPDIR:-}" || "${TMPDIR}" == */tmp/oacp-* || ! -d "${TMPDIR}" || ! -w "${TMPDIR}" ]]; then
  DARWIN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
  if [[ -n "$DARWIN_TMP" && -d "$DARWIN_TMP" && -w "$DARWIN_TMP" ]]; then
    export TMPDIR="$DARWIN_TMP"
  else
    export TMPDIR="/tmp"
  fi
fi

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_NAME="desktop"
PLUGIN_DIR="$REPO_ROOT/packages/dsh-plugin-recruiting"
SKIP_BUILD=0
DRY_RUN=0
INCLUDE_BIN=0

usage() {
  cat <<'EOF'
Usage: scripts/mount-plugin-into-dsh.sh [options]

Options:
  --dsh-home <dir>     Target DSH_HOME directory (default: ${DSH_HOME:-$HOME/.dsh})
  --profile <name>     Target profile name under <dsh-home>/profiles/ (default: desktop)
  --plugin-dir <dir>   Path to @ciqtek/dsh-plugin-recruiting package (default: packages/dsh-plugin-recruiting)
  --skip-build         Skip running `npm run build` in the plugin package
  --include-bin        Explicitly overwrite target `bin/` (DEFAULT: preserve existing `bin/` to prevent
                       signed d737ce5 .app bootstrap-hr-desktop.mjs copyPackageClean rollback)
  --dry-run            Print actions without modifying the target profile
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dsh-home)
      DSH_HOME_DIR="$2"
      shift 2
      ;;
    --profile)
      PROFILE_NAME="$2"
      shift 2
      ;;
    --plugin-dir)
      PLUGIN_DIR="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --include-bin)
      INCLUDE_BIN=1
      shift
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
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

PLUGIN_DIR="$(cd "$PLUGIN_DIR" && pwd)"
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE_NAME"
PLUGIN_NAME="@ciqtek/dsh-plugin-recruiting"
BOTS_NAME="@kadaliao/dsh-bots"
LOCAL_PLUGIN_REL=".local-plugins/dsh-plugin-recruiting"
LOCAL_PLUGIN_SPEC="file:./$LOCAL_PLUGIN_REL"
LOCAL_PLUGIN_DIR="$PROFILE_DIR/$LOCAL_PLUGIN_REL"
INSTALLED_PKG_DIR="$PROFILE_DIR/node_modules/$PLUGIN_NAME"

# Resolve Node 24+ (prefer verified nvm v24.14.1 from docs/dsh-extension-api-notes.md)
if [[ -x "$HOME/.nvm/versions/node/v24.14.1/bin/node" ]]; then
  NODE_BIN="$HOME/.nvm/versions/node/v24.14.1/bin/node"
  export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
else
  NODE_BIN="$(command -v node)"
fi

echo "[mount-plugin] Node: $("$NODE_BIN" -v) ($NODE_BIN)"
echo "[mount-plugin] Plugin: $PLUGIN_DIR"
echo "[mount-plugin] Target profile: $PROFILE_DIR"
echo "[mount-plugin] Local plugin store: $LOCAL_PLUGIN_DIR"

# 1. Build plugin artifacts (dist/index.js + dist/client.js + cordis.patch.yml)
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "[mount-plugin] Building $PLUGIN_NAME..."
  if [[ "$DRY_RUN" -eq 0 ]]; then
    npm --prefix "$PLUGIN_DIR" run build
  else
    echo "  [dry-run] npm --prefix \"$PLUGIN_DIR\" run build"
  fi
fi

for required_file in "dist/index.js" "dist/client.js" "cordis.patch.yml" "package.json"; do
  if [[ ! -f "$PLUGIN_DIR/$required_file" ]]; then
    echo "[mount-plugin] ERROR: missing built artifact $PLUGIN_DIR/$required_file" >&2
    exit 1
  fi
done

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would ensure profile dir $PROFILE_DIR (without touching $DSH_HOME_DIR/.credentials.yaml)"
  echo "[dry-run] Would copy built plugin into $LOCAL_PLUGIN_DIR"
  if [[ "$INCLUDE_BIN" -eq 1 ]]; then
    echo "[dry-run] --include-bin set: would overwrite $LOCAL_PLUGIN_DIR/bin"
  elif [[ -d "$LOCAL_PLUGIN_DIR/bin" ]]; then
    echo "[dry-run] Anti-rollback guard: would PRESERVE existing $LOCAL_PLUGIN_DIR/bin (pass --include-bin only when matching a rebuilt .app/DMG)"
  else
    echo "[dry-run] Target bin/ missing: would initialize $LOCAL_PLUGIN_DIR/bin"
  fi
  echo "[dry-run] Would symlink $INSTALLED_PKG_DIR -> $LOCAL_PLUGIN_DIR"
  echo "[dry-run] Would set dependencies[\"$PLUGIN_NAME\"] = \"$LOCAL_PLUGIN_SPEC\" and ensure $PLUGIN_NAME + $BOTS_NAME in dsh.profile.bundles"
  exit 0
fi

# 2. Ensure profile directory and minimal package.json exist (preserve all existing non-recruiting config)
mkdir -p "$PROFILE_DIR"
if [[ ! -f "$PROFILE_DIR/package.json" ]]; then
  if [[ "$PROFILE_NAME" == "desktop" ]]; then
    DEFAULT_BUNDLES='["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-desktop-host"]'
  else
    DEFAULT_BUNDLES='["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]'
  fi
  cat > "$PROFILE_DIR/package.json" <<EOF
{
  "name": "dsh-profile-$PROFILE_NAME",
  "private": true,
  "version": "0.0.0",
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": $DEFAULT_BUNDLES
    }
  }
}
EOF
  chmod 600 "$PROFILE_DIR/package.json"
  echo "[mount-plugin] Initialized new profile manifest at $PROFILE_DIR/package.json"
fi

# 3. Sync freshly built plugin into `<profileDir>/.local-plugins/dsh-plugin-recruiting` (self-contained
#    inside profileDir so Node ESM naturally resolves `<profileDir>/node_modules/zod` from realpath,
#    and DSH Plugin Market `pnpm` updates never hit npm 404 on private `@ciqtek/dsh-plugin-recruiting`).
#    Anti-rollback guard (Item #699 / #788): Signed d737ce5 .app bootstrap-hr-desktop.mjs byte-checks
#    `bin/desktop-startup.mjs`; overwriting `bin/` during a hot-mount silently triggers copyPackageClean
#    rollback on next restart. Preserve existing `bin/` in-place unless `--include-bin` is explicitly passed.
echo "[mount-plugin] Syncing freshly built files into $LOCAL_PLUGIN_DIR..."
mkdir -p "$LOCAL_PLUGIN_DIR"
rm -rf "$LOCAL_PLUGIN_DIR/dist" "$LOCAL_PLUGIN_DIR/assets" "$LOCAL_PLUGIN_DIR/vendor" "$LOCAL_PLUGIN_DIR/src"
rm -f "$LOCAL_PLUGIN_DIR/package.json" "$LOCAL_PLUGIN_DIR/cordis.patch.yml"
cp -R "$PLUGIN_DIR/dist" "$LOCAL_PLUGIN_DIR/dist"
if [[ -d "$PLUGIN_DIR/bin" ]]; then
  if [[ "$INCLUDE_BIN" -eq 1 ]]; then
    echo "[mount-plugin] --include-bin enabled: updating $LOCAL_PLUGIN_DIR/bin (ensure .app shell matches bin/desktop-startup.mjs)."
    rm -rf "$LOCAL_PLUGIN_DIR/bin"
    cp -R "$PLUGIN_DIR/bin" "$LOCAL_PLUGIN_DIR/bin"
    chmod +x "$LOCAL_PLUGIN_DIR/bin/"*.mjs 2>/dev/null || true
  elif [[ ! -d "$LOCAL_PLUGIN_DIR/bin" ]]; then
    echo "[mount-plugin] Initializing missing $LOCAL_PLUGIN_DIR/bin (first-time mount)."
    cp -R "$PLUGIN_DIR/bin" "$LOCAL_PLUGIN_DIR/bin"
    chmod +x "$LOCAL_PLUGIN_DIR/bin/"*.mjs 2>/dev/null || true
  else
    echo "[mount-plugin] Anti-rollback guard: preserved existing $LOCAL_PLUGIN_DIR/bin unchanged (d737ce5 .app byte-checks bin/desktop-startup.mjs; pass --include-bin only when rebuilding DMG)."
  fi
fi
if [[ -d "$PLUGIN_DIR/assets" ]]; then
  cp -R "$PLUGIN_DIR/assets" "$LOCAL_PLUGIN_DIR/assets"
fi
if [[ -d "$PLUGIN_DIR/vendor" ]]; then
  cp -R "$PLUGIN_DIR/vendor" "$LOCAL_PLUGIN_DIR/vendor"
fi
cp "$PLUGIN_DIR/package.json" "$LOCAL_PLUGIN_DIR/package.json"
cp "$PLUGIN_DIR/cordis.patch.yml" "$LOCAL_PLUGIN_DIR/cordis.patch.yml"
if [[ -f "$PLUGIN_DIR/src/client/styles/tokens.css" ]]; then
  mkdir -p "$LOCAL_PLUGIN_DIR/src/client/styles"
  cp "$PLUGIN_DIR/src/client/styles/tokens.css" "$LOCAL_PLUGIN_DIR/src/client/styles/tokens.css"
fi
if [[ -f "$PLUGIN_DIR/src/client/styles/recruiting.css" ]]; then
  mkdir -p "$LOCAL_PLUGIN_DIR/src/client/styles"
  cp "$PLUGIN_DIR/src/client/styles/recruiting.css" "$LOCAL_PLUGIN_DIR/src/client/styles/recruiting.css"
fi

# 3b. Idempotently replace node_modules/@ciqtek/dsh-plugin-recruiting (old dir or old symlink) with symlink -> $LOCAL_PLUGIN_DIR
rm -rf "$INSTALLED_PKG_DIR"
mkdir -p "$(dirname "$INSTALLED_PKG_DIR")"
ln -s "$LOCAL_PLUGIN_DIR" "$INSTALLED_PKG_DIR"

# 3c. Embed runtime dependency `zod` inside `<localPluginDir>/node_modules/zod` so Node ESM resolves
#     `zod` from realpath even if `pnpm` prunes top-level `node_modules/zod`, and keep top-level fallback.
if [[ -d "$PLUGIN_DIR/node_modules/zod" ]]; then
  rm -rf "$LOCAL_PLUGIN_DIR/node_modules/zod"
  mkdir -p "$LOCAL_PLUGIN_DIR/node_modules"
  cp -R "$PLUGIN_DIR/node_modules/zod" "$LOCAL_PLUGIN_DIR/node_modules/zod"
  if [[ ! -d "$PROFILE_DIR/node_modules/zod" ]]; then
    mkdir -p "$PROFILE_DIR/node_modules"
    cp -R "$PLUGIN_DIR/node_modules/zod" "$PROFILE_DIR/node_modules/zod"
  fi
fi

# 4. Idempotently set file:./.local-plugins/dsh-plugin-recruiting and ensure both bundles in package.json (0600)
"$NODE_BIN" -e '
const fs = require("node:fs");
const pkgPath = process.argv[1];
const pluginName = process.argv[2];
const botsName = process.argv[3];
const localSpec = process.argv[4];
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
pkg.dependencies[pluginName] = localSpec;
pkg.dsh = pkg.dsh && typeof pkg.dsh === "object" ? pkg.dsh : {};
pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === "object" ? pkg.dsh.profile : {};
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : [];
for (const required of [pluginName, botsName]) {
  if (!bundles.includes(required)) {
    bundles.push(required);
  }
}
pkg.dsh.profile.bundles = bundles;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
fs.chmodSync(pkgPath, 0o600);
console.log("[mount-plugin] Updated " + pkgPath + " (" + pluginName + " -> " + localSpec + ")");
' "$PROFILE_DIR/package.json" "$PLUGIN_NAME" "$BOTS_NAME" "$LOCAL_PLUGIN_SPEC"

# 5. Verify symlink & installation integrity (exact SHA-256 match prevents stale cache)
if [[ ! -L "$INSTALLED_PKG_DIR" ]]; then
  echo "[mount-plugin] ERROR: $INSTALLED_PKG_DIR is not a symlink" >&2
  exit 1
fi
for rel_file in "dist/client.js" "dist/index.js" "package.json" "cordis.patch.yml"; do
  SRC_FILE="$PLUGIN_DIR/$rel_file"
  DST_FILE="$INSTALLED_PKG_DIR/$rel_file"
  if [[ ! -f "$DST_FILE" ]]; then
    echo "[mount-plugin] ERROR: $DST_FILE not found after install" >&2
    exit 1
  fi
  SRC_SHA="$(shasum -a 256 "$SRC_FILE" | awk '{print $1}')"
  DST_SHA="$(shasum -a 256 "$DST_FILE" | awk '{print $1}')"
  if [[ "$SRC_SHA" != "$DST_SHA" ]]; then
    echo "[mount-plugin] ERROR: stale $rel_file detected ($DST_SHA != $SRC_SHA)" >&2
    exit 1
  fi
done

echo "[mount-plugin] Successfully mounted $PLUGIN_NAME into profile '$PROFILE_NAME' ($PROFILE_DIR)"
echo "[mount-plugin] Note: $DSH_HOME_DIR/.credentials.yaml was NOT touched."
