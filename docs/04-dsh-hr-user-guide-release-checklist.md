# Stage 5 Release Checklist：DSH 内置「使用指南」（Item #387）

- **Target Feature**: Item #387 — DSH 内置「使用指南」：面向 HR 的动态上手指引、高频话术与排障速查
- **Source Branch**: `feat-dsh-hr-user-guide-387`（基于 `main @ c774926e7dae`）
- **Stage 4 Visual QA Verdict**: `PASS_WITH_MINOR`（`docs/03.5-dsh-hr-user-guide-visual-qa.md`）— **0 项 P0 阻断缺陷**；全部 2 项 P1（暗色预览 `color-scheme: dark` 与深色细滚动条、顶栏搜索框 `272px` + 零截断占位符）与 3 项 P2（就绪卡底注提对比度、2 处单字孤行话术精简、跨章搜索态统一弱化 5 章 Tab）均已于 Gate 3 前收口并通过回归验证
- **Verification Report**: `docs/03-dsh-hr-user-guide-verification.md`

---

## 1. Release Scope & Confirmed Zero-Touch Boundaries

| Dimension | Release Contract |
| :--- | :--- |
| **Git Integration** | Fast-forward merge `feat-dsh-hr-user-guide-387` → `main`（strictly `--ff-only`, **NO `--force`**），随后双推 `origin/main` + `team/main` |
| **Zero-Touch Repo Paths** | `patches/`（**0 bytes**）、`services/relay-gateway/`（**0 bytes**）、`apps/mobile/`（**0 bytes**）、根与插件 `package.json`（**0 bytes / 0 新增依赖**）、`packages/dsh-plugin-recruiting/src/client/dsh-client-plugin.tsx`（**0 bytes**）、`recruiting-skills`（**0 bytes**）、`ciqtek-italent-agent`（**0 bytes**） |
| **Mobile App Release** | **NOT required**（`apps/mobile/` 0 字节改动；手机端帮助页归入 P1 Backlog，现有车队 `DSH Bots` App 无需发版） |
| **Gravity Wave (`yinlibo-*`) Macs** | **0 hosts touched**（严格隔离在国仪 HR 车队之外，绝不触碰） |
| **`@xs` Tool Isolation Parity** | **0 新增 Bot 工具**；`ALL_RECRUITING_TOOL_NAMES` 与 `@xs`（`sales-commission`）`tools.deny` 全链路维持 **59 / 59** 原样不动 |

---

## 2. Fleet Rollout Plan（6/6 国仪 HR Mac — 公司直连内网顺序纯热挂）

> **Transport & Hygiene Hard Rules**:
> - 全程严格采用 **公司内网直连 SSH** 逐台顺序纯热挂（**ZERO `zhiyu-jump`** 中转跳板，**ZERO `/tmp`** 暂存）。
> - 严禁改写 `cordis.patch.yml`、严禁触碰 Electron ASAR / `patches/`、严禁覆盖主机现有 CAS 项目 Key（如 `2a6a79ec852a`）。
> - 重启 DSH Desktop 时严格保持各机原有 `DARWIN_USER_TEMP_DIR` 启动规范，确保加载最新 `dist/index.js` + `dist/client.js` + `dist/recruiting.css`。

### 2.1 Target Fleet Inventory（6/6 CIQTEK HR Macs）

