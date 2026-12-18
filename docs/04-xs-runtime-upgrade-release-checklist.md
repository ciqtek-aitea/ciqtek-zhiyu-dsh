# Stage 5 Release Checklist：打通 DSH「销售提成专员 `@xs`」运行环境、升级 `glm-5.3` 与补齐 HR 上手指引（Item #418）

- **Target Feature**: Item #418 — 打通 DSH「销售提成专员 `@xs`」运行环境（`uv`/`venv`/`node` `PATH`）、升级默认/同步模型至 `cas/glm-5.3` 并补齐 HR 上手与传表指引
- **Source Branch**: `zhupeng0812-pixel/task-418-commission-ai`（基于 `main @ 1c73f70`）
- **HR Quick-Start Doc**: `docs/xs-hr-quickstart.md`
- **Stage 1.5 UI Gate**: **Not Triggered**（零新增 UI 页面/弹窗；仅更新既有「使用指南」第 4 章条件显示卡片 `s4-commission` 纯中文业务文案，且 `E-387` 8/8 全绿）
- **Local Verification Summary（Node `v24.14.1`）**:
  - `npm run build`：PASS（0 errors；`dist/client.js` 1099.1 kB + `dist/recruiting.css` 147.7 kB）
  - `npm run lint`：PASS（`eslint . --max-warnings 0`，0 warnings）
  - Full Vitest：PASS（**109/109 files, 692/692 tests**，含 `item-418-xs-runtime-and-guide.test.ts` 5/5）
  - Standalone `cli-timeout-termination.test.ts`：PASS（**9/9**）
  - Full Golden Eval（`eval/run-eval.mjs`）：PASS（**116/116**，含 `E-387` **8/8** & `E-404` **10/10**）
  - `skills/beisen-offer`：PASS（**7/7**）
  - `scripts/security-audit.sh`：PASS（**0 findings**）
  - 5 条提成技能脚本 + 2 个 Horizon Node 校验脚本在剥离 `PATH=/usr/bin:/bin` 经 `resolveCommissionRuntimePathEntries` 注入后零网络全通过

---

## 1. Release Scope & Confirmed Zero-Touch Boundaries

| Dimension | Release Contract |
| :--- | :--- |
| **Git Integration** | Fast-forward merge 到 `main`（strictly `--ff-only`, **NO `--force`**），随后双推 `origin/main` + `team/main` |
| **Zero-Touch Repo Paths** | `patches/`（**0 bytes**）、`services/relay-gateway/`（**0 bytes**）、`apps/mobile/`（**0 bytes**）、根与插件 `package.json`（**0 bytes / 0 新增依赖**）、`packages/dsh-plugin-recruiting/src/host/guard-policy.ts`（**0 bytes**） |
| **Remote Commission Server** | **0 writes**（不触碰 `47.111.167.219` / `commission.ciqtek.com` 远端服务） |
| **Mobile App Release** | **NOT required**（`apps/mobile/` 0 字节改动，现有车队 `DSH Bots` App 无需发版） |
| **Gravity Wave (`yinlibo-*`) Macs** | **0 hosts touched**（严格隔离在国仪 HR 车队之外，绝不触碰） |
| **`@xs` Tool Isolation Parity** | **0 新增 Bot 工具**；工具总数维持 **59**，`ALL_RECRUITING_TOOL_NAMES` 与 `@xs` `tools.deny` 全链路维持 **59 / 59** |
| **Runtime Root Cause Verified** | 实码审计 DSH Desktop（`0.2.3-alpha.4`）确认：`@deepseek-ai/dsh-bash-local` 执行非登录 `bash -c`，经 `dsh-subprocess-local` 的 `scrubbedParentEnv()` 动态继承 Host 进程 `process.env.PATH`（且会剥离所有 `DSH_*`，故 Electron 包装器 `runtime/bin/node` 不可直接用于子 shell，须解析 `primary-runtime/dependencies/node/bin` 独立 Node 24）。插件加载时与 `@xs` 调用 `bash` 前均幂等自愈 Host `process.env.PATH`，零影响招聘 Bot |

