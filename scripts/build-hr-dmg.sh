#!/usr/bin/env bash
set -euo pipefail

# One-command builder for the zero-config macOS arm64 distributable HR installer:
#   dist-release/知遇AI招聘-macOS-arm64.dmg
#
# Bundles inside `DeepSeek Harness.app/Contents/Resources/bundled-recruiting-suite/`:
#   - `@ciqtek/dsh-plugin-recruiting` (built Host+Client + embedded 4-platform CLI `vendor/recruiting-skills` + 5 Bot presets `vendor/presets` + `bin/zhiyu-update-cli.mjs`)
#   - `@kadaliao/dsh-bots` (multi-bot team panel)
#   - `extra-node-modules/zod` (runtime dependency)
#   - `bootstrap-hr-desktop.mjs` (runs automatically on first launch via DSH's own Node 24)
#
# Usage:
#   bash scripts/build-hr-dmg.sh [--source-app <path-to-DeepSeek-Harness.app>] [--skills-source <local-dir>] [--out-dmg <path>]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/packages/dsh-plugin-recruiting"

SOURCE_APP=""
SKILLS_SOURCE=""
OUT_DMG="$REPO_ROOT/dist-release/知遇AI招聘-macOS-arm64.dmg"
BOTS_PKG_DIR="${BOTS_PKG_DIR:-$HOME/.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots}"
ZOD_PKG_DIR="${ZOD_PKG_DIR:-$PLUGIN_DIR/node_modules/zod}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source-app)
      SOURCE_APP="$2"
      shift 2
      ;;
    --skills-source)
      SKILLS_SOURCE="$2"
      shift 2
      ;;
    --out-dmg)
      OUT_DMG="$2"
      shift 2
      ;;
    --bots-pkg-dir)
      BOTS_PKG_DIR="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# Resolve Node 24
if [[ -x "$HOME/.nvm/versions/node/v24.14.1/bin/node" ]]; then
  NODE_BIN="$HOME/.nvm/versions/node/v24.14.1/bin/node"
  export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
else
  NODE_BIN="$(command -v node)"
fi

if [[ -z "$SOURCE_APP" ]]; then
  for cand in \
    "$REPO_ROOT/upstream/deepseek-harness/apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mac-arm64/DeepSeek Harness.app" \
    "$HOME/orca/projects/dsh-recruiting-suite/upstream/deepseek-harness/apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mac-arm64/DeepSeek Harness.app" \
    "/Applications/DeepSeek Harness.app"
  do
    if [[ -d "$cand" ]]; then
      SOURCE_APP="$cand"
      break
    fi
  done
fi

if [[ -z "$SOURCE_APP" || ! -d "$SOURCE_APP" ]]; then
  echo "[build-hr-dmg] ERROR: DeepSeek Harness.app not found; pass --source-app <path>" >&2
  exit 1
fi

if [[ ! -d "$BOTS_PKG_DIR" ]]; then
  echo "[build-hr-dmg] ERROR: @kadaliao/dsh-bots package dir not found at $BOTS_PKG_DIR" >&2
  exit 1
fi

"$NODE_BIN" "$SCRIPT_DIR/verify-hr-shell.mjs" "$SOURCE_APP"

echo "[build-hr-dmg] 1/4 Building @ciqtek/dsh-plugin-recruiting..."
npm --prefix "$PLUGIN_DIR" run build

echo "[build-hr-dmg] 2/4 Bundling 4-platform CLI + presets into plugin vendor/..."
if [[ -n "$SKILLS_SOURCE" ]]; then
  "$NODE_BIN" "$REPO_ROOT/scripts/bundle-recruiting-cli.mjs" --source "$SKILLS_SOURCE"
else
  "$NODE_BIN" "$REPO_ROOT/scripts/bundle-recruiting-cli.mjs"
fi