| # | Host Alias / Operator | Direct LAN Address | Host-Specific Redlines |
| :---: | :--- | :--- | :--- |
| 1 | Local Owner Mac（Canary / 灰度首机） | Local workstation | Option 1 & Option 2 均优先升级并完成全项只读验收 |
| 2 | 陈锦 Neo | `172.16.198.214` | 保留 Group A/B `disabledPlatforms`、CAS 项目 Key、手机端配对、模型路由与 `sessionId` |
| 3 | 传感 Neo（Group B） | `172.16.196.226` | **传感红线**：严保 Group B `disabledPlatforms`（`["liepin","51job"]`）、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json` 完整无损；验证指南自动裁剪零猎聘/51job/提成中台泄漏 |
| 4 | 韦笑兰 Neo-2 | `172.16.197.208` | 保留 Group A/B `disabledPlatforms`、CAS 项目 Key、手机端配对、模型路由与 `sessionId` |
| 5 | 宗莹 Neo | `172.16.197.111` | 保留 Group A/B `disabledPlatforms`、CAS 项目 Key、手机端配对、模型路由与 `sessionId` |
| 6 | 蔡梦晴·供应链 Neo | `172.16.196.74` | 保留 Group A/B `disabledPlatforms`、CAS 项目 Key、手机端配对、模型路由与 `sessionId` |

### 2.2 Rollout Options（供 Gate 3 主人拍板）

- **Option 1 — 灰度首机验证（Canary First on Owner Mac）**：
  1. Fast-forward 合并 `feat-dsh-hr-user-guide-387` → `main` 并双推 `origin/main` + `team/main`；
  2. 仅在 **Local Owner Mac（1/6）** 执行纯热挂 + `@zp` persona #10 同步与全项健康校验，供主人亲测底栏 `📖 使用指南 | 🐞 报障反馈`、实时就绪卡、话术复制与钉钉导出，确认后再顺序放量至其余 5 台。
- **Option 2（推荐）— 全车队 6/6 顺序直连热挂上线**：
  1. Fast-forward 合并 `feat-dsh-hr-user-guide-387` → `main` 并双推 `origin/main` + `team/main`（`--ff-only`，无 `--force`）；
  2. 按顺序逐台直连内网纯热挂全部 **6/6 国仪 HR Mac**（Local Owner Mac → `172.16.198.214` → `172.16.196.226` → `172.16.197.208` → `172.16.197.111` → `172.16.196.74`），每台均在全部只读健康探针通过后再推进下一台。

### 2.3 Per-Host Pure Hot-Mount & Safe `@zp` Persona #10 Sync Runbook

1. **私有只读前置备份（`chmod 700`，严禁 `/tmp`）**：
   - 在目标机家目录下创建 `BACKUP_DIR="$HOME/.dsh/backups/pre-item387-20261217"`（`umask 077 && mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"`）；
   - 备份当前已安装插件 `dist/`、`presets/bots-team.json`、`<dshHome>/cache/bots/bots.json`（及若存在的 `parked-bots.json`）至 `$BACKUP_DIR`。
2. **原子热挂插件构建产物（`dist/` + `presets/bots-team.json`）**：
   - 将 Node `v24.14.1` 构建的 `packages/dsh-plugin-recruiting/dist/`（含 `index.js`、`client.js`、`recruiting.css`）与更新后的 `presets/bots-team.json` 经私有暂存目录原子替换至目标机插件目录；
   - **严禁**修改 `cordis.patch.yml`、CAS Key（`2a6a79ec852a`）、Electron 壳补丁或移动中继配置。
3. **无损同步 `@zp` 自助答疑知识（persona 第 10 条）**：
   - 经实码审计 `scripts/setup-recruiting-bots.mjs`（L404–419、L459–460、L497、L552–593）确认：
     - 更新主 Bot `@zp` 时携带既有 `id: primaryExisting.id`，原样透传 `primaryExisting.model`（保持 **`cas/glm-5.3`**）、`primaryExisting.connections`、`primaryExisting.tools` 并无损合并用户技能，由 `@kadaliao/dsh-bots` `/__dsh_bots/save` 保留原 **`sessionId`** 与全部历史聊天记录；
     - 更新专员与提成 Bot 时同样原样保留全部既有 `model`（保持 **`cas/glm-5.3-flash`**）、`sessionId`、`team`、自定义技能与 `@xs` `59/59` `tools.deny`，且绝不读取或改写 `cordis.patch.yml` 或 CAS API Key；
     - 若主机已处于 Group B（如传感 `disabledPlatforms: ["liepin","51job"]`），脚本自动尊重并维持禁用平台停放态。
   - 在目标机执行 `node scripts/setup-recruiting-bots.mjs` 刷新 `@zp` persona 第 10 条后，重启 DSH Desktop，既有会话即无缝生效新知识（不丢历史对话、不切模型）。