---

## 2. Fleet Rollout Plan（6/6 国仪 HR Mac — 公司直连内网顺序纯热挂）

> **Transport & Hygiene Hard Rules**:
> - 全程严格采用 **公司内网直连 SSH** 逐台顺序纯热挂（**ZERO `zhiyu-jump`** 中转跳板，**ZERO `/tmp`** 暂存）。
> - 严禁改写 `cordis.patch.yml`、严禁触碰 Electron ASAR / `patches/`、严禁覆盖主机现有 CAS 项目 Key、严禁触碰任何平台登录态或 4 账号槽位绑定。
> - 重启 DSH Desktop 时严格保持各机原有 `DARWIN_USER_TEMP_DIR` 启动规范，确保加载最新 `dist/index.js` + `dist/client.js` + `dist/recruiting.css` 与更新后的 `presets/`。

### 2.1 Target Fleet Inventory（6/6 CIQTEK HR Macs）

| # | Host Alias / Operator | Group & `disabledPlatforms` | Direct LAN Address | Host-Specific Redlines |
| :---: | :--- | :--- | :--- | :--- |
| 1 | Local Owner Mac（`hr-zhupeng-mac`，Canary / 灰度首机） | **Group A**（`[]`） | Local workstation | 优先升级并完成全项只读验收 + `@xs` `bash` 实测 |
| 2 | 陈锦 Neo | **Group B**（`["liepin","51job"]`） | `ai001@172.16.198.214` | 严保 Group B `disabledPlatforms`、CAS 项目 Key、手机端配对、招聘模型路由与 `sessionId` |
| 3 | 宗莹 Neo | **Group B**（`["liepin","51job"]`） | `ciqtek-002@172.16.197.111` | 严保 Group B `disabledPlatforms`、CAS 项目 Key、手机端配对、招聘模型路由与 `sessionId` |
| 4 | 韦笑兰 Neo-2 | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.197.208` | 严保 Group B `disabledPlatforms`、CAS 项目 Key、手机端配对、招聘模型路由与 `sessionId` |
| 5 | 传感 Neo | **Group A**（`[]`） | `chuangan@172.16.196.226` | **传感红线**：严保 **Group A** `disabledPlatforms: []`（绝不改动）、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json` 与 `com.ciqtek.ac-keepawake` 完整无损 |
| 6 | 蔡梦晴·供应链 Neo | **Group B**（`["liepin","51job"]`） | `weixiaolan@172.16.196.74` | **供应链红线**：严保 Group B `disabledPlatforms`、4 个专属账号 Bot（`@boss`、`@boss-mengqing`、`@zhilian`、`@zhilian-mengqing`）与 `account-bot-bindings.json` 完整无损 |

### 2.2 Rollout Options（供 Gate 3 审批拍板）

- **Option 1 — 灰度首机验证（Canary First on Owner Mac）**：
  1. Fast-forward 合并到 `main`（`--ff-only`）并双推 `origin/main` + `team/main`；
  2. 先在 **Local Owner Mac（1/6）** 执行纯热挂、`@xs` 模型升级至 `cas/glm-5.3` 与可选固定 `venv` 预热，验证通过后再推进其余 5 台。
- **Option 2（推荐）— 全车队 6/6 顺序直连热挂上线**：
  1. Fast-forward 合并到 `main`（`--ff-only`，无 `--force`）并双推 `origin/main` + `team/main`；
  2. 按顺序逐台直连内网纯热挂全部 **6/6 国仪 HR Mac**（Owner Mac → 陈锦 `172.16.198.214` → 宗莹 `172.16.197.111` → 韦笑兰 `172.16.197.208` → 传感 `172.16.196.226` → 供应链 `172.16.196.74`），每台均在全部只读健康探针通过后再推进下一台；对启用/可用 `@xs` 的主机同步执行固定 `venv` 预热。