echo "[build-hr-dmg] 3/4 Staging zero-config DeepSeek Harness.app with embedded recruiting suite..."
unset TEMP TMP
if [[ -z "${TMPDIR:-}" || "${TMPDIR}" == */tmp/oacp-* || ! -d "${TMPDIR}" || ! -w "${TMPDIR}" ]]; then
  DARWIN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
  if [[ -n "$DARWIN_TMP" && -d "$DARWIN_TMP" && -w "$DARWIN_TMP" ]]; then
    export TMPDIR="$DARWIN_TMP"
  else
    export TMPDIR="/tmp"
  fi
fi
STAGE_DIR="$(mktemp -d "${TMPDIR%/}/zhiyu-dmg-stage.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

STAGED_APP="$STAGE_DIR/DeepSeek Harness.app"
ditto "$SOURCE_APP" "$STAGED_APP"

SUITE_DIR="$STAGED_APP/Contents/Resources/bundled-recruiting-suite"
rm -rf "$SUITE_DIR"
mkdir -p "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting" \
         "$SUITE_DIR/plugins/@kadaliao/dsh-bots" \
         "$SUITE_DIR/extra-node-modules"

# Copy built plugin + embedded 4-platform CLI + Beisen registry assets + presets + update command
for item in dist bin assets vendor package.json cordis.patch.yml; do
  if [[ -e "$PLUGIN_DIR/$item" ]]; then
    cp -R "$PLUGIN_DIR/$item" "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/$item"
  fi
done
if [[ -f "$PLUGIN_DIR/src/client/styles/tokens.css" ]]; then
  mkdir -p "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/src/client/styles"
  cp "$PLUGIN_DIR/src/client/styles/tokens.css" "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/src/client/styles/tokens.css"
fi
chmod +x "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/bin/zhiyu-update-cli.mjs"

# Copy @kadaliao/dsh-bots + runtime zod
STAGED_BOTS="$SUITE_DIR/plugins/@kadaliao/dsh-bots"
cp -R "$BOTS_PKG_DIR/." "$STAGED_BOTS/"
# Only patch this build's disposable source copy, never a user's app or profile.
if [[ -L "$STAGED_BOTS/index.js" ]]; then exit 1; fi
(
  cd "$STAGED_BOTS"
  PATCH="$REPO_ROOT/patches/dsh-bots-0.24.2-startup.patch"
  if ! git apply --reverse --check "$PATCH" 2>/dev/null; then
    git apply --check "$PATCH"
    git apply "$PATCH"
  fi
)
if [[ ! -f "$ZOD_PKG_DIR/package.json" ]]; then
  echo "[build-hr-dmg] ERROR: zod runtime dependency missing at $ZOD_PKG_DIR" >&2
  exit 1
fi
cp -R "$ZOD_PKG_DIR" "$SUITE_DIR/extra-node-modules/zod"
mkdir -p "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/node_modules"
cp -R "$ZOD_PKG_DIR" "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/node_modules/zod"
for required in bin/desktop-startup.mjs bin/schedule-rebind.mjs dist/host/dsh-plugin.js dist/client.js node_modules/zod/package.json; do
  if [[ ! -s "$SUITE_DIR/plugins/@ciqtek/dsh-plugin-recruiting/$required" ]]; then
    echo "[build-hr-dmg] Missing $required" >&2
    exit 1
  fi
done

# Copy first-run zero-config bootstrap script
cp "$REPO_ROOT/scripts/bootstrap-hr-desktop.mjs" "$SUITE_DIR/bootstrap-hr-desktop.mjs"
chmod +x "$SUITE_DIR/bootstrap-hr-desktop.mjs"

# Optionally bundle standalone `uv` arm64 binary so blank HR Macs have Python 3.12 + keyring>=25
# ready out of the box for Sales Commission & Horizon keyring/scripts (zero policy originals bundled).
UV_BIN_SRC="${COMMISSION_UV_BIN:-}"
if [[ -z "$UV_BIN_SRC" ]]; then
  for cand in "$HOME/.local/bin/uv" "/opt/homebrew/bin/uv" "/usr/local/bin/uv" "$(command -v uv 2>/dev/null || true)"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      UV_BIN_SRC="$cand"
      break
    fi
  done