4. **干净重启 DSH Desktop**：
   - 保留 `DARWIN_USER_TEMP_DIR` 环境变量干净重启 DSH Desktop，确认新版插件前端与宿主机路由生效。

---

## 3. Post-Deploy Read-Only Health Checks（逐台验收红线）

每台主机升级后必须全部通过以下 **8 项** 只读校验方可标记完成：

| # | Check Item | Expected Result |
| :---: | :--- | :--- |
| 1 | `dist/` SHA-256 Parity | `dist/index.js`、`dist/client.js`、`dist/recruiting.css` 与本次 Node `v24.14.1` 发布包字节级 SHA-256 一致 |
| 2 | DSH Core Loopback Gate | `http://127.0.0.1:7878` 返回 **`401`**（`dsh_7878=401`，服务存活且鉴权正常） |
| 3 | Fresh `RecruitingMobileBridge` Gate | 宿主机 Bridge 端口返回 **`401`**（未带令牌）或 **`200`**（带有效令牌），确认为新版热挂进程 |
| 4 | Local Readiness Endpoint (`GET /api/recruiting/guide/readiness`) | 鉴权调用返回 **`HTTP 200`**、单次响应 **`< 50ms`**、严格 **0 外网请求 / 0 Keychain 弹窗 / 0 PII 或本机路径**；传感机返回 `disabledPlatforms: ["liepin","51job"]` 且 `commissionVisible` 与本机 `@xs` 状态一致 |
| 5 | `@zp` Persona #10 & Model / Session Parity | `bots.json` 中 `@zp` `persona` 包含「内置「📖 使用指南」与高频自助答疑」，`model` 维持 `cas/glm-5.3`，原 `sessionId` 不变；其余专员 `model` 维持 `cas/glm-5.3-flash` |
| 6 | `@xs` 59/59 Isolation Parity | `bots.json` 中 `@xs`（若存在）`tools.deny` 严格维持 **59 / 59** 招聘工具 |
| 7 | CAS Key & `cordis.patch.yml` Untouched | 主机现有 CAS Key（如 `2a6a79ec852a`）与 `cordis.patch.yml` mtime/内容零变动 |
| 8 | Chuangan Group B & Redline Preservation | 传感机（`172.16.196.226`）`disabledPlatforms`、`schedule.json`、`liepin-ledger.sqlite`、`platform-stop.json` 完整无损；移动端 `relay-agent` 存活且原配对有效 |

---

## 4. Instant Rollback Procedure（秒级无损回滚）

若任一主机上线后出现异常，直接从该机私有备份 `$HOME/.dsh/backups/pre-item387-20261217` 秒级回滚（零数据损失）：

```sh
BACKUP_DIR="$HOME/.dsh/backups/pre-item387-20261217"
PLUGIN_DIR="<host-installed-plugin-dir>/packages/dsh-plugin-recruiting"
DSH_BOTS_DIR="<dshHome>/cache/bots"

# 1. 原子恢复回滚前插件 dist/
rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -R "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item387" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item387"

# 2. 恢复 bots.json（及若备份的 parked-bots.json），严格保持 0600 权限
install -m 600 "${BACKUP_DIR}/bots.json" "${DSH_BOTS_DIR}/bots.json"
[ -f "${BACKUP_DIR}/parked-bots.json" ] && install -m 600 "${BACKUP_DIR}/parked-bots.json" "${DSH_BOTS_DIR}/parked-bots.json"

# 3. 保留 DARWIN_USER_TEMP_DIR 重启 DSH Desktop，复核 dsh_7878=401、bridge=401/200 与既有模型/会话完好
```

> 说明：`dsh.recruiting.userGuideSeen.v1` 为客户端轻量 `localStorage` 只读偏好，不会对回滚版本产生任何副作用；所有候选人 SQLite 账本、校准记录、手机端配对与定时任务均 100% 不受影响。