### 2.3 Per-Host Pure Hot-Mount, `@xs` Model Sync & Optional Venv Warmup Runbook

1. **私有前置备份（`chmod 700`，严禁 `/tmp`）**：
   ```sh
   umask 077
   BACKUP_DIR="$HOME/.dsh/backups/pre-item418-20261218"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   ```
   - 备份目标机已安装插件 `dist/`、`vendor/presets/`（含 `commission-bot.json`、`sales-commission/AGENTS.md`）与 `$HOME/.dsh/cache/bots/bots.json`（及若存在的 `parked-bots.json`）至 `$BACKUP_DIR`。
2. **原子同步插件产物与预设模板（`dist/` + `presets/`）**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/`（含 `index.js`、`client.js`、`recruiting.css`）以及更新后的 `presets/commission-bot.json`、`presets/sales-commission/AGENTS.md` 原子替换至目标机插件目录（同步覆盖 `vendor/presets/` 副本）；
   - **严禁**修改 `cordis.patch.yml`、CAS Key、Electron ASAR、`account-bot-bindings.json` 或 `relay-agent`。
3. **无损升级 `@xs` 模型至 `cas/glm-5.3`（严格保留活会话与 4 账号绑定）**：
   - 在目标机执行 `node scripts/setup-recruiting-bots.mjs`（先可 `--dry-run` 预检）：
     - 仅当存在 `@xs` / `@commission` 且其模型为空或为旧默认 `cas/glm-5.3-flash` 时，无损升级为 `{ "provider": "cas", "model": "glm-5.3", "reasoningEffort": "high" }`；
     - 原样保留 `@zp`（`cas/glm-5.3`）、全部招聘专员（`cas/glm-5.3-flash`）、4 账号绑定、`sessionId`、历史对话、自定义技能以及 `@xs` **59/59** `tools.deny`。
4. **（推荐/可选）固定 `venv` 一次预热（消除冷启动卡顿、缺 `openpyxl` 与钥匙串重复弹窗）**：
   - 仅对已启用或拟启用 `@xs` 的 HR Mac 执行：
     ```sh
     node scripts/warmup-commission-venv.mjs --check --json || node scripts/warmup-commission-venv.mjs --json
     ```
   - 幂等创建/校验 `~/.local/share/zhiyu-commission/venv`（Python `>=3.12` + `keyring>=25` + `openpyxl`），不读取也不写入任何凭据；已就绪时自动跳过（`status: "already_ready"`）。
5. **干净重启 DSH Desktop**：
   - 保留 `DARWIN_USER_TEMP_DIR` 环境变量干净重启 DSH Desktop（`bash scripts/launch-dsh-clean.sh`），使 Host 新版 `dist/index.js` 生效并自动注入 `@xs` `PATH`。

---

## 3. Post-Deploy Read-Only Health Checks（逐台验收红线）

每台主机升级后必须全部通过以下 **9 项** 只读校验方可推进下一台：

| # | Check Item | Expected Result |
| :---: | :--- | :--- |
| 1 | `dist/` & `presets/` SHA-256 Parity | `dist/index.js`、`dist/client.js`、`dist/recruiting.css`、`commission-bot.json` 与本次 Node `v24.14.1` 发布包字节级一致 |
| 2 | DSH Core Loopback Gate | `http://127.0.0.1:7878` 返回 **`401`**（服务存活且鉴权正常） |
| 3 | Fresh `RecruitingMobileBridge` Gate | 宿主机 Bridge 端口返回 **`401`**（未带令牌）或 **`200`**（带有效令牌） |
| 4 | `@xs` Model & Session Parity | 若本机存在 `@xs`：`bots.json` 中 `model` 为 `cas/glm-5.3`（`reasoningEffort: "high"`）、原 `sessionId` 不变；`@zp` 维持 `cas/glm-5.3`；所有招聘专员维持 `cas/glm-5.3-flash` |
| 5 | `@xs` 59/59 Isolation Parity | `bots.json` 中 `@xs` `tools.deny` 严格维持 **59 / 59** 招聘工具且无 `team` 字段 |
| 6 | `@xs` Runtime `PATH` & Fixed `venv` Check | 对启用 `@xs` 主机执行 `node scripts/warmup-commission-venv.mjs --check --json` 返回 `ok: true`（Python `>=3.12` + `keyring` + `openpyxl`）；`@xs` `bash` 下 `command -v uv`、`command -v python3`、`command -v node` 全部命中且可执行 |
| 7 | User Guide Ch.4 & Group A/B Zero-Leak | 开通 `@xs` 主机在指南第 4 章可见 3 步纯业务上手指引（无技术黑话）；4 台 Group B 主机（`172.16.198.214` / `172.16.197.111` / `172.16.197.208` / `172.16.196.74`）`disabledPlatforms=["liepin","51job"]` 且未开通 `@xs` 时零提成泄漏；Owner Mac 与传感 Neo（`172.16.196.226`）严格维持 Group A `disabledPlatforms=[]` |
| 8 | CAS Key, `cordis.patch.yml` & 4-Account Bindings Untouched | 主机现有 CAS Key、`cordis.patch.yml`（0 个 `false:` 键）、供应链 4 账号专属 Bot 及 `account-bot-bindings.json` 完整无损 |
| 9 | Chuangan Redlines & Mobile Relay | 传感机（Group A `[]`）`disabledPlatforms`、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json`、`com.ciqtek.ac-keepawake` 完整无损；移动端 `relay-agent` 存活且原配对有效 |

---

## 4. Instant Rollback Procedure（秒级无损回滚）

若任一主机上线后出现异常，直接从该机私有备份 `$HOME/.dsh/backups/pre-item418-20261218` 秒级无损回滚：

```sh
BACKUP_DIR="$HOME/.dsh/backups/pre-item418-20261218"
PLUGIN_DIR="$HOME/.dsh/profiles/desktop/.local-plugins/dsh-plugin-recruiting"
DSH_BOTS_DIR="$HOME/.dsh/cache/bots"