fi
if [[ -n "$UV_BIN_SRC" && -x "$UV_BIN_SRC" ]]; then
  mkdir -p "$SUITE_DIR/commission-runtime"
  cp "$UV_BIN_SRC" "$SUITE_DIR/commission-runtime/uv"
  chmod +x "$SUITE_DIR/commission-runtime/uv"
  echo "[build-hr-dmg] Bundled uv runtime for zero-config Python 3.12/keyring ($(du -sh "$SUITE_DIR/commission-runtime/uv" | awk '{print $1}'))"
fi

# P0 Redline Guard: NEVER ship sales commission policy originals inside the desktop installer!
if find "$SUITE_DIR" \( -iname '*sales-commission-ai-rules*' -o -path '*/originals/*' -o -iname '*提成政策*' -o -iname '*激励办法*' -o -iname '*销售提成*.pdf' -o -iname '*销售提成*.docx' -o -iname '*销售提成*.xlsx' \) | grep -q .; then
  echo "[build-hr-dmg] FATAL SECURITY VIOLATION: sales commission policy originals detected in $SUITE_DIR!" >&2
  exit 1
fi

BUILD_ID="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$SUITE_DIR/suite-manifest.json" <<EOF
{
  "schemaVersion": 1,
  "suiteVersion": "0.1.0",
  "buildId": "${BUILD_ID}",
  "botsStartupGuard": 1,
  "botsLocalLock": 1,
  "builtAt": "${BUILT_AT}",
  "arch": "arm64",
  "updateCommand": "zhiyu-update-cli"
}
EOF

"$NODE_BIN" "$SUITE_DIR/bootstrap-hr-desktop.mjs" --bundle-dir "$SUITE_DIR" --verify-package

# Add /Applications symlink & concise HR Quick-Start readme inside DMG
ln -s /Applications "$STAGE_DIR/Applications"
cat > "$STAGE_DIR/使用说明（HR必读）.txt" <<'EOF'
知遇 AI 招聘桌面工作台（macOS Apple Silicon 零配置开箱即用版）
================================================================

一、安装步骤（无需命令行、无需装 Node、无需配路径）
1. 将「DeepSeek Harness.app」拖入右侧「Applications（应用程序）」文件夹。
2. 首次打开若 macOS 提示未签名应用，请在「系统设置 → 隐私与安全性」点击「仍要打开」
   （或右键 App → 打开）。
3. 首次启动会自动完成全部初始化（内置四平台协议 CLI、招聘插件、5 个寻聘 Bot 与手册）。
4. 打开后直接点击左下角「猎聘 / BOSS / 智联 / 51job」与「知遇」完成扫码登录，
   登录态亮绿点后即可直接在「招聘总控 @zp」下单寻聘！

二、后续更新四平台协议 CLI 的三种方式（免重装安装包）
1. 终端一键命令：打开终端运行
      ~/.local/bin/zhiyu-update-cli
   （仅检查版本运行：~/.local/bin/zhiyu-update-cli --check）
2. 软件内点击：展开左下角「更多管理」→ 点击「更新四平台 CLI」。
3. 对话更新：直接对「招聘总控 @zp」说「更新一下四平台 CLI」。

三、内置「销售提成专员」模板与独立工作区（高敏薪酬隔离）
1. 在 Bots 面板点击「+ 新建 Bot」→ 选择「销售提成专员（内置模板 · 独立工作区）」一键创建。
2. 该 Bot 使用独立持久化目录 ~/Documents/deepseek-harness/sales-commission，与 AI 寻聘工作区及招聘团队完全隔离。
3. 打开该 Bot 的「连接」页，依次完成「销售提成中台（OneID）」扫码授权与「Horizon」授权，再一键热拉取最新版一体化政策技能包（安装包不含政策原件，全部凭本人 HR 账号鉴权下载并校验 SHA-256）。
EOF

echo "[build-hr-dmg] 4/4 Creating compressed DMG at $OUT_DMG..."
bash "$SCRIPT_DIR/finish-hr-dmg.sh" "$STAGE_DIR" "$SOURCE_APP" "$OUT_DMG" "$BUILD_ID" "$NODE_BIN"

echo "[build-hr-dmg] DONE: $OUT_DMG ($(du -sh "$OUT_DMG" | awk '{print $1}'))"