# 1. 原子恢复回滚前插件 dist/ 与 vendor/presets/
rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -R "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item418" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item418"

if [ -d "${BACKUP_DIR}/presets" ]; then
  rm -rf "${PLUGIN_DIR}/vendor/presets.rollback_tmp" \
    && cp -R "${BACKUP_DIR}/presets" "${PLUGIN_DIR}/vendor/presets.rollback_tmp" \
    && mv "${PLUGIN_DIR}/vendor/presets" "${PLUGIN_DIR}/vendor/presets.failed_item418" \
    && mv "${PLUGIN_DIR}/vendor/presets.rollback_tmp" "${PLUGIN_DIR}/vendor/presets" \
    && rm -rf "${PLUGIN_DIR}/vendor/presets.failed_item418"
fi

# 2. 恢复 bots.json（及若备份的 parked-bots.json），严格保持 0600 权限
install -m 600 "${BACKUP_DIR}/bots.json" "${DSH_BOTS_DIR}/bots.json"
[ -f "${BACKUP_DIR}/parked-bots.json" ] && install -m 600 "${BACKUP_DIR}/parked-bots.json" "${DSH_BOTS_DIR}/parked-bots.json"

# 3. 保留 DARWIN_USER_TEMP_DIR 干净重启 DSH Desktop，复核 dsh_7878=401、bridge=401/200 与既有会话/模型完好
```

> 说明：`~/.local/share/zhiyu-commission/venv` 为纯只读 Python 虚拟环境，保留在磁盘对旧版插件与招聘链路均零副作用，无需删除；所有 SQLite 账本、校准记录、手机端配对与定时任务 100% 不受影响。
